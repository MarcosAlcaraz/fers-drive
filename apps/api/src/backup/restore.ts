import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { type DbHandle, MIGRATIONS_FOLDER, runMigrations } from '../db/client.js';
import { LocalBackend } from '../storage/local.js';
import { isWithin } from '../storage/paths.js';
import { SYSTEM_DENY_PATHS } from '../storage/service.js';
import { type MacMode, ManifestError, manifestKey } from './integrity.js';
import { DB_DIR, listDumps, pickDump, readBackupMarker, resolveRoot } from './layout.js';
import { loadTables, migrationLevel, quoteIdent, readJournal } from './dump.js';
import { readManifest, verifyDump } from './service.js';

/**
 * Restauración (change 08): desde una raíz de respaldo y una fecha, restaura la BD en una base
 * vacía y los blobs en los destinos de almacenamiento, y verifica que cada versión completa tenga
 * su objeto con el tamaño exacto. Pensada para la CLI (`restore`), con la app parada.
 */

export class RestoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RestoreError';
  }
}

export interface RestoreOptions {
  handle: DbHandle;
  from: string;
  /** Nombre de volcado, fecha `AAAA-MM-DD` o instante ISO; por defecto el último. */
  at?: string;
  /** Ruta nueva de un destino de almacenamiento (id → ruta absoluta). */
  map?: Map<string, string>;
  /** Restaurar aunque el respaldo no tenga algunos blobs (quedan anotados). */
  allowMissing?: boolean;
  /** FD_SERVER_SECRET de la instancia que hizo el respaldo (autentica el manifiesto). */
  serverSecret: string;
  /**
   * Solo para emergencias (p. ej. se perdió FD_SERVER_SECRET): restaurar sin comprobar el HMAC
   * del manifiesto. Queda en la auditoría.
   */
  insecureSkipHmac?: boolean;
  /** Rutas extra denegadas como destino de almacenamiento (FD_STORAGE_DENY_PATHS). */
  denyPaths?: string[];
  /** Directorio de la app (por defecto `process.cwd()`). */
  appDir?: string;
  /**
   * Raíz de discos (`FD_DISKS_ROOT`, D-039): un destino dentro de ella solo se restaura si su disco
   * está montado (otro `st_dev` que la raíz); si no, se escribiría en el disco del sistema.
   */
  disksRoot?: string | null;
  log?: (message: string) => void;
}

export interface RestoreReport {
  dump: string;
  tables: number;
  rows: number;
  objectsRestored: number;
  objectsPresent: number;
  verified: number;
  missing: string[];
}

/** Ruta planificada: `realpath` del ancestro existente más cercano + el resto (sin enlaces). */
async function plannedReal(path: string): Promise<string> {
  let current = resolve(path);
  const rest: string[] = [];
  for (;;) {
    try {
      const real = await realpath(current);
      return rest.length ? join(real, ...rest.reverse()) : real;
    } catch {
      const parent = dirname(current);
      if (parent === current) throw new RestoreError(`invalid path ${path}`);
      rest.push(basename(current));
      current = parent;
    }
  }
}

/**
 * Valida las raíces finales de los destinos de almacenamiento antes de crear nada, como en el alta
 * de un destino: absolutas, no `/`, sin solaparse con rutas del sistema denegadas, con el
 * directorio de la app, con el respaldo (`--from`) ni entre sí; si existen, deben ser directorios
 * que no sean destinos de respaldo.
 */
/**
 * Destino dentro de la raíz de discos (D-039): ni la raíz ni algo que la contenga, y su disco
 * (`<raíz>/<nombre>`) debe existir y estar montado (otro `st_dev`), antes de crear nada.
 */
async function checkRestoreDisk(id: string, real: string, disksRoot: string): Promise<void> {
  let root: string;
  try {
    root = await realpath(disksRoot);
  } catch {
    root = resolve(disksRoot);
  }
  if (isWithin(real, root)) {
    throw new RestoreError(`storage root for ${id} overlaps the disks root`);
  }
  if (!isWithin(root, real)) return;
  const disk = join(root, relative(root, real).split(sep)[0]!);
  let mounted: boolean;
  try {
    mounted = (await stat(disk)).dev !== (await stat(root)).dev;
  } catch {
    mounted = false;
  }
  if (!mounted) {
    throw new RestoreError(`storage root for ${id} is on a disk that is not mounted (${disk})`);
  }
}

