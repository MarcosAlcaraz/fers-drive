import { createHash } from 'node:crypto';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import type {
  PoolPlanError,
  PoolPlanRequest,
  PoolPlanResponse,
  PoolPlanWarning,
  StorageJob,
  StorageJobKind,
  StorageJobStats,
  StoragePool,
  VerifySummary,
} from '@fers-drive/shared';
import type { Database } from '../db/client.js';
import {
  blobDeletions,
  blobReplicas,
  derivatives,
  fileVersions,
  storageJobs,
  storageTargets,
} from '../db/schema.js';
import { TokenBucket, sleep } from '../limits/bucket.js';
import { safeError } from '../log-safe.js';
import { StorageError } from './errors.js';
import { HEADER_PROBE_BYTES, headerMatches } from './paths.js';
import {
  type PlacementCandidate,
  distinctDevices,
  fits,
  pickReplicaTargets,
  rankForWrite,
  shouldRebalance,
  usableBytes,
} from './pool.js';
import type { BadCopy, BlobKind, StorageService, TargetRow, Tx } from './service.js';

/**
 * Trabajos de almacenamiento (change 18, D-035): aplicar la configuración del pool (vaciar
 * destinos, crear o quitar réplicas), reequilibrar, verificar y reparar copias.
 *
 * Garantías por blob (todo bajo `withBlobLock`, en exclusión con la cola de borrado):
 * 1. se anota la copia en curso (`inflight`) en la fila del trabajo;
 * 2. se copia a un temporal del destino leyendo por rangos con plazo, con ritmo, comprobando la
 *    cabecera y el SHA-256 guardado (si lo hay) del origen;
 * 3. se publica (enlace sin sobrescribir) y se relee entera comparando el SHA-256;
 * 4. solo entonces se cambia la BD en una transacción con comprobación del estado anterior
 *    (CAS): la copia principal pasa al destino nuevo, o se añade la réplica; la copia antigua se
 *    encola en `blob_deletions` (que respeta los respaldos en curso y no borra nada vivo);
 * 5. se avanza el cursor.
 * Si el proceso cae en cualquier punto, al reanudar se limpia la copia anotada si no quedó en uso
 * y se repite el blob desde el cursor: nunca se borra la única copia ni se pierde un cambio.
 * Nunca hacen falta claves: solo se mueven bytes cifrados.
 */

export const MIGRATION_CHUNK_BYTES = 4 * 1024 * 1024;
/** `fsync` del temporal cada tanto, para que la publicación final no espere a todo el archivo. */
const SYNC_EVERY_BYTES = 64 * 1024 * 1024;
const BATCH = 100;
const DEFAULT_REBALANCE_MIN_GAP = 1_000_000_000;

export class StorageJobError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'StorageJobError';
  }
}

/** Un fallo de inyección de pruebas que simula la caída del proceso (no se guarda nada). */
export class SimulatedCrash extends Error {
  constructor(step: string) {
    super(`simulated crash at ${step}`);
    this.name = 'SimulatedCrash';
  }
}

export type JobStep = 'inflight' | 'copied' | 'committed' | 'verified' | 'switched' | 'cursor';

export interface JobLogger {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface StorageJobsDeps {
  db: Database;
  storage: StorageService;
  /** Ritmo propio en B/s (`FD_STORAGE_MIGRATION_MBPS`); 0 o null = sin tope propio. */
  bytesPerSec?: number | null;
  /** Turno en el tope global de subida (change 14), como la importación. */
  paceBackground?: (key: string, bytes: number, signal?: AbortSignal) => Promise<void>;
  log?: JobLogger;
  now?: () => number;
  chunkBytes?: number;
  /** Diferencia mínima de espacio útil para reequilibrar (por defecto 1 GB). */
  rebalanceMinGapBytes?: number;
  /** Intervalo del mantenimiento (reintentos, réplicas pendientes, reparaciones). */
  maintenanceMs?: number;
  /** Inyección de fallos en cada paso (pruebas). */
  faults?: (step: JobStep, blob: { id: string; kind: BlobKind }) => void | Promise<void>;
  /** Cuánto espera `cancel` a que termine el paso en curso antes de darlo por cancelado (5 s). */
  cancelWaitMs?: number;
}

type JobRow = typeof storageJobs.$inferSelect;

interface ApplyParams {
  drain: string[];
  auto?: boolean;
}
interface VerifyParams {
  targetId?: string;
}
interface RebalanceParams {
  mode: 'spread' | 'fill';
}

interface Blob {
  kind: BlobKind;
  id: string;
  size: number;
  blobId: string;
  primary: string;
  replicas: string[];
  /** Copias ya leídas enteras y comprobadas en este paso (no se vuelven a leer, LC). */
  verified?: Set<string>;
}

interface RunContext {
  row: JobRow;
  stats: StorageJobStats;
  signal: AbortSignal;
  /** Verificación por destino (solo `verify`). */
  verify: Map<string, VerifySummary>;
  /** Espacio útil en memoria durante un reequilibrio (se ajusta con cada movimiento). */
  room?: Map<string, PlacementCandidate>;
  /** Pool vigente al empezar (no cambia mientras corre el trabajo). */
  pool?: StoragePool;
  /** Estado de los destinos en caché (se relee cada lote) y ajustado tras cada copia. */
  cands?: { all: PlacementCandidate[]; at: number };
  /** Filas de los destinos (de la BD, no de su disponibilidad), releídas cada lote. */
  rows?: { byId: Map<string, TargetRow>; at: number };
}

const emptyStats = (): StorageJobStats => ({
  scanned: 0,
  total: 0,
  moved: 0,
  copied: 0,
  removed: 0,
  repaired: 0,
  unrepaired: 0,
  failed: 0,
  bytes: 0,
});

const emptyVerify = (): VerifySummary => ({
  checked: 0,
  missing: 0,
  corrupt: 0,
  repaired: 0,
  unreadable: 0,
});

const silent: JobLogger = { info() {}, warn() {}, error() {} };

/** Disco no disponible o sin turno de E/S (`busy`): no se sabe nada de la copia; se reintenta. */
function isUnavailable(error: unknown): boolean {
  return error instanceof StorageError && (error.code === 'unavailable' || error.code === 'busy');
}

/** Código estable para registros y la fila del trabajo (sin rutas ni mensajes de `fs`). */
function errorCode(error: unknown): string {
  if (error instanceof StorageJobError) return error.code;
  if (error instanceof StorageError) return error.code;
  return 'internal';
}

export class StorageJobs {
  private readonly db: Database;
  private readonly storage: StorageService;
  private readonly log: JobLogger;
  private readonly now: () => number;
  private readonly chunk: number;
  private readonly bytesPerSec: number | null;
  private readonly paceBackground: StorageJobsDeps['paceBackground'];
  private readonly bucket: TokenBucket;
  private readonly minGap: number;
  private readonly maintenanceMs: number;
  faults: StorageJobsDeps['faults'];
  private running: { id: string; controller: AbortController; done: Promise<void> } | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private maintaining: Promise<void> | null = null;
  /** Barrido de huérfanas lanzado por el mantenimiento (se espera al cerrar). */
  private sweeping: Promise<void> | null = null;
  private closed = false;
  private lastAuto = 0;
  /** Blobs con una copia a quitar que aún no se puede (LD): próxima comprobación y espera. */
  private readonly unremovable = new Map<string, { next: number; delay: number; copies: string }>();
  private readonly cancelWaitMs: number;
  /** Reparaciones de copias vistas al leer en curso (se abortan al cerrar o al lanzar un trabajo). */
  private repairAbort: AbortController | null = null;

  constructor(deps: StorageJobsDeps) {
    this.db = deps.db;
    this.storage = deps.storage;
    this.log = deps.log ?? silent;
    this.now = deps.now ?? Date.now;
    this.chunk = deps.chunkBytes ?? MIGRATION_CHUNK_BYTES;
    this.bytesPerSec = deps.bytesPerSec ? deps.bytesPerSec : null;
    this.paceBackground = deps.paceBackground;
    this.bucket = new TokenBucket(this.now);
    this.minGap = deps.rebalanceMinGapBytes ?? DEFAULT_REBALANCE_MIN_GAP;
    this.maintenanceMs = deps.maintenanceMs ?? 60_000;
    this.faults = deps.faults;
    this.cancelWaitMs = deps.cancelWaitMs ?? 5_000;
    // Una copia mala vista al leer se repara en el próximo mantenimiento (o ya, si está libre).
    this.storage.onBadCopy = () => {
      if (!this.running && !this.closed) void this.maintenance();
    };
  }

