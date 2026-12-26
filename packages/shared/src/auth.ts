import { z } from 'zod';
import { b64Bytes } from './bytes.js';

/**
 * Contratos de la API de cuentas y sesiones (change 03, docs/criptografia.md §2). Los binarios
 * viajan en base64url; los esquemas de petición los transforman en `Uint8Array`.
 */

/** Nombre de usuario normalizado: minúsculas, 3–32 caracteres, empieza por letra o número. */
export const USERNAME_RE = /^[a-z0-9][a-z0-9._-]{2,31}$/;
export const usernameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(USERNAME_RE, 'invalid username');

export const uuidSchema = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/, 'invalid uuid');

/** Sobre XChaCha de una clave de 32 B: [ver][alg][nonce 24][ct 32][tag 16] = 74 B. */
export const WRAPPED_KEY_BYTES = 74;
export const wrappedKeySchema = b64Bytes({ length: WRAPPED_KEY_BYTES });
export const authKeySchema = b64Bytes({ length: 32 });
export const totpCodeSchema = z.string().regex(/^\d{6}$/, 'invalid code');
/** Token de Turnstile (opcional; el servidor lo exige solo si está configurado). */
export const turnstileSchema = z.string().max(4096).optional();

/** Parámetros de Argon2id tal como viajan (el salt en base64url). */
export const kdfWireSchema = z.object({
  alg: z.literal('argon2id13'),
  memKiB: z
    .number()
    .int()
    .min(1)
    .max(4 * 1024 * 1024),
  iterations: z.number().int().min(1).max(64),
  parallelism: z.literal(1),
  salt: z.string(),
});
export type KdfWire = z.infer<typeof kdfWireSchema>;

/** Parámetros de Argon2id enviados por el cliente al registrarse o cambiar la contraseña. */
export const kdfInputSchema = z.object({
  alg: z.literal('argon2id13'),
  // Suelo v1 (§4); el servidor no acepta cuentas nuevas con parámetros más débiles.
  memKiB: z
    .number()
    .int()
    .min(64 * 1024)
    .max(1024 * 1024),
  iterations: z.number().int().min(3).max(16),
  parallelism: z.literal(1),
  salt: b64Bytes({ length: 16 }),
});

export const preloginRequestSchema = z.object({ username: usernameSchema });
export const preloginResponseSchema = z.object({ kdf: kdfWireSchema });

export const loginRequestSchema = z.object({
  username: usernameSchema,
  authKey: authKeySchema,
  remember: z.boolean().default(false),
  turnstile: turnstileSchema,
});

export const sessionStageSchema = z.enum(['pending_totp', 'full']);
export const loginResponseSchema = z.object({ stage: sessionStageSchema });

export const totpRequestSchema = z.object({ code: totpCodeSchema });

export const roleSchema = z.enum(['admin', 'user']);
export type Role = z.infer<typeof roleSchema>;
export const userStatusSchema = z.enum(['pending_setup', 'active', 'disabled']);
export type UserStatus = z.infer<typeof userStatusSchema>;

export const meResponseSchema = z.object({
  id: uuidSchema,
  username: z.string(),
  role: roleSchema,
  totpEnabled: z.boolean(),
  /**
   * Intentos fallidos de credenciales en la cuenta desde el último aviso leído (change 15): la web
   * avisa al entrar y `POST /api/me/security/ack` los pone a cero.
   */
  failedLogins: z.number().int().min(0),
  lastFailedLoginAt: z.string().nullable(),
});
export type Me = z.infer<typeof meResponseSchema>;

export const unlockResponseSchema = z.object({
  userId: uuidSchema,
  sessionSecret: z.string(),
});

/** Nodo raíz («Mi unidad») tal como se crea en el registro (§2.1 paso 5). */
export const rootNodeInputSchema = z.object({
  id: uuidSchema,
  encMeta: b64Bytes({ min: 42, max: 4096 }),
  wrappedKey: wrappedKeySchema,
});

export const keysResponseSchema = z.object({
  userId: uuidSchema,
  kdf: kdfWireSchema,
  wrappedMkPw: z.string(),
  pkEnc: z.string(),
  pkSign: z.string(),
  pkSig: z.string(),
  wrappedSkEnc: z.string(),
  wrappedSkSign: z.string(),
  identityKeyVersion: z.number().int(),
  root: z.object({ id: uuidSchema, encMeta: z.string(), wrappedKey: z.string() }).nullable(),
});
export type KeysResponse = z.infer<typeof keysResponseSchema>;

