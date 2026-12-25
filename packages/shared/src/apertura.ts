import { z } from 'zod';
import { maintenanceMessageSchema } from './auth.js';

/**
 * Contratos del change 15 (apertura a testers): sesiones activas, modo «solo admin», bloqueos por
 * intentos fallidos, estado de la instancia y «Acerca de».
 */

// --- Sesiones activas (Ajustes) ------------------------------------------------------------------

export const activeSessionSchema = z.object({
  id: z.string(),
  /** La sesión de esta misma petición. */
  current: z.boolean(),
  /** Etiqueta aproximada del dispositivo («Firefox · Linux»); null si no se pudo deducir. */
  label: z.string().nullable(),
  remember: z.boolean(),
  createdAt: z.string(),
  lastSeen: z.string(),
  expiresAt: z.string(),
});
export type ActiveSession = z.infer<typeof activeSessionSchema>;

// --- Modo «solo admin» ---------------------------------------------------------------------------

export const accessModeSchema = z.enum(['open', 'admin_only']);
export type AccessMode = z.infer<typeof accessModeSchema>;

export const accessModeStateSchema = z.object({
  mode: accessModeSchema,
  message: maintenanceMessageSchema.nullable(),
  /** Desde cuándo está activo el modo actual (ISO) o null si nunca se cambió. */
  since: z.string().nullable(),
});
export type AccessModeState = z.infer<typeof accessModeStateSchema>;

export const accessModeRequestSchema = z
  .object({
    mode: accessModeSchema,
    message: maintenanceMessageSchema.nullable().optional(),
  })
  .strict();

// --- Bloqueos por intentos fallidos --------------------------------------------------------------

export const lockKindSchema = z.enum(['user', 'ip', 'user_ip', 'link']);
export type LockKind = z.infer<typeof lockKindSchema>;

export const securityLockSchema = z.object({
  /** Identificador opaco del bloqueo (para desbloquearlo); no revela la clave. */
  id: z.string(),
  kind: lockKindSchema,
  /** Regla que lo produjo (`loginUser`, `authFailIp`…). */
  rule: z.string(),
  /** Nombre de usuario tal como se tecleó (puede no existir), o null. */
  username: z.string().nullable(),
  /** IP enmascarada (último octeto o grupo oculto), o null. */
  ip: z.string().nullable(),
  until: z.string(),
  /** Bloqueos seguidos de esta clave (cada uno dura el doble, hasta el máximo de la regla). */
  strikes: z.number().int(),
});
export type SecurityLock = z.infer<typeof securityLockSchema>;

// --- Estado de la instancia (panel) --------------------------------------------------------------

export const statusCheckIdSchema = z.enum([
  'turnstile_off',
  'turnstile_same_origin',
  'hsts_off',
  'cookie_insecure',
  'public_url_missing',
  'trust_proxy_off',
  'notice_placeholders',
  'no_backup_destination',
  'backup_problem',
  'admin_only',
  'storage_problem',
  // D-033: proxy de confianza por número de saltos (confía en cualquier par directo) y cuotas
  // que, sumadas con las invitaciones pendientes, superan el tope global.
  'trust_proxy_hops',
  'quota_overcommit',
  // Change 19: sin FD_SOURCE_URL, «Acerca de» solo puede enlazar al código de referencia.
  'source_url_missing',
]);
export type StatusCheckId = z.infer<typeof statusCheckIdSchema>;

export const adminStatusSchema = z.object({
  version: z.string(),
  startedAt: z.string(),
  uptimeSec: z.number(),
  node: z.string(),
  accessMode: accessModeStateSchema,
  security: z.object({
    turnstile: z.enum(['off', 'same_origin', 'dedicated']),
    turnstileOrigin: z.string().nullable(),
    hstsMaxAge: z.number(),
    cookieSecure: z.boolean(),
    trustProxy: z.boolean(),
    publicUrl: z.string().nullable(),
  }),
  storage: z.object({
    usedBytes: z.number(),
    maxBytes: z.number().nullable(),
    targets: z.array(
      z.object({
        name: z.string(),
        available: z.boolean(),
        freeBytes: z.number().nullable(),
        totalBytes: z.number().nullable(),
      }),
    ),
  }),
  backup: z
    .object({
      lastSuccessAt: z.string().nullable(),
      nextRunAt: z.string().nullable(),
      alerts: z.array(z.string()),
    })
    .nullable(),
  users: z.object({ total: z.number(), active: z.number(), disabled: z.number() }),
  locks: z.number().int(),
  /** Comprobaciones para abrir a testers: cada una es un aviso (`warn`) o un problema (`error`). */
  checks: z.array(z.object({ id: statusCheckIdSchema, severity: z.enum(['warn', 'error']) })),
});
export type AdminStatus = z.infer<typeof adminStatusSchema>;

// --- Acerca de -----------------------------------------------------------------------------------

export const aboutResponseSchema = z.object({
  version: z.string(),
  license: z.literal('AGPL-3.0-or-later'),
  /** URL del código fuente de esta instancia (AGPLv3 §13), si el instalador la configuró. */
  sourceUrl: z.string().nullable(),
});
export type AboutResponse = z.infer<typeof aboutResponseSchema>;

/** Marcadores sin completar en el aviso de privacidad por defecto: `[[…]]`. */
export const NOTICE_PLACEHOLDER_RE = /\[\[[^\]\n]{1,80}\]\]/;
