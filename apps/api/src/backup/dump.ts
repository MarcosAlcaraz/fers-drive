import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createGunzip, createGzip } from 'node:zlib';
import type postgres from 'postgres';
import { MIGRATIONS_FOLDER } from '../db/client.js';

/**
 * Volcado lógico propio de la BD (change 08, design §2): `COPY … TO STDOUT` en formato texto de
 * PostgreSQL, tabla a tabla, dentro de una única transacción `REPEATABLE READ READ ONLY` (una
 * sola instantánea: el volcado y la lista de blobs son coherentes entre sí). Cada tabla va
 * comprimida con gzip a su archivo, con su número de filas y su SHA-256 en el manifiesto.
 *
 * La restauración crea el esquema con las migraciones de la app hasta el nivel del volcado, carga
 * las tablas con `COPY … FROM STDIN` en orden de claves foráneas (las tablas autorreferenciadas,
 * como `nodes`, se vuelcan de padres a hijos) y después aplica las migraciones restantes.
 */

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Tablas que no entran en el volcado: sesiones, historial de respaldos y (change 18) las réplicas,
 * los trabajos y las huérfanas vistas del pool: cada blob se respalda una vez (su copia principal)
 * y, tras restaurar, el pool recrea las réplicas (o adopta las que encuentre sanas en los discos).
 */
export const EXCLUDED_TABLES = [
  'sessions',
  'backup_runs',
  'blob_replicas',
  'storage_jobs',
  'storage_orphans',
];

export interface TableEntry {
  name: string;
  columns: string[];
  rows: number;
  file: string;
  bytes: number;
  sha256: string;
}

export interface SequenceEntry {
  name: string;
  /** `last_value` como texto (bigint); null si nunca se usó. */
  value: string | null;
}

export interface MigrationLevel {
  count: number;
  lastTag: string | null;
  /** Hash que drizzle guardó para la última migración aplicada (SHA-256 del SQL). */
  lastHash: string | null;
}

