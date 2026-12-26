import { z } from 'zod';
import { authKeySchema, totpCodeSchema, uuidSchema } from './auth.js';

const uuid = uuidSchema;

/**
 * Pool de destinos (change 18, D-035). Modos:
 * - `spread` (por defecto): cada blob nuevo va al miembro con más espacio libre útil;
 * - `mirror`: `copies` copias de cada blob en miembros de sistemas de archivos distintos;
 * - `fill`: se llena el miembro de mayor prioridad antes de pasar al siguiente.
 */
export const storagePoolModeSchema = z.enum(['spread', 'mirror', 'fill']);
export type StoragePoolMode = z.infer<typeof storagePoolModeSchema>;

export const POOL_MIN_COPIES = 2;
export const POOL_MAX_COPIES = 4;

export const storagePoolSchema = z
  .object({
    mode: storagePoolModeSchema,
    /** Copias de cada blob en modo espejo (en los demás modos, 1). */
    copies: z.number().int().min(POOL_MIN_COPIES).max(POOL_MAX_COPIES),
  })
  .strict();
export type StoragePool = z.infer<typeof storagePoolSchema>;

export const DEFAULT_STORAGE_POOL: StoragePool = { mode: 'spread', copies: 2 };

/** Configuración propuesta por el asistente: modo, miembros (en orden para `fill`) y a vaciar. */
export const poolPlanRequestSchema = z
  .object({
    mode: storagePoolModeSchema,
    copies: z.number().int().min(POOL_MIN_COPIES).max(POOL_MAX_COPIES).default(2),
    /** Miembros del pool, de mayor a menor prioridad (el orden solo importa en `fill`). */
    members: z.array(uuid).min(1).max(32),
    /** Destinos que se vacían (sus blobs pasan al pool) y quedan retirados. */
    drain: z.array(uuid).max(32).default([]),
  })
  .strict();
export type PoolPlanRequest = z.infer<typeof poolPlanRequestSchema>;

export const poolApplyRequestSchema = poolPlanRequestSchema.extend({
  authKey: authKeySchema.optional(),
  totpCode: totpCodeSchema.optional(),
});

/** Problemas que impiden aplicar una configuración (el asistente los explica). */
export const poolPlanErrorSchema = z.enum([
  'no_members',
  'unknown_target',
  'member_unavailable',
  'member_not_active',
  'drain_is_member',
  'mirror_needs_filesystems',
  'insufficient_space',
  'job_running',
]);
export type PoolPlanError = z.infer<typeof poolPlanErrorSchema>;

/** Avisos que no impiden aplicar. */
export const poolPlanWarningSchema = z.enum([
  'same_filesystem',
  'drain_unavailable',
  'removes_copies',
  'tight_space',
  'single_member',
  /** Espejo: dos particiones del mismo disco cuentan como sistemas de archivos distintos. */
  'mirror_check_disks',
]);
export type PoolPlanWarning = z.infer<typeof poolPlanWarningSchema>;

const volume = z.object({ blobs: z.number().int(), bytes: z.number() });

export const poolPlanResponseSchema = z.object({
  ok: z.boolean(),
  errors: z.array(poolPlanErrorSchema),
  warnings: z.array(poolPlanWarningSchema),
  /** Blobs que cambian de destino (los de destinos a vaciar). */
  moves: volume,
  /** Réplicas que hay que crear (espejo). */
  copies: volume,
  /** Réplicas que sobran y se borran (al dejar el espejo o reducir copias). */
  removals: volume,
  /** Espacio útil del pool (libre menos el mínimo, por sistema de archivos; ÷ copias en espejo). */
  usableBytes: z.number(),
  /** Bytes físicos que el pool necesita tras aplicar (datos × copias). */
  requiredBytes: z.number(),
});
export type PoolPlanResponse = z.infer<typeof poolPlanResponseSchema>;

export const storageJobKindSchema = z.enum(['apply', 'rebalance', 'verify']);
export type StorageJobKind = z.infer<typeof storageJobKindSchema>;
export const storageJobStatusSchema = z.enum(['running', 'waiting', 'cancelled', 'done', 'failed']);
export type StorageJobStatus = z.infer<typeof storageJobStatusSchema>;

