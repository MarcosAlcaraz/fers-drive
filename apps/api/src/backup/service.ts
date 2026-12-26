import { createHash } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
import {
  type AdminBackups,
  type BackupAlert,
  type BackupConfig,
  DEFAULT_BACKUP_CONFIG,
  backupConfigSchema,
} from '@fers-drive/shared';
import { and, desc, eq, inArray, max, sql as dsql } from 'drizzle-orm';
import type postgres from 'postgres';
import type { Database } from '../db/client.js';
import { backupDestinations, backupRuns } from '../db/schema.js';
import { BACKUP_GATE_LOCK, BACKUP_RUN_LOCK } from '../locks.js';
import type { SettingsStore } from '../settings.js';
import { StorageError } from '../storage/errors.js';
import { LocalBackend } from '../storage/local.js';
import { OBJECT_ID_RE } from '../storage/paths.js';
import type { StorageLogger, StorageService } from '../storage/service.js';
import { APP_VERSION } from '../version.js';
import {
  EXCLUDED_TABLES,
  dumpTables,
  fileSha256,
  readGzLines,
  writeGzLines,
  writeSmallFile,
} from './dump.js';
import type { SequenceEntry, TableEntry, MigrationLevel } from './dump.js';
import {
  type MacMode,
  ManifestError,
  loadManifest,
  macManifest,
  manifestKey,
} from './integrity.js';
import {
  BACKUP_FORMAT,
  BACKUP_FORMAT_VERSION,
  BACKUP_MARKER,
  DB_DIR,
  MANIFEST_FILE,
  MANIFEST_MAC_FILE,
  OBJECT_INDEX_FILE,
  PARTIAL_SUFFIX,
  SECRETS_NOT_INCLUDED,
  confinedDir,
  dumpName,
  listDumps,
  listPartials,
  pickDump,
  readBackupMarker,
  replaceBackupMarker,
  resolveRoot,
  selectExpiredDumps,
  syncDir,
  walkObjects,
  writeBackupMarker,
} from './layout.js';
import { isDue, nextRunAt, staleAfterMs } from './schedule.js';
import { safeError } from '../log-safe.js';

export const BACKUP_CONFIG_KEY = 'backup_config';

/** Errores con código estable (se guardan en `backup_runs.error`; sin rutas ni datos). */
export type BackupErrorCode =
  | 'busy'
  | 'no_destination'
  | 'destination_unavailable'
  | 'insufficient_space'
  | 'copy_verification_failed'
  | 'timeout'
  | 'index_unreadable'
  | 'internal';

export class BackupError extends Error {
  constructor(
    readonly code: BackupErrorCode,
    message: string = code,
  ) {
    super(message);
    this.name = 'BackupError';
  }
}

/** Entrada del índice de objetos de un volcado: id de versión, destino, tamaño y SHA-256. */
export interface ObjectEntry {
  id: string;
  t: string;
  s: number;
  h: string | null;
}

export interface Manifest {
  format: typeof BACKUP_FORMAT;
  formatVersion: number;
  name: string;
  createdAt: string;
  appVersion: string;
  migrations: MigrationLevel;
  tables: TableEntry[];
  excludedTables: string[];
  sequences: SequenceEntry[];
  objects: { file: string; count: number; bytes: number; sha256: string; missing: string[] };
  storageTargets: { id: string; name: string; rootPath: string }[];
  secretsNotIncluded: string[];
}

export interface RunSummary {
  runId: string;
  destinationId: string;
  status: 'success' | 'warning' | 'failed';
  dumpName: string | null;
  objectsTotal: number;
  objectsCopied: number;
  bytesCopied: number;
  objectsRemoved: number;
  dumpsRemoved: number;
  missingObjects: number;
  error: string | null;
}

export interface BackupServiceOptions {
  db: Database;
  /** Cliente postgres.js (COPY y bloqueos de sesión). El pool necesita ≥ 3 conexiones. */
  sql: postgres.Sql;
  settings: SettingsStore;
  storage: StorageService;
  /** FD_SERVER_SECRET: de él se deriva la clave HMAC del manifiesto. */
  serverSecret: string;
  /** Solo pruebas: topes de tiempo en ms en lugar de los de la configuración. */
  timeoutsMs?: { object?: number; run?: number };
  now?: () => number;
  log?: StorageLogger;
}

type Trigger = 'schedule' | 'manual' | 'cli';
type DestinationRow = typeof backupDestinations.$inferSelect;

const silentLog: StorageLogger = { warn() {}, error() {}, info() {} };

/** Reparto de ancho de banda compartido por las copias de un respaldo (cubeta con 1 s de ráfaga). */
export class Throttle {
  private next = Number.NEGATIVE_INFINITY;
  constructor(
    private readonly bytesPerSecond: number,
    private readonly clock: () => number = Date.now,
  ) {}

