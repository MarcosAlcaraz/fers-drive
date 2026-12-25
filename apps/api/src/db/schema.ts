import { sql } from 'drizzle-orm';
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  customType,
  index,
  integer,
  jsonb,
  pgSequence,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/** `bytea` ↔ `Buffer` (postgres.js devuelve Buffer). */
const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => 'bytea',
});

const createdAt = () => timestamp('created_at', { withTimezone: true }).notNull().defaultNow();

/** Ajustes de la instancia editables por el admin (clave/valor JSON). Claves: `brand`, `privacy_notice`. */
export const instanceSettings = pgTable('instance_settings', {
  key: text('key').primaryKey(),
  value: jsonb('value').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Usuarios (docs/criptografia.md §3.1). El servidor guarda solo hashes de autenticación y material
 * envuelto/público: nunca la contraseña, la clave de recuperación, la MK ni las claves privadas.
 * En `pending_setup` los campos de autenticación y claves son NULL.
 */
export const users = pgTable(
  'users',
  {
    id: uuid('id').primaryKey(),
    username: text('username').notNull(),
    role: text('role', { enum: ['admin', 'user'] }).notNull(),
    status: text('status', { enum: ['pending_setup', 'active', 'disabled'] }).notNull(),
    authHash: text('auth_hash'),
    kdfAlg: text('kdf_alg'),
    kdfSalt: bytea('kdf_salt'),
    kdfMemKib: integer('kdf_mem_kib'),
    kdfIters: integer('kdf_iters'),
    kdfPar: smallint('kdf_par'),
    recoveryAuthHash: bytea('recovery_auth_hash'),
    wrappedMkPw: bytea('wrapped_mk_pw'),
    wrappedMkRec: bytea('wrapped_mk_rec'),
    pkEnc: bytea('pk_enc'),
    pkSign: bytea('pk_sign'),
    pkSig: bytea('pk_sig'),
    wrappedSkEnc: bytea('wrapped_sk_enc'),
    wrappedSkSign: bytea('wrapped_sk_sign'),
    identityKeyVersion: integer('identity_key_version').notNull().default(1),
    encPrefs: bytea('enc_prefs'),
    /** Versión de `enc_prefs` (llavero de contactos, change 10): escritura con concurrencia optimista. */
    prefsVersion: integer('prefs_version').notNull().default(0),
    totpSecretEnc: bytea('totp_secret_enc'),
    totpEnabled: boolean('totp_enabled').notNull().default(false),
    /** Secreto TOTP en alta (aún sin confirmar con un código). */
    totpPendingEnc: bytea('totp_pending_enc'),
    /** Último paso TOTP aceptado: impide reutilizar un código (RFC 6238 §5.2). */
    totpLastStep: bigint('totp_last_step', { mode: 'number' }),
    cryptoFormat: smallint('crypto_format').notNull().default(1),
    noticeVersion: integer('notice_version'),
    noticeAcceptedAt: timestamp('notice_accepted_at', { withTimezone: true }),
    /**
     * Cuota (change 07): `quota_bytes` NULL y `quota_unlimited` false = la cuota por defecto de su
     * rol (usuarios: la de la política; admin: sin cuota); `quota_unlimited` = sin cuota; si no,
     * los bytes cifrados indicados.
     */
    quotaBytes: bigint('quota_bytes', { mode: 'number' }),
    quotaUnlimited: boolean('quota_unlimited').notNull().default(false),
    /** Última petición con sesión (change 14; se escribe como mucho una vez por minuto). */
    lastActiveAt: timestamp('last_active_at', { withTimezone: true }),
    /**
     * Intentos fallidos de credenciales (contraseña, TOTP, clave de recuperación) desde que el
     * usuario vio el último aviso (change 15). Se muestra al entrar y se pone a cero al leerlo.
     */
    failedLogins: integer('failed_logins').notNull().default(0),
    lastFailedLoginAt: timestamp('last_failed_login_at', { withTimezone: true }),
    /**
     * Época de seguridad (D-033): entra en la MAC de la cookie de dispositivo conocido y sube al
     * cambiar la contraseña, recuperar la cuenta, cerrar todas las sesiones o desactivarla.
     */
    securityEpoch: integer('security_epoch').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('users_username_key').on(t.username),
    check('users_role_check', sql`${t.role} in ('admin', 'user')`),
    check('users_status_check', sql`${t.status} in ('pending_setup', 'active', 'disabled')`),
    check(
      'users_quota_check',
      sql`(${t.quotaBytes} is null or ${t.quotaBytes} >= 0) and not (${t.quotaUnlimited} and ${t.quotaBytes} is not null)`,
    ),
  ],
);

/** Sesiones: el token de la cookie solo se guarda como SHA-256. */
export const sessions = pgTable(
  'sessions',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenHash: bytea('token_hash').notNull(),
    stage: text('stage', { enum: ['pending_totp', 'full'] }).notNull(),
    sessionSecret: bytea('session_secret').notNull(),
    remember: boolean('remember').notNull().default(false),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    lastSeen: timestamp('last_seen', { withTimezone: true }).notNull().defaultNow(),
    /** Etiqueta aproximada del dispositivo («Firefox · Linux»), sin la cabecera completa (change 15). */
    uaLabel: text('ua_label'),
  },
  (t) => [
    uniqueIndex('sessions_token_hash_key').on(t.tokenHash),
    index('sessions_user_id_idx').on(t.userId),
    check('sessions_stage_check', sql`${t.stage} in ('pending_totp', 'full')`),
  ],
);

/**
 * Enlaces de un solo uso: invitaciones (`invite`), configuración de una cuenta `pending_setup`
 * (`setup`) y recuperación en curso (`recovery`, vida corta). Solo se guarda el SHA-256 del token.
 */
export const invitations = pgTable(
  'invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: ['invite', 'setup', 'recovery'] }).notNull(),
    tokenHash: bytea('token_hash').notNull(),
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    /** Secreto TOTP propuesto durante la configuración (cifrado con FD_TOTP_ENC_KEY). */
    totpPendingEnc: bytea('totp_pending_enc'),
    /** Nota del admin (solo para el panel) y cuota inicial de la cuenta invitada (change 15). */
    note: text('note'),
    quotaBytes: bigint('quota_bytes', { mode: 'number' }),
    createdAt: createdAt(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    usedAt: timestamp('used_at', { withTimezone: true }),
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
  },
  (t) => [
    uniqueIndex('invitations_token_hash_key').on(t.tokenHash),
    index('invitations_user_id_idx').on(t.userId),
    check('invitations_kind_check', sql`${t.kind} in ('invite', 'setup', 'recovery')`),
  ],
);

/**
 * Auditoría de eventos de seguridad. Sin datos sensibles: ni contraseñas, ni claves, ni tokens,
 * ni IP; `details` solo lleva identificadores o contadores.
 */
export const auditLog = pgTable(
  'audit_log',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    at: timestamp('at', { withTimezone: true }).notNull().defaultNow(),
    event: text('event').notNull(),
    actorId: uuid('actor_id').references(() => users.id, { onDelete: 'set null' }),
    targetUserId: uuid('target_user_id').references(() => users.id, { onDelete: 'set null' }),
    details: jsonb('details'),
  },
  (t) => [index('audit_log_at_idx').on(t.at)],
);