export const storageJobStatsSchema = z.object({
  /** Blobs revisados. */
  scanned: z.number().int(),
  /** Blobs totales al empezar (para el progreso). */
  total: z.number().int(),
  moved: z.number().int(),
  copied: z.number().int(),
  removed: z.number().int(),
  repaired: z.number().int(),
  /** Copias ausentes o corruptas sin otra copia sana con la que repararlas. */
  unrepaired: z.number().int(),
  failed: z.number().int(),
  /** Bytes copiados o leídos. */
  bytes: z.number(),
  /** Blobs que aún quedan en destinos a vaciar (subidas que terminaron durante el trabajo…). */
  remaining: z.number().int().optional(),
  /** Blobs saltados en la pasada porque un disco necesario no estaba o no respondía. */
  skipped: z.number().int().optional(),
  /** Blobs con una copia que se debe quitar y que aún no se puede (sin copias comprobadas). */
  unremovable: z.number().int().optional(),
  /** Archivos sin usar que ya eran copias buenas y se adoptaron como réplicas. */
  adopted: z.number().int().optional(),
});
export type StorageJobStats = z.infer<typeof storageJobStatsSchema>;

export const storageJobSchema = z.object({
  id: uuid,
  kind: storageJobKindSchema,
  status: storageJobStatusSchema,
  /** Lanzado por el servidor (réplicas pendientes del espejo), no por el admin. */
  auto: z.boolean(),
  stats: storageJobStatsSchema,
  errorCode: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  finishedAt: z.string().nullable(),
});
export type StorageJob = z.infer<typeof storageJobSchema>;

export const startStorageJobRequestSchema = z
  .object({
    kind: z.enum(['rebalance', 'verify']),
    /** Solo `verify`: un destino (por defecto, todos). */
    targetId: uuid.optional(),
  })
  .strict();

/**
 * Estado de una ruta candidata en el diagnóstico del asistente: las de `FD_STORAGE_MOUNTS` y los
 * subdirectorios de `FD_DISKS_ROOT` (change 20, D-039). `not_mounted`: el subdirectorio está en el
 * mismo sistema de archivos que la raíz de discos (el disco no está montado): nunca se escribe ahí.
 */
export const storageCandidateStateSchema = z.enum([
  'ready',
  'missing',
  'not_mounted',
  'not_directory',
  'not_writable',
  'denied',
  'overlap',
  'is_target',
  'marked',
  'not_responding',
]);
export type StorageCandidateState = z.infer<typeof storageCandidateStateSchema>;

export const storageCandidateSchema = z.object({
  name: z.string(),
  path: z.string(),
  state: storageCandidateStateSchema,
  freeBytes: z.number().nullable(),
  totalBytes: z.number().nullable(),
  /** Ids de destinos en el mismo sistema de archivos (no aportan espacio ni redundancia). */
  sharesFilesystemWith: z.array(uuid),
  /** De dónde sale: `FD_STORAGE_MOUNTS` (`mount`) o un subdirectorio de `FD_DISKS_ROOT` (`disk`). */
  source: z.enum(['mount', 'disk']).default('mount'),
  /** Solo `disk`: si es un punto de montaje (otro sistema de archivos que la raíz de discos). */
  mounted: z.boolean().nullable().default(null),
});
export type StorageCandidate = z.infer<typeof storageCandidateSchema>;

/** Prefijo de la etiqueta de los discos que el instalador del host monta solos (D-039). */
export const DISK_LABEL_PREFIX = 'FDRIVE-';
/**
 * Nombre de un disco (subdirectorio de la raíz de discos y sufijo de su etiqueta): como mucho 9
 * caracteres, lo que cabe en una etiqueta ext4 (16) tras `FDRIVE-`; en xfs (12) solo caben 5.
 */
export const DISK_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,8}$/;
/** Caracteres de nombre que caben tras `FDRIVE-` en una etiqueta xfs. */
export const DISK_NAME_MAX_XFS = 5;

export const storageWizardResponseSchema = z.object({
  candidates: z.array(storageCandidateSchema),
  /** Raíz de discos dentro del contenedor (`FD_DISKS_ROOT`) o null si no está configurada. */
  disksRoot: z.string().nullable().default(null),
  /** Estado de la raíz de discos: `ok`, `missing` (no existe) o `not_responding`. */
  disksRootState: z.enum(['ok', 'missing', 'not_responding']).nullable().default(null),
});
export type StorageWizard = z.infer<typeof storageWizardResponseSchema>;

export const verifySummarySchema = z.object({
  checked: z.number().int(),
  missing: z.number().int(),
  corrupt: z.number().int(),
  repaired: z.number().int(),
  unreadable: z.number().int(),
});
export type VerifySummary = z.infer<typeof verifySummarySchema>;