/** Material de cuenta generado en el navegador (registro, configuración, reinicio). */
export const accountMaterialSchema = z.object({
  kdf: kdfInputSchema,
  authKey: authKeySchema,
  recAuth: b64Bytes({ length: 32 }),
  wrappedMkPw: wrappedKeySchema,
  wrappedMkRec: wrappedKeySchema,
  pkEnc: b64Bytes({ length: 32 }),
  pkSign: b64Bytes({ length: 32 }),
  pkSig: b64Bytes({ length: 64 }),
  wrappedSkEnc: wrappedKeySchema,
  wrappedSkSign: wrappedKeySchema,
  root: rootNodeInputSchema,
  noticeVersion: z.number().int().min(1),
});

export const linkTokenSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/, 'invalid token');

export const inviteCheckRequestSchema = z.object({ token: linkTokenSchema });

export const registerRequestSchema = accountMaterialSchema.extend({
  token: linkTokenSchema,
  userId: uuidSchema,
  username: usernameSchema,
  turnstile: turnstileSchema,
});

export const setupTotpRequestSchema = z.object({ token: linkTokenSchema });
export const setupRequestSchema = accountMaterialSchema.extend({
  token: linkTokenSchema,
  totpCode: totpCodeSchema.optional(),
  turnstile: turnstileSchema,
});

export const noticeSchema = z.object({
  es: z.string().trim().min(1).max(8000),
  en: z.string().trim().min(1).max(8000),
});
export type NoticeText = z.infer<typeof noticeSchema>;
export const noticeResponseSchema = noticeSchema.extend({ version: z.number().int().min(1) });
export type Notice = z.infer<typeof noticeResponseSchema>;

/**
 * Plazos de conservación que el admin declara en el aviso (D-038): `auditLogDays` sale de
 * `FD_AUDIT_RETENTION_DAYS`; `backupDbDays` de la configuración de respaldos (null sin módulo de
 * respaldos) y `backupConfigured` dice si hay algún destino de respaldo habilitado.
 */
export interface NoticeRetention {
  auditLogDays: number;
  backupDbDays: number | null;
  backupConfigured: boolean;
}

/** `GET /api/admin/notice`: el aviso más los plazos de conservación configurados. */
export type AdminNotice = Notice & { retention: NoticeRetention };

export const linkInfoResponseSchema = z.object({
  kind: z.enum(['invite', 'setup']),
  expiresAt: z.string(),
  notice: noticeResponseSchema,
  /** Solo en enlaces de configuración: el usuario y su id ya existen. */
  username: z.string().optional(),
  userId: uuidSchema.optional(),
  totpRequired: z.boolean(),
});
export type LinkInfo = z.infer<typeof linkInfoResponseSchema>;

export const totpSetupResponseSchema = z.object({ secret: z.string(), uri: z.string() });

export const passwordChangeRequestSchema = z.object({
  oldAuthKey: authKeySchema,
  newAuthKey: authKeySchema,
  kdf: kdfInputSchema,
  wrappedMkPw: wrappedKeySchema,
});

export const recoverStartRequestSchema = z.object({
  username: usernameSchema,
  recAuth: b64Bytes({ length: 32 }),
  totpCode: totpCodeSchema.optional(),
  turnstile: turnstileSchema,
});
export const recoverStartResponseSchema = z.object({
  token: z.string(),
  userId: uuidSchema,
  wrappedMkRec: z.string(),
});

export const recoverFinishRequestSchema = z.object({
  token: linkTokenSchema,
  newAuthKey: authKeySchema,
  kdf: kdfInputSchema,
  wrappedMkPw: wrappedKeySchema,
  newRecovery: z.object({ recAuth: b64Bytes({ length: 32 }), wrappedMkRec: wrappedKeySchema }),
});

export const recoveryKeyRotateRequestSchema = z.object({
  authKey: authKeySchema,
  recAuth: b64Bytes({ length: 32 }),
  wrappedMkRec: wrappedKeySchema,
});

export const totpBeginRequestSchema = z.object({ authKey: authKeySchema });
export const totpEnableRequestSchema = z.object({ code: totpCodeSchema });
export const totpDisableRequestSchema = z.object({ authKey: authKeySchema, code: totpCodeSchema });

// --- Admin ---------------------------------------------------------------------------------------

export const invitationStatusSchema = z.enum(['active', 'used', 'revoked', 'expired']);
export const invitationSchema = z.object({
  id: uuidSchema,
  status: invitationStatusSchema,
  createdAt: z.string(),
  expiresAt: z.string(),
  usedAt: z.string().nullable(),
  /** Nota del admin (solo la ve el panel). */
  note: z.string().nullable(),
  /** Cuota inicial de la cuenta invitada en bytes cifrados; null = la cuota por defecto. */
  quotaBytes: z.number().int().nullable(),
  /** Nombre de quien la usó (si la cuenta sigue existiendo). */
  username: z.string().nullable(),
});
export type Invitation = z.infer<typeof invitationSchema>;