  /** Espera lo necesario para no pasar de `bytesPerSecond` (0 = sin tope); `signal` la corta. */
  async take(bytes: number, signal?: AbortSignal): Promise<void> {
    if (this.bytesPerSecond <= 0) return;
    const now = this.clock();
    this.next = Math.max(this.next, now - 1000) + (bytes / this.bytesPerSecond) * 1000;
    const wait = this.next - now;
    if (wait <= 0) return;
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', aborted);
      };
      const aborted = () => {
        done();
        reject(signal!.reason);
      };
      const timer = setTimeout(() => {
        done();
        resolve();
      }, wait);
      if (signal?.aborted) aborted();
      else signal?.addEventListener('abort', aborted, { once: true });
    });
  }
}

async function* throttled(
  stream: Readable,
  throttle: Throttle,
  signal?: AbortSignal,
): AsyncGenerator<Uint8Array> {
  for await (const chunk of stream) {
    if (signal?.aborted) throw signal.reason;
    await throttle.take((chunk as Buffer).length, signal);
    yield chunk as Buffer;
  }
}

/** Objetos que hay que copiar: los de la instantánea que no constan ya en el respaldo. */
export function selectMissing<T extends { id: string; s: number }>(
  snapshot: T[],
  known: ReadonlyMap<string, { s: number }>,
): T[] {
  return snapshot.filter((o) => known.get(o.id)?.s !== o.s);
}

/** Ids que conserva el respaldo: todos los referenciados por algún volcado retenido. */
export function retainedIds(indexes: Iterable<Iterable<string>>): Set<string> {
  const out = new Set<string>();
  for (const index of indexes) for (const id of index) out.add(id);
  return out;
}

/**
 * Ejecuta `fn` sobre `items` con `concurrency` trabajadores. Al primer fallo (o si `signal` se
 * aborta) ningún trabajador empieza otro elemento, se espera a que terminen los que están en curso
 * (`allSettled`) y se relanza el primer error: nada sigue copiando tras soltar los bloqueos.
 */
export async function runPool<T>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let i = 0;
  let firstError: unknown = null;
  let failed = false;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (!failed && !signal?.aborted && i < items.length) {
      const item = items[i++]!;
      try {
        await fn(item);
      } catch (error) {
        if (!failed) firstError = error;
        failed = true;
      }
    }
  });
  await Promise.allSettled(workers);
  if (failed) throw firstError;
  if (signal?.aborted) throw signal.reason ?? new BackupError('timeout');
}

/** Índice de objetos de un volcado completo (id → entrada). */
export async function readObjectIndex(dumpDir: string): Promise<Map<string, ObjectEntry>> {
  const out = new Map<string, ObjectEntry>();
  for await (const line of readGzLines(join(dumpDir, OBJECT_INDEX_FILE))) {
    const e = JSON.parse(line) as ObjectEntry;
    if (
      !OBJECT_ID_RE.test(String(e.id)) ||
      !OBJECT_ID_RE.test(String(e.t)) ||
      !Number.isSafeInteger(e.s) ||
      e.s < 0 ||
      (e.h !== null && !/^[0-9a-f]{64}$/.test(String(e.h)))
    ) {
      throw new Error('invalid object index entry');
    }
    out.set(e.id, e);
  }
  return out;
}

/** Manifiesto autenticado y validado de `<raíz>/db/<nombre>` (ver integrity.ts). */
export async function readManifest(
  rootReal: string,
  name: string,
  mac: MacMode,
): Promise<Manifest> {
  return loadManifest(join(rootReal, DB_DIR, name), name, mac);
}

export interface VerifyReport {
  dump: string;
  ok: boolean;
  problems: string[];
  objects: number;
  hashed: number;
}

/**
 * Comprueba un volcado: SHA-256 y tamaño de cada archivo del manifiesto y que cada objeto del
 * índice exista en el respaldo con su tamaño; con `deep`, también el SHA-256 de cada objeto.
 */