  // --- Consulta ---------------------------------------------------------------------------------

  toWire(row: JobRow): StorageJob {
    const params = (row.params ?? {}) as { auto?: boolean };
    return {
      id: row.id,
      kind: row.kind,
      status: row.status,
      auto: params.auto === true,
      stats: { ...emptyStats(), ...(row.stats as Partial<StorageJobStats>) },
      errorCode: row.errorCode,
      createdAt: row.createdAt.toISOString(),
      updatedAt: row.updatedAt.toISOString(),
      finishedAt: row.finishedAt ? row.finishedAt.toISOString() : null,
    };
  }

  async get(id: string): Promise<JobRow | null> {
    const [row] = await this.db.select().from(storageJobs).where(eq(storageJobs.id, id));
    return row ?? null;
  }

  /** El trabajo activo o, si no hay, el último. */
  async current(): Promise<JobRow | null> {
    const [active] = await this.db
      .select()
      .from(storageJobs)
      .where(inArray(storageJobs.status, ['running', 'waiting']))
      .limit(1);
    if (active) return active;
    const [last] = await this.db
      .select()
      .from(storageJobs)
      .orderBy(desc(storageJobs.createdAt))
      .limit(1);
    return last ?? null;
  }

  // --- Plan del asistente -----------------------------------------------------------------------

  /**
   * Valida una configuración del pool y estima su efecto, sin cambiar nada: miembros conocidos,
   * disponibles y activos (o que pasarán a activos), destinos a vaciar fuera del pool, espejo con
   * tantos sistemas de archivos como copias y espacio suficiente.
   */
  async plan(req: PoolPlanRequest): Promise<PoolPlanResponse> {
    const errors = new Set<PoolPlanError>();
    const warnings = new Set<PoolPlanWarning>();
    const rows = await this.db.select().from(storageTargets);
    const byId = new Map(rows.map((r) => [r.id, r]));
    const members = [...new Set(req.members)];
    const drain = [...new Set(req.drain)];
    if (members.length === 0) errors.add('no_members');
    for (const id of [...members, ...drain]) if (!byId.has(id)) errors.add('unknown_target');
    for (const id of drain) {
      if (members.includes(id)) errors.add('drain_is_member');
      if (byId.has(id) && !this.storage.isAvailable(id)) warnings.add('drain_unavailable');
    }
    for (const id of members) {
      if (byId.has(id) && !this.storage.isAvailable(id)) errors.add('member_unavailable');
      if (byId.get(id)?.status === 'retired') errors.add('member_not_active');
    }
    const all = await this.storage.placementCandidates();
    const cands = all.filter((c) => members.includes(c.id));
    const devices = distinctDevices(cands);
    const copies = req.mode === 'mirror' ? req.copies : 1;
    if (req.mode === 'mirror' && devices < copies) errors.add('mirror_needs_filesystems');
    // Los sistemas de archivos se distinguen por `st_dev`: dos particiones de un mismo disco
    // físico pasan la comprobación (L7). El asistente lo recuerda siempre en espejo.
    if (req.mode === 'mirror') warnings.add('mirror_check_disks');
    if (devices < cands.length) warnings.add('same_filesystem');
    if (members.length === 1 && req.mode !== 'mirror') warnings.add('single_member');
    if (await this.activeJob(true)) errors.add('job_running');

    const totals = await this.db.execute<{ t: string; n: string; bytes: string }>(sql`
      select storage_target_id::text as t, count(*)::text as n, coalesce(sum(size), 0)::text as bytes
      from (
        select storage_target_id, cipher_size as size from file_versions where status = 'complete'
        union all
        select storage_target_id, cipher_size from derivatives
      ) b group by storage_target_id`);
    let dataBytes = 0;
    let dataBlobs = 0;
    const moves = { blobs: 0, bytes: 0 };
    for (const r of totals) {
      dataBytes += Number(r.bytes);
      dataBlobs += Number(r.n);
      if (drain.includes(r.t)) {
        moves.blobs += Number(r.n);
        moves.bytes += Number(r.bytes);
      }
    }
    const replicaRows = await this.db.execute<{ n: string; bytes: string }>(sql`
      select count(*)::text as n, coalesce(sum(size), 0)::text as bytes from blob_replicas`);
    const replicaBlobs = Number(replicaRows[0]?.n ?? 0);
    const replicaBytes = Number(replicaRows[0]?.bytes ?? 0);
    const wantReplicaBlobs = dataBlobs * (copies - 1);
    const wantReplicaBytes = dataBytes * (copies - 1);
    const copiesVol = {
      blobs: Math.max(0, wantReplicaBlobs - replicaBlobs),
      bytes: Math.max(0, wantReplicaBytes - replicaBytes),
    };
    const removals = {
      blobs: Math.max(0, replicaBlobs - wantReplicaBlobs),
      bytes: Math.max(0, replicaBytes - wantReplicaBytes),
    };
    if (removals.blobs > 0) warnings.add('removes_copies');
    // Espacio: lo que ya está en los miembros no necesita sitio nuevo.
    const usable = usableBytes(cands, copies);
    const needNew = moves.bytes + copiesVol.bytes;
    const room = usableBytes(cands, 1);
    if (needNew > room) errors.add('insufficient_space');
    else if (needNew > room * 0.8) warnings.add('tight_space');
    return {
      ok: errors.size === 0,
      errors: [...errors],
      warnings: [...warnings],
      moves,
      copies: copiesVol,
      removals,
      usableBytes: usable,
      requiredBytes: dataBytes * copies,
    };
  }

  /**
   * Aplica una configuración ya validada: modo, miembros (prioridad por orden), destinos a vaciar
   * (pasan a `retired`, fuera del pool) y lanza el trabajo `apply`.
   */
  async apply(req: PoolPlanRequest, adminId: string | null): Promise<JobRow> {
    const plan = await this.plan(req);
    if (!plan.ok) throw new StorageJobError(plan.errors[0] ?? 'invalid_plan');
    const pool: StoragePool = { mode: req.mode, copies: req.copies };
    const members = [...new Set(req.members)];
    const drain = new Set(req.drain);
    await this.makeRoom(adminId);
    // Todo o nada (L5): destinos, pool y trabajo en una transacción; si otro trabajo se adelantó,
    // el índice único falla y no queda nada aplicado a medias.
    const row = await this.insertJob(
      'apply',
      { drain: [...drain] } satisfies ApplyParams,
      adminId,
      async (tx) => {
        const rows = await tx.select().from(storageTargets);
        for (const r of rows) {
          const idx = members.indexOf(r.id);
          if (idx >= 0) {
            await tx
              .update(storageTargets)
              .set({
                poolMember: true,
                priority: members.length - idx,
                status: r.status === 'retired' ? 'active' : r.status,
                updatedAt: new Date(this.now()),
              })
              .where(eq(storageTargets.id, r.id));
          } else {
            await tx
              .update(storageTargets)
              .set({
                poolMember: false,
                ...(drain.has(r.id) ? { status: 'retired' as const } : {}),
                updatedAt: new Date(this.now()),
              })
              .where(eq(storageTargets.id, r.id));
          }
        }
        await this.storage.setPool(pool, tx);
      },
    );
    await this.storage.refresh();
    this.launch(row.id);
    return row;
  }

  // --- Ciclo de vida ----------------------------------------------------------------------------

  private async activeJob(excludeAuto = false): Promise<JobRow | null> {
    const [row] = await this.db
      .select()
      .from(storageJobs)
      .where(inArray(storageJobs.status, ['running', 'waiting']))
      .limit(1);
    if (!row) return null;
    if (excludeAuto && (row.params as { auto?: boolean }).auto) return null;
    return row;
  }

  /**
   * Lanza un trabajo. Un trabajo automático en curso (réplicas pendientes) se cancela para dejar
   * paso al del admin; cualquier otro activo → `job_running`.
   */
  async start(kind: StorageJobKind, params: object, adminId: string | null): Promise<JobRow> {
    if (kind === 'rebalance') {
      const pool = await this.storage.getPool();
      if (pool.mode === 'mirror') throw new StorageJobError('rebalance_mirror');
      params = { mode: pool.mode } satisfies RebalanceParams;
    }
    await this.makeRoom(adminId);
    const row = await this.insertJob(kind, params, adminId);
    this.launch(row.id);
    return row;
  }

  /** Un trabajo automático cede ante el de un admin; cualquier otro activo → `job_running`. */
  private async makeRoom(adminId: string | null): Promise<void> {
    const active = await this.activeJob();
    if (!active) return;
    if ((active.params as { auto?: boolean }).auto && adminId !== null) {
      await this.cancel(active.id);
    } else {
      throw new StorageJobError('job_running');
    }
  }