/**
 * Secuencia global de cambios del árbol (§2.15): cada alta, cambio o borrado definitivo de un
 * nodo toma un valor nuevo; `GET /api/sync?since=` devuelve lo posterior a un valor.
 */
export const nodeChangeSeq = pgSequence('node_change_seq', { startWith: 1 });
const nextChangeSeq = sql`nextval('node_change_seq')`;

/**
 * Destinos de almacenamiento (D-010). Cada uno es una raíz de disco ya montada donde se guardan
 * blobs cifrados. `active` admite escrituras; `read_only` y `retired` solo lecturas (la migración
 * y el pool llegan en el change 18). `min_free_bytes` sustituye al espacio libre mínimo global.
 */
export const storageTargets = pgTable(
  'storage_targets',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    rootPath: text('root_path').notNull(),
    status: text('status', { enum: ['active', 'read_only', 'retired'] })
      .notNull()
      .default('active'),
    /** Mayor prioridad = antes en el modo «llenar en orden» (y desempate en los demás). */
    priority: integer('priority').notNull().default(0),
    /** Espacio libre mínimo propio en bytes; NULL = el global. */
    minFreeBytes: bigint('min_free_bytes', { mode: 'number' }),
    /** Capacidad máxima que Fer's Drive puede ocupar en este destino; NULL = sin tope propio. */
    capacityBytes: bigint('capacity_bytes', { mode: 'number' }),
    /**
     * Miembro del pool (change 18, D-035): recibe escrituras nuevas y réplicas según el modo. Un
     * destino aislado (`false`) conserva y sirve lo que tiene, pero no recibe nada automáticamente.
     */
    poolMember: boolean('pool_member').notNull().default(true),
    /** Última verificación completa (lectura y resumen de cada copia) y su resultado. */
    lastVerifiedAt: timestamp('last_verified_at', { withTimezone: true }),
    lastVerify: jsonb('last_verify'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('storage_targets_root_path_key').on(t.rootPath),
    check('storage_targets_status_check', sql`${t.status} in ('active', 'read_only', 'retired')`),
    check(
      'storage_targets_min_free_check',
      sql`${t.minFreeBytes} is null or ${t.minFreeBytes} >= 0`,
    ),
    check(
      'storage_targets_capacity_check',
      sql`${t.capacityBytes} is null or ${t.capacityBytes} > 0`,
    ),
  ],
);