export async function verifyDump(
  rootReal: string,
  name: string,
  opts: { deep?: boolean; mac: MacMode },
): Promise<VerifyReport> {
  const problems: string[] = [];
  const dir = join(rootReal, DB_DIR, name);
  let manifest: Manifest;
  try {
    manifest = await readManifest(rootReal, name, opts.mac);
  } catch (error) {
    const why = error instanceof ManifestError ? error.message : 'manifest unreadable';
    return { dump: name, ok: false, problems: [why], objects: 0, hashed: 0 };
  }
  const files = [
    ...manifest.tables.map((t) => ({ file: t.file, bytes: t.bytes, sha256: t.sha256 })),
    manifest.objects,
  ];
  for (const f of files) {
    try {
      const got = await fileSha256(join(dir, f.file));
      if (got.sha256 !== f.sha256 || got.bytes !== f.bytes) problems.push(`checksum: ${f.file}`);
    } catch {
      problems.push(`missing file: ${f.file}`);
    }
  }
  let objects = 0;
  let hashed = 0;
  if (!problems.some((p) => p.includes(OBJECT_INDEX_FILE))) {
    const backend = new LocalBackend(rootReal, {
      markerCheck: async () => (await readBackupMarker(rootReal)) !== null,
    });
    await backend.init();
    let index: Map<string, ObjectEntry>;
    try {
      index = await readObjectIndex(dir);
    } catch {
      problems.push(`invalid object index`);
      index = new Map();
    }
    for (const entry of index.values()) {
      objects++;
      const st = await backend.stat(entry.id).catch(() => null);
      if (!st) problems.push(`missing object: ${entry.id}`);
      else if (st.size !== entry.s) problems.push(`size mismatch: ${entry.id}`);
      else if (opts.deep && entry.h) {
        const { stream } = await backend.openRead(entry.id);
        const hash = createHash('sha256');
        for await (const c of stream) hash.update(c as Buffer);
        hashed++;
        if (hash.digest('hex') !== entry.h) problems.push(`hash mismatch: ${entry.id}`);
      }
    }
  }
  return { dump: name, ok: problems.length === 0, problems, objects, hashed };
}

/**
 * Módulo de respaldo (change 08): destinos, configuración, ejecución (manual, programada o por
 * CLI), retención, historial, alertas y verificación. Ver design.md del change.
 */
export class BackupService {
  private readonly db: Database;
  private readonly sql: postgres.Sql;
  private readonly settings: SettingsStore;
  private readonly storage: StorageService;
  private readonly log: StorageLogger;
  private readonly macKey: Buffer;
  private readonly timeoutsMs: { object?: number; run?: number };
  readonly now: () => number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private ticking = false;
  /** Respaldo lanzado por este proceso (para esperar a que termine al cerrar). */
  private current: Promise<unknown> | null = null;

  constructor(opts: BackupServiceOptions) {
    this.db = opts.db;
    this.sql = opts.sql;
    this.settings = opts.settings;
    this.storage = opts.storage;
    this.log = opts.log ?? silentLog;
    this.macKey = manifestKey(opts.serverSecret);
    this.timeoutsMs = opts.timeoutsMs ?? {};
    this.now = opts.now ?? Date.now;
  }

  // --- Configuración y destinos --------------------------------------------------------------

  async getConfig(): Promise<BackupConfig> {
    const parsed = backupConfigSchema.safeParse(await this.settings.get(BACKUP_CONFIG_KEY));
    return parsed.success ? parsed.data : { ...DEFAULT_BACKUP_CONFIG };
  }

  async setConfig(config: BackupConfig): Promise<BackupConfig> {
    const value = backupConfigSchema.parse(config);
    await this.settings.set(BACKUP_CONFIG_KEY, value);
    return value;
  }

  /**
   * Alta de un destino: la raíz se valida como la de un destino de almacenamiento (absoluta,
   * existente, `realpath`, fuera de rutas del sistema y del directorio de la app, sin solaparse con
   * destinos de almacenamiento ni de respaldo, escribible) y no puede tener ya un marcador. Se
   * escribe el marcador `.fers-drive-backup` con el id nuevo.
   */
  async createDestination(input: { name: string; rootPath: string }): Promise<DestinationRow> {
    let written: string | null = null;
    try {
      return await this.db.transaction(async (tx) => {
        await this.storage.lockRoots(tx);
        const rootPath = await this.storage.validateNewRoot(input.rootPath, tx);
        // Un marcador de un destino que ya no existe (se quitó del registro) permite reutilizar el
        // directorio y sus respaldos; uno de un destino vivo, no.
        const existing = await readBackupMarker(rootPath);
        let reuse = false;
        if (existing !== null) {
          const alive = OBJECT_ID_RE.test(existing)
            ? await tx
                .select({ id: backupDestinations.id })
                .from(backupDestinations)
                .where(eq(backupDestinations.id, existing))
            : [{ id: existing }];
          if (alive.length > 0) {
            throw new StorageError(
              'invalid_root',
              'directory already belongs to a backup destination',
            );
          }
          reuse = true;
        }
        const storageProbe = new LocalBackend(rootPath);
        if ((await storageProbe.probeMarker()) !== null) {
          throw new StorageError('invalid_root', 'directory is a storage target');
        }
        const [row] = await tx
          .insert(backupDestinations)
          .values({ name: input.name, rootPath })
          .returning();
        if (reuse) await replaceBackupMarker(rootPath, row!.id);
        else {
          await writeBackupMarker(rootPath, row!.id);
          written = rootPath;
        }
        return row!;
      });
    } catch (error) {
      if (written) {
        const { unlink } = await import('node:fs/promises');
        await unlink(join(written, '.fers-drive-backup')).catch(() => undefined);
      }
      throw error;
    }
  }

  async updateDestination(
    id: string,
    patch: { name?: string; enabled?: boolean },
  ): Promise<DestinationRow | null> {
    const [row] = await this.db
      .update(backupDestinations)
      .set({ ...patch, updatedAt: new Date(this.now()) })
      .where(eq(backupDestinations.id, id))
      .returning();
    return row ?? null;
  }