/** Alta de una invitación (change 15): nota y cuota inicial opcionales. */
export const createInvitationRequestSchema = z
  .object({
    note: z.string().trim().max(200).optional(),
    quotaBytes: z.number().int().min(0).max(1e15).nullable().optional(),
  })
  .strict();
export type CreateInvitationRequest = z.infer<typeof createInvitationRequestSchema>;
export const createdLinkResponseSchema = z.object({
  id: uuidSchema,
  url: z.string(),
  expiresAt: z.string(),
});

export const adminUserSchema = z.object({
  id: uuidSchema,
  username: z.string(),
  role: roleSchema,
  status: userStatusSchema,
  totpEnabled: z.boolean(),
  createdAt: z.string(),
});
export type AdminUser = z.infer<typeof adminUserSchema>;

export const resetAccountRequestSchema = z.object({
  confirmUsername: z.string().max(64),
  authKey: authKeySchema,
  totpCode: totpCodeSchema,
});

/** Errores estables de la API (`{ error: code }`). */
export type ApiErrorCode =
  | 'invalid_request'
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'csrf'
  | 'rate_limited'
  | 'invalid_credentials'
  | 'account_disabled'
  | 'totp_required'
  | 'invalid_totp'
  | 'invalid_link'
  | 'invalid_recovery'
  | 'username_taken'
  | 'conflict'
  | 'turnstile_failed'
  | 'confirmation_mismatch'
  // Árbol y almacenamiento (change 04)
  | 'cycle'
  | 'trashed'
  | 'not_trashed'
  | 'parent_unavailable'
  | 'insufficient_storage'
  | 'quota_exceeded'
  | 'storage_unavailable'
  | 'range_not_satisfiable'
  | 'invalid_root'
  | 'too_deep'
  | 'node_limit'
  // Subidas y descargas (change 05)
  | 'too_large'
  | 'checksum_mismatch'
  | 'upload_incomplete'
  | 'upload_busy'
  | 'upload_limit'
  | 'invalid_header'
  // Respaldos (change 08)
  | 'backup_running'
  // Versiones (change 07)
  | 'version_current'
  // Copiar: el origen cambió de versión desde que el cliente abrió su clave.
  | 'version_changed'
  | 'reauth_required'
  | 'stale_key'
  | 'rotation_stale'
  | 'rotation_pending'
  | 'rotation_required'
  // Enlaces y solicitudes (change 11)
  | 'link_expired'
  | 'link_exhausted'
  | 'request_closed'
  | 'request_full'
  | 'request_pending'
  // Change 13: ya hay un derivado y solo el dueño o quien subió la versión puede sustituirlo.
  | 'derivative_exists'
  | 'upload_concurrency'
  | 'transfer_concurrency'
  | 'server_busy'
  | 'link_limit'
  // Change 15: modo «solo admin» (mantenimiento) activo para quien no es admin.
  | 'maintenance'
  // D-033: guarda de cuerpos (tipo no admitido, sin longitud) y enlaces demasiado grandes.
  | 'unsupported_media_type'
  | 'length_required'
  | 'link_too_large'

  // Importación (change 17)
  | 'import_pending'
  | 'import_busy'
  | 'import_locked'
  | 'source_unavailable'
  | 'invalid_path'

  // Pool de destinos (change 18)
  | 'storage_job_running'
  | 'invalid_pool';

/** Mensaje del modo «solo admin» en los dos idiomas (null = el texto por defecto de la web). */
export const maintenanceMessageSchema = z
  .object({
    es: z.string().trim().max(500),
    en: z.string().trim().max(500),
  })
  .strict();
export type MaintenanceMessage = z.infer<typeof maintenanceMessageSchema>;

export const authConfigResponseSchema = z.object({
  turnstileSiteKey: z.string().nullable(),
  /**
   * Origen dedicado del widget de Turnstile (change 15, `FD_TURNSTILE_ORIGIN`); null = el
   * documento del widget se sirve desde el propio origen de la app (modo de compatibilidad).
   */
  turnstileOrigin: z.string().nullable().default(null),
  /** Modo «solo admin»: la página de entrada lo muestra antes de pedir credenciales. */
  maintenance: z
    .object({ active: z.boolean(), message: maintenanceMessageSchema.nullable() })
    .default({ active: false, message: null }),
});
export type AuthConfig = z.infer<typeof authConfigResponseSchema>;
