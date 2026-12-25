import { z } from 'zod';
import { authKeySchema, totpCodeSchema, uuidSchema, wrappedKeySchema } from './auth.js';
import { b64Bytes } from './bytes.js';
import { derivativeListSchema } from './derivatives.js';
import { storageJobSchema, storagePoolSchema, verifySummarySchema } from './pool.js';

/**
 * Contratos de la API del árbol (change 04, docs/criptografia.md §2.13–2.15). `encMeta` y
 * `wrappedKey` son sobres opacos generados en el navegador; el servidor solo valida su tamaño.
 */

/** Tamaño máximo de `enc_meta` (sobre de 42 B + JSON con relleno Padmé). */
export const ENC_META_MAX_BYTES = 8192;
export const encMetaSchema = b64Bytes({ min: 42, max: ENC_META_MAX_BYTES });

export const nodeTypeSchema = z.enum(['folder', 'file']);
export type NodeType = z.infer<typeof nodeTypeSchema>;

/**
 * Epoch de clave que el cliente cree vigente (change 10): tras una rotación, un cliente con datos
 * viejos envolvería claves con una NK retirada; con el campo presente, el servidor responde
 * `409 stale_key` si no coincide. Opcional por compatibilidad; la web lo envía siempre.
 */
const expectedEpochSchema = z.number().int().min(0).max(2_147_483_646).optional();

export const createFolderRequestSchema = z.object({
  id: uuidSchema,
  parentId: uuidSchema,
  encMeta: encMetaSchema,
  wrappedKey: wrappedKeySchema,
  parentKeyEpoch: expectedEpochSchema,
});

/**
 * Renombrar (`encMeta` nuevo) y/o mover (`parentId` + `wrappedKey` re-envuelta con la K_wrap del
 * nuevo padre + `expectedParentId`, el padre con el que el cliente cree que cuenta).
 */
export const updateNodeRequestSchema = z
  .object({
    encMeta: encMetaSchema.optional(),
    parentId: uuidSchema.optional(),
    expectedParentId: uuidSchema.optional(),
    wrappedKey: wrappedKeySchema.optional(),
    keyEpoch: expectedEpochSchema,
    parentKeyEpoch: expectedEpochSchema,
  })
  .strict()
  .refine(
    (v) =>
      (v.parentId === undefined) === (v.wrappedKey === undefined) &&
      (v.parentId === undefined) === (v.expectedParentId === undefined),
    'parentId, expectedParentId and wrappedKey go together',
  )
  .refine((v) => v.encMeta !== undefined || v.parentId !== undefined, 'nothing to change');

/** Restaurar; con `parentId` + `wrappedKey`, a otra carpeta (la raíz si el padre no está). */
export const restoreNodeRequestSchema = z
  .object({
    parentId: uuidSchema.optional(),
    wrappedKey: wrappedKeySchema.optional(),
    keyEpoch: expectedEpochSchema,
    parentKeyEpoch: expectedEpochSchema,
  })
  .strict()
  .refine((v) => (v.parentId === undefined) === (v.wrappedKey === undefined), 'go together');

export const SYNC_PAGE_MAX = 1000;
export const syncQuerySchema = z.object({
  since: z.coerce.number().int().min(0).max(Number.MAX_SAFE_INTEGER).default(0),
  limit: z.coerce.number().int().min(1).max(SYNC_PAGE_MAX).default(500),
});

export const syncNodeSchema = z.object({
  id: uuidSchema,
  parentId: uuidSchema.nullable(),
  type: nodeTypeSchema,
  encMeta: z.string(),
  wrappedKey: z.string(),
  wrapKind: z.enum(['master', 'parent', 'sealed_request', 'sealed_import']),
  /** Solicitud cuya `pk_req` selló la NK (`sealed_request`, change 11); si no, null. */
  wrapRef: uuidSchema.nullable().optional(),
  keyEpoch: z.number().int(),
  currentVersionId: uuidSchema.nullable(),
  cipherBytes: z.number().int(),
  starred: z.boolean(),
  /** Propietario: ¿el nodo tiene grants directos? (change 10; false para lo compartido contigo). */
  shared: z.boolean(),
  trashedAt: z.string().nullable(),
  /** Quién lo puso en la papelera (el propietario o un editor, change 10). */
  trashedBy: uuidSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
  changeSeq: z.number().int(),
});
export type SyncNode = z.infer<typeof syncNodeSchema>;