export function quoteIdent(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

interface ForeignKey {
  child: string;
  parent: string;
  cols: string[];
  refcols: string[];
}

interface TablePlan {
  name: string;
  columns: string[];
  /** Columna autorreferenciada (padre) y la columna a la que apunta, si la hay. */
  selfRef: { col: string; ref: string } | null;
}

async function foreignKeys(sql: Sql): Promise<ForeignKey[]> {
  return sql<ForeignKey[]>`
    select cl.relname::text as child, pcl.relname::text as parent,
      (select array_agg(a.attname::text order by k.ord) from unnest(c.conkey) with ordinality k(attnum, ord)
        join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum)::text[] as cols,
      (select array_agg(a.attname::text order by k.ord) from unnest(c.confkey) with ordinality k(attnum, ord)
        join pg_attribute a on a.attrelid = c.confrelid and a.attnum = k.attnum)::text[] as refcols
    from pg_constraint c
    join pg_class cl on cl.oid = c.conrelid
    join pg_class pcl on pcl.oid = c.confrelid
    join pg_namespace n on n.oid = cl.relnamespace
    where c.contype = 'f' and n.nspname = 'public'`;
}

/** Tablas del esquema `public` (salvo las excluidas) en orden de carga (padres antes que hijos). */
export async function planTables(sql: Sql, excluded = EXCLUDED_TABLES): Promise<TablePlan[]> {
  const names = (
    await sql<{ name: string }[]>`
      select tablename::text as name from pg_tables where schemaname = 'public' order by tablename`
  )
    .map((r) => r.name)
    .filter((n) => !excluded.includes(n));
  const fks = await foreignKeys(sql);
  const plans = new Map<string, TablePlan>();
  for (const name of names) {
    const cols = await sql<{ name: string }[]>`
      select column_name::text as name from information_schema.columns
      where table_schema = 'public' and table_name = ${name} and is_generated = 'NEVER'
      order by ordinal_position`;
    const self = fks.filter((f) => f.child === name && f.parent === name);
    if (self.length > 1 || self.some((f) => f.cols.length !== 1)) {
      throw new Error(`unsupported self reference in ${name}`);
    }
    plans.set(name, {
      name,
      columns: cols.map((c) => c.name),
      selfRef: self[0] ? { col: self[0].cols[0]!, ref: self[0].refcols[0]! } : null,
    });
  }
  // Orden topológico (Kahn) ignorando autorreferencias; desempate alfabético para estabilidad.
  const deps = new Map(names.map((n) => [n, new Set<string>()]));
  for (const f of fks) {
    if (f.child === f.parent || !deps.has(f.child)) continue;
    if (!deps.has(f.parent)) {
      throw new Error(`table ${f.child} references excluded table ${f.parent}`);
    }
    deps.get(f.child)!.add(f.parent);
  }
  const ordered: TablePlan[] = [];
  const done = new Set<string>();
  while (ordered.length < names.length) {
    const ready = names.filter((n) => !done.has(n) && [...deps.get(n)!].every((d) => done.has(d)));
    if (ready.length === 0) throw new Error('foreign key cycle between tables');
    for (const n of ready) {
      done.add(n);
      ordered.push(plans.get(n)!);
    }
  }
  return ordered;
}

function selectQuery(plan: TablePlan): string {
  const cols = plan.columns.map(quoteIdent).join(', ');
  const t = quoteIdent(plan.name);
  if (!plan.selfRef) return `select ${cols} from ${t}`;
  const fk = quoteIdent(plan.selfRef.col);
  const pk = quoteIdent(plan.selfRef.ref);
  const rcols = plan.columns.map((c) => `r.${quoteIdent(c)}`).join(', ');
  return (
    `with recursive r as (select x.*, 0 as fd_depth from ${t} x where x.${fk} is null ` +
    `union all select c.*, r.fd_depth + 1 from ${t} c join r on c.${fk} = r.${pk}) ` +
    `select ${rcols} from r order by r.fd_depth`
  );
}

/** Escribe `source` comprimido con gzip en `path` (nuevo, 0600) con fsync; bytes y SHA-256. */
async function writeGz(
  path: string,
  source: NodeJS.ReadableStream,
  extra: Transform[] = [],
): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  const tap = new Transform({
    transform(chunk: Buffer, _enc, cb) {
      hash.update(chunk);
      bytes += chunk.length;
      cb(null, chunk);
    },
  });
  const fh = await open(path, 'wx', 0o600);
  // El stream cierra el descriptor al terminar; después se reabre para el fsync.
  const stages = [source, ...extra, createGzip({ level: 6 }), tap, fh.createWriteStream()];
  // Forma de un solo array (admite un número variable de etapas).
  await pipeline(stages as unknown as [NodeJS.ReadableStream, NodeJS.WritableStream]);
  const again = await open(path, 'r');
  try {
    await again.sync();
  } finally {
    await again.close();
  }
  return { bytes, sha256: hash.digest('hex') };
}

/** Escribe un archivo pequeño (nuevo) con fsync. */
export async function writeSmallFile(path: string, data: string | Buffer): Promise<void> {
  const fh = await open(path, 'wx', 0o600);
  try {
    await fh.writeFile(data);
    await fh.sync();
  } finally {
    await fh.close();
  }
}

/** Gzip de unas líneas de texto a un archivo (índice de objetos). */
export async function writeGzLines(
  path: string,
  lines: Iterable<string>,
): Promise<{ bytes: number; sha256: string }> {
  const { Readable } = await import('node:stream');
  return writeGz(
    path,
    Readable.from(
      (function* () {
        for (const line of lines) yield `${line}\n`;
      })(),
    ),
  );
}