  /** Inserta el trabajo (con `before` en la misma transacción); otro activo → `job_running`. */
  private async insertJob(
    kind: StorageJobKind,
    params: object,
    adminId: string | null,
    before?: (tx: Tx) => Promise<void>,
  ): Promise<JobRow> {
    const total = await this.countBlobs();
    // Un trabajo del admin vuelve a intentar quitar todo lo que esperaba (LD); uno automático no.
    if (!(params as ApplyParams).auto) this.unremovable.clear();
    try {
      return await this.db.transaction(async (tx) => {
        if (before) await before(tx);
        const [row] = (await tx
          .insert(storageJobs)
          .values({
            kind,
            status: 'running',
            params,
            stats: { ...emptyStats(), total },
            createdBy: adminId,
          })
          .returning()) as [JobRow];
        return row;
      });
    } catch (error) {
      // El índice único parcial: otro trabajo activo se adelantó.
      const e = error as { code?: string; cause?: { code?: string } };
      if ((e.code ?? e.cause?.code) === '23505') throw new StorageJobError('job_running');
      throw error;
    }
  }

  /**
   * Cancela un trabajo: se detiene tras el paso en curso y limpia la copia a medias. Si el paso en
   * curso no termina en `cancelWaitMs` (un disco que tarda), el trabajo queda cancelado igualmente
   * y la copia a medias la limpia el mantenimiento cuando el paso termine (M2).
   */
  async cancel(id: string): Promise<JobRow | null> {
    const row = await this.get(id);
    if (!row) return null;
    if (row.status !== 'running' && row.status !== 'waiting') return row;
    if (this.running?.id === id) {
      this.running.controller.abort(new StorageJobError('cancelled'));
      await Promise.race([
        this.running.done.catch(() => undefined),
        new Promise((r) => setTimeout(r, this.cancelWaitMs).unref()),
      ]);
    }
    const fresh = await this.get(id);
    if (fresh && (fresh.status === 'running' || fresh.status === 'waiting')) {
      if (this.running?.id === id) {
        await this.finish(id, 'cancelled', null, undefined, { keepInflight: true });
      } else {
        await this.cleanupInflight(fresh);
        await this.finish(id, 'cancelled', null);
      }
    }
    return this.get(id);
  }

  private launch(id: string): void {
    if (this.closed || this.running) return;
    // Las reparaciones de fondo ceden ante un trabajo (se retoman en el mantenimiento).
    this.repairAbort?.abort();
    const controller = new AbortController();
    const done = this.run(id, controller.signal)
      .catch((error: unknown) => {
        if (error instanceof SimulatedCrash) return;
        this.log.error({ jobId: id, err: safeError(error) }, 'storage job crashed');
      })
      .finally(() => {
        if (this.running?.id === id) this.running = null;
        // Un trabajo nuevo que se creó mientras este terminaba un paso (tras cancelarlo).
        if (!this.closed) {
          void this.activeJob()
            .then((next) => {
              if (next && next.id !== id && next.status === 'running') this.launch(next.id);
            })
            .catch(() => undefined);
        }
      });
    this.running = { id, controller, done };
  }

  /** Retoma al arrancar el trabajo activo (`running` o `waiting`). */
  async resumeInterrupted(): Promise<void> {
    const row = await this.activeJob();
    if (row) this.launch(row.id);
  }

  startMaintenance(): void {
    if (this.timer || this.maintenanceMs <= 0) return;
    this.timer = setInterval(() => void this.maintenance(), this.maintenanceMs);
    this.timer.unref();
  }

  /**
   * Mantenimiento: retoma un trabajo en espera (su destino pudo volver), repara copias malas vistas
   * al leer y, en espejo, lanza un trabajo automático si hay blobs con menos copias de las debidas.
   */
  maintenance(): Promise<void> {
    this.maintaining ??= this.maintain().finally(() => {
      this.maintaining = null;
    });
    return this.maintaining;
  }

  private async maintain(): Promise<void> {
    if (this.closed) return;
    if (this.running) {
      // Con un trabajo en marcha no se recargan los destinos, pero uno marcado como no disponible
      // se vuelve a sondear: si respondía bien (p. ej. tras un pico de carga) se recupera (MB).
      await this.storage.recheckUnavailable().catch(() => undefined);
      return;
    }
    try {
      // Estado de los destinos (marcador, respuesta): detecta discos que se fueron o volvieron.
      await this.storage.refresh();
      await this.cleanupFinishedInflight();
      const active = await this.activeJob();
      if (active) {
        // En espera: se retoma con pausa (un disco que no vuelve no se sondea sin parar), y
        // mientras tanto siguen las reparaciones (L6).
        const since = this.now() - active.updatedAt.getTime();
        // Un trabajo en espera se repasa entero al retomarse: con pausa larga si es por blobs
        // que quedan, o que se saltaron mientras siga faltando algún disco (no se relee todo cada
        // minuto); en cuanto todos responden, se retoma ya.
        const skipped = ((active.stats as { skipped?: number } | null)?.skipped ?? 0) > 0;
        const missing = this.storage.loadedTargets().some((t) => !t.available);
        const pause =
          active.errorCode === 'drain_pending' || (skipped && missing)
            ? 10 * 60_000
            : this.maintenanceMs;
        if (active.status === 'running' || since >= pause) {
          this.launch(active.id);
          return;
        }
        await this.repairReported();
        return;
      }
      await this.repairReported();
      // Fuera del camino crítico (LE): un barrido largo no retrasa el resto del mantenimiento.
      this.sweeping ??= this.storage
        .sweepOrphans()
        .then(() => undefined)
        .catch(() => undefined)
        .finally(() => {
          this.sweeping = null;
        });
      const pool = await this.storage.getPool();
      if (pool.mode !== 'mirror') return;
      const members = await this.storage.placementCandidates({ members: true });
      if (distinctDevices(members) < 2) return;
      if (this.now() - this.lastAuto < 10 * 60_000) return;
      if ((await this.storage.missingCopies(pool.copies)) === 0) return;
      this.lastAuto = this.now();
      await this.start('apply', { drain: [], auto: true } satisfies ApplyParams, null).catch(
        () => undefined,
      );
    } catch (error) {
      this.log.warn({ err: safeError(error) }, 'storage job maintenance failed');
    }
  }

  /** Copias a medias de trabajos cancelados mientras un paso no terminaba (M2). */
  private async cleanupFinishedInflight(): Promise<void> {
    const rows = await this.db
      .select()
      .from(storageJobs)
      .where(
        and(
          inArray(storageJobs.status, ['cancelled', 'failed', 'done']),
          sql`${storageJobs.inflight} is not null`,
        ),
      )
      .limit(10);
    for (const row of rows) {
      if (this.running?.id === row.id) continue;
      await this.cleanupInflight(row);
    }
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.repairAbort?.abort();
    const r = this.running;
    if (r) {
      // Al cerrar no se cancela: el trabajo queda `running` y se retoma al arrancar.
      r.controller.abort(new StorageJobError('shutdown'));
      await r.done.catch(() => undefined);
    }
    await this.maintaining?.catch(() => undefined);
    await this.sweeping;
  }

  /** Blobs con una copia que aún no se puede quitar, en espera (diagnóstico y pruebas). */
  unremovableCount(): number {
    return this.unremovable.size;
  }

  /** Espera a que termine el trabajo en curso (pruebas). */
  async idle(): Promise<void> {
    while (this.running) await this.running.done.catch(() => undefined);
  }

  // --- Ejecución --------------------------------------------------------------------------------

  private async countBlobs(): Promise<number> {
    const rows = await this.db.execute<{ n: string }>(sql`
      select ((select count(*) from file_versions where status = 'complete')
        + (select count(*) from derivatives))::text as n`);
    return Number(rows[0]?.n ?? 0);
  }