export const syncResponseSchema = z.object({
  nodes: z.array(syncNodeSchema),
  tombstones: z.array(z.object({ id: uuidSchema, changeSeq: z.number().int() })),
  /** Valor para la siguiente petición (`since`). */
  nextSince: z.number().int(),
  hasMore: z.boolean(),
  /** Versión del llavero cifrado (`enc_prefs`): si cambió, el cliente lo vuelve a leer (D-032). */
  prefsVersion: z.number().int().optional(),
});
export type SyncResponse = z.infer<typeof syncResponseSchema>;

export const fileVersionSchema = z.object({
  id: uuidSchema,
  blobId: uuidSchema,
  wrappedCvk: z.string(),
  encVmeta: z.string(),
  formatVersion: z.number().int(),
  contentAlg: z.number().int(),
  chunkLog2: z.number().int(),
  cipherSize: z.number().int(),
  current: z.boolean(),
  createdAt: z.string(),
  /** Quién subió la versión (null si su cuenta ya no existe). */
  createdBy: uuidSchema.nullable(),
  /** Derivados cifrados de la versión: miniatura y vista previa (change 13). */
  derivatives: derivativeListSchema.optional(),
});
export type FileVersion = z.infer<typeof fileVersionSchema>;

// --- Admin: almacenamiento -----------------------------------------------------------------------

export const storageTargetStatusSchema = z.enum(['active', 'read_only', 'retired']);
export type StorageTargetStatus = z.infer<typeof storageTargetStatusSchema>;

const bytesSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const createStorageTargetRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    rootPath: z.string().min(2).max(4096),
    status: storageTargetStatusSchema.optional(),
    priority: z.number().int().min(-1000).max(1000).optional(),
    minFreeBytes: bytesSchema.nullable().optional(),
    capacityBytes: bytesSchema.min(1).nullable().optional(),
    /** Miembro del pool (change 18); por defecto sí. */
    poolMember: z.boolean().optional(),
  })
  .strict();

export const updateStorageTargetRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    status: storageTargetStatusSchema.optional(),
    priority: z.number().int().min(-1000).max(1000).optional(),
    minFreeBytes: bytesSchema.nullable().optional(),
    capacityBytes: bytesSchema.min(1).nullable().optional(),
    /** Reautenticación: obligatoria para cambiar el estado (puede dejar de servir o vaciar). */
    authKey: authKeySchema.optional(),
    totpCode: totpCodeSchema.optional(),
  })
  .strict();

export const storageLimitsRequestSchema = z
  .object({ maxBytes: bytesSchema.min(1), minFreeBytes: bytesSchema })
  .strict();

// --- Cuotas, versiones y papelera (change 07) ----------------------------------------------------

/**
 * Política de almacenamiento editable por el admin. `defaultQuotaBytes` es la cuota de los usuarios
 * sin cuota propia (null = sin límite); el admin no tiene cuota salvo que se le fije una. Una versión
 * antigua se conserva si está entre las `versionKeepCount` más recientes del archivo **o** tiene
 * menos de `versionKeepDays` días; la vigente nunca se borra. La papelera se purga a los
 * `trashRetentionDays` días.
 */
/** Cuota por defecto mínima (1 MB): «sin límite» es `null`, nunca 0. */
export const MIN_DEFAULT_QUOTA_BYTES = 1_000_000;

export const storagePolicySchema = z
  .object({
    defaultQuotaBytes: bytesSchema.min(MIN_DEFAULT_QUOTA_BYTES).nullable(),
    versionKeepCount: z.number().int().min(1).max(1000),
    versionKeepDays: z.number().int().min(0).max(3650),
    trashRetentionDays: z.number().int().min(1).max(3650),
  })
  .strict();
export type StoragePolicy = z.infer<typeof storagePolicySchema>;

/** Reautenticación del admin (contraseña → authKey y TOTP) para acciones que borran datos. */
export const reauthSchema = z.object({ authKey: authKeySchema, totpCode: totpCodeSchema });

/**
 * `PUT /api/admin/storage/policy`: la política y, si es más estricta que la vigente (menos
 * versiones, menos días de versiones o de papelera), la reautenticación del admin.
 */
export const storagePolicyRequestSchema = z
  .object({
    defaultQuotaBytes: bytesSchema.min(MIN_DEFAULT_QUOTA_BYTES).nullable(),
    versionKeepCount: z.number().int().min(1).max(1000),
    versionKeepDays: z.number().int().min(0).max(3650),
    trashRetentionDays: z.number().int().min(1).max(3650),
    authKey: authKeySchema.optional(),
    totpCode: totpCodeSchema.optional(),
  })
  .strict();

