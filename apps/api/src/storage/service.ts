import { createHash, randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import {
  access,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  stat as fsStat,
  statfs,
  unlink,
} from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { and, asc, desc, eq, inArray, isNull, lt, lte, ne, or, sql } from 'drizzle-orm';
import {
  DEFAULT_STORAGE_POOL,
  DISK_NAME_RE,
  POLICY_GRACE_HOURS,
  type StorageCandidate,
  type StorageWizard,
  type StoragePolicy,
  type StoragePool,
  policyIsStricter,
  storagePolicySchema,
  storagePoolSchema,
  verifySummarySchema,
} from '@fers-drive/shared';
import { z } from 'zod';
import type { Database } from '../db/client.js';
import {
  backupDestinations,
  blobDeletions,
  blobHashes,
  blobReplicas,
  derivatives,
  fileVersions,
  instanceSettings,
  nodes,
  storageOrphans,
  storageTargets,
  users,
} from '../db/schema.js';
import { readBackupMarker } from '../backup/layout.js';
import { BACKUP_GATE_LOCK, RESERVE_LOCK } from '../locks.js';
import type { SettingsStore } from '../settings.js';
import type { StorageBackend } from './backend.js';
import { isBusy, QuotaExceededError, StorageError } from './errors.js';
import { LocalBackend } from './local.js';
import { HEADER_PROBE_BYTES, headerMatches, isWithin, objectRelPath } from './paths.js';
import { type PlacementCandidate, distinctDevices, rankForWrite, usableBytes } from './pool.js';
import { GuardedBackend, TargetIo } from './target-io.js';
import { dropEmptyFileNode } from '../uploads.js';
import { safeError } from '../log-safe.js';

export type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type Db = Database | Tx;
export type TargetRow = typeof storageTargets.$inferSelect;

/**
 * Espacio libre de cada destino leído antes de tomar `RESERVE_LOCK` (D-036): bytes libres, `busy`
 * si no hubo turno de E/S a tiempo (carga) o `error` si la lectura falló.
 */
export type SpaceSample = Map<string, number | 'busy' | 'error'>;

export interface StorageLimits {
  /** Tope global de bytes cifrados (versiones completas + en subida + papelera). */
  maxBytes: number;
  /** Espacio libre mínimo en el disco de cada destino (salvo que el destino fije el suyo). */
  minFreeBytes: number;
}

export const STORAGE_LIMITS_KEY = 'storage_limits';
export const storageLimitsSchema = z.object({
  maxBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  minFreeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});

export const STORAGE_POLICY_KEY = 'storage_policy';
/** Modo del pool y copias del espejo (change 18). */
export const STORAGE_POOL_KEY = 'storage_pool';

/** Tipo de blob: archivo de una versión o derivado (miniatura/vista previa). */
export type BlobKind = 'version' | 'derivative';

/** Un blob con su copia principal (y, opcionalmente, su `blobId` para comprobar la cabecera). */
export interface BlobRef {
  kind: BlobKind;
  id: string;
  targetId: string;
  size: number;
  blobId?: string;
}

/** Copia ausente, truncada o corrupta detectada al leer (para repararla en segundo plano). */
export interface BadCopy {
  kind: BlobKind;
  id: string;
  targetId: string;
  reason: 'missing' | 'size' | 'header' | 'hash';
}
/** Política anterior (más permisiva) que sigue rigiendo los borrados hasta `until` (gracia). */
export const STORAGE_POLICY_GRACE_KEY = 'storage_policy_grace';
const graceSchema = z.object({ previous: storagePolicySchema, until: z.number() });

/** Campo a campo, la política que menos borra de las dos. */
function looser(a: StoragePolicy, b: StoragePolicy): StoragePolicy {
  return {
    ...a,
    versionKeepCount: Math.max(a.versionKeepCount, b.versionKeepCount),
    versionKeepDays: Math.max(a.versionKeepDays, b.versionKeepDays),
    trashRetentionDays: Math.max(a.trashRetentionDays, b.trashRetentionDays),
  };
}

/** Valores por defecto de la política (change 07): 20 GB por usuario, 10 versiones o 30 días. */
export const DEFAULT_STORAGE_POLICY: StoragePolicy = {
  defaultQuotaBytes: 20_000_000_000,
  versionKeepCount: 10,
  versionKeepDays: 30,
  trashRetentionDays: 30,
};

export type QuotaRow = {
  role: 'admin' | 'user';
  quotaBytes: number | null;
  quotaUnlimited: boolean;
};

/** Cuota efectiva (null = sin límite): la propia, «sin límite» o la por defecto de su rol. */
export function effectiveQuota(user: QuotaRow, policy: StoragePolicy): number | null {
  if (user.quotaUnlimited) return null;
  if (user.quotaBytes !== null) return user.quotaBytes;
  return user.role === 'admin' ? null : policy.defaultQuotaBytes;
}

export function quotaMode(user: QuotaRow): 'default' | 'unlimited' | 'custom' {
  if (user.quotaUnlimited) return 'unlimited';
  return user.quotaBytes === null ? 'default' : 'custom';
}

/**
 * Gancho de cuota alternativo (pruebas). Sin él, `reserve()` aplica la cuota del usuario según
 * `users.quota_*` y la política. Recibe el uso actual del usuario y
 * los bytes que se quieren reservar; lanza para rechazar.
 */
export type QuotaHook = (
  tx: Tx,
  input: { userId: string; bytes: number; usedBytes: number },
) => Promise<void>;

export interface StorageLogger {
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
}

export interface StorageServiceOptions {
  db: Database;
  settings: SettingsStore;
  defaults: { root: string; maxBytes: number; minFreeBytes: number };
  quota?: QuotaHook;
  /** Política por defecto (env); el admin la sobrescribe en `instance_settings`. */
  policyDefaults?: StoragePolicy;
  backendFactory?: (root: string) => StorageBackend;
  log?: StorageLogger;
  /** Temporales en uso que el barrido no debe borrar (subidas vivas, change 05). */
  activeTemps?: () => Promise<ReadonlySet<string>>;
  /** Rutas extra que nunca pueden ser destino (se suman a `SYSTEM_DENY_PATHS`). */
  denyPaths?: string[];
  /** Directorio de la app (por defecto `process.cwd()`): ningún destino puede solaparse con él. */
  appDir?: string;
  /** Edad tras la que una versión `uploading` se da por abandonada (por defecto 7 días). */
  uploadTtlMs?: number;
  /** Plazos y turnos de E/S por destino (change 18); por defecto uno propio. */
  io?: TargetIo;
  /** Raíces de importación (change 17): ningún destino puede solaparse con ellas. */
  importRoots?: string[];
  /** Rutas candidatas que ofrece el asistente (`FD_STORAGE_MOUNTS`, nombre → ruta). */
  mounts?: Record<string, string>;
  /**
   * Raíz de discos (`FD_DISKS_ROOT`, change 20, D-039): cada subdirectorio inmediato es un disco
   * candidato, y solo se puede usar si es un punto de montaje (otro `st_dev` que la raíz).
   */
  disksRoot?: string | null;
  /** `st_dev` de una ruta (pruebas: simular puntos de montaje sin montar nada). */
  deviceOf?: (path: string) => Promise<number>;
}

/** Discos que se listan como mucho bajo la raíz de discos (el resto se ignora). */
export const MAX_DISKS = 64;

/**
 * Rutas del sistema que nunca pueden ser (ni contener, ni estar dentro de) un destino: el admin no
 * debe poder convertir el servicio en un escritor de archivos del sistema o de la BD.
 */
export const SYSTEM_DENY_PATHS = [
  '/proc',
  '/sys',
  '/dev',
  '/run',
  '/etc',
  '/usr',
  '/boot',
  '/bin',
  '/sbin',
  '/lib',
  '/lib32',
  '/lib64',
  '/libx32',
  '/root',
  '/var/lib/postgresql',
  '/var/lib/docker',
  '/var/lib/containerd',
];

/** Intentos de borrado físico antes de dejar la fila aparcada (y registrarlo como error). */
export const MAX_DELETE_ATTEMPTS = 10;
/** Trozo de lectura al calcular resúmenes (una llamada con plazo por trozo). */
const HASH_PIECE_BYTES = 4 * 1024 * 1024;
/** Edad mínima de un objeto sin referencias para darlo por huérfano (L4). */
export const ORPHAN_MIN_AGE_MS = 7 * 86400_000;

interface TargetState {
  row: TargetRow;
  backend: GuardedBackend;
  /** null = disponible; si no, el motivo (raíz inexistente, marcador ausente o ajeno…). */
  problem: string | null;
  /** Sistema de archivos de la raíz (st_dev): los destinos del mismo comparten espacio libre. */
  device: number | null;
}

export interface Reservation {
  targetId: string;
  objectId: string;
  storagePath: string;
}

const silentLog: StorageLogger = { warn() {}, error() {}, info() {} };

/**
 * Destinos de almacenamiento, límites de espacio, contabilidad de uso, reservas, cola de borrado
 * y barrido de temporales. Las rutas de los objetos solo dependen de su id (UUID validado).
 */
export class StorageService {
  readonly db: Database;
  private readonly settings: SettingsStore;
  private readonly defaults: StorageServiceOptions['defaults'];
  private readonly quota: QuotaHook | undefined;
  private readonly policyDefaults: StoragePolicy;
  private readonly makeBackend: (root: string) => StorageBackend;
  private readonly log: StorageLogger;
  private readonly activeTemps: () => Promise<ReadonlySet<string>>;
  private readonly denyPaths: string[];
  private readonly appDir: string;
  private readonly uploadTtlMs: number;
  private readonly importRoots: string[];
  readonly mounts: Record<string, string>;
  readonly disksRoot: string | null;
  private readonly statDev: (path: string) => Promise<number>;
  readonly io: TargetIo;
  private targets = new Map<string, TargetState>();
  private deleting: Promise<number> | null = null;
  /** Cola en memoria de los cambios físicos de blobs (borrados y migración): uno a la vez. */
  private blobChain: Promise<void> = Promise.resolve();
  /** Lecturas de espacio libre en vuelo por destino: las reservas simultáneas comparten una. */
  private readonly spaceReads = new Map<string, Promise<number>>();
  /** Copias que fallaron al leer: se evitan y se reparan en segundo plano (como mucho 10 000). */
  private readonly badCopies = new Map<string, BadCopy>();
  /** Reintentos de reparación con espera creciente (L6): intentos y cuándo toca el siguiente. */
  private readonly badRetry = new Map<string, { attempts: number; next: number }>();
  /** Aviso de una copia mala nueva (el trabajador de almacenamiento la repara). */
  onBadCopy: ((bad: BadCopy) => void) | null = null;
  /** Resúmenes por calcular de blobs recién publicados (M1), uno a la vez. */
  private readonly hashQueue: { targetId: string; id: string; size: number }[] = [];
  private hashing: Promise<void> | null = null;
  /** Último barrido de huérfanos (L4). */
  private lastOrphanSweep = 0;
  private sweeping: Promise<number> | null = null;

  constructor(opts: StorageServiceOptions) {
    this.db = opts.db;
    this.settings = opts.settings;
    this.defaults = opts.defaults;
    this.quota = opts.quota;
    this.policyDefaults = opts.policyDefaults ?? DEFAULT_STORAGE_POLICY;
    this.makeBackend =
      opts.backendFactory ?? ((root) => new LocalBackend(root, { requireMarker: true }));
    this.log = opts.log ?? silentLog;
    this.activeTemps = opts.activeTemps ?? (async () => new Set());
    this.denyPaths = [...SYSTEM_DENY_PATHS, ...(opts.denyPaths ?? [])];
    this.appDir = opts.appDir ?? process.cwd();
    this.uploadTtlMs = opts.uploadTtlMs ?? 7 * 86400_000;
    this.importRoots = opts.importRoots ?? [];
    this.mounts = opts.mounts ?? {};
    this.disksRoot = opts.disksRoot ? resolve(opts.disksRoot) : null;
    this.statDev = opts.deviceOf ?? (async (path) => (await fsStat(path)).dev);
    this.io = opts.io ?? new TargetIo();
    this.io.onStuck = (key) =>
      this.log.error({ targetId: key, problem: 'io_timeout' }, 'storage target is not responding');
  }

  private guard(row: TargetRow): GuardedBackend {
    const raw = this.makeBackend(row.rootPath);
    raw.expectMarker?.(row.id);
    return new GuardedBackend(raw, this.io, row.id);
  }

  /** Crea el destino inicial si no hay ninguno y abre todos los destinos. */
  async init(): Promise<void> {
    await this.ensureInitialTarget();
    await this.refresh();
  }

  private async ensureInitialTarget(): Promise<void> {
    const existing = await this.db.select({ id: storageTargets.id }).from(storageTargets).limit(1);
    if (existing.length > 0) return;
    const root = resolve(this.defaults.root);
    await mkdir(root, { recursive: true, mode: 0o700 });
    await this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${RESERVE_LOCK})`);
      const again = await tx.select({ id: storageTargets.id }).from(storageTargets).limit(1);
      if (again.length > 0) return;
      const [row] = await tx
        .insert(storageTargets)
        .values({ name: 'principal', rootPath: root, status: 'active', priority: 0 })
        .returning();
      const backend = this.makeBackend(root);
      await backend.init();
      if ((await backend.readMarker()) === null) await backend.writeMarker(row!.id);
    });
    this.log.info({ root }, 'initial storage target created');
  }

  /** Relee los destinos de la BD y comprueba raíz y marcador de cada uno. */
  async refresh(): Promise<void> {
    const rows = await this.db.select().from(storageTargets).orderBy(asc(storageTargets.createdAt));
    const next = new Map<string, TargetState>();
    for (const row of rows) {
      const backend = this.guard(row);
      let problem: string | null = null;
      let device: number | null = null;
      if (this.io.isStuck(row.id)) {
        // Un destino colgado no se toca hasta que respondan sus llamadas pendientes.
        const prev = this.targets.get(row.id);
        next.set(row.id, { row, backend, problem: 'io_timeout', device: prev?.device ?? null });
        this.log.error({ targetId: row.id, problem: 'io_timeout' }, 'storage target unavailable');
        continue;
      }
      try {
        // El marcador se mira antes de init(): en una raíz ajena o sin montar no se crea nada.
        const marker = await backend.probeMarker();
        // Sin marcador (p. ej. disco sin montar y punto de montaje vacío) no se escribe ni lee.
        if (marker === null) problem = 'marker_missing';
        else if (marker !== row.id) problem = 'marker_mismatch';
        else {
          await backend.init();
          device = await backend.device();
        }
      } catch (error) {
        if (isBusy(error)) {
          // Ocupado (carga): se conserva lo que se sabía del destino (uno nuevo espera a `probe`).
          const prev = this.targets.get(row.id);
          next.set(row.id, {
            row,
            backend,
            problem: prev ? prev.problem : 'io_busy',
            device: prev?.device ?? null,
          });
          continue;
        }
        problem = this.io.isStuck(row.id) ? 'io_timeout' : 'root_unavailable';
      }
      if (problem) this.log.error({ targetId: row.id, problem }, 'storage target unavailable');
      next.set(row.id, { row, backend, problem, device });
    }
    this.targets = next;
  }

  /** Dentro de una transacción, pasa `tx` (ver `SettingsStore.get`). */
  async getLimits(tx?: Db): Promise<StorageLimits> {
    const parsed = storageLimitsSchema.safeParse(await this.settings.get(STORAGE_LIMITS_KEY, tx));
    return parsed.success
      ? parsed.data
      : { maxBytes: this.defaults.maxBytes, minFreeBytes: this.defaults.minFreeBytes };
  }

  async setLimits(limits: StorageLimits): Promise<StorageLimits> {
    const value = storageLimitsSchema.parse(limits);
    await this.settings.set(STORAGE_LIMITS_KEY, value);
    return value;
  }

  /** Dentro de una transacción, pasa `tx` (ver `SettingsStore.get`). */
  async getPolicy(tx?: Db): Promise<StoragePolicy> {
    const parsed = storagePolicySchema.safeParse(await this.settings.get(STORAGE_POLICY_KEY, tx));
    return parsed.success ? parsed.data : this.policyDefaults;
  }

  /**
   * Gracia vigente: la política anterior y hasta cuándo rige los borrados (o null). Dentro de una
   * transacción, pasa `tx` (ver `SettingsStore.get`).
   */
  async getPolicyGrace(
    now = Date.now(),
    tx?: Db,
  ): Promise<{ previous: StoragePolicy; until: number } | null> {
    const parsed = graceSchema.safeParse(await this.settings.get(STORAGE_POLICY_GRACE_KEY, tx));
    return parsed.success && parsed.data.until > now ? parsed.data : null;
  }

  /**
   * Política con la que se borra (retención y purga): durante las `POLICY_GRACE_HOURS` siguientes a
   * endurecerla, la más permisiva entre la nueva y la anterior. Así un cambio por error se puede
   * revertir antes de que borre nada. Dentro de una transacción, pasa `tx` (ver
   * `SettingsStore.get`).
   */
  async getEffectivePolicy(now = Date.now(), tx?: Db): Promise<StoragePolicy> {
    const policy = await this.getPolicy(tx);
    const grace = await this.getPolicyGrace(now, tx);
    return grace ? looser(policy, grace.previous) : policy;
  }

  /**
   * Guarda la política. Si es más estricta que la que rige ahora los borrados, abre (o renueva)
   * un periodo de gracia en el que sigue rigiendo la anterior.
   */
  async setPolicy(policy: StoragePolicy, now = Date.now()): Promise<StoragePolicy> {
    const value = storagePolicySchema.parse(policy);
    const floor = await this.getEffectivePolicy(now);
    await this.settings.set(
      STORAGE_POLICY_GRACE_KEY,
      policyIsStricter(floor, value)
        ? { previous: floor, until: now + POLICY_GRACE_HOURS * 3600_000 }
        : { previous: floor, until: 0 },
    );
    await this.settings.set(STORAGE_POLICY_KEY, value);
    return value;
  }

  /** Cuota efectiva de un usuario (null = sin límite o usuario inexistente). */
  async quotaOf(userId: string, db: Db = this.db, policy?: StoragePolicy): Promise<number | null> {
    const [row] = await db
      .select({
        role: users.role,
        quotaBytes: users.quotaBytes,
        quotaUnlimited: users.quotaUnlimited,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!row) return null;
    return effectiveQuota(row, policy ?? (await this.getPolicy(db)));
  }

  /** Backend de un destino disponible (lecturas y borrados); si no, `unavailable`. */
  backend(targetId: string): GuardedBackend {
    const state = this.targets.get(targetId);
    if (!state || state.problem || this.io.isStuck(targetId)) {
      throw new StorageError('unavailable');
    }
    return state.backend;
  }

  /**
   * Vuelve a comprobar un destino tras un error (change 18): marcador presente y suyo, y respuesta
   * a tiempo. Es la comprobación que confirma un fallo: un disco que desapareció (raíz o marcador
   * ausentes) o que no responde queda no disponible; si vuelve a responder bien, se recupera aquí
   * mismo (también mientras corre un trabajo). Sin turno de E/S (`busy`, carga) no cambia nada.
   * Devuelve si está disponible.
   */
  async probe(targetId: string): Promise<boolean> {
    const state = this.targets.get(targetId);
    if (!state) return false;
    let problem: string | null = null;
    if (this.io.isStuck(targetId)) problem = 'io_timeout';
    else {
      try {
        const marker = await state.backend.probeMarker();
        if (marker === null) problem = 'marker_missing';
        else if (marker !== state.row.id) problem = 'marker_mismatch';
        else if (state.problem) {
          await state.backend.init();
          state.device = await state.backend.device();
        }
      } catch (error) {
        if (isBusy(error)) return state.problem === null && !this.io.isStuck(targetId);
        problem = this.io.isStuck(targetId) ? 'io_timeout' : 'root_unavailable';
      }
    }
    if (problem && problem !== state.problem) {
      this.log.error({ targetId, problem }, 'storage target unavailable');
    }
    if (!problem && state.problem) {
      this.log.warn({ targetId, was: state.problem }, 'storage target available again');
    }
    state.problem = problem;
    return problem === null;
  }

  /** Vuelve a sondear los destinos marcados como no disponibles (se recuperan si responden). */
  async recheckUnavailable(): Promise<void> {
    for (const [id, state] of this.targets) {
      if (state.problem || this.io.isStuck(id)) await this.probe(id);
    }
  }

  /** ¿El destino está cargado, con su marcador y respondiendo? */
  isAvailable(targetId: string): boolean {
    const state = this.targets.get(targetId);
    return Boolean(state && !state.problem && !this.io.isStuck(targetId));
  }

  /** Fila y sistema de archivos de un destino cargado (o null). */
  targetInfo(targetId: string): { row: TargetRow; device: number | null } | null {
    const state = this.targets.get(targetId);
    return state ? { row: state.row, device: state.device } : null;
  }

  /** Todos los destinos cargados. */
  loadedTargets(): { row: TargetRow; device: number | null; available: boolean }[] {
    return [...this.targets.values()].map((t) => ({
      row: t.row,
      device: t.device,
      available: this.isAvailable(t.row.id),
    }));
  }

  // --- Pool (change 18) ------------------------------------------------------------------------

  /** Pool vigente; dentro de una transacción, pasa `db` = `tx` (nunca otra conexión del pool). */
  async getPool(db?: Db): Promise<StoragePool> {
    const parsed = storagePoolSchema.safeParse(await this.settings.get(STORAGE_POOL_KEY, db));
    return parsed.success ? parsed.data : DEFAULT_STORAGE_POOL;
  }

  /** Guarda el pool; con `tx`, dentro de esa transacción (aplicar es todo o nada, L5). */
  async setPool(pool: StoragePool, tx?: Tx): Promise<StoragePool> {
    const value = storagePoolSchema.parse(pool);
    if (tx) {
      await tx
        .insert(instanceSettings)
        .values({ key: STORAGE_POOL_KEY, value })
        .onConflictDoUpdate({
          target: instanceSettings.key,
          set: { value, updatedAt: new Date() },
        });
    } else {
      await this.settings.set(STORAGE_POOL_KEY, value);
    }
    return value;
  }

  /** SHA-256 de referencia de un blob (o null). */
  async storedHash(id: string, db: Db = this.db): Promise<string | null> {
    const [row] = await db
      .select({ h: blobHashes.sha256 })
      .from(blobHashes)
      .where(eq(blobHashes.objectId, id));
    return row?.h ?? null;
  }

  /**
   * Guarda el SHA-256 de referencia de un blob (M1): al publicarlo (subida, importación, derivado,
   * copia) o confirmado con dos lecturas que coinciden. Nunca sustituye uno existente.
   */
  async saveHash(id: string, sha256: string, db: Db = this.db): Promise<void> {
    await db.insert(blobHashes).values({ objectId: id, sha256 }).onConflictDoNothing();
  }

  /**
   * Calcula en segundo plano el SHA-256 de referencia de un blob recién publicado (una subida): su
   * única copia, recién escrita, leída dos veces (deben coincidir). Fuera de la petición para no alargar la respuesta de archivos de
   * varios GB (un socket sin bytes 90 s se cierra, D-033). Si el proceso cae antes, el resumen se
   * fija después con dos lecturas que coincidan (D-035).
   */
  queueHash(targetId: string, id: string, size: number): void {
    if (this.hashQueue.length >= 10_000) return;
    this.hashQueue.push({ targetId, id, size });
    this.hashing ??= this.drainHashQueue().finally(() => {
      this.hashing = null;
    });
  }

  /** Espera a que se calculen los resúmenes pendientes (pruebas y cierre). */
  async hashesIdle(): Promise<void> {
    while (this.hashing) await this.hashing;
  }

  private async drainHashQueue(): Promise<void> {
    for (let item = this.hashQueue.shift(); item; item = this.hashQueue.shift()) {
      const { targetId, id, size } = item;
      try {
        if (await this.storedHash(id)) continue;
        // Solo si sigue siendo la copia principal en ese destino y no hay réplicas aún.
        if (!(await this.isLive(targetId, id))) continue;
        if ((await this.replicasOf(id)).length > 0) continue;
        // Dos lecturas que coinciden (como cualquier referencia, M1): una lectura pasajera mala
        // no se convierte en referencia; si difieren no se guarda (se fijará más tarde).
        const digest = await this.hashObject(targetId, id, size);
        if (!digest) continue;
        const again = await this.hashObject(targetId, id, size);
        if (again === digest) await this.saveHash(id, digest);
        else this.log.warn({ objectId: id, targetId }, 'blob hash reads disagree');
      } catch (error) {
        this.log.warn({ err: safeError(error), objectId: id, targetId }, 'blob hash failed');
      }
    }
  }

  /**
   * SHA-256 de un objeto leído por trozos con plazo (al publicar una subida: la única copia, recién
   * escrita). null si no existe o no mide `size`.
   */
  async hashObject(targetId: string, id: string, size: number): Promise<string | null> {
    const backend = this.backend(targetId);
    const file = await backend.openFile(id);
    const hash = createHash('sha256');
    try {
      if (file.size !== size) return null;
      for (let off = 0; off < size; off += HASH_PIECE_BYTES) {
        const n = Math.min(HASH_PIECE_BYTES, size - off);
        const at = off;
        const buf = await this.io.run(targetId, () => file.read(at, n));
        if (buf.length !== n) return null;
        hash.update(buf);
      }
    } finally {
      await this.io
        .run(targetId, () => file.close())
        .catch(() => {
          void file.close().catch(() => undefined);
        });
    }
    return hash.digest('hex');
  }

  /** Copias que debe tener cada blob con el pool actual. */
  async desiredCopies(): Promise<number> {
    const pool = await this.getPool();
    return pool.mode === 'mirror' ? pool.copies : 1;
  }

  /**
   * Estado de colocación de los destinos (para escribir, replicar o reequilibrar): solo los
   * disponibles; con `members`, solo los miembros activos del pool. `headroom` descuenta el mínimo
   * libre y lo reservado sin escribir en el mismo sistema de archivos.
   */
  async placementCandidates(
    opts: {
      members?: boolean;
      limits?: StorageLimits;
      db?: Db;
      /** Espacio ya leído (sin E/S aquí): los destinos sin lectura válida quedan fuera. */
      space?: SpaceSample;
    } = {},
  ): Promise<PlacementCandidate[]> {
    const limits = opts.limits ?? (await this.getLimits());
    const usage = await this.usageByTarget(opts.db ?? this.db);
    const pendingByDevice = new Map<number, number>();
    for (const t of this.targets.values()) {
      if (t.device === null) continue;
      const pending = usage.get(t.row.id)?.pending ?? 0;
      pendingByDevice.set(t.device, (pendingByDevice.get(t.device) ?? 0) + pending);
    }
    const out: PlacementCandidate[] = [];
    for (const t of this.targets.values()) {
      if (!this.isAvailable(t.row.id)) continue;
      if (opts.members && (t.row.status !== 'active' || !t.row.poolMember)) continue;
      let free: number;
      if (opts.space) {
        const sampled = opts.space.get(t.row.id);
        if (typeof sampled !== 'number') continue;
        free = sampled;
      } else {
        try {
          free = (await t.backend.space()).free;
        } catch {
          continue;
        }
      }
      const u = usage.get(t.row.id) ?? { used: 0, pending: 0, replicas: 0 };
      const pending = t.device === null ? u.pending : (pendingByDevice.get(t.device) ?? 0);
      const minFree = t.row.minFreeBytes ?? limits.minFreeBytes;
      out.push({
        id: t.row.id,
        priority: t.row.priority,
        createdAt: t.row.createdAt.getTime(),
        device: t.device,
        headroom: free - pending - minFree,
        capacityLeft: t.row.capacityBytes === null ? null : t.row.capacityBytes - u.used,
      });
    }
    return out;
  }

  /**
   * Espacio libre de los destinos disponibles (con `members`, solo los miembros activos del pool),
   * leído con la espera de turno corta de las peticiones interactivas y **fuera** de `RESERVE_LOCK`
   * (D-036): con la cola de E/S llena, una reserva no retiene el bloqueo global esperando turno.
   * Las lecturas simultáneas del mismo destino comparten una sola llamada.
   */
  async sampleSpace(opts: { members?: boolean } = {}): Promise<SpaceSample> {
    const out: SpaceSample = new Map();
    await Promise.all(
      [...this.targets.values()].map(async (t) => {
        if (!this.isAvailable(t.row.id)) return;
        if (opts.members && (t.row.status !== 'active' || !t.row.poolMember)) return;
        let read = this.spaceReads.get(t.row.id);
        if (!read) {
          read = t.backend
            .interactive()
            .space()
            .then((info) => info.free)
            .finally(() => this.spaceReads.delete(t.row.id));
          this.spaceReads.set(t.row.id, read);
        }
        try {
          out.set(t.row.id, await read);
        } catch (error) {
          out.set(t.row.id, isBusy(error) ? 'busy' : 'error');
        }
      }),
    );
    return out;
  }

  // --- Lecturas con copias (change 18) ---------------------------------------------------------

  private badKey(targetId: string, id: string): string {
    return `${targetId}:${id}`;
  }

  /** Anota una copia mala (se evita al leer y se avisa para repararla). */
  reportBadCopy(bad: BadCopy): void {
    const key = this.badKey(bad.targetId, bad.id);
    if (this.badCopies.has(key)) return;
    if (this.badCopies.size >= 10_000) return;
    this.badCopies.set(key, bad);
    this.log.warn(
      { objectId: bad.id, targetId: bad.targetId, reason: bad.reason },
      'bad blob copy detected',
    );
    this.onBadCopy?.(bad);
  }

  /** La copia ya se reparó (o se descartó): vuelve a leerse. */
  clearBadCopy(targetId: string, id: string): void {
    const key = this.badKey(targetId, id);
    this.badCopies.delete(key);
    this.badRetry.delete(key);
  }

  /**
   * La reparación no se pudo hacer ahora: el siguiente intento espera el doble (10 min, 20 min…,
   * como mucho 24 h), para no releer cada poco una copia que falla siempre.
   */
  deferBadCopy(targetId: string, id: string, now = Date.now()): void {
    const key = this.badKey(targetId, id);
    if (!this.badCopies.has(key)) return;
    const attempts = (this.badRetry.get(key)?.attempts ?? 0) + 1;
    const wait = Math.min(24 * 3600_000, 10 * 60_000 * 2 ** (attempts - 1));
    this.badRetry.set(key, { attempts, next: now + wait });
  }

  /** Copias malas cuya reparación toca ya. */
  pendingBadCopies(now = Date.now()): BadCopy[] {
    return [...this.badCopies.entries()]
      .filter(([key]) => (this.badRetry.get(key)?.next ?? 0) <= now)
      .map(([, bad]) => bad);
  }

  /** Destinos con réplica de un blob. */
  async replicasOf(id: string, db: Db = this.db): Promise<string[]> {
    const rows = await db
      .select({ t: blobReplicas.storageTargetId })
      .from(blobReplicas)
      .where(eq(blobReplicas.objectId, id));
    return rows.map((r) => r.t);
  }

  /**
   * Copia legible de un blob: la principal si existe con el tamaño esperado (y, si hay réplicas,
   * cabecera con su `blobId`); si no, la primera réplica sana. Una copia mala se anota para
   * repararla. Sin ninguna, `unavailable`.
   */
  async locate(
    ref: BlobRef,
    opts: { interactive?: boolean } = {},
  ): Promise<{ targetId: string; backend: GuardedBackend }> {
    const replicas = await this.replicasOf(ref.id);
    const order = [ref.targetId, ...replicas.filter((t) => t !== ref.targetId)];
    let lastError: unknown = new StorageError('unavailable');
    let busy = false;
    for (const targetId of order) {
      if (this.badCopies.has(this.badKey(targetId, ref.id)) && order.length > 1) continue;
      if (!this.isAvailable(targetId)) continue;
      const guarded = this.backend(targetId);
      // Comprobaciones de una descarga: espera de turno corta (503 `server_busy` en segundos).
      const backend = opts.interactive ? guarded.interactive() : guarded;
      try {
        const st = await backend.stat(ref.id);
        if (!st) {
          // ¿Falta el blob o falta el disco entero? Solo lo primero es una copia mala.
          if (await this.probe(targetId)) {
            this.reportBadCopy({ kind: ref.kind, id: ref.id, targetId, reason: 'missing' });
          }
          continue;
        }
        if (st.size !== ref.size) {
          this.reportBadCopy({ kind: ref.kind, id: ref.id, targetId, reason: 'size' });
          continue;
        }
        if (replicas.length > 0 && ref.blobId && ref.size >= HEADER_PROBE_BYTES) {
          const head = await backend.readRange(ref.id, 0, HEADER_PROBE_BYTES);
          if (!headerMatches(head, ref.blobId)) {
            this.reportBadCopy({ kind: ref.kind, id: ref.id, targetId, reason: 'header' });
            continue;
          }
        }
        // El flujo de la descarga usa la espera normal: ya empezado, mejor lento que cortado.
        return { targetId, backend: guarded };
      } catch (error) {
        lastError = error;
        // Sin turno de E/S (carga): ni se sondea ni se marca nada; se prueba la siguiente copia.
        if (isBusy(error)) {
          busy = true;
          continue;
        }
        await this.probe(targetId);
      }
    }
    // Si alguna copia solo estaba ocupada, el cliente puede reintentar (503 `server_busy`).
    if (busy) throw new StorageError('busy', 'storage io busy');
    if (lastError instanceof StorageError && lastError.code !== 'unavailable') {
      throw new StorageError('unavailable');
    }
    throw lastError instanceof StorageError ? lastError : new StorageError('unavailable');
  }

  /**
   * Ejecuta `fn` en exclusión con los demás cambios físicos de blobs del proceso (cola de borrado
   * y migración): así un borrado pendiente nunca alcanza una copia recién publicada en la misma
   * ruta de destino (D-035).
   */
  withBlobLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.blobChain.then(fn);
    this.blobChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  /** ¿Alguna fila (principal o réplica) usa el objeto `id` en el destino `targetId`? */
  async isLive(targetId: string, id: string, db: Db = this.db): Promise<boolean> {
    const live = await db
      .select({ id: fileVersions.id })
      .from(fileVersions)
      .where(and(eq(fileVersions.id, id), eq(fileVersions.storageTargetId, targetId)))
      .limit(1);
    if (live.length > 0) return true;
    const liveDerivative = await db
      .select({ id: derivatives.id })
      .from(derivatives)
      .where(and(eq(derivatives.id, id), eq(derivatives.storageTargetId, targetId)))
      .limit(1);
    if (liveDerivative.length > 0) return true;
    const replica = await db
      .select({ id: blobReplicas.objectId })
      .from(blobReplicas)
      .where(and(eq(blobReplicas.objectId, id), eq(blobReplicas.storageTargetId, targetId)))
      .limit(1);
    return replica.length > 0;
  }

  // --- Contabilidad ----------------------------------------------------------------------------

  /**
   * Bytes cifrados de un usuario: versiones completas + en subida, incluida la papelera, y sus
   * derivados cifrados (miniaturas y vistas previas, change 13).
   */
  async userUsage(userId: string, db: Db = this.db): Promise<number> {
    const [row] = await db
      .select({ bytes: sql<string>`coalesce(sum(${fileVersions.cipherSize}), 0)` })
      .from(fileVersions)
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .where(eq(nodes.ownerId, userId));
    const [deriv] = await db
      .select({ bytes: sql<string>`coalesce(sum(${derivatives.cipherSize}), 0)` })
      .from(derivatives)
      .innerJoin(fileVersions, eq(fileVersions.id, derivatives.versionId))
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .where(eq(nodes.ownerId, userId));
    return Number(row?.bytes ?? 0) + Number(deriv?.bytes ?? 0);
  }

  async usageByUser(db: Db = this.db): Promise<Map<string, number>> {
    const rows = await db
      .select({
        userId: nodes.ownerId,
        bytes: sql<string>`coalesce(sum(${fileVersions.cipherSize}), 0)`,
      })
      .from(fileVersions)
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .groupBy(nodes.ownerId);
    const deriv = await db
      .select({
        userId: nodes.ownerId,
        bytes: sql<string>`coalesce(sum(${derivatives.cipherSize}), 0)`,
      })
      .from(derivatives)
      .innerJoin(fileVersions, eq(fileVersions.id, derivatives.versionId))
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .groupBy(nodes.ownerId);
    const out = new Map(rows.map((r) => [r.userId, Number(r.bytes)]));
    for (const d of deriv) out.set(d.userId, (out.get(d.userId) ?? 0) + Number(d.bytes));
    return out;
  }

  /** Bytes de metadatos cifrados (enc_meta + wrapped_key) por usuario: informativo para el admin. */
  async metadataUsageByUser(db: Db = this.db): Promise<Map<string, number>> {
    const rows = await db
      .select({
        userId: nodes.ownerId,
        bytes: sql<string>`coalesce(sum(octet_length(${nodes.encMeta}) + octet_length(${nodes.wrappedKey})), 0)`,
      })
      .from(nodes)
      .groupBy(nodes.ownerId);
    return new Map(rows.map((r) => [r.userId, Number(r.bytes)]));
  }

  async globalUsage(db: Db = this.db): Promise<number> {
    const [row] = await db
      .select({ bytes: sql<string>`coalesce(sum(${fileVersions.cipherSize}), 0)` })
      .from(fileVersions);
    const [deriv] = await db
      .select({ bytes: sql<string>`coalesce(sum(${derivatives.cipherSize}), 0)` })
      .from(derivatives);
    return Number(row?.bytes ?? 0) + Number(deriv?.bytes ?? 0);
  }

  /** Uso por destino: total y la parte aún en subida (reservada pero quizá no escrita). */
  async usageByTarget(
    db: Db = this.db,
  ): Promise<Map<string, { used: number; pending: number; replicas: number }>> {
    const rows = await db
      .select({
        targetId: fileVersions.storageTargetId,
        used: sql<string>`coalesce(sum(${fileVersions.cipherSize}), 0)`,
        pending: sql<string>`coalesce(sum(${fileVersions.cipherSize}) filter (where ${fileVersions.status} = 'uploading'), 0)`,
      })
      .from(fileVersions)
      .groupBy(fileVersions.storageTargetId);
    const out = new Map(
      rows.map((r) => [
        r.targetId,
        { used: Number(r.used), pending: Number(r.pending), replicas: 0 },
      ]),
    );
    const deriv = await db
      .select({
        targetId: derivatives.storageTargetId,
        used: sql<string>`coalesce(sum(${derivatives.cipherSize}), 0)`,
      })
      .from(derivatives)
      .groupBy(derivatives.storageTargetId);
    for (const d of deriv) {
      const cur = out.get(d.targetId) ?? { used: 0, pending: 0, replicas: 0 };
      out.set(d.targetId, { ...cur, used: cur.used + Number(d.used) });
    }
    // Réplicas (change 18): ocupan espacio físico en su destino (cuentan para su capacidad).
    const reps = await db
      .select({
        targetId: blobReplicas.storageTargetId,
        used: sql<string>`coalesce(sum(${blobReplicas.size}), 0)`,
      })
      .from(blobReplicas)
      .groupBy(blobReplicas.storageTargetId);
    for (const r of reps) {
      const cur = out.get(r.targetId) ?? { used: 0, pending: 0, replicas: 0 };
      out.set(r.targetId, {
        ...cur,
        used: cur.used + Number(r.used),
        replicas: cur.replicas + Number(r.used),
      });
    }
    return out;
  }

  // --- Reservas --------------------------------------------------------------------------------

  /**
   * Reserva `bytes` para un objeto nuevo dentro de `tx` (el llamador inserta la fila de
   * `file_versions` en la misma transacción, bajo el mismo bloqueo). Comprueba, en orden:
   * tope global, cuota del usuario (change 07: `quota_exceeded` con las cifras) y un destino activo con espacio: tras escribir
   * debe quedar al menos el espacio libre mínimo, descontando lo reservado y aún no escrito.
   */
  async reserve(
    tx: Tx,
    input: {
      userId: string;
      bytes: number;
      objectId: string;
      actorId?: string;
      /** Destino ya elegido (y escrito) fuera del bloqueo: se usa si sigue siendo válido. */
      preferTargetId?: string;
    },
  ): Promise<Reservation> {
    if (!Number.isSafeInteger(input.bytes) || input.bytes < 0) throw new RangeError('bytes');
    const storagePath = objectRelPath(input.objectId);
    // Espacio libre (E/S de disco) ANTES del bloqueo global y con la espera corta (D-036): bajo el
    // bloqueo solo hay consultas a la BD. La contabilidad que decide (tope global, cuota, mínimo
    // libre con lo pendiente) se lee después, con el bloqueo tomado; un statfs de hace unos
    // segundos es aceptable porque lo reservado sin escribir se descuenta desde la BD.
    const space = await this.sampleSpace({ members: true });
    await tx.execute(sql`select pg_advisory_xact_lock(${RESERVE_LOCK})`);
    // Todo con `tx`, nunca con el pool: con el bloqueo tomado, pedir otra conexión no volvía
    // cuando las demás esperaban este mismo bloqueo (prueba de carga, change 16: el servidor
    // quedaba colgado con 10 subidas a la vez).
    const limits = await this.getLimits(tx);
    const policy = this.quota ? undefined : await this.getPolicy(tx);
    const used = await this.globalUsage(tx);
    if (used + input.bytes > limits.maxBytes) {
      throw new StorageError('insufficient_storage', 'global cap reached');
    }
    // Bajo RESERVE_LOCK: dos reservas del mismo usuario no pueden pasar la cuota a la vez.
    const userUsed = await this.userUsage(input.userId, tx);
    try {
      if (this.quota) {
        await this.quota(tx, { userId: input.userId, bytes: input.bytes, usedBytes: userUsed });
      } else {
        const quota = await this.quotaOf(input.userId, tx, policy);
        if (quota !== null && userUsed + input.bytes > quota) {
          throw new QuotaExceededError(quota, userUsed);
        }
      }
    } catch (error) {
      // La cuota es del propietario del destino (D-023); si sube otro (un editor, change 10), el
      // error no lleva las cifras del propietario.
      if (error instanceof QuotaExceededError && input.actorId && input.actorId !== input.userId) {
        throw new QuotaExceededError(error.quotaBytes, error.usedBytes, false, input.actorId);
      }
      throw error;
    }
    const target = await this.pickTarget(tx, input.bytes, limits, space, input.preferTargetId);
    return { targetId: target.id, objectId: input.objectId, storagePath };
  }

  /**
   * Destino para escribir `bytes` antes de reservar (sin bloqueo ni cuota): permite escribir un
   * objeto pequeño fuera de la transacción y dejar dentro solo reservar, renombrar e insertar.
   * `reserve` con `preferTargetId` lo confirma o elige otro si ya no vale.
   */
  async chooseTarget(bytes: number): Promise<string> {
    const limits = await this.getLimits();
    const space = await this.sampleSpace({ members: true });
    return (await this.pickTarget(this.db, bytes, limits, space)).id;
  }

  /**
   * Destino para una escritura nueva según el modo del pool (change 18): entre los miembros activos
   * y disponibles que admitan `bytes` sin bajar del espacio libre mínimo (lo reservado y aún no
   * escrito se descuenta por sistema de archivos) ni pasar su capacidad. `spread` y `mirror`
   * (copia principal; las réplicas las crea el trabajador) eligen el de más espacio útil; `fill`, el
   * de mayor prioridad. Los destinos aislados no reciben escrituras nuevas. Sin E/S: el espacio
   * libre llega ya leído en `space` (`sampleSpace`). Si no cabe en ninguno y algún miembro solo
   * estaba ocupado (sin turno de E/S), es `busy` (503 `server_busy`, reintentable): no se toma
   * por un destino caído ni por falta de espacio.
   */
  private async pickTarget(
    db: Db,
    bytes: number,
    limits: StorageLimits,
    space: SpaceSample,
    preferId?: string,
  ): Promise<TargetRow> {
    const pool = await this.getPool(db);
    const candidates = await this.placementCandidates({ members: true, limits, db, space });
    const ranked = rankForWrite(pool.mode, candidates, bytes);
    const best = ranked.find((c) => c.id === preferId) ?? ranked[0];
    if (!best) {
      const busy = [...space].some(([id, v]) => v === 'busy' && this.isAvailable(id));
      if (busy) throw new StorageError('busy', 'storage io busy');
      throw new StorageError(
        candidates.length === 0 ? 'unavailable' : 'insufficient_storage',
        'no storage target can take this write',
      );
    }
    return this.targets.get(best.id)!.row;
  }

  // --- Borrado diferido ------------------------------------------------------------------------

  /** Encola el borrado físico de los objetos de estas versiones (en la transacción del borrado). */
  async enqueueVersionBlobs(tx: Tx, versions: { id: string; storageTargetId: string }[]) {
    if (versions.length === 0) return;
    await tx
      .insert(blobDeletions)
      .values(versions.map((v) => ({ storageTargetId: v.storageTargetId, objectId: v.id })));
  }

  /** Vacía la cola de borrado (un solo proceso a la vez); devuelve cuántos objetos borró. */
  processDeletions(limit = 500, now = Date.now()): Promise<number> {
    this.deleting ??= this.runDeletions(limit, now).finally(() => {
      this.deleting = null;
    });
    return this.deleting;
  }

  private async runDeletions(limit: number, now: number): Promise<number> {
    // Con un respaldo en curso (bloqueo exclusivo del change 08) no se borra nada: las filas
    // esperan. La lectura de la cola se hace con el bloqueo compartido tomado, así que todo lo que
    // se lee aquí se encoló antes de la instantánea de cualquier respaldo posterior.
    const rows = await this.db.transaction(async (tx) => {
      const gate = await tx.execute<{ ok: boolean }>(
        sql`select pg_try_advisory_xact_lock_shared(${BACKUP_GATE_LOCK}) as ok`,
      );
      if (!gate[0]?.ok) return null;
      return tx
        .select()
        .from(blobDeletions)
        .where(
          and(
            lt(blobDeletions.attempts, MAX_DELETE_ATTEMPTS),
            or(isNull(blobDeletions.notBefore), lte(blobDeletions.notBefore, new Date(now))),
          ),
        )
        .orderBy(asc(blobDeletions.id))
        .limit(limit);
    });
    if (rows === null) return 0;
    let removed = 0;
    for (const row of rows) {
      if (!this.isAvailable(row.storageTargetId)) continue; // el destino volverá; la fila espera
      const state = this.targets.get(row.storageTargetId)!;
      await this.withBlobLock(async () => {
        try {
          // Defensa: nunca borrar un objeto que alguna fila (versión, derivado o réplica) use.
          const live = await this.isLive(row.storageTargetId, row.objectId);
          // Y si es la copia de un blob vivo en otro destino (réplica o copia vaciada), solo si
          // ahora mismo queda otra copia presente, de su tamaño y con su cabecera (LF): la
          // principal pudo desaparecer entre la comprobación del trabajo y este borrado.
          if (!live && !(await this.otherCopyPresent(row.storageTargetId, row.objectId))) {
            // Se aplaza sin contar intento (nunca se aparca por esto): 10 min, 20…, máx. 24 h.
            const deferMs = Math.min((row.deferMs ?? 5 * 60_000) * 2, 24 * 3600_000);
            await this.db
              .update(blobDeletions)
              .set({ notBefore: new Date(now + deferMs), deferMs })
              .where(eq(blobDeletions.id, row.id));
            this.log.warn(
              { targetId: row.storageTargetId, objectId: row.objectId, deferMs },
              'blob deletion deferred: no other present copy',
            );
            return;
          }
          if (!live && (await state.backend.remove(row.objectId))) removed++;
          await this.db.delete(blobDeletions).where(eq(blobDeletions.id, row.id));
          this.clearBadCopy(row.storageTargetId, row.objectId);
        } catch (error) {
          const attempts = row.attempts + 1;
          const info = {
            err: safeError(error),
            targetId: row.storageTargetId,
            objectId: row.objectId,
            attempts,
          };
          // Tras el tope la fila queda aparcada (no se reintenta) para revisión manual.
          if (attempts >= MAX_DELETE_ATTEMPTS) this.log.error(info, 'blob deletion parked');
          else this.log.warn(info, 'blob deletion failed');
          await this.db
            .update(blobDeletions)
            .set({ attempts: sql`${blobDeletions.attempts} + 1` })
            .where(eq(blobDeletions.id, row.id));
        }
      });
    }
    return removed;
  }

  /**
   * Si `id` es un blob vivo (versión completa o derivado), ¿hay otra copia fuera de `targetId`
   * presente, de su tamaño y con su cabecera? Si no es un blob vivo, true (nada que proteger).
   */
  private async otherCopyPresent(targetId: string, id: string): Promise<boolean> {
    const [v] = await this.db
      .select({
        t: fileVersions.storageTargetId,
        size: fileVersions.cipherSize,
        b: fileVersions.blobId,
      })
      .from(fileVersions)
      .where(and(eq(fileVersions.id, id), eq(fileVersions.status, 'complete')));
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
          .where(eq(derivatives.id, id));
    const blob = v ?? d;
    if (!blob) return true;
    const copies = [blob.t, ...(await this.replicasOf(id))].filter((t) => t !== targetId);
    for (const t of new Set(copies)) {
      if (!this.isAvailable(t)) continue;
      try {
        const backend = this.backend(t);
        const st = await backend.stat(id);
        if (!st || st.size !== blob.size) continue;
        if (blob.size >= HEADER_PROBE_BYTES) {
          const head = await backend.readRange(id, 0, HEADER_PROBE_BYTES);
          if (!headerMatches(head, blob.b)) continue;
        }
        return true;
      } catch {
        // Ilegible ahora: no cuenta.
      }
    }
    return false;
  }

  /** Borra temporales huérfanos de todos los destinos disponibles. */
  async sweepTemps(olderThanMs: number, now = Date.now()): Promise<number> {
    const keep = await this.activeTemps();
    let removed = 0;
    for (const t of this.targets.values()) {
      if (!this.isAvailable(t.row.id)) continue;
      try {
        removed += await t.backend.sweepTemps(olderThanMs, keep, now);
      } catch (error) {
        this.log.warn({ err: safeError(error), targetId: t.row.id }, 'temp sweep failed');
      }
    }
    return removed;
  }

  /**
   * Versiones `uploading` abandonadas (más antiguas que `uploadTtlMs`): borra la fila y encola su
   * objeto (si llegó a publicarse). Toma el bloqueo del propietario como cualquier escritura en
   * `file_versions`. El 05 debe mantener sus subidas vivas por debajo de este plazo.
   */
  async expireUploads(now = Date.now()): Promise<number> {
    const cutoff = new Date(now - this.uploadTtlMs);
    const stale = await this.db
      .select({ id: fileVersions.id, nodeId: fileVersions.nodeId, ownerId: nodes.ownerId })
      .from(fileVersions)
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .where(and(eq(fileVersions.status, 'uploading'), lt(fileVersions.createdAt, cutoff)))
      .limit(500);
    let expired = 0;
    for (const v of stale) {
      await this.db.transaction(async (tx) => {
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${v.ownerId}::text, 4))`,
        );
        const rows = await tx
          .delete(fileVersions)
          .where(and(eq(fileVersions.id, v.id), eq(fileVersions.status, 'uploading')))
          .returning({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId });
        await this.enqueueVersionBlobs(tx, rows);
        // Un nodo de archivo creado por una subida que nunca terminó se borra con lápida.
        if (rows.length > 0) await dropEmptyFileNode(tx, v.nodeId);
        expired += rows.length;
      });
    }
    return expired;
  }

  /**
   * Trabajo periódico: subidas abandonadas, cola de borrado y temporales sin escribir desde hace
   * más de 24 h (cada escritura de trozos actualiza el mtime del temporal).
   */
  async maintenance(
    now = Date.now(),
  ): Promise<{ expired: number; deleted: number; temps: number }> {
    const expired = await this.expireUploads(now);
    const deleted = await this.processDeletions();
    const temps = await this.sweepTemps(24 * 3600_000, now);
    return { expired, deleted, temps };
  }

  // --- Administración --------------------------------------------------------------------------

  /** Comprobaciones de `validateNewRoot` que no escriben nada (también para el diagnóstico). */
  async validateRootShape(rootPath: string, db: Db = this.db): Promise<string> {
    if (!isAbsolute(rootPath) || rootPath.includes('\0')) {
      throw new StorageError('invalid_root', 'must be an absolute path');
    }
    // Toda llamada a `fs` con plazo (M2): una ruta en un disco colgado no bloquea el panel.
    const fsRun = <T>(path: string, fn: () => Promise<T>) => this.io.run(`path:${path}`, fn);
    let real: string;
    try {
      real = await fsRun(rootPath, () => realpath(resolve(rootPath)));
    } catch (error) {
      if (error instanceof StorageError) throw new StorageError('invalid_root', 'not responding');
      throw new StorageError('invalid_root', 'does not exist');
    }
    if (!(await fsRun(real, () => lstat(real))).isDirectory())
      throw new StorageError('invalid_root', 'not a directory');
    if (real === '/') throw new StorageError('invalid_root', 'cannot be the filesystem root');
    const within = (o: string) => isWithin(o, real) || isWithin(real, o);
    /** `resolved`: ruta ya resuelta al guardarla (destinos, respaldos): sin tocar su disco. */
    const overlaps = async (other: string, resolved = false) => {
      const candidates = new Set([resolve(other)]);
      if (!resolved) {
        try {
          candidates.add(await fsRun(other, () => realpath(other)));
        } catch {
          // inexistente o sin respuesta: basta con la ruta normalizada
        }
      }
      return [...candidates].some(within);
    };
    for (const denied of this.denyPaths) {
      if (await overlaps(denied)) throw new StorageError('invalid_root', 'system path');
    }
    if (await overlaps(this.appDir))
      throw new StorageError('invalid_root', 'application directory');
    if (await overlaps(this.defaults.root)) {
      throw new StorageError('invalid_root', 'overlaps the default storage root');
    }
    if (this.disksRoot) await this.checkDisksRoot(real);
    for (const root of this.importRoots) {
      if (await overlaps(root)) throw new StorageError('invalid_root', 'overlaps an import root');
    }
    for (const t of await db.select().from(storageTargets)) {
      if (await overlaps(t.rootPath, true)) {
        throw new StorageError('invalid_root', 'overlaps another storage target');
      }
    }
    // Ni dentro ni conteniendo un destino de respaldo (change 08), y viceversa.
    for (const d of await db.select().from(backupDestinations)) {
      if (await overlaps(d.rootPath, true)) {
        throw new StorageError('invalid_root', 'overlaps a backup destination');
      }
    }
    return real;
  }

  /** `st_dev` de una ruta, con plazo (M2). */
  private deviceOf(path: string): Promise<number> {
    return this.io.run(`path:${path}`, () => this.statDev(path));
  }

  /** Raíz de discos resuelta (`realpath`, con plazo) o, si no existe, su ruta normalizada. */
  private async disksRootReal(): Promise<string> {
    const root = this.disksRoot!;
    try {
      return await this.io.run(`path:${root}`, () => realpath(root));
    } catch (error) {
      if (error instanceof StorageError) throw new StorageError('invalid_root', 'not responding');
      return root;
    }
  }

  /**
   * Una raíz con la raíz de discos (D-039): ni ella misma ni algo que la contenga; dentro, solo si
   * está en otro sistema de archivos que la raíz de discos (un disco montado). Un subdirectorio sin
   * montar está en el disco del sistema: escribir ahí podría llenarlo, así que se rechaza.
   */
  private async checkDisksRoot(real: string): Promise<void> {
    const root = await this.disksRootReal();
    if (isWithin(real, root)) throw new StorageError('invalid_root', 'overlaps the disks root');
    if (!isWithin(root, real)) return;
    let mounted: boolean;
    try {
      mounted = (await this.deviceOf(real)) !== (await this.deviceOf(root));
    } catch (error) {
      if (error instanceof StorageError) throw new StorageError('invalid_root', 'not responding');
      throw new StorageError('invalid_root', 'does not exist');
    }
    if (!mounted) throw new StorageError('invalid_root', 'not mounted');
  }

  /**
   * Valida la raíz de un destino nuevo y devuelve su ruta resuelta (`realpath`, que es la que se
   * guarda): absoluta, existente, directorio, distinta de `/`, sin solaparse (ni dentro ni
   * conteniéndolo) con otro destino, con la raíz por defecto, con el directorio de la app ni con
   * rutas del sistema denegadas, y escribible.
   */
  async validateNewRoot(rootPath: string, db: Db = this.db): Promise<string> {
    const real = await this.validateRootShape(rootPath, db);
    const probe = join(real, `.fd-probe-${randomBytes(8).toString('hex')}`);
    try {
      await this.io.run(`path:${real}`, async () => {
        const fh = await open(
          probe,
          fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY | (fsc.O_NOFOLLOW ?? 0),
          0o600,
        );
        try {
          await fh.writeFile('probe');
          await fh.sync();
        } finally {
          await fh.close();
        }
        await unlink(probe);
      });
    } catch {
      throw new StorageError('invalid_root', 'not writable');
    }
    return real;
  }

  /**
   * Rutas con las que una fuente de importación (change 17) no puede solaparse: las del sistema y
   * las denegadas (`deny`), y las de la app, la raíz por defecto, los destinos y los de respaldo
   * (`data`: leer de ahí importaría datos cifrados o del propio servicio).
   */
  async protectedRoots(db: Db = this.db): Promise<{ deny: string[]; data: string[] }> {
    const data = [this.appDir, this.defaults.root];
    for (const t of await db.select({ root: storageTargets.rootPath }).from(storageTargets)) {
      data.push(t.root);
    }
    for (const d of await db
      .select({ root: backupDestinations.rootPath })
      .from(backupDestinations)) {
      data.push(d.root);
    }
    return { deny: [...this.denyPaths], data };
  }

  /** Toma el bloqueo de altas de destinos dentro de `tx` (destinos de respaldo, change 08). */
  async lockRoots(tx: Tx): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(${RESERVE_LOCK})`);
  }

  /**
   * Alta de un destino bajo el bloqueo global de reservas (dos altas concurrentes no pueden
   * solaparse). El marcador se comprueba antes de crear nada en la raíz; si algo falla tras
   * escribirlo, se deshace (marcador y `tmp/`).
   */
  async createTarget(input: {
    name: string;
    rootPath: string;
    status?: TargetRow['status'];
    priority?: number;
    minFreeBytes?: number | null;
    capacityBytes?: number | null;
    poolMember?: boolean;
  }): Promise<TargetRow> {
    let backend: StorageBackend | null = null;
    let wroteMarker = false;
    try {
      const row = await this.db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(${RESERVE_LOCK})`);
        const rootPath = await this.validateNewRoot(input.rootPath, tx);
        backend = this.makeBackend(rootPath);
        if ((await backend.probeMarker()) !== null) {
          // Un marcador indica que el directorio ya es (o fue) destino de alguna instancia.
          throw new StorageError('invalid_root', 'directory already belongs to a storage target');
        }
        if ((await readBackupMarker(rootPath)) !== null) {
          throw new StorageError('invalid_root', 'directory is a backup destination');
        }
        const [created] = await tx
          .insert(storageTargets)
          .values({
            name: input.name,
            rootPath,
            status: input.status ?? 'active',
            priority: input.priority ?? 0,
            minFreeBytes: input.minFreeBytes ?? null,
            capacityBytes: input.capacityBytes ?? null,
            poolMember: input.poolMember ?? true,
          })
          .returning();
        await backend.init();
        await backend.writeMarker(created!.id);
        wroteMarker = true;
        return created!;
      });
      await this.refresh();
      return row;
    } catch (error) {
      if (backend && wroteMarker)
        await (backend as StorageBackend).abandon().catch(() => undefined);
      throw error;
    }
  }

  async updateTarget(
    id: string,
    patch: Partial<
      Pick<
        TargetRow,
        'name' | 'status' | 'priority' | 'minFreeBytes' | 'capacityBytes' | 'poolMember'
      >
    >,
  ): Promise<TargetRow | null> {
    const [row] = await this.db
      .update(storageTargets)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(storageTargets.id, id))
      .returning();
    await this.refresh();
    return row ?? null;
  }

  /**
   * Blobs con menos copias de las que pide el pool (principal + réplicas). Cuenta solo blobs
   * completos; las réplicas en destinos que no son miembros activos no cuentan.
   */
  async missingCopies(copies?: number, db: Db = this.db): Promise<number> {
    const want = copies ?? (await this.desiredCopies());
    if (want <= 1) return 0;
    // Copias en sistemas de archivos distintos (M2): la principal y las réplicas en miembros
    // activos, contadas por la clave de dispositivo de cada destino (desconocido = el destino).
    const keys = [...this.targets.keys()].map((t) => sql`(${t}::uuid, ${this.deviceKey(t)})`);
    const dev =
      keys.length > 0
        ? sql`select * from (values ${sql.join(keys, sql`, `)}) as v(t, k)`
        : sql`select null::uuid as t, null::text as k where false`;
    const rows = await db.execute<{ n: string }>(sql`
      with dev as (${dev}),
      b as (
        select id, storage_target_id as t from file_versions where status = 'complete'
        union all
        select id, storage_target_id from derivatives
      )
      select count(*)::text as n from b
      where (
        select count(distinct coalesce(d.k, 't:' || c.t::text)) from (
          select b.t as t
          union all
          select r.storage_target_id from blob_replicas r
          join storage_targets st on st.id = r.storage_target_id
          where r.object_id = b.id and st.pool_member and st.status = 'active'
        ) c left join dev d on d.t = c.t
      ) < ${want}`);
    return Number(rows[0]?.n ?? 0);
  }

  /** Estado para el panel: destinos con espacio, uso, pool y verificación. Sin nombres de archivo. */
  async describe() {
    const limits = await this.getLimits();
    const usage = await this.usageByTarget();
    const pool = await this.getPool();
    const targets = [];
    const rows = await this.db
      .select()
      .from(storageTargets)
      .orderBy(desc(storageTargets.priority), asc(storageTargets.createdAt));
    for (const row of rows) {
      const state = this.targets.get(row.id);
      let space: { free: number; total: number } | null = null;
      if (state && this.isAvailable(row.id)) space = await state.backend.space().catch(() => null);
      const u = usage.get(row.id) ?? { used: 0, pending: 0, replicas: 0 };
      const device = state?.device ?? null;
      const verify = verifySummarySchema.safeParse(row.lastVerify);
      targets.push({
        id: row.id,
        name: row.name,
        rootPath: row.rootPath,
        status: row.status,
        priority: row.priority,
        minFreeBytes: row.minFreeBytes,
        capacityBytes: row.capacityBytes,
        available: Boolean(state && this.isAvailable(row.id) && space),
        problem: this.io.isStuck(row.id)
          ? 'io_timeout'
          : (state?.problem ?? (state ? null : 'not_loaded')),
        freeBytes: space?.free ?? null,
        totalBytes: space?.total ?? null,
        usedBytes: u.used,
        pendingBytes: u.pending,
        poolMember: row.poolMember,
        replicaBytes: u.replicas,
        sharesFilesystemWith:
          device === null
            ? []
            : [...this.targets.values()]
                .filter((t) => t.row.id !== row.id && t.device === device)
                .map((t) => t.row.id),
        lastVerifiedAt: row.lastVerifiedAt ? row.lastVerifiedAt.toISOString() : null,
        lastVerify: verify.success ? verify.data : null,
        // Retirado pero con datos (o subidas en curso): aún vaciándose (L1).
        draining: row.status === 'retired' && (u.used > 0 || u.pending > 0),
      });
    }
    const members = await this.placementCandidates({ members: true, limits });
    const copies = pool.mode === 'mirror' ? pool.copies : 1;
    const missing = await this.missingCopies(copies);
    return {
      limits,
      usedBytes: await this.globalUsage(),
      targets,
      pool: {
        ...pool,
        degraded: pool.mode === 'mirror' && (distinctDevices(members) < copies || missing > 0),
        missingCopies: missing,
        usableBytes: usableBytes(members, copies),
      },
    };
  }

  /**
   * Discos bajo la raíz de discos (D-039): subdirectorios inmediatos (no enlaces) con nombre válido,
   * ordenados, como mucho `MAX_DISKS`. `state` dice si la raíz existe y responde.
   */
  async listDisks(): Promise<{
    root: string | null;
    state: StorageWizard['disksRootState'];
    disks: { name: string; path: string }[];
  }> {
    if (!this.disksRoot) return { root: null, state: null, disks: [] };
    const root = this.disksRoot;
    const key = `path:${root}`;
    if (this.io.isStuck(key)) return { root, state: 'not_responding', disks: [] };
    try {
      const real = await this.io.run(key, () => realpath(root));
      if (!(await this.io.run(key, () => lstat(real))).isDirectory()) {
        return { root, state: 'missing', disks: [] };
      }
      const entries = await this.io.run(key, () => readdir(real, { withFileTypes: true }));
      const disks = entries
        .filter((e) => e.isDirectory() && DISK_NAME_RE.test(e.name))
        .map((e) => e.name)
        .sort()
        .slice(0, MAX_DISKS)
        .map((name) => ({ name, path: join(real, name) }));
      return { root, state: 'ok', disks };
    } catch (error) {
      const hung = error instanceof StorageError && error.code === 'unavailable';
      return { root, state: hung ? 'not_responding' : 'missing', disks: [] };
    }
  }

  /** Respuesta del asistente: candidatas y estado de la raíz de discos. */
  async wizard(): Promise<StorageWizard> {
    const disks = await this.listDisks();
    return {
      candidates: await this.candidates(disks.disks),
      disksRoot: disks.root,
      disksRootState: disks.state,
    };
  }

  /**
   * Diagnóstico de solo lectura de las rutas candidatas para el asistente: las de
   * `FD_STORAGE_MOUNTS` y los discos de la raíz de discos (D-039). Existe, es directorio, es un
   * punto de montaje (solo discos), se puede escribir (`access`, sin crear nada), no se solapa con
   * nada protegido, no es ya un destino ni lleva un marcador, y su espacio y sistema de archivos.
   */
  async candidates(disks?: { name: string; path: string }[]): Promise<StorageCandidate[]> {
    const out: StorageCandidate[] = [];
    const targetRows = await this.db.select().from(storageTargets);
    const entries: { name: string; path: string; source: 'mount' | 'disk' }[] = Object.entries(
      this.mounts,
    ).map(([name, path]) => ({ name, path, source: 'mount' }));
    const seen = new Set(entries.map((e) => resolve(e.path)));
    for (const d of disks ?? (await this.listDisks()).disks) {
      if (!seen.has(d.path)) entries.push({ ...d, source: 'disk' });
    }
    let rootDev: number | null | undefined;
    for (const { name, path, source } of entries) {
      const item: StorageCandidate = {
        name,
        path,
        state: 'ready',
        freeBytes: null,
        totalBytes: null,
        sharesFilesystemWith: [],
        source,
        mounted: null,
      };
      out.push(item);
      // Cada llamada con plazo (M2): un disco colgado sale «no responde» sin bloquear el panel.
      const key = source === 'mount' ? `mount:${name}` : `disk:${name}`;
      const fsRun = <T>(fn: () => Promise<T>) => this.io.run(key, fn);
      const hung = (error: unknown) =>
        error instanceof StorageError && error.code === 'unavailable';
      if (this.io.isStuck(key)) {
        item.state = 'not_responding';
        continue;
      }
      let real: string;
      try {
        real = await fsRun(() => realpath(path));
      } catch (error) {
        item.state = hung(error) ? 'not_responding' : 'missing';
        continue;
      }
      try {
        if (!(await fsRun(() => lstat(real))).isDirectory()) {
          item.state = 'not_directory';
          continue;
        }
        const dev = await fsRun(() => this.statDev(real));
        if (source === 'disk') {
          // Un disco sin montar es un directorio vacío en el disco del sistema: ni espacio (sería
          // el del sistema) ni escrituras. Un destino ya dado de alta sale como tal.
          rootDev ??= await this.deviceOf(await this.disksRootReal()).catch(() => null);
          item.mounted = rootDev !== null && dev !== rootDev;
          if (!item.mounted) {
            item.state = targetRows.some((t) => t.rootPath === real) ? 'is_target' : 'not_mounted';
            continue;
          }
        }
        const fs = await fsRun(() => statfs(real));
        item.freeBytes = fs.bavail * fs.bsize;
        item.totalBytes = fs.blocks * fs.bsize;
        item.sharesFilesystemWith = [...this.targets.values()]
          .filter((t) => t.device === dev)
          .map((t) => t.row.id);
      } catch (error) {
        item.state = hung(error) ? 'not_responding' : 'missing';
        continue;
      }
      if (targetRows.some((t) => t.rootPath === real)) {
        item.state = 'is_target';
        continue;
      }
      try {
        await this.validateRootShape(real, this.db);
      } catch (error) {
        const why = error instanceof StorageError ? error.message : '';
        item.state =
          why === 'system path'
            ? 'denied'
            : why === 'not responding'
              ? 'not_responding'
              : why === 'not mounted'
                ? 'not_mounted'
                : 'overlap';
        continue;
      }
      try {
        await fsRun(() => access(real, fsc.W_OK));
      } catch (error) {
        item.state = hung(error) ? 'not_responding' : 'not_writable';
        continue;
      }
      const probe = this.makeBackend(real);
      try {
        if ((await fsRun(() => probe.probeMarker().catch(() => null))) !== null) {
          item.state = 'marked';
          continue;
        }
        if ((await fsRun(() => readBackupMarker(real).catch(() => null))) !== null) {
          item.state = 'marked';
        }
      } catch {
        item.state = 'not_responding';
      }
    }
    return out;
  }

  /**
   * Barrido de copias huérfanas (L4, D-035): objetos de un destino que ninguna fila usa en él (ni
   * versión, en subida o completa, ni derivado, ni réplica), p. ej. réplicas que quedaron tras
   * restaurar un respaldo, que no guarda `blob_replicas`. La edad cuenta desde la primera vez que
   * el barrido lo vio sin usar (`storage_orphans`), no desde el mtime (una copia restaurada
   * conserva el suyo). Pasado `ORPHAN_MIN_AGE_MS`:
   * - si es un blob vivo en otro destino y su contenido coincide con el SHA-256 de referencia, se
   *   adopta como réplica (nunca se borra una copia buena); sin referencia, se deja;
   * - si no, se encola en `blob_deletions`, que vuelve a comprobar bajo el bloqueo de blobs y
   *   respeta los respaldos en curso.
   * Como mucho una vez al día salvo que se fuerce; uno a la vez. Devuelve los encolados.
   */
  sweepOrphans(opts: { now?: number; force?: boolean; minAgeMs?: number } = {}): Promise<number> {
    const now = opts.now ?? Date.now();
    if (this.sweeping) return this.sweeping.then(() => 0);
    if (!opts.force && now - this.lastOrphanSweep < 24 * 3600_000) return Promise.resolve(0);
    this.lastOrphanSweep = now;
    const run = this.sweepOrphansNow(now, opts.minAgeMs ?? ORPHAN_MIN_AGE_MS);
    this.sweeping = run.finally(() => {
      this.sweeping = null;
    });
    return this.sweeping;
  }

  private async sweepOrphansNow(now: number, minAge: number): Promise<number> {
    let queued = 0;
    let adopted = 0;
    const seenAt = new Date(now);
    for (const t of [...this.targets.values()]) {
      const targetId = t.row.id;
      if (!this.isAvailable(targetId)) continue;
      try {
        for (let p = 0; p < 256; p++) {
          const prefix = p.toString(16).padStart(2, '0');
          for (const sub of await t.backend.listObjectDirs(prefix)) {
            const ids = await t.backend.listObjects(prefix, sub);
            for (let i = 0; i < ids.length; i += 500) {
              const r = await this.sweepOrphanIds(targetId, ids.slice(i, i + 500), seenAt, minAge);
              queued += r.queued;
              adopted += r.adopted;
            }
          }
        }
        // Lo que ya no está o ya se usa deja de contar como huérfano.
        await this.db
          .delete(storageOrphans)
          .where(
            and(
              eq(storageOrphans.storageTargetId, targetId),
              lt(storageOrphans.lastSeenAt, seenAt),
            ),
          );
      } catch (error) {
        this.log.warn({ err: safeError(error), targetId }, 'orphan sweep failed');
      }
    }
    if (queued > 0) this.log.warn({ queued }, 'orphan blob copies queued for deletion');
    if (adopted > 0) this.log.warn({ adopted }, 'orphan blob copies adopted as replicas');
    return queued;
  }

  private async sweepOrphanIds(
    targetId: string,
    ids: string[],
    seenAt: Date,
    minAge: number,
  ): Promise<{ queued: number; adopted: number }> {
    const out = { queued: 0, adopted: 0 };
    if (ids.length === 0) return out;
    const used = new Set<string>();
    for (const r of await this.db
      .select({ id: fileVersions.id })
      .from(fileVersions)
      .where(and(inArray(fileVersions.id, ids), eq(fileVersions.storageTargetId, targetId))))
      used.add(r.id);
    for (const r of await this.db
      .select({ id: derivatives.id })
      .from(derivatives)
      .where(and(inArray(derivatives.id, ids), eq(derivatives.storageTargetId, targetId))))
      used.add(r.id);
    for (const r of await this.db
      .select({ id: blobReplicas.objectId })
      .from(blobReplicas)
      .where(and(inArray(blobReplicas.objectId, ids), eq(blobReplicas.storageTargetId, targetId))))
      used.add(r.id);
    for (const r of await this.db
      .select({ id: blobDeletions.objectId })
      .from(blobDeletions)
      .where(
        and(inArray(blobDeletions.objectId, ids), eq(blobDeletions.storageTargetId, targetId)),
      ))
      used.add(r.id);
    const unused = ids.filter((id) => !used.has(id));
    if (unused.length === 0) return out;
    const rows = await this.db
      .insert(storageOrphans)
      .values(
        unused.map((objectId) => ({
          storageTargetId: targetId,
          objectId,
          firstSeenAt: seenAt,
          lastSeenAt: seenAt,
        })),
      )
      .onConflictDoUpdate({
        target: [storageOrphans.storageTargetId, storageOrphans.objectId],
        set: { lastSeenAt: seenAt },
      })
      .returning({ id: storageOrphans.objectId, first: storageOrphans.firstSeenAt });
    const old = rows.filter((r) => seenAt.getTime() - r.first.getTime() >= minAge).map((r) => r.id);
    if (old.length === 0) return out;
    // ¿Blobs vivos en otro destino? (una réplica que la BD no conoce): candidatos a adoptar.
    const elsewhere = new Map<string, { kind: BlobKind; size: number }>();
    for (const r of await this.db
      .select({ id: fileVersions.id, size: fileVersions.cipherSize })
      .from(fileVersions)
      .where(and(inArray(fileVersions.id, old), eq(fileVersions.status, 'complete'))))
      elsewhere.set(r.id, { kind: 'version', size: r.size });
    for (const r of await this.db
      .select({ id: derivatives.id, size: derivatives.cipherSize })
      .from(derivatives)
      .where(inArray(derivatives.id, old)))
      elsewhere.set(r.id, { kind: 'derivative', size: r.size });
    const uploading = new Set(
      (
        await this.db
          .select({ id: fileVersions.id })
          .from(fileVersions)
          .where(and(inArray(fileVersions.id, old), ne(fileVersions.status, 'complete')))
      ).map((r) => r.id),
    );
    for (const id of old) {
      const live = elsewhere.get(id);
      if (!live) {
        // Una subida a medias con ese id se deja: la cola no la borraría y no es huérfana aún.
        if (uploading.has(id)) continue;
        await this.db.transaction(async (tx) => {
          await tx.insert(blobDeletions).values({ storageTargetId: targetId, objectId: id });
          await tx
            .delete(storageOrphans)
            .where(
              and(eq(storageOrphans.storageTargetId, targetId), eq(storageOrphans.objectId, id)),
            );
        });
        out.queued++;
        continue;
      }
      const reference = await this.storedHash(id);
      // Sin referencia no se puede saber si es buena: ni se adopta ni se borra.
      if (!reference) continue;
      const result = await this.withBlobLock(() =>
        this.adoptOrphan(targetId, id, live.kind, live.size, reference),
      );
      if (result === 'adopted') out.adopted++;
      else if (result === 'queue') {
        // Distinta de la referencia (leída entera), o sobrante con otra copia comprobada: se
        // borra por la cola, como cualquier huérfana.
        await this.db.transaction(async (tx) => {
          await tx.insert(blobDeletions).values({ storageTargetId: targetId, objectId: id });
          await tx
            .delete(storageOrphans)
            .where(
              and(eq(storageOrphans.storageTargetId, targetId), eq(storageOrphans.objectId, id)),
            );
        });
        out.queued++;
      }
      // 'skip': no se pudo saber (lectura con error, disco ocupado, blob que cambió): se deja
      // para el siguiente barrido.
    }
    return out;
  }

  /**
   * Copia sin fila de un blob vivo en otro destino (bajo el cerrojo de blobs): se lee entera.
   * - Error, disco ocupado o no disponible: `skip` (nunca se borra por no haber podido leer, M1).
   * - Leída y distinta de la referencia: `queue`.
   * - Igual a la referencia: se adopta como réplica si el destino es miembro activo y su sistema
   *   de archivos no tiene ya otra copia del blob, con la fila del blob bloqueada (si se borró o
   *   cambió mientras tanto, `skip`). Si no puede contar como copia, se encola solo si otra copia
   *   se lee entera y coincide con la referencia (sobrante comprobado); si no, `skip`.
   */
  private async adoptOrphan(
    targetId: string,
    id: string,
    kind: BlobKind,
    size: number,
    reference: string,
  ): Promise<'adopted' | 'queue' | 'skip'> {
    if (await this.isLive(targetId, id)) return 'skip';
    let digest: string | null;
    try {
      digest = await this.hashObject(targetId, id, size);
    } catch {
      return 'skip';
    }
    if (digest !== reference) return 'queue';
    const table = kind === 'version' ? fileVersions : derivatives;
    const [blob] = await this.db
      .select({ t: table.storageTargetId })
      .from(table)
      .where(eq(table.id, id));
    if (!blob) return 'skip';
    const others = [blob.t, ...(await this.replicasOf(id))].filter((t) => t !== targetId);
    const row = this.targets.get(targetId)?.row;
    const devices = new Set(others.map((t) => this.deviceKey(t)));
    const counts = Boolean(
      row && row.poolMember && row.status === 'active' && !devices.has(this.deviceKey(targetId)),
    );
    if (!counts) {
      for (const t of new Set(others)) {
        if (!this.isAvailable(t)) continue;
        const d = await this.hashObject(t, id, size).catch(() => null);
        if (d === reference) return 'queue';
      }
      return 'skip';
    }
    const adopted = await this.db.transaction(async (tx) => {
      // La fila del blob, bloqueada frente a un borrado (como `addReplica`): si ya no existe, no
      // está completa o su principal pasó a este destino, no se adopta.
      const [locked] =
        kind === 'version'
          ? await tx
              .select({ t: fileVersions.storageTargetId })
              .from(fileVersions)
              .where(and(eq(fileVersions.id, id), eq(fileVersions.status, 'complete')))
              .for('update')
          : await tx
              .select({ t: derivatives.storageTargetId })
              .from(derivatives)
              .where(eq(derivatives.id, id))
              .for('update');
      if (!locked || locked.t === targetId) return false;
      await tx
        .insert(blobReplicas)
        .values({ objectId: id, storageTargetId: targetId, kind, size })
        .onConflictDoNothing();
      await tx
        .delete(storageOrphans)
        .where(and(eq(storageOrphans.storageTargetId, targetId), eq(storageOrphans.objectId, id)));
      return true;
    });
    return adopted ? 'adopted' : 'skip';
  }

  /**
   * Clave del sistema de archivos de un destino (`st_dev`); si no se conoce, la del propio destino
   * (cuenta como distinto). Para no contar dos copias en el mismo disco como dos (M2).
   */
  deviceKey(targetId: string): string {
    const device = this.targets.get(targetId)?.device;
    return device === null || device === undefined ? `t:${targetId}` : `d:${device}`;
  }

  /** Ids de todos los destinos (para consultas por lote). */
  targetIds(): string[] {
    return [...this.targets.keys()];
  }

  /** Versiones de unos nodos (para encolar sus blobs antes de borrarlos). */
  async versionsOf(tx: Tx, nodeIds: string[]) {
    if (nodeIds.length === 0) return [];
    return tx
      .select({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId })
      .from(fileVersions)
      .where(inArray(fileVersions.nodeId, nodeIds));
  }
}