  /** Lote de blobs con id mayor que `cursor`, con sus réplicas. */
  private async batch(cursor: string | null): Promise<Blob[]> {
    const after = cursor ?? '00000000-0000-0000-0000-000000000000';
    const rows = await this.db.execute<{
      id: string;
      kind: BlobKind;
      t: string;
      size: string;
      blob_id: string;
    }>(sql`
      select b.id::text as id, b.kind, b.t, b.size, b.blob_id from (
        select id, 'version' as kind, storage_target_id::text as t, cipher_size::text as size,
               blob_id::text
        from file_versions where status = 'complete' and id > ${after}::uuid
        union all
        select d.id, 'derivative', d.storage_target_id::text, d.cipher_size::text,
               v.blob_id::text
        from derivatives d join file_versions v on v.id = d.version_id
        where d.id > ${after}::uuid
      ) b order by b.id limit ${BATCH}`);
    if (rows.length === 0) return [];
    const reps = await this.db
      .select({ id: blobReplicas.objectId, t: blobReplicas.storageTargetId })
      .from(blobReplicas)
      .where(
        inArray(
          blobReplicas.objectId,
          rows.map((r) => r.id),
        ),
      );
    const byId = new Map<string, string[]>();
    for (const r of reps) byId.set(r.id, [...(byId.get(r.id) ?? []), r.t]);
    return rows.map((r) => ({
      kind: r.kind,
      id: r.id,
      size: Number(r.size),
      blobId: r.blob_id,
      primary: r.t,
      replicas: byId.get(r.id) ?? [],
    }));
  }

  private async fault(step: JobStep, blob: Blob): Promise<void> {
    if (this.faults) await this.faults(step, { id: blob.id, kind: blob.kind });
  }

  private async run(id: string, signal: AbortSignal): Promise<void> {
    let row = await this.get(id);
    if (!row || (row.status !== 'running' && row.status !== 'waiting')) return;
    await this.cleanupInflight(row);
    if (row.status === 'waiting') {
      await this.db
        .update(storageJobs)
        .set({ status: 'running', errorCode: null, updatedAt: new Date(this.now()) })
        .where(eq(storageJobs.id, id));
      row = (await this.get(id))!;
    }
    const ctx: RunContext = {
      row,
      stats: { ...emptyStats(), ...(row.stats as Partial<StorageJobStats>) },
      signal,
      verify: new Map(),
    };
    if (row.kind === 'verify') {
      for (const [t, v] of Object.entries(
        ((row.stats as { verify?: Record<string, VerifySummary> }).verify ?? {}) as Record<
          string,
          VerifySummary
        >,
      )) {
        ctx.verify.set(t, v);
      }
    }
    let cursor = row.cursor;
    let passes = 0;
    // Saltados y no quitables cuentan por pasada (se reinician al empezar una).
    if (cursor === null) {
      ctx.stats.skipped = 0;
      ctx.stats.unremovable = 0;
    }
    // Blobs con espera de «no quitable» vistos en una pasada completa: al acabarla se olvidan los
    // que ya no existen (L4).
    let fullPass = cursor === null;
    const seen = new Set<string>();
    for (;;) {
      const blobs = await this.batch(cursor);
      if (blobs.length === 0) {
        if (fullPass && row.kind === 'apply') {
          for (const key of [...this.unremovable.keys()]) {
            if (!seen.has(key)) this.unremovable.delete(key);
          }
        }
        fullPass = true;
        seen.clear();
        // Blobs saltados porque un disco necesario no estaba (MA): el trabajo espera y, al
        // retomarse, vuelve a pasar desde el principio.
        if ((ctx.stats.skipped ?? 0) > 0) {
          if (signal.aborted) return;
          if (row.kind === 'apply') ctx.stats.remaining = await this.leftInDrain(row);
          await this.saveProgress(ctx, null);
          await this.db
            .update(storageJobs)
            .set({
              status: 'waiting',
              errorCode: 'target_unavailable',
              updatedAt: new Date(this.now()),
            })
            .where(eq(storageJobs.id, id));
          this.log.warn(
            { jobId: id, skipped: ctx.stats.skipped },
            'storage job waiting: blobs skipped for an unavailable target',
          );
          return;
        }
        if (row.kind !== 'apply') break;
        // Lo que quedó en un destino a vaciar al pasar el cursor (una subida que terminó a mitad
        // del trabajo, un blob que falló): otra pasada, como mucho dos más; si aún queda, el
        // trabajo no termina: espera y se retoma más tarde (L1).
        const left = await this.leftInDrain(row);
        ctx.stats.remaining = left;
        if (left > 0 && passes < 2) {
          passes++;
          cursor = null;
          ctx.stats.unremovable = 0;
          continue;
        }
        if (left > 0) {
          if (signal.aborted) return;
          await this.saveProgress(ctx, null);
          await this.db
            .update(storageJobs)
            .set({ status: 'waiting', errorCode: 'drain_pending', updatedAt: new Date(this.now()) })
            .where(eq(storageJobs.id, id));
          this.log.warn({ jobId: id, remaining: left }, 'storage job waiting: blobs left to drain');
          return;
        }
        break;
      }
      for (const blob of blobs) {
        if (signal.aborted) return;
        try {
          await this.processBlob(ctx, blob);
        } catch (error) {
          if (error instanceof SimulatedCrash) throw error;
          if (signal.aborted) return;
          if (isUnavailable(error)) {
            // Un destino necesario no está o no responde (MA): se salta este blob y se sigue con
            // los demás; al final de la pasada el trabajo espera y se repasa.
            ctx.stats.skipped = (ctx.stats.skipped ?? 0) + 1;
            this.log.warn(
              { jobId: id, objectId: blob.id },
              'storage job: blob skipped, target unavailable',
            );
          } else {
            ctx.stats.failed++;
            this.log.warn(
              { jobId: id, objectId: blob.id, code: errorCode(error) },
              'storage job: blob failed',
            );
          }
        }
        if (this.unremovable.has(blob.id)) seen.add(blob.id);
        ctx.stats.scanned++;
        cursor = blob.id;
        await this.fault('cursor', blob);
        await this.saveProgress(ctx, cursor);
      }
    }
    if (signal.aborted) return;
    if (row.kind === 'verify') await this.saveVerify(ctx);
    await this.finish(id, 'done', null, ctx.stats);
    // Las copias antiguas se borran ya (la cola respeta un respaldo en curso).
    void this.storage.processDeletions().catch(() => undefined);
  }

  /**
   * Blobs que aún tienen una copia en un destino a vaciar: versiones (completas o en subida, que
   * publicarán allí), derivados y réplicas.
   */
  private async leftInDrain(row: JobRow): Promise<number> {
    // Los del trabajo y cualquier destino retirado (como en `applyBlob`); el trabajo automático
    // del espejo solo crea réplicas: no vacía nada (MA).
    const params = row.params as ApplyParams;
    const retired = params.auto
      ? []
      : await this.db
          .select({ id: storageTargets.id })
          .from(storageTargets)
          .where(eq(storageTargets.status, 'retired'));
    const drain = [...new Set([...(params.drain ?? []), ...retired.map((r) => r.id)])];
    if (drain.length === 0) return 0;
    const ids = sql.join(
      drain.map((d) => sql`${d}::uuid`),
      sql`, `,
    );
    const rows = await this.db.execute<{ n: string }>(sql`
      select ((select count(*) from file_versions where storage_target_id in (${ids}))
        + (select count(*) from derivatives where storage_target_id in (${ids}))
        + (select count(*) from blob_replicas where storage_target_id in (${ids})))::text as n`);
    return Number(rows[0]?.n ?? 0);
  }

  private async saveProgress(ctx: RunContext, cursor: string | null): Promise<void> {
    const stats: Record<string, unknown> = { ...ctx.stats };
    if (ctx.row.kind === 'verify') stats.verify = Object.fromEntries(ctx.verify);
    await this.db
      .update(storageJobs)
      .set({ cursor, stats, updatedAt: new Date(this.now()) })
      .where(eq(storageJobs.id, ctx.row.id));
  }

  private async finish(
    id: string,
    status: 'done' | 'cancelled' | 'failed',
    code: string | null,
    stats?: StorageJobStats,
    opts: { keepInflight?: boolean } = {},
  ): Promise<void> {
    await this.db
      .update(storageJobs)
      .set({
        status,
        errorCode: code,
        ...(opts.keepInflight ? {} : { inflight: null }),
        ...(stats ? { stats } : {}),
        updatedAt: new Date(this.now()),
        finishedAt: new Date(this.now()),
      })
      .where(eq(storageJobs.id, id));
  }

  private async saveVerify(ctx: RunContext): Promise<void> {
    const at = new Date(this.now());
    for (const [targetId, summary] of ctx.verify) {
      await this.db
        .update(storageTargets)
        .set({ lastVerifiedAt: at, lastVerify: summary })
        .where(eq(storageTargets.id, targetId));
    }
  }