/** Lee las líneas de un archivo gzip. */
export async function* readGzLines(path: string): AsyncGenerator<string> {
  const { createInterface } = await import('node:readline');
  const rl = createInterface({
    input: createReadStream(path).pipe(createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of rl) if (line) yield line;
}

/** SHA-256 de un archivo. */
export async function fileSha256(path: string): Promise<{ bytes: number; sha256: string }> {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    hash.update(chunk as Buffer);
    bytes += (chunk as Buffer).length;
  }
  return { bytes, sha256: hash.digest('hex') };
}

/** Nivel de migraciones aplicado (tabla de drizzle) y la etiqueta según el journal de la app. */
export async function migrationLevel(sql: Sql): Promise<MigrationLevel> {
  const exists = await sql<{ ok: boolean }[]>`
    select to_regclass('drizzle.__drizzle_migrations') is not null as ok`;
  if (!exists[0]?.ok) return { count: 0, lastTag: null, lastHash: null };
  const rows = await sql<{ n: number; hash: string | null }[]>`
    select (select count(*)::int from drizzle.__drizzle_migrations) as n,
      (select hash from drizzle.__drizzle_migrations order by created_at desc, id desc limit 1) as hash`;
  const count = rows[0]?.n ?? 0;
  const journal = await readJournal();
  return {
    count,
    lastTag: journal.entries[count - 1]?.tag ?? null,
    lastHash: rows[0]?.hash ?? null,
  };
}

export interface Journal {
  version: string;
  dialect: string;
  entries: { idx: number; version: string; when: number; tag: string; breakpoints: boolean }[];
}

export async function readJournal(folder = MIGRATIONS_FOLDER): Promise<Journal> {
  return JSON.parse(await readFile(join(folder, 'meta', '_journal.json'), 'utf8')) as Journal;
}

/**
 * Vuelca todas las tablas dentro de `tx` (que debe ser `REPEATABLE READ`) a `dir` y devuelve sus
 * entradas, las secuencias y el nivel de migraciones. Comprueba que cada tabla tiene tantas filas
 * como `count(*)` en la misma instantánea (una autorreferencia rota no puede perder filas).
 */
export async function dumpTables(
  tx: postgres.TransactionSql,
  dir: string,
): Promise<{ tables: TableEntry[]; sequences: SequenceEntry[]; migrations: MigrationLevel }> {
  const tables: TableEntry[] = [];
  for (const plan of await planTables(tx)) {
    const file = `${plan.name}.copy.gz`;
    let rows = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        let i = chunk.indexOf(10);
        while (i !== -1) {
          rows++;
          i = chunk.indexOf(10, i + 1);
        }
        cb(null, chunk);
      },
    });
    const source = await tx.unsafe(`copy (${selectQuery(plan)}) to stdout`).readable();
    const { bytes, sha256 } = await writeGz(join(dir, file), source, [counter]);
    const [c] = await tx.unsafe<{ n: number }[]>(
      `select count(*)::int as n from ${quoteIdent(plan.name)}`,
    );
    if (c?.n !== rows) throw new Error(`row count mismatch in ${plan.name}`);
    tables.push({ name: plan.name, columns: plan.columns, rows, file, bytes, sha256 });
  }
  const sequences = (
    await tx<{ name: string; value: string | null }[]>`
      select sequencename::text as name, last_value::text as value
      from pg_sequences where schemaname = 'public' order by sequencename`
  ).map((s) => ({ name: s.name, value: s.value }));
  return { tables, sequences, migrations: await migrationLevel(tx) };
}

/** Carga las tablas de un volcado con `COPY FROM STDIN` dentro de `tx` y fija las secuencias. */
export async function loadTables(
  tx: postgres.TransactionSql,
  dir: string,
  tables: TableEntry[],
  sequences: SequenceEntry[],
): Promise<void> {
  for (const t of tables) {
    const cols = t.columns.map(quoteIdent).join(', ');
    const sink = await tx.unsafe(`copy ${quoteIdent(t.name)} (${cols}) from stdin`).writable();
    await pipeline(createReadStream(join(dir, t.file)), createGunzip(), sink);
    const [c] = await tx.unsafe<{ n: number }[]>(
      `select count(*)::int as n from ${quoteIdent(t.name)}`,
    );
    if (c?.n !== t.rows) throw new Error(`row count mismatch restoring ${t.name}`);
  }
  for (const s of sequences) {
    const reg = `public.${quoteIdent(s.name)}`;
    if (s.value === null) await tx`select setval(${reg}::regclass, 1, false)`;
    else await tx`select setval(${reg}::regclass, ${s.value}::bigint, true)`;
  }
}