/**
 * Árbol de nodos (§3.1). `enc_meta` y `wrapped_key` son opacos para el servidor (nombres y claves
 * cifrados en el navegador). La raíz («Mi unidad») tiene `parent_id` NULL y `wrap_kind = master`;
 * el resto, un padre. Los ciclos se impiden en el servidor (bloqueo por propietario + ancestros).
 */
export const nodes = pgTable(
  'nodes',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references((): AnyPgColumn => nodes.id, { onDelete: 'cascade' }),
    type: text('type', { enum: ['folder', 'file'] }).notNull(),
    encMeta: bytea('enc_meta').notNull(),
    wrappedKey: bytea('wrapped_key').notNull(),
    wrapKind: text('wrap_kind', {
      enum: ['master', 'parent', 'sealed_request', 'sealed_import'],
    }).notNull(),
    wrapRef: uuid('wrap_ref'),
    keyEpoch: integer('key_epoch').notNull().default(0),
    /** Versión vigente (archivos). Sin FK para no encadenar borrados en cascada circulares. */
    currentVersionId: uuid('current_version_id'),
    trashedAt: timestamp('trashed_at', { withTimezone: true }),
    trashedBy: uuid('trashed_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    changeSeq: bigint('change_seq', { mode: 'number' }).notNull().default(nextChangeSeq),
    /** Suma de `cipher_size` de las versiones del nodo (la mantiene el servidor). */
    cipherBytes: bigint('cipher_bytes', { mode: 'number' }).notNull().default(0),
  },
  (t) => [
    index('nodes_owner_seq_idx').on(t.ownerId, t.changeSeq),
    index('nodes_parent_id_idx').on(t.parentId),
    index('nodes_trashed_idx')
      .on(t.ownerId)
      .where(sql`${t.trashedAt} is not null`),
    // Purga de la papelera por fecha (change 07).
    index('nodes_trashed_at_idx')
      .on(t.trashedAt)
      .where(sql`${t.trashedAt} is not null`),
    // Una sola raíz («Mi unidad») por usuario.
    uniqueIndex('nodes_one_root_per_owner')
      .on(t.ownerId)
      .where(sql`${t.parentId} is null and ${t.wrapKind} = 'master'`),
    check('nodes_type_check', sql`${t.type} in ('folder', 'file')`),
    check(
      'nodes_wrap_kind_check',
      sql`${t.wrapKind} in ('master', 'parent', 'sealed_request', 'sealed_import')`,
    ),
    // La raíz no tiene padre y la envuelve la MK; todo lo demás cuelga de un padre.
    check('nodes_root_shape_check', sql`(${t.wrapKind} = 'master') = (${t.parentId} is null)`),
    check('nodes_not_own_parent_check', sql`${t.parentId} is null or ${t.parentId} <> ${t.id}`),
    check('nodes_root_is_folder_check', sql`${t.parentId} is not null or ${t.type} = 'folder'`),
    check('nodes_cipher_bytes_check', sql`${t.cipherBytes} >= 0`),
  ],
);

/**
 * Versiones de archivo (§3.1, D-018). `blob_id` es el de la cabecera del blob (puede repetirse
 * entre copias); el archivo físico es `storage_path` dentro del destino, derivado del id de la
 * versión por el servidor (nunca de entrada del usuario).
 */