  /**
   * Copia a medias de una ejecución interrumpida: si el objeto no quedó en uso en ese destino, se
   * encola su borrado (la cola comprueba de nuevo que no esté vivo). El temporal lo barre el
   * mantenimiento de almacenamiento.
   */
  private async cleanupInflight(row: JobRow): Promise<void> {
    const inflight = row.inflight as { objectId?: string; targetId?: string } | null;
    if (!inflight?.objectId || !inflight.targetId) return;
    const { objectId, targetId } = inflight;
    await this.storage.withBlobLock(async () => {
      if (!(await this.storage.isLive(targetId, objectId))) {
        await this.db.insert(blobDeletions).values({ storageTargetId: targetId, objectId });
      }
      await this.db.update(storageJobs).set({ inflight: null }).where(eq(storageJobs.id, row.id));
    });
  }

  private async setInflight(ctx: RunContext, objectId: string | null, targetId?: string) {
    await this.db
      .update(storageJobs)
      .set({ inflight: objectId ? { objectId, targetId } : null })
      .where(eq(storageJobs.id, ctx.row.id));
  }

  /** Destinos disponibles (en caché por lote: leer espacio y uso por blob sería cuadrático). */
  private async candidates(ctx: RunContext): Promise<PlacementCandidate[]> {
    if (!ctx.cands || ctx.stats.scanned - ctx.cands.at >= BATCH) {
      ctx.cands = { all: await this.storage.placementCandidates(), at: ctx.stats.scanned };
    }
    return ctx.cands.all.filter((c) => this.storage.isAvailable(c.id));
  }

  /** Miembros del pool disponibles ahora (dónde se puede escribir). */
  private async members(ctx: RunContext): Promise<PlacementCandidate[]> {
    const rows = await this.targetRows(ctx);
    return (await this.candidates(ctx)).filter((c) => {
      const row = rows.get(c.id);
      return row?.poolMember === true && row.status === 'active';
    });
  }

  /**
   * Destinos según la BD (en caché por lote). La pertenencia al pool sale de aquí, nunca de si el
   * disco responde ahora (H1): un disco que se desconecta un momento sigue siendo miembro.
   */
  private async targetRows(ctx: RunContext): Promise<Map<string, TargetRow>> {
    if (!ctx.rows || ctx.stats.scanned - ctx.rows.at >= BATCH) {
      const rows = await this.db.select().from(storageTargets);
      ctx.rows = { byId: new Map(rows.map((r) => [r.id, r])), at: ctx.stats.scanned };
    }
    return ctx.rows.byId;
  }

  /** Tras escribir `bytes` en `targetId`, descuenta su espacio en la caché. */
  private spend(ctx: RunContext, targetId: string, bytes: number): void {
    for (const c of ctx.cands?.all ?? []) {
      const sameDevice =
        c.id === targetId ||
        (c.device !== null && c.device === this.storage.targetInfo(targetId)?.device);
      if (sameDevice) c.headroom -= bytes;
      if (c.id === targetId && c.capacityLeft !== null) c.capacityLeft -= bytes;
    }
  }

  private async processBlob(ctx: RunContext, blob: Blob): Promise<void> {
    ctx.pool ??= await this.storage.getPool();
    await this.storage.withBlobLock(async () => {
      switch (ctx.row.kind) {
        case 'apply':
          return this.applyBlob(ctx, blob, ctx.row.params as ApplyParams);
        case 'rebalance':
          return this.rebalanceBlob(ctx, blob, ctx.row.params as RebalanceParams);
        case 'verify':
          return this.verifyBlob(ctx, blob, ctx.row.params as VerifyParams);
      }
    });
  }

  // --- apply ------------------------------------------------------------------------------------

  private async applyBlob(ctx: RunContext, blob: Blob, params: ApplyParams): Promise<void> {
    const pool = ctx.pool!;
    const want = pool.mode === 'mirror' ? pool.copies : 1;
    const rows = await this.targetRows(ctx);
    // A vaciar: los del trabajo y cualquier destino retirado (salvo en el trabajo automático del
    // espejo, que solo crea réplicas: un disco retirado y desconectado no lo detiene, MA).
    const drain = new Set(params.drain);
    if (!params.auto) for (const r of rows.values()) if (r.status === 'retired') drain.add(r.id);
    const isMember = (t: string) => {
      const r = rows.get(t);
      return Boolean(r && r.poolMember && r.status === 'active' && !drain.has(t));
    };
    const placeable = (await this.members(ctx)).filter((m) => isMember(m.id));
    const deviceOf = (t: string) => this.storage.targetInfo(t)?.device ?? null;

    // 1. Copia principal en un destino que se vacía: se promueve una réplica comprobada o se
    //    copia (verificada) a un miembro y se cambia.
    if (drain.has(blob.primary)) {
      let promoted = false;
      for (const replica of blob.replicas.filter((r) => isMember(r))) {
        if (await this.replicaMatches(ctx, blob, replica)) {
          // La principal antigua queda como réplica del destino a vaciar; se quita en el paso 3,
          // cuando ya están las copias debidas y comprobadas (LC).
          await this.promote(ctx, blob, replica);
          promoted = true;
          break;
        }
      }
      if (!promoted) {
        const dest = rankForWrite(
          pool.mode === 'fill' ? 'fill' : 'spread',
          placeable,
          blob.size,
        ).find((c) => !blob.replicas.includes(c.id));
        if (!dest) {
          throw placeable.length === 0
            ? new StorageError('unavailable')
            : new StorageJobError('insufficient_storage');
        }
        await this.copyVerified(ctx, blob, [blob.primary, ...blob.replicas], dest.id);
        await this.switchPrimary(ctx, blob, blob.primary, dest.id, { keepOld: true });
        ctx.stats.moved++;
      }
    }

    // 2. Réplicas que faltan (espejo), en sistemas de archivos distintos de las copias que cuentan.
    //    Una réplica en un miembro que no responde ahora sigue contando (volverá).
    //    Cuentan sistemas de archivos distintos, no copias (M2): dos en el mismo disco son una.
    const counted = new Set(
      [blob.primary, ...blob.replicas.filter((r) => isMember(r))].map((t) =>
        this.storage.deviceKey(t),
      ),
    );
    if (counted.size < want) {
      const devices = new Set<number>();
      for (const t of [blob.primary, ...blob.replicas]) {
        const d = deviceOf(t);
        if (d !== null) devices.add(d);
      }
      const picks = pickReplicaTargets(
        placeable,
        blob.size,
        want - counted.size,
        new Set([blob.primary, ...blob.replicas]),
        devices,
      );
      for (const dest of picks) {
        await this.copyVerified(ctx, blob, [blob.primary, ...blob.replicas], dest.id);
        await this.addReplica(ctx, blob, dest.id);
        ctx.stats.copied++;
      }
    }

    // 3. Réplicas que sobran (H1). Solo se consideran las de destinos a vaciar y las de miembros
    //    por encima de las debidas: las de destinos aislados o de solo lectura nunca se quitan
    //    solas. Antes de quitar nada se comprueba que se quedan `want` copias sanas (leídas enteras,
    //    con tamaño, cabecera y el SHA-256 de referencia), empezando por la principal: si la
    //    principal no está sana o no se llega a `want`, no se quita nada.
    //    Una copia que no se puede quitar ahora no se relee en cada pasada: espera creciente (LD).
    //    Solo cuentan para quedarse las réplicas en sistemas de archivos distintos de la principal y
    //    entre sí (M2): una segunda copia en el mismo disco es sobrante.
    const memberReplicas = blob.replicas.filter((r) => isMember(r));
    const drainReplicas = blob.replicas.filter((r) => drain.has(r));
    const seenDevices = new Set([this.storage.deviceKey(blob.primary)]);
    const distinct: string[] = [];
    let sameDevice = 0;
    for (const r of memberReplicas) {
      const k = this.storage.deviceKey(r);
      if (seenDevices.has(k)) sameDevice++;
      else {
        seenDevices.add(k);
        distinct.push(r);
      }
    }
    const extra = 1 + distinct.length - want;
    if (extra <= 0 && sameDevice === 0 && drainReplicas.length === 0) {
      this.unremovable.delete(blob.id);
      return;
    }
    // La espera vale mientras las copias del blob no cambien (p. ej. una réplica nueva en otro
    // disco permite quitar ya la del destino a vaciar).
    const copies = [blob.primary, ...[...blob.replicas].sort()].join(',');
    const prev = this.unremovable.get(blob.id);
    const backoff = prev?.copies === copies ? prev : undefined;
    if (backoff && backoff.next > this.now()) {
      ctx.stats.unremovable = (ctx.stats.unremovable ?? 0) + 1;
      return;
    }
    const kept = [blob.primary];
    let ok = (await this.copyHealth(ctx, blob, blob.primary)) === 'ok';
    for (const r of distinct) {
      if (!ok || kept.length >= want) break;
      if ((await this.copyHealth(ctx, blob, r)) === 'ok') kept.push(r);
    }
    ok &&= kept.length >= want;
    if (!ok) {
      const delay = Math.min((backoff?.delay ?? 5 * 60_000) * 2, 24 * 3600_000);
      this.unremovable.set(blob.id, { next: this.now() + delay, delay, copies });
      ctx.stats.unremovable = (ctx.stats.unremovable ?? 0) + 1;
      return;
    }
    this.unremovable.delete(blob.id);
    for (const r of [...memberReplicas, ...drainReplicas]) {
      if (kept.includes(r)) continue;
      await this.removeReplica(blob, r);
      ctx.stats.removed++;
    }
  }