  /**
   * Quita el destino del registro y, si el disco está accesible y el marcador es suyo, también el
   * marcador (los respaldos ya hechos se quedan). Si no se puede, el directorio sigue siendo
   * reutilizable: el alta acepta marcadores de destinos que ya no existen.
   */
  async deleteDestination(id: string): Promise<boolean> {
    const rows = await this.db
      .delete(backupDestinations)
      .where(eq(backupDestinations.id, id))
      .returning({ id: backupDestinations.id, rootPath: backupDestinations.rootPath });
    const row = rows[0];
    if (!row) return false;
    const rootReal = await resolveRoot(row.rootPath);
    if (rootReal && (await readBackupMarker(rootReal).catch(() => null)) === id) {
      const { unlink } = await import('node:fs/promises');
      await unlink(join(rootReal, BACKUP_MARKER)).catch(() => undefined);
    }
    return true;
  }

  // --- Estado para el panel (solo BD: nunca toca el disco de respaldo) -----------------------

  async isRunning(): Promise<boolean> {
    const rows = await this.sql<{ held: boolean }[]>`
      select exists(
        select 1 from pg_locks where locktype = 'advisory' and classid = 0
          and objid = ${BACKUP_RUN_LOCK} and objsubid = 1 and granted
          and database = (select oid from pg_database where datname = current_database())
      ) as held`;
    return rows[0]?.held ?? false;
  }

  private async lastStart(trigger?: Trigger): Promise<number | null> {
    const [row] = await this.db
      .select({ at: max(backupRuns.startedAt) })
      .from(backupRuns)
      .where(trigger ? eq(backupRuns.trigger, trigger) : undefined);
    return row?.at ? new Date(row.at).getTime() : null;
  }

  async status(): Promise<AdminBackups> {
    const config = await this.getConfig();
    const now = this.now();
    const dests = await this.db
      .select()
      .from(backupDestinations)
      .orderBy(backupDestinations.createdAt);
    const okStatuses = ['success', 'warning'] as const;
    const lastOk = await this.db
      .select({ id: backupRuns.destinationId, at: max(backupRuns.finishedAt) })
      .from(backupRuns)
      .where(inArray(backupRuns.status, [...okStatuses]))
      .groupBy(backupRuns.destinationId);
    const lastOkBy = new Map(lastOk.map((r) => [r.id, r.at ? new Date(r.at).getTime() : null]));
    const runs = await this.db
      .select()
      .from(backupRuns)
      .orderBy(desc(backupRuns.startedAt))
      .limit(30);
    const running = await this.isRunning();
    const enabled = dests.filter((d) => d.enabled);
    const okTimes = enabled
      .map((d) => lastOkBy.get(d.id) ?? null)
      .filter((t): t is number => t !== null);
    const lastSuccess = okTimes.length > 0 ? Math.max(...okTimes) : null;
    const alerts: BackupAlert[] = [];
    if (enabled.length === 0) alerts.push('no_destination');
    else {
      if (lastSuccess === null) alerts.push('never');
      const lastFinished = runs.find((r) => r.status !== 'running');
      if (lastFinished?.status === 'failed') alerts.push('last_failed');
      const stale = staleAfterMs(config.schedule);
      if (stale !== null && lastSuccess !== null && now - lastSuccess > stale) alerts.push('stale');
    }
    const lastStart =
      config.schedule.mode === 'daily' ? await this.lastStart('schedule') : await this.lastStart();
    const next =
      enabled.length > 0 ? nextRunAt(config.schedule, config.timezone, now, { lastStart }) : null;
    const iso = (d: Date | null) => (d ? d.toISOString() : null);
    return {
      config,
      destinations: dests.map((d) => ({
        id: d.id,
        name: d.name,
        rootPath: d.rootPath,
        enabled: d.enabled,
        lastFreeBytes: d.lastFreeBytes,
        lastTotalBytes: d.lastTotalBytes,
        lastSuccessAt: lastOkBy.get(d.id) ? new Date(lastOkBy.get(d.id)!).toISOString() : null,
      })),
      runs: runs.map((r) => ({
        id: r.id,
        destinationId: r.destinationId,
        trigger: r.trigger,
        // Una fila `running` sin respaldo vivo es de un proceso que murió a medias.
        status: r.status === 'running' && !running ? 'failed' : r.status,
        startedAt: r.startedAt.toISOString(),
        finishedAt: iso(r.finishedAt),
        dumpName: r.dumpName,
        dbBytes: r.dbBytes,
        objectsTotal: r.objectsTotal,
        objectsCopied: r.objectsCopied,
        bytesCopied: r.bytesCopied,
        objectsRemoved: r.objectsRemoved,
        dumpsRemoved: r.dumpsRemoved,
        missingObjects: r.missingObjects,
        error: r.status === 'running' && !running ? 'interrupted' : r.error,
      })),
      running,
      lastSuccessAt: lastSuccess !== null ? new Date(lastSuccess).toISOString() : null,
      nextRunAt: next !== null ? new Date(next).toISOString() : null,
      alerts,
    };
  }