export async function validateRestoreRoots(
  roots: Map<string, string>,
  opts: { denyPaths: string[]; appDir: string; backupRoot: string; disksRoot?: string | null },
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const overlaps = (a: string, b: string) => isWithin(a, b) || isWithin(b, a);
  const denied: string[] = [];
  for (const d of [...opts.denyPaths, opts.appDir]) {
    denied.push(resolve(d));
    try {
      denied.push(await realpath(d));
    } catch {
      // inexistente: basta con la ruta normalizada
    }
  }
  for (const [id, path] of roots) {
    if (typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) {
      throw new RestoreError(`storage root for ${id} must be an absolute path`);
    }
    const real = await plannedReal(path);
    if (real === '/') throw new RestoreError(`storage root for ${id} cannot be /`);
    if (denied.some((d) => overlaps(d, real))) {
      throw new RestoreError(`storage root for ${id} is a denied path`);
    }
    if (overlaps(opts.backupRoot, real)) {
      throw new RestoreError(`storage root for ${id} overlaps the backup`);
    }
    if (opts.disksRoot) await checkRestoreDisk(id, real, opts.disksRoot);
    for (const [other, otherReal] of out) {
      if (overlaps(otherReal, real)) {
        throw new RestoreError(`storage roots for ${id} and ${other} overlap`);
      }
    }
    try {
      const st = await lstat(real);
      if (!st.isDirectory()) throw new RestoreError(`storage root for ${id} is not a directory`);
      if ((await readBackupMarker(real)) !== null) {
        throw new RestoreError(`storage root for ${id} is a backup destination`);
      }
    } catch (error) {
      if (error instanceof RestoreError) throw error;
      // no existe: se creará
    }
    out.set(id, real);
  }
  return out;
}

/** Base de datos sin tablas, o con el esquema creado al mismo nivel y todas las tablas vacías. */
async function checkEmpty(handle: DbHandle, migrations: number): Promise<'fresh' | 'migrated'> {
  const sql = handle.sql;
  const tables = await sql<{ name: string }[]>`
    select tablename::text as name from pg_tables where schemaname = 'public'`;
  const level = await migrationLevel(sql);
  if (tables.length === 0 && level.count === 0) return 'fresh';
  if (level.count !== migrations) {
    throw new RestoreError(
      `the database is not empty (schema at migration ${level.count}, backup at ${migrations}); restore into a new, empty database`,
    );
  }
  for (const t of tables) {
    const [row] = await sql.unsafe<{ n: number }[]>(
      `select count(*)::int as n from (select 1 from ${quoteIdent(t.name)} limit 1) x`,
    );
    if ((row?.n ?? 0) > 0) {
      throw new RestoreError(`the database is not empty (table ${t.name} has rows)`);
    }
  }
  return 'migrated';
}