  /**
   * Salud de una copia leyéndola entera: `ok` (tamaño, cabecera y, si hay referencia, SHA-256),
   * `bad` (ausente, distinta o dañada; se anota para repararla) o `unavailable` (el disco no está o
   * no responde: no se sabe).
   */
  private async copyHealth(
    ctx: RunContext,
    blob: Blob,
    targetId: string,
  ): Promise<'ok' | 'bad' | 'unavailable'> {
    if (blob.verified?.has(targetId)) return 'ok';
    if (!this.storage.isAvailable(targetId)) return 'unavailable';
    let r: string | 'bad' | null;
    try {
      r = await this.hashCopy(ctx, blob, targetId);
    } catch (error) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      if (isUnavailable(error)) return 'unavailable';
      r = 'bad';
    }
    const stored = await this.storage.storedHash(blob.id);
    if (r === null || r === 'bad' || (stored && r !== stored)) {
      if (r === null && !(await this.storage.probe(targetId))) return 'unavailable';
      this.storage.reportBadCopy({
        kind: blob.kind,
        id: blob.id,
        targetId,
        reason: r === null ? 'missing' : r === 'bad' ? 'header' : 'hash',
      });
      return 'bad';
    }
    return 'ok';
  }

  /**
   * ¿La réplica es idéntica a la referencia? (antes de promoverla y borrar la principal): SHA-256
   * guardado o, sin él, el de la principal si se puede leer. Sin referencia no se promueve.
   */
  private async replicaMatches(ctx: RunContext, blob: Blob, replica: string): Promise<boolean> {
    if (!this.storage.isAvailable(replica)) return false;
    let reference = await this.storage.storedHash(blob.id);
    if (!reference) {
      if (!this.storage.isAvailable(blob.primary)) return false;
      const p = await this.hashCopy(ctx, blob, blob.primary).catch(() => null);
      if (!p || p === 'bad') return false;
      reference = p;
    }
    const r = await this.hashCopy(ctx, blob, replica).catch(() => null);
    if (r !== reference) {
      if (r !== null) {
        this.storage.reportBadCopy({
          kind: blob.kind,
          id: blob.id,
          targetId: replica,
          reason: 'hash',
        });
      }
      return false;
    }
    // Dos lecturas de copias distintas que coinciden: referencia confirmada (M1).
    await this.storage.saveHash(blob.id, reference);
    (blob.verified ??= new Set()).add(replica);
    return true;
  }

  // --- rebalance --------------------------------------------------------------------------------

  private async rebalanceBlob(ctx: RunContext, blob: Blob, params: RebalanceParams) {
    if (!ctx.room || ctx.stats.scanned % 200 === 0) {
      ctx.cands = undefined;
      const members = await this.members(ctx);
      ctx.room = new Map(members.map((m) => [m.id, { ...m }]));
    }
    const room = ctx.room;
    const from = room.get(blob.primary);
    if (!from || blob.replicas.length > 0) return; // fuera del pool o con réplicas: no se toca
    const others = [...room.values()].filter((c) => c.id !== from.id);
    let dest: PlacementCandidate | undefined;
    if (params.mode === 'fill') {
      dest = rankForWrite('fill', others, blob.size).find(
        (c) =>
          c.priority > from.priority &&
          (c.device === null || c.device !== from.device) &&
          fits(c, blob.size),
      );
    } else {
      dest = rankForWrite('spread', others, blob.size).find((c) =>
        shouldRebalance(from, c, blob.size, this.minGap),
      );
    }
    if (!dest) return;
    await this.copyVerified(ctx, blob, [blob.primary], dest.id);
    await this.switchPrimary(ctx, blob, blob.primary, dest.id);
    ctx.stats.moved++;
    from.headroom += blob.size;
    dest.headroom -= blob.size;
    if (from.capacityLeft !== null) from.capacityLeft += blob.size;
    if (dest.capacityLeft !== null) dest.capacityLeft -= blob.size;
  }

  // --- verify -----------------------------------------------------------------------------------

  private async verifyBlob(ctx: RunContext, blob: Blob, params: VerifyParams): Promise<void> {
    const copies = [blob.primary, ...blob.replicas];
    const stored = await this.storage.storedHash(blob.id);
    const results = new Map<string, 'ok' | 'missing' | 'corrupt' | 'unreadable'>();
    const digests = new Map<string, string>();
    // Se leen todas las copias (aunque se verifique un solo destino): hacen falta para reparar.
    for (const t of copies) {
      if (!this.storage.isAvailable(t)) {
        results.set(t, 'unreadable');
        continue;
      }
      try {
        const r = await this.hashCopy(ctx, blob, t);
        if (r === null) results.set(t, 'missing');
        else if (r === 'bad') results.set(t, 'corrupt');
        else {
          digests.set(t, r);
          results.set(t, stored && r !== stored ? 'corrupt' : 'ok');
        }
      } catch (error) {
        if (isUnavailable(error)) results.set(t, 'unreadable');
        else throw error;
      }
    }
    // Sin resumen guardado (blobs anteriores al change 18 o cuyo cálculo no llegó a hacerse), la
    // referencia solo se fija con dos lecturas que coinciden (M1): dos copias iguales (la mayoría,
    // si hay más) o, con una sola copia legible, una segunda lectura de esa copia. Nunca de una
    // sola lectura: un fallo de lectura pasajero no puede convertirse en la referencia.
    let baseline = stored;
    if (!baseline && digests.size > 0) {
      const votes = new Map<string, number>();
      for (const d of digests.values()) votes.set(d, (votes.get(d) ?? 0) + 1);
      const [top, topVotes] = [...votes].sort((a, b) => b[1] - a[1])[0]!;
      const tie = [...votes.values()].filter((v) => v === topVotes).length > 1;
      if (topVotes >= 2 && !tie) {
        baseline = top;
      } else if (digests.size === 1) {
        const [only, first] = [...digests][0]!;
        const again = await this.hashCopy(ctx, blob, only).catch(() => null);
        if (again === first) baseline = first;
      }
      if (baseline) {
        await this.storage.saveHash(blob.id, baseline);
        for (const [t, d] of digests) if (d !== baseline) results.set(t, 'corrupt');
      } else {
        // Copias distintas sin referencia: no se sabe cuál es la buena (se informa, no se repara).
        for (const t of digests.keys()) results.set(t, 'corrupt');
      }
    }
    const healthy = [...results].filter(([, r]) => r === 'ok').map(([t]) => t);
    for (const [t, r] of results) {
      if (params.targetId && t !== params.targetId) continue;
      const summary = ctx.verify.get(t) ?? emptyVerify();
      ctx.verify.set(t, summary);
      if (r === 'unreadable') {
        summary.unreadable++;
        continue;
      }
      summary.checked++;
      if (r === 'ok') continue;
      if (r === 'missing') summary.missing++;
      else summary.corrupt++;
      if (healthy.length > 0 && baseline) {
        await this.repairCopy(ctx, blob, t, healthy);
        summary.repaired++;
        ctx.stats.repaired++;
      } else {
        ctx.stats.unrepaired++;
        this.log.error(
          { jobId: ctx.row.id, objectId: blob.id, targetId: t, result: r },
          'blob copy damaged and no healthy copy to repair it',
        );
      }
    }
  }