export const fileVersions = pgTable(
  'file_versions',
  {
    id: uuid('id').primaryKey(),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    blobId: uuid('blob_id').notNull(),
    wrappedCvk: bytea('wrapped_cvk').notNull(),
    encVmeta: bytea('enc_vmeta').notNull(),
    formatVersion: smallint('format_version').notNull().default(1),
    contentAlg: smallint('content_alg').notNull().default(1),
    chunkLog2: smallint('chunk_log2').notNull().default(20),
    cipherSize: bigint('cipher_size', { mode: 'number' }).notNull(),
    storageTargetId: uuid('storage_target_id')
      .notNull()
      .references(() => storageTargets.id, { onDelete: 'restrict' }),
    storagePath: text('storage_path').notNull(),
    status: text('status', { enum: ['uploading', 'complete'] })
      .notNull()
      .default('uploading'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    completedAt: timestamp('completed_at', { withTimezone: true }),
  },
  (t) => [
    index('file_versions_node_id_idx').on(t.nodeId),
    // Retención (change 07): versiones completas de un archivo, de la más reciente a la más vieja.
    index('file_versions_node_created_idx')
      .on(t.nodeId, t.createdAt.desc())
      .where(sql`${t.status} = 'complete'`),
    uniqueIndex('file_versions_storage_key').on(t.storageTargetId, t.storagePath),
    check('file_versions_status_check', sql`${t.status} in ('uploading', 'complete')`),
    check('file_versions_cipher_size_check', sql`${t.cipherSize} >= 0`),
  ],
);

/** Destacados: por usuario (en el 10 un usuario podrá destacar nodos compartidos con él). */
export const stars = pgTable(
  'stars',
  {
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [primaryKey({ columns: [t.userId, t.nodeId] }), index('stars_node_id_idx').on(t.nodeId)],
);

/**
 * Lápidas de nodos borrados definitivamente: `GET /api/sync` las devuelve para que los clientes
 * olviden esos nodos. Solo guardan el id, el propietario y la secuencia.
 */
export const nodeTombstones = pgTable(
  'node_tombstones',
  {
    nodeId: uuid('node_id').primaryKey(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    changeSeq: bigint('change_seq', { mode: 'number' }).notNull().default(nextChangeSeq),
    deletedAt: timestamp('deleted_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('node_tombstones_owner_seq_idx').on(t.ownerId, t.changeSeq)],
);

/**
 * Cola de blobs por borrar del disco: se llena en la misma transacción que borra las filas y la
 * vacía un trabajo (si el destino no está disponible, la fila espera).
 */
export const blobDeletions = pgTable(
  'blob_deletions',
  {
    id: bigserial('id', { mode: 'number' }).primaryKey(),
    storageTargetId: uuid('storage_target_id')
      .notNull()
      .references(() => storageTargets.id, { onDelete: 'restrict' }),
    objectId: uuid('object_id').notNull(),
    enqueuedAt: timestamp('enqueued_at', { withTimezone: true }).notNull().defaultNow(),
    attempts: integer('attempts').notNull().default(0),
    /**
     * Aplazado hasta entonces sin contar intento (change 18, D-035): p. ej. no hay otra copia
     * presente del blob en este momento. null = cuanto antes.
     */
    notBefore: timestamp('not_before', { withTimezone: true }),
    /** Espera del último aplazamiento (para doblarla). */
    deferMs: integer('defer_ms'),
  },
  (t) => [index('blob_deletions_target_idx').on(t.storageTargetId)],
);

/**
 * Derivados cifrados de una versión (change 13, D-028): miniatura (`thumb`, 256 px) y vista previa
 * (`preview`, 1024 px), cifrados en el navegador con `HKDF(CVK, "fd/v1/deriv/…")` en el formato de
 * archivo v1 con el `blobId` de la versión. Cada uno es un objeto propio (`objects/…/<id>`) en un
 * destino; cuenta para la cuota del dueño y entra en los respaldos. Al borrar la fila (también en
 * cascada desde la versión o el nodo), un disparador encola su objeto en `blob_deletions`.
 */
export const derivatives = pgTable(
  'derivatives',
  {
    id: uuid('id').primaryKey(),
    versionId: uuid('version_id')
      .notNull()
      .references(() => fileVersions.id, { onDelete: 'cascade' }),
    kind: text('kind', { enum: ['thumb', 'preview'] }).notNull(),
    cipherSize: bigint('cipher_size', { mode: 'number' }).notNull(),
    storageTargetId: uuid('storage_target_id')
      .notNull()
      .references(() => storageTargets.id, { onDelete: 'restrict' }),
    storagePath: text('storage_path').notNull(),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
  },
  (t) => [
    uniqueIndex('derivatives_version_kind_key').on(t.versionId, t.kind),
    uniqueIndex('derivatives_storage_key').on(t.storageTargetId, t.storagePath),
    check('derivatives_kind_check', sql`${t.kind} in ('thumb', 'preview')`),
    check('derivatives_cipher_size_check', sql`${t.cipherSize} > 0`),
    index('derivatives_storage_target_idx').on(t.storageTargetId),
  ],
);

/**
 * Subidas reanudables (change 05, docs/criptografia.md §2.11). Una fila por versión en subida:
 * pertenece a quien la creó (`user_id`), apunta al temporal del destino reservado y guarda los
 * rangos de trozos recibidos (`[desde, hasta)` fusionados). Al completar o cancelar se borra; si
 * se borra la versión (papelera, reinicio de cuenta, expiración), cae en cascada.
 */
export const uploads = pgTable(
  'uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    versionId: uuid('version_id')
      .notNull()
      .references(() => fileVersions.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    /** Quien la creó; NULL si la subió un remitente anónimo de una solicitud (change 11). */
    userId: uuid('user_id').references(() => users.id, { onDelete: 'cascade' }),
    /** Solicitud de archivos por la que llegó (remitente sin cuenta, change 11). */
    requestId: uuid('request_id').references((): AnyPgColumn => fileRequests.id, {
      onDelete: 'cascade',
    }),
    /** SHA-256 del identificador de la sesión anónima que la creó (solo ella la continúa). */
    anonTokenHash: bytea('anon_token_hash'),
    /** `file`: el nodo se creó con la subida (se borra si se cancela); `version`: versión nueva. */
    kind: text('kind', { enum: ['file', 'version'] }).notNull(),
    /** Id del temporal en el destino de la versión (128 bits hex del backend). */
    tempId: text('temp_id').notNull(),
    totalChunks: integer('total_chunks').notNull(),
    /** Rangos recibidos `[[desde, hasta), …]` ordenados y fusionados. */
    received: jsonb('received').$type<[number, number][]>().notNull().default([]),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  },
  (t) => [
    uniqueIndex('uploads_version_id_key').on(t.versionId),
    uniqueIndex('uploads_temp_id_key').on(t.tempId),
    index('uploads_user_id_idx').on(t.userId),
    index('uploads_node_id_idx').on(t.nodeId),
    index('uploads_expires_at_idx').on(t.expiresAt),
    check('uploads_kind_check', sql`${t.kind} in ('file', 'version')`),
    index('uploads_request_id_idx').on(t.requestId),
    // O de un usuario, o de una sesión anónima de una solicitud.
    check(
      'uploads_actor_check',
      sql`(${t.userId} is null) = (${t.requestId} is not null) and (${t.requestId} is null) = (${t.anonTokenHash} is null)`,
    ),
    check('uploads_total_chunks_check', sql`${t.totalChunks} >= 1`),
  ],
);

/**
 * Destinos de respaldo (change 08): raíces de disco ya montadas donde el módulo de respaldo deja
 * volcados de la BD y copias de los blobs cifrados. Cada una lleva un marcador
 * `.fers-drive-backup` con su id: sin él (disco sin montar) no se escribe nada. Las cifras de
 * espacio son las del último respaldo: el panel nunca toca el disco de respaldo.
 */
export const backupDestinations = pgTable(
  'backup_destinations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    rootPath: text('root_path').notNull(),
    enabled: boolean('enabled').notNull().default(true),
    lastFreeBytes: bigint('last_free_bytes', { mode: 'number' }),
    lastTotalBytes: bigint('last_total_bytes', { mode: 'number' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [uniqueIndex('backup_destinations_root_path_key').on(t.rootPath)],
);

/**
 * Historial de respaldos: una fila por destino y ejecución. No se incluye en el propio respaldo.
 * `error` es un código estable (sin rutas ni datos de usuarios).
 */
export const backupRuns = pgTable(
  'backup_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    destinationId: uuid('destination_id').references(() => backupDestinations.id, {
      onDelete: 'set null',
    }),
    trigger: text('trigger', { enum: ['schedule', 'manual', 'cli'] }).notNull(),
    status: text('status', { enum: ['running', 'success', 'warning', 'failed'] }).notNull(),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    dumpName: text('dump_name'),
    dbBytes: bigint('db_bytes', { mode: 'number' }).notNull().default(0),
    objectsTotal: integer('objects_total').notNull().default(0),
    objectsCopied: integer('objects_copied').notNull().default(0),
    bytesCopied: bigint('bytes_copied', { mode: 'number' }).notNull().default(0),
    objectsRemoved: integer('objects_removed').notNull().default(0),
    dumpsRemoved: integer('dumps_removed').notNull().default(0),
    missingObjects: integer('missing_objects').notNull().default(0),
    error: text('error'),
  },
  (t) => [
    index('backup_runs_started_at_idx').on(t.startedAt),
    check('backup_runs_trigger_check', sql`${t.trigger} in ('schedule', 'manual', 'cli')`),
    check(
      'backup_runs_status_check',
      sql`${t.status} in ('running', 'success', 'warning', 'failed')`,
    ),
  ],
);

/**
 * Grants de compartición con otros usuarios (change 10, docs/criptografia.md §2.7). Solo el
 * propietario del nodo comparte (`grantor_id` = `owner_id`). `sealed_key` es la NK del nodo sellada
 * hacia `pk_enc` del destinatario (el servidor no puede abrirla) y `signature` la firma Ed25519 del
 * propietario sobre grant, nodo, destinatario, rol, epoch y el sobre. Un destinatario tiene como
 * mucho un grant por nodo; el rol efectivo en un nodo es el mayor de los grants del nodo y de sus
 * ancestros.
 */
export const shares = pgTable(
  'shares',
  {
    id: uuid('id').primaryKey(),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    granteeId: uuid('grantee_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    grantorId: uuid('grantor_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    role: text('role', { enum: ['reader', 'editor'] }).notNull(),
    sealedKey: bytea('sealed_key').notNull(),
    signature: bytea('signature').notNull(),
    keyEpoch: integer('key_epoch').notNull(),
    granteeKeyVersion: integer('grantee_key_version').notNull(),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('shares_node_grantee_key').on(t.nodeId, t.granteeId),
    index('shares_grantee_idx').on(t.granteeId),
    index('shares_owner_idx').on(t.ownerId),
    check('shares_role_check', sql`${t.role} in ('reader', 'editor')`),
    check('shares_not_self_check', sql`${t.granteeId} <> ${t.ownerId}`),
  ],
);

/**
 * Rotaciones de clave pendientes (change 10): al quitar el acceso de alguien a un nodo, el
 * navegador del propietario debe generar NK nuevas para el subárbol (§2.7). Hasta que lo hace, la
 * fila queda aquí y la web la retoma. Solo ids: el servidor nunca tiene claves.
 */
export const pendingRotations = pgTable(
  'pending_rotations',
  {
    nodeId: uuid('node_id')
      .primaryKey()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: createdAt(),
  },
  (t) => [index('pending_rotations_owner_idx').on(t.ownerId)],
);

/**
 * Enlaces públicos (change 11, docs/criptografia.md §2.8, D-026). `wrapped_nk` es la NK del nodo
 * envuelta con K_link (derivada del secreto del fragmento y, si hay, de la contraseña): el servidor
 * no puede abrirla. `owner_copy` es `linkSecret ‖ K_link` cifrado con una clave que solo deriva la
 * MK del dueño (no la NK), a la epoch `key_epoch`. `auth_hash` = SHA-256(linkAuth): la prueba de
 * que el visitante tiene el secreto (y la contraseña) para recibir los sobres. Revocar = borrar.
 */
export const links = pgTable(
  'links',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    nodeId: uuid('node_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    keyEpoch: integer('key_epoch').notNull(),
    wrappedNk: bytea('wrapped_nk').notNull(),
    ownerCopy: bytea('owner_copy').notNull(),
    authHash: bytea('auth_hash').notNull(),
    pwSalt: bytea('pw_salt'),
    pwMemKib: integer('pw_mem_kib'),
    pwIters: integer('pw_iters'),
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    maxDownloads: integer('max_downloads'),
    downloadCount: integer('download_count').notNull().default(0),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('links_node_id_idx').on(t.nodeId),
    index('links_owner_id_idx').on(t.ownerId),
    check(
      'links_password_check',
      sql`(${t.pwSalt} is null) = (${t.pwMemKib} is null) and (${t.pwSalt} is null) = (${t.pwIters} is null)`,
    ),
    check('links_downloads_check', sql`${t.downloadCount} >= 0`),
  ],
);

/**
 * Solicitudes de archivos (change 11, §2.9). `pk_req` es pública (también va en el fragmento);
 * `owner_key` es sk_req cifrada para el dueño (clave derivada de su MK, a la epoch `key_epoch`).
 * `enc_title` lo descifra el remitente con el secreto del fragmento. Contadores de lo recibido para
 * aplicar los límites; `closed_at` impide nuevas subidas sin perder sk_req (los archivos sin aceptar
 * la necesitan).
 */
export const fileRequests = pgTable(
  'file_requests',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    folderId: uuid('folder_id')
      .notNull()
      .references(() => nodes.id, { onDelete: 'cascade' }),
    keyEpoch: integer('key_epoch').notNull(),
    pkReq: bytea('pk_req').notNull(),
    ownerKey: bytea('owner_key').notNull(),
    encTitle: bytea('enc_title').notNull(),
    /** SHA-256 de reqAuth (prueba de posesión del fragmento). */
    authHash: bytea('auth_hash').notNull(),
    askName: boolean('ask_name').notNull().default(false),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    maxFiles: integer('max_files').notNull(),
    maxBytes: bigint('max_bytes', { mode: 'number' }).notNull(),
    usedFiles: integer('used_files').notNull().default(0),
    usedBytes: bigint('used_bytes', { mode: 'number' }).notNull().default(0),
    closedAt: timestamp('closed_at', { withTimezone: true }),
    createdAt: createdAt(),
  },
  (t) => [
    index('file_requests_folder_id_idx').on(t.folderId),
    index('file_requests_owner_id_idx').on(t.ownerId),
    check(
      'file_requests_limits_check',
      sql`${t.maxFiles} > 0 and ${t.maxBytes} > 0 and ${t.usedFiles} >= 0 and ${t.usedBytes} >= 0`,
    ),
  ],
);

/**
 * Métricas de uso por hora (change 14): solo contadores por sujeto (id de usuario o `anon`), sin
 * rutas, nodos, nombres ni IP. Se suman cada minuto desde memoria y se purgan a los 35 días.
 */
export const usageMetrics = pgTable(
  'usage_metrics',
  {
    subject: text('subject').notNull(),
    hour: timestamp('hour', { withTimezone: true }).notNull(),
    bytesUp: bigint('bytes_up', { mode: 'number' }).notNull().default(0),
    bytesDown: bigint('bytes_down', { mode: 'number' }).notNull().default(0),
    requests: bigint('requests', { mode: 'number' }).notNull().default(0),
    limited: bigint('limited', { mode: 'number' }).notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.subject, t.hour] }), index('usage_metrics_hour_idx').on(t.hour)],
);

/**
 * Importaciones del admin desde una ruta montada (change 17, D-031). Sin nombres ni rutas en claro:
 * la selección, la clave de los ids deterministas y los errores en curso van en `enc_state`
 * (AES-256-GCM con una clave derivada de `FD_SERVER_SECRET`) y se borran al terminar; el informe
 * final va sellado hacia la `pk_enc` del admin (`enc_report`). Los contadores son solo números.
 */
export const imports = pgTable(
  'imports',
  {
    id: uuid('id').primaryKey(),
    ownerId: uuid('owner_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    source: text('source').notNull(),
    status: text('status', {
      enum: ['running', 'cancelling', 'completed', 'cancelled', 'failed'],
    }).notNull(),
    rootNodeId: uuid('root_node_id').notNull(),
    destParentId: uuid('dest_parent_id').notNull(),
    totalFiles: integer('total_files').notNull().default(0),
    totalBytes: bigint('total_bytes', { mode: 'number' }).notNull().default(0),
    doneFiles: integer('done_files').notNull().default(0),
    doneBytes: bigint('done_bytes', { mode: 'number' }).notNull().default(0),
    skipped: integer('skipped').notNull().default(0),
    failed: integer('failed').notNull().default(0),
    errorCode: text('error_code'),
    encState: bytea('enc_state'),
    encReport: bytea('enc_report'),
    /** Archivo a medias (para limpiarlo al reanudar o cancelar): versión, temporal y destino. */
    currentVersionId: uuid('current_version_id'),
    currentTempId: text('current_temp_id'),
    currentTargetId: uuid('current_target_id'),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('imports_owner_idx').on(t.ownerId, t.createdAt),
    check(
      'imports_status_check',
      sql`${t.status} in ('running', 'cancelling', 'completed', 'cancelled', 'failed')`,
    ),
  ],
);

/**
 * Copias adicionales de un blob (change 18, D-035): en modo espejo, cada blob tiene su copia
 * principal (`file_versions`/`derivatives.storage_target_id`) y réplicas aquí, en destinos de
 * sistemas de archivos distintos. Al borrar la versión o el derivado, un disparador encola el borrado
 * físico de sus réplicas. Las réplicas no entran en los respaldos (se recrean al restaurar).
 */
export const blobReplicas = pgTable(
  'blob_replicas',
  {
    objectId: uuid('object_id').notNull(),
    storageTargetId: uuid('storage_target_id')
      .notNull()
      .references(() => storageTargets.id, { onDelete: 'restrict' }),
    kind: text('kind', { enum: ['version', 'derivative'] }).notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    createdAt: createdAt(),
  },
  (t) => [
    primaryKey({ columns: [t.objectId, t.storageTargetId] }),
    index('blob_replicas_target_idx').on(t.storageTargetId),
    check('blob_replicas_kind_check', sql`${t.kind} in ('version', 'derivative')`),
    check('blob_replicas_size_check', sql`${t.size} >= 0`),
  ],
);

/**
 * SHA-256 del contenido cifrado de un blob (igual en todas sus copias): se calcula al copiarlo o
 * verificarlo por primera vez y sirve para detectar una copia corrupta y repararla desde otra.
 */
export const blobHashes = pgTable('blob_hashes', {
  objectId: uuid('object_id').primaryKey(),
  sha256: text('sha256').notNull(),
  computedAt: timestamp('computed_at', { withTimezone: true }).notNull().defaultNow(),
});

/**
 * Objetos de un destino que ninguna fila usa, vistos por el barrido de huérfanas (D-035): la edad
 * se mide desde la primera vez que se vio sin usar (no por el mtime, que conserva una copia
 * restaurada). Solo ids y fechas; se rehace sola (no va en los respaldos).
 */
export const storageOrphans = pgTable(
  'storage_orphans',
  {
    storageTargetId: uuid('storage_target_id')
      .notNull()
      .references(() => storageTargets.id, { onDelete: 'cascade' }),
    objectId: uuid('object_id').notNull(),
    firstSeenAt: timestamp('first_seen_at', { withTimezone: true }).notNull(),
    lastSeenAt: timestamp('last_seen_at', { withTimezone: true }).notNull(),
  },
  (t) => [primaryKey({ columns: [t.storageTargetId, t.objectId] })],
);

/**
 * Trabajos de almacenamiento en segundo plano (change 18): aplicar la configuración del pool
 * (vaciar destinos retirados, crear o quitar réplicas), reequilibrar y verificar. Uno activo a la
 * vez; reanudables por cursor (id de objeto) tras un reinicio. `inflight` es la copia a medias
 * (destino y objeto) para limpiarla si el proceso cae. Solo ids, contadores y códigos.
 */
export const storageJobs = pgTable(
  'storage_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    kind: text('kind', { enum: ['apply', 'rebalance', 'verify'] }).notNull(),
    status: text('status', {
      enum: ['running', 'waiting', 'cancelled', 'done', 'failed'],
    }).notNull(),
    params: jsonb('params').notNull(),
    cursor: uuid('cursor'),
    inflight: jsonb('inflight'),
    stats: jsonb('stats').notNull(),
    errorCode: text('error_code'),
    createdBy: uuid('created_by').references(() => users.id, { onDelete: 'set null' }),
    createdAt: createdAt(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
  },
  (t) => [
    index('storage_jobs_created_idx').on(t.createdAt),
    uniqueIndex('storage_jobs_one_active_key')
      .on(sql`(true)`)
      .where(sql`${t.status} in ('running', 'waiting')`),
    check('storage_jobs_kind_check', sql`${t.kind} in ('apply', 'rebalance', 'verify')`),
    check(
      'storage_jobs_status_check',
      sql`${t.status} in ('running', 'waiting', 'cancelled', 'done', 'failed')`,
    ),
  ],
);