/** Aplica solo las `count` primeras migraciones de la app (las del nivel del volcado). */
async function migrateTo(handle: DbHandle, count: number): Promise<void> {
  const journal = await readJournal();
  const dir = await mkdtemp(join(tmpdir(), 'fd-restore-migrations-'));
  try {
    await mkdir(join(dir, 'meta'));
    const entries = journal.entries.slice(0, count);
    await writeFile(join(dir, 'meta', '_journal.json'), JSON.stringify({ ...journal, entries }));
    for (const e of entries) {
      await copyFile(join(MIGRATIONS_FOLDER, `${e.tag}.sql`), join(dir, `${e.tag}.sql`));
    }
    await runMigrations(handle, { migrationsFolder: dir });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export async function restoreBackup(opts: RestoreOptions): Promise<RestoreReport> {
  const log = opts.log ?? (() => {});
  const { handle } = opts;
  const rootReal = await resolveRoot(opts.from);
  if (!rootReal || (await readBackupMarker(rootReal)) === null) {
    throw new RestoreError(
      "not a Fer's Drive backup destination (marker .fers-drive-backup missing)",
    );
  }
  const dump = pickDump(await listDumps(rootReal), opts.at);
  if (!dump) throw new RestoreError('no backup found for that date');
  const dumpDir = join(rootReal, DB_DIR, dump.name);
  const mac: MacMode = opts.insecureSkipHmac
    ? { skipMac: true }
    : { key: manifestKey(opts.serverSecret) };
  if (opts.insecureSkipHmac) log('WARNING: manifest HMAC NOT verified (--insecure-skip-hmac).');
  let manifest;
  try {
    manifest = await readManifest(rootReal, dump.name, mac);
  } catch (error) {
    if (error instanceof ManifestError) throw new RestoreError(error.message);
    throw error;
  }
  log(`Backup ${dump.name} (app ${manifest.appVersion}, ${manifest.migrations.count} migrations)`);

  // 1. Antes de tocar nada: checksums del volcado y presencia de todos los blobs del índice.
  const check = await verifyDump(rootReal, dump.name, { mac });
  if (!check.ok) {
    throw new RestoreError(`backup verification failed: ${check.problems.slice(0, 5).join('; ')}`);
  }
  if (manifest.objects.missing.length > 0 && !opts.allowMissing) {
    throw new RestoreError(
      `${manifest.objects.missing.length} objects were unavailable when this backup was made; use --allow-missing to restore anyway`,
    );
  }

  // 2. La versión de la app debe conocer el esquema del volcado (mismas migraciones).
  const journal = await readJournal();
  const level = manifest.migrations;
  const entry = journal.entries[level.count - 1];
  if (level.count > journal.entries.length || (level.count > 0 && entry?.tag !== level.lastTag)) {
    throw new RestoreError('this backup was made by a newer or different version of the app');
  }
  if (entry && level.lastHash) {
    const sqlText = await readFile(join(MIGRATIONS_FOLDER, `${entry.tag}.sql`), 'utf8');
    if (createHash('sha256').update(sqlText).digest('hex') !== level.lastHash) {
      throw new RestoreError('migration history does not match this version of the app');
    }
  }
  for (const [id, path] of opts.map ?? []) {
    if (!manifest.storageTargets.some((t) => t.id === id)) {
      throw new RestoreError(`unknown storage target in --map: ${id}`);
    }
    if (!isAbsolute(path)) throw new RestoreError('--map paths must be absolute');
  }
  // Raíces finales de cada destino (del volcado o de --map), validadas antes de crear nada.
  const roots = await validateRestoreRoots(
    new Map(manifest.storageTargets.map((t) => [t.id, opts.map?.get(t.id) ?? t.rootPath])),
    {
      denyPaths: [...SYSTEM_DENY_PATHS, ...(opts.denyPaths ?? [])],
      appDir: opts.appDir ?? process.cwd(),
      backupRoot: rootReal,
      disksRoot: opts.disksRoot ?? null,
    },
  );

  // 3. BD: esquema al nivel del volcado, datos en una transacción y migraciones restantes.
  const state = await checkEmpty(handle, level.count);
  if (state === 'fresh') await migrateTo(handle, level.count);
  log('Loading database…');
  await handle.sql.begin(async (tx) => {
    await loadTables(tx, dumpDir, manifest.tables, manifest.sequences);
  });
  await runMigrations(handle);
  // Subidas a medias: sus temporales no están en el respaldo; el mantenimiento borra luego las
  // versiones `uploading` huérfanas.
  await handle.sql`delete from uploads`;
  const details = JSON.stringify({
    dump: dump.name,
    hmac: opts.insecureSkipHmac ? 'skipped' : 'verified',
  });
  await handle.sql`insert into audit_log (event, details) values ('backup_restored', ${details}::jsonb)`;

  // 4. Blobs en sus destinos (o en la ruta de --map), con escritura atómica.
  const targets = await handle.sql<{ id: string; root_path: string }[]>`
    select id::text, root_path from storage_targets`;
  if (targets.length !== roots.size || targets.some((t) => !roots.has(t.id))) {
    throw new RestoreError('storage targets in the database do not match the manifest');
  }
  const backends = new Map<string, LocalBackend>();
  for (const t of targets) {
    const root = roots.get(t.id)!;
    const mapped = opts.map?.get(t.id);
    await mkdir(root, { recursive: true, mode: 0o700 });
    const backend = new LocalBackend(root, { requireMarker: true });
    const marker = await backend.probeMarker();
    if (marker !== null && marker !== t.id) {
      throw new RestoreError(`storage directory for target ${t.id} belongs to another target`);
    }
    await backend.init();
    if (marker === null) await backend.writeMarker(t.id);
    backend.expectMarker(t.id);
    if (mapped) {
      await handle.sql`update storage_targets set root_path = ${await realpath(root)} where id = ${t.id}`;
    }
    backends.set(t.id, backend);
  }
  const source = new LocalBackend(rootReal, {
    markerCheck: async () => (await readBackupMarker(rootReal)) !== null,
  });
  await source.init();
  const versions = await handle.sql<{ id: string; t: string; s: string }[]>`
    select id::text, storage_target_id::text as t, cipher_size::text as s
    from file_versions where status = 'complete' order by id`;
  // Derivados (change 13): se restauran como los blobs. Con `--allow-missing`, los que falten se
  // borran (el navegador los genera de nuevo desde el contenido) en vez de dejar filas sin objeto.
  const derived = await handle.sql<{ id: string; t: string; s: string }[]>`
    select id::text, storage_target_id::text as t, cipher_size::text as s
    from derivatives order by id`;
  const derivedIds = new Set(derived.map((d) => d.id));
  versions.push(...derived);
  log(`Restoring ${versions.length} objects…`);
  let restored = 0;
  let present = 0;
  const missing: string[] = [];
  for (const v of versions) {
    const target = backends.get(v.t)!;
    const size = Number(v.s);
    const existing = await target.stat(v.id);
    if (existing?.size === size) {
      present++;
      continue;
    }
    const st = await source.stat(v.id);
    if (st?.size !== size) {
      missing.push(v.id);
      continue;
    }
    if (existing) await target.remove(v.id);
    const temp = await target.createTemp();
    try {
      const { stream } = await source.openRead(v.id);
      await target.writeAt(temp, 0, stream, { limit: size });
      await target.commit(temp, v.id, size);
    } catch (error) {
      await target.removeTemp(temp).catch(() => undefined);
      throw error;
    }
    restored++;
  }

  // 5. Verificación final: cada versión completa tiene su objeto con el tamaño exacto.
  let verified = 0;
  for (const v of versions) {
    const st = await backends.get(v.t)!.stat(v.id);
    if (st?.size === Number(v.s)) verified++;
    else if (!missing.includes(v.id)) missing.push(v.id);
  }
  // B8: sin `--allow-missing`, un derivado que falta es un fallo como cualquier otro objeto (no se
  // toca la base). Con él, en vez de dejar una referencia rota, se borra su fila (se regenera en el
  // navegador) y deja de contar como ausente.
  if (missing.length > 0 && !opts.allowMissing) {
    throw new RestoreError(`${missing.length} objects could not be restored`);
  }
  const missingDerived = missing.filter((id) => derivedIds.has(id));
  if (missingDerived.length > 0) {
    await handle.sql`delete from derivatives where id = any(${missingDerived}::uuid[])`;
    // Sus filas en la cola de borrado (las pone el disparador) no apuntan a nada: fuera.
    await handle.sql`delete from blob_deletions where object_id = any(${missingDerived}::uuid[])`;
    log(`${missingDerived.length} missing previews dropped (they are regenerated in the browser).`);
    for (const id of missingDerived) missing.splice(missing.indexOf(id), 1);
  }
  const rows = manifest.tables.reduce((a, t) => a + t.rows, 0);
  return {
    dump: dump.name,
    tables: manifest.tables.length,
    rows,
    objectsRestored: restored,
    objectsPresent: present,
    verified,
    missing,
  };
}