  // --- Programación --------------------------------------------------------------------------

  /** Comprueba cada `intervalMs` si toca respaldar (solo consulta la BD). */
  startScheduler(intervalMs = 60_000): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.current?.catch(() => undefined);
  }

  /** Lanza el respaldo programado si toca. Devuelve true si se ejecutó. */
  async tick(now = this.now()): Promise<boolean> {
    if (this.ticking) return false;
    this.ticking = true;
    try {
      const config = await this.getConfig();
      if (config.schedule.mode === 'manual') return false;
      const [enabled] = await this.db
        .select({ n: dsql<number>`count(*)::int` })
        .from(backupDestinations)
        .where(eq(backupDestinations.enabled, true));
      if (!enabled?.n) return false;
      const lastStart =
        config.schedule.mode === 'daily'
          ? await this.lastStart('schedule')
          : await this.lastStart();
      if (!isDue(config.schedule, config.timezone, now, { lastStart })) return false;
      const handle = await this.begin('schedule');
      await handle.done;
      return true;
    } catch (error) {
      if (error instanceof BackupError && error.code === 'busy') return false;
      this.log.error({ err: safeError(error) }, 'scheduled backup failed');
      return false;
    } finally {
      this.ticking = false;
    }
  }

  // --- Ejecución -----------------------------------------------------------------------------

  /**
   * Toma el bloqueo de respaldo (si otro respaldo lo tiene, `BackupError('busy')`) y lanza el
   * respaldo a todos los destinos activos, uno tras otro. Devuelve en cuanto el bloqueo está
   * tomado; `done` termina con el resumen por destino.
   */
  async begin(trigger: Trigger): Promise<{ done: Promise<RunSummary[]> }> {
    const dests = await this.db
      .select()
      .from(backupDestinations)
      .where(eq(backupDestinations.enabled, true))
      .orderBy(backupDestinations.createdAt);
    if (dests.length === 0) throw new BackupError('no_destination');
    const conn = await this.sql.reserve();
    let locked = false;
    try {
      const [row] = await conn<
        { ok: boolean }[]
      >`select pg_try_advisory_lock(${BACKUP_RUN_LOCK}) as ok`;
      locked = row?.ok ?? false;
    } finally {
      if (!locked) conn.release();
    }
    if (!locked) throw new BackupError('busy');
    const done = (async () => {
      try {
        // Con el bloqueo tomado, cualquier fila `running` es de un proceso que murió a medias.
        await this.db
          .update(backupRuns)
          .set({ status: 'failed', error: 'interrupted', finishedAt: new Date(this.now()) })
          .where(eq(backupRuns.status, 'running'));
        const out: RunSummary[] = [];
        for (const dest of dests) out.push(await this.runOne(dest, trigger, conn));
        return out;
      } finally {
        await conn`select pg_advisory_unlock(${BACKUP_RUN_LOCK})`.catch(() => undefined);
        conn.release();
      }
    })();
    this.current = done;
    void done.finally(() => {
      if (this.current === done) this.current = null;
    });
    return { done };
  }

  /** Respaldo completo y bloqueante (CLI y pruebas). */
  async runNow(trigger: Trigger = 'cli'): Promise<RunSummary[]> {
    return (await this.begin(trigger)).done;
  }

  private async runOne(
    dest: DestinationRow,
    trigger: Trigger,
    conn: postgres.ReservedSql,
  ): Promise<RunSummary> {
    const started = this.now();
    const [run] = await this.db
      .insert(backupRuns)
      .values({ destinationId: dest.id, trigger, status: 'running', startedAt: new Date(started) })
      .returning({ id: backupRuns.id });
    const summary: RunSummary = {
      runId: run!.id,
      destinationId: dest.id,
      status: 'failed',
      dumpName: null,
      objectsTotal: 0,
      objectsCopied: 0,
      bytesCopied: 0,
      objectsRemoved: 0,
      dumpsRemoved: 0,
      missingObjects: 0,
      error: null,
    };
    let dbBytes = 0;
    try {
      const result = await this.backupTo(dest, conn, started, summary);
      dbBytes = result.dbBytes;
      summary.status = summary.missingObjects > 0 || summary.error ? 'warning' : 'success';
      await this.db
        .update(backupDestinations)
        .set({ lastFreeBytes: result.free, lastTotalBytes: result.total })
        .where(eq(backupDestinations.id, dest.id));
    } catch (error) {
      summary.status = 'failed';
      summary.error = error instanceof BackupError ? error.code : 'internal';
      this.log.error({ destinationId: dest.id, err: safeError(error) }, 'backup failed');
    }
    await this.db
      .update(backupRuns)
      .set({
        status: summary.status,
        finishedAt: new Date(this.now()),
        dumpName: summary.dumpName,
        dbBytes,
        objectsTotal: summary.objectsTotal,
        objectsCopied: summary.objectsCopied,
        bytesCopied: summary.bytesCopied,
        objectsRemoved: summary.objectsRemoved,
        dumpsRemoved: summary.dumpsRemoved,
        missingObjects: summary.missingObjects,
        error: summary.error,
      })
      .where(eq(backupRuns.id, run!.id));
    return summary;
  }

  private async backupTo(
    dest: DestinationRow,
    conn: postgres.ReservedSql,
    started: number,
    summary: RunSummary,
  ): Promise<{ dbBytes: number; free: number; total: number }> {
    const config = await this.getConfig();
    // Tope de tiempo del respaldo completo: aborta copias y consultas; los bloqueos se sueltan en
    // los `finally` (compuerta aquí, bloqueo de respaldo en `begin`).
    const runAbort = new AbortController();
    const runTimer = setTimeout(
      () => runAbort.abort(new BackupError('timeout', 'backup run timed out')),
      this.timeoutsMs.run ?? config.runTimeoutMinutes * 60_000,
    );
    runTimer.unref();
    const checkRun = () => {
      if (runAbort.signal.aborted) throw runAbort.signal.reason;
    };
    try {
      return await this.backupSteps(
        dest,
        conn,
        started,
        summary,
        config,
        runAbort.signal,
        checkRun,
      );
    } finally {
      clearTimeout(runTimer);
    }
  }

  private async backupSteps(
    dest: DestinationRow,
    conn: postgres.ReservedSql,
    started: number,
    summary: RunSummary,
    config: BackupConfig,
    runSignal: AbortSignal,
    checkRun: () => void,
  ): Promise<{ dbBytes: number; free: number; total: number }> {
    const deadline = started + (this.timeoutsMs.run ?? config.runTimeoutMinutes * 60_000);
    // 1. Destino montado y nuestro: sin marcador (p. ej. disco sin montar) no se escribe nada.
    const rootReal = await resolveRoot(dest.rootPath);
    if (!rootReal || (await readBackupMarker(rootReal)) !== dest.id) {
      throw new BackupError('destination_unavailable');
    }
    // D-039: si el disco de respaldo desaparece a mitad, no se recrean directorios en su punto de
    // montaje vacío (comprueba el marcador antes de crear cada directorio que falte).
    const backend = new LocalBackend(rootReal, {
      markerCheck: async () => (await readBackupMarker(rootReal)) === dest.id,
    });
    await backend.init();
    await mkdir(join(rootReal, DB_DIR), { recursive: false, mode: 0o700 }).catch((e: unknown) => {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    });
    const dbDir = (await confinedDir(rootReal, DB_DIR))!;
    // Restos de un respaldo interrumpido.
    for (const partial of await listPartials(rootReal)) {
      await rm(join(dbDir, partial), { recursive: true, force: true });
    }
    await backend.sweepTemps(0);

    // Índice del volcado más reciente: lo que ya está copiado (id y tamaño) y su SHA-256. Si es
    // ilegible no se usa (se comprueba todo en disco) y el respaldo sigue, con aviso.
    const previous = (await listDumps(rootReal)).at(-1);
    let known = new Map<string, ObjectEntry>();
    if (previous) {
      try {
        known = await readObjectIndex(join(dbDir, previous.name));
      } catch (error) {
        this.indexWarning(summary, previous.name, error);
      }
    }

    let name = dumpName(started);
    for (let i = 1; (await listDumps(rootReal)).some((d) => d.name === name); i++) {
      name = dumpName(started, i);
    }
    const partialDir = join(dbDir, `${name}${PARTIAL_SUFFIX}`);

    // 2. Cola de borrado en pausa hasta copiar los blobs de la instantánea.
    await conn`select pg_advisory_lock(${BACKUP_GATE_LOCK})`;
    let snapshot: ObjectEntry[];
    let dumped: Awaited<ReturnType<typeof dumpTables>>;
    let targets: Manifest['storageTargets'];
    let pendingCopies: ObjectEntry[];
    const missing = new Set<string>();
    try {
      checkRun();
      // 3. Una instantánea: lista de blobs completos + volcado de todas las tablas.
      ({ snapshot, dumped, targets, pendingCopies } = await this.sql.begin(
        'isolation level repeatable read read only',
        async (tx) => {
          // Ninguna consulta del volcado pasa del tope del respaldo.
          const remaining = Math.max(1000, deadline - this.now());
          await tx.unsafe(`set local statement_timeout = ${Math.floor(remaining)}`);
          const versions = await tx<{ id: string; t: string; s: string }[]>`
            select id::text, storage_target_id::text as t, cipher_size::text as s
            from file_versions where status = 'complete'
            union all
            -- Miniaturas y vistas previas cifradas (change 13): objetos propios, mismos destinos.
            select id::text, storage_target_id::text as t, cipher_size::text as s
            from derivatives
            order by 1`;
          const snap: ObjectEntry[] = versions.map((v) => ({
            id: v.id,
            t: v.t,
            s: Number(v.s),
            h: known.get(v.id)?.h ?? null,
          }));
          // Lo que no consta en el índice anterior se comprueba en disco (puede estar de un
          // respaldo que no llegó a publicar su volcado).
          const toCopy: ObjectEntry[] = [];
          for (const o of selectMissing(snap, known)) {
            const st = await backend.stat(o.id).catch(() => null);
            if (st?.size !== o.s) toCopy.push(o);
          }
          const [{ size } = { size: '0' }] = await tx<{ size: string }[]>`
            select pg_database_size(current_database())::text as size`;
          const need = toCopy.reduce((a, o) => a + o.s, 0) + Number(size);
          const space = await backend.space();
          if (space.free - need < config.minFreeBytes) {
            throw new BackupError('insufficient_space');
          }
          checkRun();
          await mkdir(partialDir, { mode: 0o700 });
          const d = await dumpTables(tx, partialDir);
          const tg = await tx<{ id: string; name: string; rootPath: string }[]>`
            select id::text, name, root_path as "rootPath" from storage_targets order by created_at`;
          return { snapshot: snap, dumped: d, targets: [...tg], pendingCopies: toCopy };
        },
      ));
      summary.objectsTotal = snapshot.length;

      // 4. Copia incremental de los blobs que faltan (al primer fallo no se empieza ninguno más).
      const throttle = new Throttle(config.maxBytesPerSecond, this.now);
      const byId = new Map(snapshot.map((o) => [o.id, o]));
      await runPool(
        pendingCopies,
        config.concurrency,
        (o) => this.copyObject(o, backend, throttle, config, runSignal, byId, missing, summary),
        runSignal,
      );
      checkRun();
    } catch (error) {
      await rm(partialDir, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    } finally {
      await conn`select pg_advisory_unlock(${BACKUP_GATE_LOCK})`.catch(() => undefined);
    }
    const missingList = [...missing].sort();
    summary.missingObjects = missingList.length;

    // 5. Índice de objetos, manifiesto y su HMAC; el volcado se publica con un rename atómico.
    const indexed = snapshot.filter((o) => !missing.has(o.id));
    const index = await writeGzLines(
      join(partialDir, OBJECT_INDEX_FILE),
      indexed.map((o) => JSON.stringify(o)),
    );
    const manifest: Manifest = {
      format: BACKUP_FORMAT,
      formatVersion: BACKUP_FORMAT_VERSION,
      name,
      createdAt: new Date(started).toISOString(),
      appVersion: APP_VERSION,
      migrations: dumped.migrations,
      tables: dumped.tables,
      excludedTables: EXCLUDED_TABLES,
      sequences: dumped.sequences,
      objects: {
        file: OBJECT_INDEX_FILE,
        count: indexed.length,
        bytes: index.bytes,
        sha256: index.sha256,
        missing: missingList,
      },
      storageTargets: targets,
      secretsNotIncluded: SECRETS_NOT_INCLUDED,
    };
    const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`);
    await writeSmallFile(join(partialDir, MANIFEST_FILE), manifestBytes);
    await writeSmallFile(
      join(partialDir, MANIFEST_MAC_FILE),
      `${macManifest(this.macKey, manifestBytes)}\n`,
    );
    await syncDir(partialDir);
    await rename(partialDir, join(dbDir, name));
    await syncDir(dbDir);
    summary.dumpName = name;
    const dbBytes = dumped.tables.reduce((a, t) => a + t.bytes, 0);

    // 6. Retención: volcados caducados y blobs que ya no referencia ningún volcado retenido. Si el
    // índice de un volcado retenido es ilegible, no se sabe qué blobs necesita: se conservan
    // todos en esta vuelta y se avisa.
    const dumps = await listDumps(rootReal);
    for (const d of selectExpiredDumps(dumps, this.now(), config.dbRetentionDays)) {
      if (d.name === name) continue;
      await rm(join(dbDir, d.name), { recursive: true, force: true });
      summary.dumpsRemoved++;
    }
    const indexes: Iterable<string>[] = [];
    let collectable = true;
    for (const d of await listDumps(rootReal)) {
      try {
        indexes.push((await readObjectIndex(join(dbDir, d.name))).keys());
      } catch (error) {
        collectable = false;
        this.indexWarning(summary, d.name, error);
      }
    }
    if (collectable) {
      const keep = retainedIds(indexes);
      for await (const id of walkObjects(rootReal)) {
        if (!keep.has(id) && (await backend.remove(id))) summary.objectsRemoved++;
      }
    }

    const space = await backend.space();
    return { dbBytes, free: space.free, total: space.total };
  }

  private indexWarning(summary: RunSummary, dump: string, error: unknown): void {
    summary.error = 'index_unreadable';
    this.log.warn(
      { destinationId: summary.destinationId, dump, err: safeError(error) },
      'backup: object index unreadable',
    );
  }

  /**
   * Copia un blob con tope de tiempo propio (y el del respaldo). Un origen ausente o cuyo tamaño
   * no coincide con `cipher_size` (truncado o cambiado) se anota como ausente y no tumba el
   * respaldo; un fallo al escribir o al releer la copia en destino, sí.
   */
  private async copyObject(
    o: ObjectEntry,
    backend: LocalBackend,
    throttle: Throttle,
    config: BackupConfig,
    runSignal: AbortSignal,
    byId: Map<string, ObjectEntry>,
    missing: Set<string>,
    summary: RunSummary,
  ): Promise<void> {
    const objectTimer = new AbortController();
    const timer = setTimeout(
      () => objectTimer.abort(new BackupError('timeout', 'object copy timed out')),
      this.timeoutsMs.object ?? config.objectTimeoutSeconds * 1000,
    );
    timer.unref();
    const signal = AbortSignal.any([runSignal, objectTimer.signal]);
    const sourceMissing = (why: string) => {
      this.log.warn({ objectId: o.id, why }, 'backup: source object unavailable');
      missing.add(o.id);
    };
    let src: Readable | null = null;
    const onAbort = () => src?.destroy(signal.reason as Error);
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      let opened: { stream: Readable; size: number };
      try {
        // Una sola copia por blob (change 18): la principal o, si falta, una réplica sana.
        const located = await this.storage.locate({
          kind: 'version', // solo para la reparación, que busca en versiones y derivados
          id: o.id,
          targetId: o.t,
          size: o.s,
        });
        opened = await located.backend.openRead(o.id);
      } catch (error) {
        return sourceMissing((error as Error).message);
      }
      src = opened.stream;
      if (opened.size !== o.s) {
        src.destroy();
        return sourceMissing('size mismatch at source');
      }
      if (signal.aborted) throw signal.reason;
      await backend.remove(o.id); // tamaño distinto (copia corrupta): se reemplaza
      const temp = await backend.createTemp();
      try {
        let written: { sha256: string; bytes: number };
        try {
          written = await backend.writeAt(temp, 0, throttled(src, throttle, signal), {
            limit: o.s,
          });
        } catch (error) {
          // El origen creció mientras se leía: es un problema del origen, no de la copia.
          if (error instanceof StorageError && error.code === 'too_large') {
            await backend.removeTemp(temp).catch(() => undefined);
            return sourceMissing('source grew while copying');
          }
          throw error;
        }
        if (written.bytes !== o.s) {
          await backend.removeTemp(temp).catch(() => undefined);
          return sourceMissing('source shorter than expected');
        }
        await backend.commit(temp, o.id, o.s);
        byId.get(o.id)!.h = written.sha256;
        if (config.verifyCopies) {
          const { stream } = await backend.openRead(o.id);
          const hash = createHash('sha256');
          for await (const c of throttled(stream, throttle, signal)) hash.update(c);
          if (hash.digest('hex') !== written.sha256) {
            await backend.remove(o.id);
            throw new BackupError('copy_verification_failed');
          }
        }
        summary.objectsCopied++;
        summary.bytesCopied += o.s;
      } catch (error) {
        await backend.removeTemp(temp).catch(() => undefined);
        throw signal.aborted ? signal.reason : error;
      }
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      src?.destroy();
    }
  }

  // --- Verificación --------------------------------------------------------------------------

  /** Verifica el último volcado (o el indicado con `at`) de una raíz de respaldo. */
  async verifyRoot(
    root: string,
    opts: { at?: string; all?: boolean; deep?: boolean } = {},
  ): Promise<VerifyReport[]> {
    return verifyRoot(root, { ...opts, mac: { key: this.macKey } });
  }

  /** Destinos activos (para la CLI). */
  async enabledDestinations(): Promise<DestinationRow[]> {
    return this.db
      .select()
      .from(backupDestinations)
      .where(and(eq(backupDestinations.enabled, true)));
  }
}

export async function verifyRoot(
  root: string,
  opts: { at?: string; all?: boolean; deep?: boolean; mac: MacMode },
): Promise<VerifyReport[]> {
  const rootReal = await resolveRoot(root);
  if (!rootReal || (await readBackupMarker(rootReal)) === null) {
    throw new BackupError('destination_unavailable');
  }
  const dumps = await listDumps(rootReal);
  const chosen = opts.all ? dumps : [pickDump(dumps, opts.at)].filter((d) => d !== null);
  if (chosen.length === 0) return [];
  const out: VerifyReport[] = [];
  for (const d of chosen)
    out.push(await verifyDump(rootReal, d.name, { deep: opts.deep, mac: opts.mac }));
  return out;
}