  /** SHA-256 de una copia leída por rangos (null si no está; 'bad' si el tamaño o la cabecera no cuadran). */
  private async hashCopy(ctx: RunContext, blob: Blob, targetId: string) {
    const backend = this.storage.backend(targetId);
    const st = await backend.stat(blob.id);
    if (!st) return null;
    if (st.size !== blob.size) return 'bad' as const;
    const hash = createHash('sha256');
    for (let off = 0; off < blob.size; off += this.chunk) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      const n = Math.min(this.chunk, blob.size - off);
      const buf = await backend.readRange(blob.id, off, n);
      if (buf.length !== n) return 'bad' as const;
      if (off === 0 && blob.size >= HEADER_PROBE_BYTES && !headerMatches(buf, blob.blobId)) {
        return 'bad' as const;
      }
      hash.update(buf);
      await this.pace(n, ctx.signal);
      ctx.stats.bytes += n;
    }
    return hash.digest('hex');
  }

  // --- Reparación -------------------------------------------------------------------------------

  /**
   * Repara las copias malas vistas al leer (cola en memoria del servicio). Se aborta al cerrar o al
   * lanzar un trabajo; una reparación que no se puede hacer ahora se reintenta con espera creciente.
   */
  private async repairReported(): Promise<void> {
    const pending = this.storage.pendingBadCopies(this.now());
    if (pending.length === 0) return;
    const controller = new AbortController();
    this.repairAbort = controller;
    const ctx: RunContext = {
      row: { id: 'repair', kind: 'verify' } as JobRow,
      stats: emptyStats(),
      signal: controller.signal,
      verify: new Map(),
    };
    try {
      for (const bad of pending.slice(0, 100)) {
        if (this.closed || controller.signal.aborted) return;
        const done = await this.storage
          .withBlobLock(() => this.repairOne(ctx, bad))
          .catch((error: unknown) => {
            if (!controller.signal.aborted) {
              this.log.warn(
                { objectId: bad.id, targetId: bad.targetId, code: errorCode(error) },
                'blob repair failed',
              );
            }
            return false;
          });
        if (!done && !controller.signal.aborted) {
          this.storage.deferBadCopy(bad.targetId, bad.id, this.now());
        }
      }
    } finally {
      if (this.repairAbort === controller) this.repairAbort = null;
    }
  }

  /** Repara una copia mala; false si no se puede ahora (sin copia sana o destino ausente). */
  private async repairOne(ctx: RunContext, bad: BadCopy): Promise<boolean> {
    // El tipo informado puede no ser exacto (p. ej. desde un respaldo): se busca en ambos.
    const [v] = await this.db
      .select({
        t: fileVersions.storageTargetId,
        size: fileVersions.cipherSize,
        b: fileVersions.blobId,
      })
      .from(fileVersions)
      .where(and(eq(fileVersions.id, bad.id), eq(fileVersions.status, 'complete')));
    const [d] = v
      ? []
      : await this.db
          .select({
            t: derivatives.storageTargetId,
            size: derivatives.cipherSize,
            b: fileVersions.blobId,
          })
          .from(derivatives)
          .innerJoin(fileVersions, eq(fileVersions.id, derivatives.versionId))
          .where(eq(derivatives.id, bad.id));
    const row = v ?? d;
    if (!row) {
      this.storage.clearBadCopy(bad.targetId, bad.id);
      return true;
    }
    const kind: BlobKind = v ? 'version' : 'derivative';
    const blobId = row.b;
    const replicas = await this.storage.replicasOf(bad.id);
    const blob: Blob = {
      kind,
      id: bad.id,
      size: row.size,
      blobId,
      primary: row.t,
      replicas,
    };
    const copies = [blob.primary, ...replicas];
    if (!copies.includes(bad.targetId)) {
      this.storage.clearBadCopy(bad.targetId, bad.id);
      return true;
    }
    const healthy = copies.filter((t) => t !== bad.targetId && this.storage.isAvailable(t));
    if (healthy.length === 0 || !this.storage.isAvailable(bad.targetId)) return false;
    await this.repairCopy(ctx, blob, bad.targetId, healthy);
    this.storage.clearBadCopy(bad.targetId, bad.id);
    return true;
  }

  /**
   * Rehace la copia de `targetId` desde una sana: se copia y verifica a un temporal y solo
   * entonces se sustituye la mala. La BD no cambia (la copia sigue en el mismo sitio).
   */
  private async repairCopy(ctx: RunContext, blob: Blob, targetId: string, healthy: string[]) {
    await this.copyVerified(ctx, blob, healthy, targetId, { replace: true });
    this.storage.clearBadCopy(targetId, blob.id);
    this.log.info({ objectId: blob.id, targetId }, 'blob copy repaired');
  }

  // --- Copia verificada y cambios en la BD ------------------------------------------------------

  private async pace(bytes: number, signal: AbortSignal): Promise<void> {
    if (bytes <= 0) return;
    if (this.bytesPerSec) {
      const wait = this.bucket.reserve(bytes, this.bytesPerSec);
      if (wait > 0) await sleep(wait, signal);
    }
    if (this.paceBackground) await this.paceBackground('storage', bytes, signal);
  }

  /**
   * Copia verificada de `blob` a `dest` desde la primera fuente sana de `sources`. Con `replace`
   * (reparación), la copia de `dest` está en la BD y se sustituye solo cuando la nueva ya está
   * escrita y comprobada en un temporal. Sin `replace`, `dest` no tiene copia en uso; si ya hay un
   * archivo sin usar con ese id (p. ej. una réplica que quedó tras restaurar un respaldo, LA), no
   * se borra antes de tiempo: si coincide con la referencia (o con el origen leído dos veces) se
   * adopta tal cual; si no, se sustituye de forma atómica solo cuando la copia nueva está
   * comprobada.
   */
  private async copyVerified(
    ctx: RunContext,
    blob: Blob,
    sources: string[],
    dest: string,
    opts: { replace?: boolean } = {},
  ): Promise<void> {
    // Antes de escribir se comprueba el marcador del destino: un disco desconectado deja el
    // punto de montaje vacío en el disco del sistema y no se debe escribir ahí (D-019).
    if (!(await this.storage.probe(dest))) throw new StorageError('unavailable');
    const to = this.storage.backend(dest);
    let existing = false;
    if (!opts.replace) {
      // Un borrado pendiente del mismo objeto en el destino se cancela (estamos bajo el bloqueo de
      // blobs: la cola no puede actuar a la vez); el archivo, si está, se trata como existente.
      const pending = await this.db
        .select({ id: blobDeletions.id })
        .from(blobDeletions)
        .where(and(eq(blobDeletions.storageTargetId, dest), eq(blobDeletions.objectId, blob.id)));
      if (await this.storage.isLive(dest, blob.id)) throw new StorageJobError('already_there');
      if (pending.length > 0) {
        await this.db.delete(blobDeletions).where(
          inArray(
            blobDeletions.id,
            pending.map((p) => p.id),
          ),
        );
      }
      existing = (await to.stat(blob.id)) !== null;
    }
    const stored = await this.storage.storedHash(blob.id);
    // Un archivo sin usar que ya es una copia buena (coincide con la referencia) se adopta.
    let existingDigest: string | 'bad' | null = null;
    if (existing) {
      existingDigest = await this.hashCopy(ctx, blob, dest).catch(() => null);
      if (stored && existingDigest === stored) {
        this.adopted(ctx, blob, dest);
        return;
      }
    }
    // Espacio: el mínimo libre de su sistema de archivos y su capacidad (si no es reparación).
    if (!opts.replace) {
      const room = (await this.candidates(ctx)).find((c) => c.id === dest);
      if (!room) throw new StorageError('unavailable');
      if (!existing && !fits(room, blob.size)) throw new StorageJobError('insufficient_storage');
    }
    // Copia a medias que limpiar si el proceso cae: solo un objeto nuevo (un archivo previo sin
    // usar no se encola para borrar: lo ve el barrido de huérfanas, que adopta las buenas).
    if (ctx.row.id !== 'repair' && !existing && !opts.replace) {
      await this.setInflight(ctx, blob.id, dest);
    }
    await this.fault('inflight', blob);
    let lastError: unknown = new StorageError('unavailable');
    for (const source of sources) {
      if (source === dest) continue;
      if (!this.storage.isAvailable(source)) continue;
      let temp: string;
      try {
        temp = await to.createTemp();
      } catch (error) {
        if (!(await this.storage.probe(dest))) throw new StorageError('unavailable');
        throw error;
      }
      try {
        const digest = await this.streamCopy(ctx, blob, source, dest, temp);
        // Un origen ilegible puede ser el disco entero (desaparecido o colgado), no la copia.
        if (digest === 'bad' && !(await this.storage.probe(source))) {
          await to.removeTemp(temp).catch(() => undefined);
          lastError = new StorageError('unavailable');
          continue;
        }
        if (digest === 'bad' || (stored && digest !== stored)) {
          this.storage.reportBadCopy({
            kind: blob.kind,
            id: blob.id,
            targetId: source,
            reason: digest === 'bad' ? 'header' : 'hash',
          });
          lastError = new StorageJobError('source_corrupt');
          await to.removeTemp(temp).catch(() => undefined);
          continue;
        }
        // Sin referencia guardada, el origen se relee entero y debe dar lo mismo (M1): una lectura
        // pasajera mala no se convierte ni en copia ni en referencia.
        if (!stored) {
          const again = await this.hashCopy(ctx, blob, source).catch(() => null);
          if (again !== digest) {
            lastError = new StorageJobError('source_unstable');
            await to.removeTemp(temp).catch(() => undefined);
            continue;
          }
        }
        await this.fault('copied', blob);
        // El archivo previo sin usar es idéntico al origen comprobado: se adopta.
        if (existing && existingDigest === digest) {
          await to.removeTemp(temp).catch(() => undefined);
          if (!stored) await this.storage.saveHash(blob.id, digest);
          this.adopted(ctx, blob, dest);
          return;
        }
        // Reparación o archivo previo distinto: renombrado encima, atómico (L3, LA); en ningún
        // momento falta la copia que había.
        if (opts.replace || existing) await to.commitReplace(temp, blob.id, blob.size);
        else await to.commit(temp, blob.id, blob.size);
        await this.fault('committed', blob);
        const check = await this.hashCopy(ctx, blob, dest);
        if (check !== digest) {
          // La copia escrita no es la leída: no se usa y se borra por la cola (con sus
          // comprobaciones y el bloqueo de respaldos), nunca queda huérfana (LE).
          if (!opts.replace) {
            await this.db
              .insert(blobDeletions)
              .values({ storageTargetId: dest, objectId: blob.id });
          }
          throw new StorageJobError('verify_mismatch');
        }
        if (!stored) await this.storage.saveHash(blob.id, digest);
        if (!opts.replace && !existing) this.spend(ctx, dest, blob.size);
        (blob.verified ??= new Set()).add(dest);
        await this.fault('verified', blob);
        return;
      } catch (error) {
        await to.removeTemp(temp).catch(() => undefined);
        if (error instanceof SimulatedCrash) throw error;
        if (error instanceof StorageJobError && error.code === 'verify_mismatch') throw error;
        // El destino falló: no tiene sentido probar otra fuente.
        if (!(await this.storage.probe(dest))) throw new StorageError('unavailable');
        if (!(await this.storage.probe(source))) {
          lastError = new StorageError('unavailable');
          continue;
        }
        lastError = error;
      }
    }
    throw lastError;
  }

  /** Archivo previo sin usar adoptado como copia (LA): ya está comprobado. */
  private adopted(ctx: RunContext, blob: Blob, dest: string): void {
    (blob.verified ??= new Set()).add(dest);
    ctx.stats.adopted = (ctx.stats.adopted ?? 0) + 1;
    this.log.info({ objectId: blob.id, targetId: dest }, 'existing blob copy adopted');
  }

  /** Copia por rangos con plazo de `source` al temporal de `dest`: SHA-256 o 'bad'. */
  private async streamCopy(
    ctx: RunContext,
    blob: Blob,
    source: string,
    dest: string,
    temp: string,
  ): Promise<string | 'bad'> {
    const from = this.storage.backend(source);
    const to = this.storage.backend(dest);
    const st = await from.stat(blob.id);
    if (!st || st.size !== blob.size) return 'bad';
    const hash = createHash('sha256');
    let sinceSync = 0;
    for (let off = 0; off < blob.size; off += this.chunk) {
      if (ctx.signal.aborted) throw ctx.signal.reason;
      const n = Math.min(this.chunk, blob.size - off);
      const buf = await from.readRange(blob.id, off, n);
      if (buf.length !== n) return 'bad';
      if (off === 0 && blob.size >= HEADER_PROBE_BYTES && !headerMatches(buf, blob.blobId)) {
        return 'bad';
      }
      hash.update(buf);
      await to.writeAt(temp, off, buf, { limit: blob.size });
      sinceSync += n;
      if (sinceSync >= SYNC_EVERY_BYTES) {
        await to.syncTemp(temp);
        sinceSync = 0;
      }
      await this.pace(n, ctx.signal);
      ctx.stats.bytes += n;
    }
    return hash.digest('hex');
  }

  private table(kind: BlobKind) {
    return kind === 'version' ? fileVersions : derivatives;
  }

  /**
   * CAS: la copia principal pasa de `from` a `to`. La antigua se encola para borrar o, con
   * `keepOld` (vaciado, LC), queda como réplica hasta que el paso 3 compruebe las copias que
   * quedan. Si la principal ya no estaba en `from`, se descarta la copia nueva.
   */
  private async switchPrimary(
    ctx: RunContext,
    blob: Blob,
    from: string,
    to: string,
    opts: { keepOld?: boolean } = {},
  ) {
    const t = this.table(blob.kind);
    const switched = await this.db.transaction(async (tx) => {
      const rows = await tx
        .update(t)
        .set({ storageTargetId: to })
        .where(and(eq(t.id, blob.id), eq(t.storageTargetId, from)))
        .returning({ id: t.id });
      if (rows.length !== 1) {
        await tx.insert(blobDeletions).values({ storageTargetId: to, objectId: blob.id });
        return false;
      }
      await tx
        .delete(blobReplicas)
        .where(and(eq(blobReplicas.objectId, blob.id), eq(blobReplicas.storageTargetId, to)));
      if (opts.keepOld) {
        await tx
          .insert(blobReplicas)
          .values({ objectId: blob.id, storageTargetId: from, kind: blob.kind, size: blob.size })
          .onConflictDoNothing();
      } else {
        await tx.insert(blobDeletions).values({ storageTargetId: from, objectId: blob.id });
      }
      return true;
    });
    await this.setInflight(ctx, null);
    if (switched) {
      blob.replicas = blob.replicas.filter((r) => r !== to);
      if (opts.keepOld) blob.replicas.push(from);
    }
    blob.primary = to;
    await this.fault('switched', blob);
  }

  /** Añade la réplica si el blob sigue existiendo (con la fila bloqueada frente a un borrado). */
  private async addReplica(ctx: RunContext, blob: Blob, to: string) {
    await this.db.transaction(async (tx) => {
      if (!(await this.lockBlob(tx, blob))) {
        await tx.insert(blobDeletions).values({ storageTargetId: to, objectId: blob.id });
        return;
      }
      await tx
        .insert(blobReplicas)
        .values({ objectId: blob.id, storageTargetId: to, kind: blob.kind, size: blob.size })
        .onConflictDoNothing();
    });
    await this.setInflight(ctx, null);
    blob.replicas.push(to);
    await this.fault('switched', blob);
  }

  private async lockBlob(tx: Tx, blob: Blob): Promise<{ t: string } | null> {
    const t = this.table(blob.kind);
    const [row] = await tx
      .select({ t: t.storageTargetId })
      .from(t)
      .where(eq(t.id, blob.id))
      .for('update');
    return row ?? null;
  }

  /**
   * Una réplica sana pasa a ser la principal; la principal antigua (a vaciar) queda como réplica
   * de su destino y se quita en el paso 3, cuando ya están las copias debidas (LC).
   */
  private async promote(ctx: RunContext, blob: Blob, replica: string) {
    const done = await this.db.transaction(async (tx) => {
      const row = await this.lockBlob(tx, blob);
      if (!row || row.t !== blob.primary) return false;
      const t = this.table(blob.kind);
      const gone = await tx
        .delete(blobReplicas)
        .where(and(eq(blobReplicas.objectId, blob.id), eq(blobReplicas.storageTargetId, replica)))
        .returning({ id: blobReplicas.objectId });
      if (gone.length !== 1) return false;
      await tx.update(t).set({ storageTargetId: replica }).where(eq(t.id, blob.id));
      await tx
        .insert(blobReplicas)
        .values({
          objectId: blob.id,
          storageTargetId: blob.primary,
          kind: blob.kind,
          size: blob.size,
        })
        .onConflictDoNothing();
      return true;
    });
    if (!done) throw new StorageJobError('blob_changed');
    blob.replicas = [...blob.replicas.filter((r) => r !== replica), blob.primary];
    blob.primary = replica;
    ctx.stats.moved++;
    await this.fault('switched', blob);
  }

  /** Quita una réplica (nunca la principal) y encola su borrado. */
  private async removeReplica(blob: Blob, targetId: string) {
    await this.db.transaction(async (tx) => {
      const gone = await tx
        .delete(blobReplicas)
        .where(and(eq(blobReplicas.objectId, blob.id), eq(blobReplicas.storageTargetId, targetId)))
        .returning({ id: blobReplicas.objectId });
      if (gone.length === 1) {
        await tx.insert(blobDeletions).values({ storageTargetId: targetId, objectId: blob.id });
      }
    });
    blob.replicas = blob.replicas.filter((r) => r !== targetId);
  }
}