/** ¿`next` borra antes o más que `current`? */
export function policyIsStricter(current: StoragePolicy, next: StoragePolicy): boolean {
  return (
    next.versionKeepCount < current.versionKeepCount ||
    next.versionKeepDays < current.versionKeepDays ||
    next.trashRetentionDays < current.trashRetentionDays
  );
}

/** Horas de gracia antes de que una política más estricta empiece a borrar (se puede revertir). */
export const POLICY_GRACE_HOURS = 24;

export const quotaModeSchema = z.enum(['default', 'unlimited', 'custom']);
export type QuotaMode = z.infer<typeof quotaModeSchema>;

/** Cuota de un usuario: la de su rol, sin límite o un número de bytes cifrados. */
export const userQuotaRequestSchema = z
  .object({ mode: quotaModeSchema, bytes: bytesSchema.optional() })
  .strict()
  .refine((v) => (v.mode === 'custom') === (v.bytes !== undefined), 'bytes only with custom');

/** `GET /api/me/usage`: bytes cifrados del usuario (todo cuenta para la cuota). */
export const usageResponseSchema = z.object({
  usedBytes: z.number(),
  /** null = sin cuota. */
  quotaBytes: z.number().nullable(),
  availableBytes: z.number().nullable(),
  breakdown: z.object({
    /** Versiones vigentes de archivos fuera de la papelera. */
    files: z.number(),
    /** Versiones antiguas de archivos fuera de la papelera. */
    oldVersions: z.number(),
    /** Todas las versiones de lo que está en la papelera (directa o implícitamente). */
    trash: z.number(),
    /** Subidas y copias en curso (reservadas). */
    uploading: z.number(),
    /** Miniaturas y vistas previas cifradas (change 13). */
    previews: z.number().optional(),
  }),
  trashRetentionDays: z.number().int(),
  versionKeepCount: z.number().int(),
  versionKeepDays: z.number().int(),
});
export type Usage = z.infer<typeof usageResponseSchema>;

export const storageTargetSchema = z.object({
  id: uuidSchema,
  name: z.string(),
  rootPath: z.string(),
  status: storageTargetStatusSchema,
  priority: z.number().int(),
  minFreeBytes: z.number().nullable(),
  capacityBytes: z.number().nullable(),
  available: z.boolean(),
  problem: z.string().nullable(),
  freeBytes: z.number().nullable(),
  totalBytes: z.number().nullable(),
  usedBytes: z.number(),
  pendingBytes: z.number(),
  /** Change 18: miembro del pool, bytes de réplicas, sistema de archivos y verificación. */
  poolMember: z.boolean(),
  replicaBytes: z.number(),
  sharesFilesystemWith: z.array(uuidSchema),
  lastVerifiedAt: z.string().nullable(),
  lastVerify: verifySummarySchema.nullable(),
  /** Retirado y aún con datos o subidas en curso: se está vaciando. */
  draining: z.boolean(),
});
export type StorageTarget = z.infer<typeof storageTargetSchema>;

export const adminStorageResponseSchema = z.object({
  limits: z.object({ maxBytes: z.number(), minFreeBytes: z.number() }),
  usedBytes: z.number(),
  targets: z.array(storageTargetSchema),
  /** Pool (change 18): modo, copias, estado y trabajo en curso o último. */
  pool: storagePoolSchema.extend({
    /** Espejo sin suficientes sistemas de archivos disponibles o con réplicas pendientes. */
    degraded: z.boolean(),
    /** Blobs con menos copias de las configuradas. */
    missingCopies: z.number().int(),
    usableBytes: z.number(),
  }),
  job: storageJobSchema.nullable(),
  policy: storagePolicySchema,
  /** Hasta cuándo sigue rigiendo los borrados la política anterior (ISO), o null. */
  policyGraceUntil: z.string().nullable(),
  users: z.array(
    z.object({
      id: uuidSchema,
      username: z.string(),
      role: z.enum(['admin', 'user']),
      usedBytes: z.number(),
      quotaMode: quotaModeSchema,
      /** Bytes de la cuota propia (solo en `custom`). */
      quotaCustomBytes: z.number().nullable(),
      /** Cuota efectiva (null = sin límite). */
      quotaBytes: z.number().nullable(),
      metadataBytes: z.number(),
      nodes: z.number(),
      /** Subidas sin completar y bytes cifrados que reservan. */
      uploads: z.number(),
      pendingBytes: z.number(),
    }),
  ),
});
export type AdminStorage = z.infer<typeof adminStorageResponseSchema>;
