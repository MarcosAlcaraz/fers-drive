import { z } from 'zod';
import { uuidSchema } from './auth.js';

// --- Límites de uso por usuario y protección del servidor (change 14) ---------------------------

/** 1 Mbps en bytes por segundo (la web muestra los anchos de banda en Mbps). */
export const MBPS = 125_000;

/** Ancho de banda en bytes/s: de 64 KB/s a 10 GB/s; `null` = sin límite. */
const bytesPerSec = z.number().int().min(64_000).max(10_000_000_000);

/**
 * Límites de un usuario. Cada campo `null` significa «sin límite». Los usuarios normales parten de
 * `defaults`; el admin, de todo `null` (sin límites) salvo que se le configure un override.
 */
export const userLimitsSchema = z
  .object({
    /** Peticiones de trozos de subida en vuelo a la vez («subidas simultáneas»). */
    uploadConcurrency: z.number().int().min(1).max(64).nullable(),
    /**
     * Transferencias (trozos, blobs y miniaturas) en curso o esperando turno a la vez. La siguiente
     * recibe `429 transfer_concurrency` inmediato: un usuario no acapara los huecos globales.
     */
    maxConcurrentTransfers: z.number().int().min(1).max(256).nullable(),
    /** Ancho de banda de subida (trozos y miniaturas). */
    uploadBytesPerSec: bytesPerSec.nullable(),
    /** Ancho de banda de bajada (blobs y miniaturas). */
    downloadBytesPerSec: bytesPerSec.nullable(),
    /** Peticiones a la API por minuto (todas las rutas con sesión). */
    requestsPerMinute: z.number().int().min(30).max(1_000_000).nullable(),
    /** Altas de nodos (carpetas, archivos y copias) por minuto. */
    nodeCreatesPerMinute: z.number().int().min(1).max(100_000).nullable(),
    /** Enlaces públicos vigentes (sin caducar) a la vez. */
    maxActiveLinks: z.number().int().min(0).max(100_000).nullable(),
    /** Solicitudes de archivos abiertas a la vez. */
    maxOpenRequests: z.number().int().min(0).max(100_000).nullable(),
  })
  .strict();
export type UserLimits = z.infer<typeof userLimitsSchema>;
export type UserLimitKey = keyof UserLimits;
export const USER_LIMIT_KEYS = Object.keys(userLimitsSchema.shape) as UserLimitKey[];

/** Override de un usuario: solo los campos presentes sustituyen a los de su rol. */
export const userLimitsOverrideSchema = userLimitsSchema.partial().strict();
export type UserLimitsOverride = z.infer<typeof userLimitsOverrideSchema>;

/** Porción máxima de una espera de ancho de banda (los trozos más grandes se reparten). */
export const PACE_SLICE_BYTES = 256 * 1024;
/**
 * Espera máxima de una porción con el tope global repartido entre todas las transferencias: muy por
 * debajo del tiempo de inactividad del socket (`FD_CONNECTION_TIMEOUT_SEC`, mínimo 60 s).
 */
export const MAX_SLICE_WAIT_SEC = 20;
/** Porción de los huecos globales que puede ocupar un solo sujeto (reserva para los demás). */
export const MAX_SUBJECT_SHARE = 0.5;

/** Huecos globales que puede ocupar un sujeto: la mitad (redondeada hacia arriba), al menos 1. */
export function subjectShare(maxConcurrentTransfers: number): number {
  return Math.max(1, Math.ceil(maxConcurrentTransfers * MAX_SUBJECT_SHARE));
}

/** Tope global mínimo para `maxConcurrentTransfers` transferencias (ver `MAX_SLICE_WAIT_SEC`). */
export function minGlobalBytesPerSec(maxConcurrentTransfers: number): number {
  return Math.ceil((maxConcurrentTransfers * PACE_SLICE_BYTES) / MAX_SLICE_WAIT_SEC);
}

/** Protección del servidor: topes que se aplican a todos (también al admin). */
export const globalLimitsSchema = z
  .object({
    /** Ancho de banda total de subida hacia la app. */
    uploadBytesPerSec: bytesPerSec.nullable(),
    /** Ancho de banda total de bajada desde la app. */
    downloadBytesPerSec: bytesPerSec.nullable(),
    /** Transferencias (trozos, blobs y miniaturas) en curso a la vez; el resto espera turno. */
    maxConcurrentTransfers: z.number().int().min(1).max(4096),
    /** Espera máxima de una transferencia por un turno antes de responder `429 server_busy`. */
    queueTimeoutSec: z.number().int().min(1).max(60),
    /** 429 por hora de un mismo usuario a partir de los que se registra un evento de abuso. */
    abuseRateLimitedPerHour: z.number().int().min(1).max(1_000_000),
  })
  .strict()
  .superRefine((g, ctx) => {
    // Con el tope repartido entre todas las transferencias, cada porción debe pasar en menos de
    // MAX_SLICE_WAIT_SEC: si no, el socket quedaría inactivo y lo cerraría `connectionTimeout`.
    const min = minGlobalBytesPerSec(g.maxConcurrentTransfers);
    for (const key of ['uploadBytesPerSec', 'downloadBytesPerSec'] as const) {
      const rate = g[key];
      if (rate !== null && rate < min) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `too_low_for_transfers:${min}`,
        });
      }
    }
  });
export type GlobalLimits = z.infer<typeof globalLimitsSchema>;

/** Tráfico anónimo: visitantes de enlaces públicos y remitentes de solicitudes. */
export const anonLimitsSchema = z
  .object({
    /** Por enlace o solicitud. */
    perLinkBytesPerSec: bytesPerSec.nullable(),
    /** Por dueño (todos sus enlaces y solicitudes juntos). */
    perOwnerBytesPerSec: bytesPerSec.nullable(),
    /** Todo el tráfico anónimo junto. */
    totalBytesPerSec: bytesPerSec.nullable(),
    /** Transferencias anónimas en curso a la vez (dentro del tope global). */
    maxConcurrentTransfers: z.number().int().min(1).max(1024),
    /** Transferencias en curso o esperando a la vez de un mismo enlace o solicitud. */
    perLinkConcurrentTransfers: z.number().int().min(1).max(64),
  })
  .strict();
export type AnonLimits = z.infer<typeof anonLimitsSchema>;

/** Política completa guardada en `instance_settings.usage_limits`. */
export const limitsPolicySchema = z
  .object({
    defaults: userLimitsSchema,
    global: globalLimitsSchema,
    anon: anonLimitsSchema,
    users: z.record(uuidSchema, userLimitsOverrideSchema),
  })
  .strict();
export type LimitsPolicy = z.infer<typeof limitsPolicySchema>;

/** `PUT /api/admin/limits`: valores por defecto, globales y anónimos (sin los overrides). */
export const limitsPolicyRequestSchema = limitsPolicySchema.omit({ users: true });
export type LimitsPolicyRequest = z.infer<typeof limitsPolicyRequestSchema>;

/** Límites sin ningún tope (los del admin salvo override). */
export const UNLIMITED_USER_LIMITS: UserLimits = {
  uploadConcurrency: null,
  maxConcurrentTransfers: null,
  uploadBytesPerSec: null,
  downloadBytesPerSec: null,
  requestsPerMinute: null,
  nodeCreatesPerMinute: null,
  maxActiveLinks: null,
  maxOpenRequests: null,
};

/**
 * Valores iniciales (ajustables en caliente desde el panel). Pensados para 5–10 testers en un host
 * con > 100 Mbps de subida que comparte con otros servicios: la bajada global (lo que sale por la
 * conexión del host) se queda en 80 Mbps para no saturarla.
 */
export const DEFAULT_LIMITS_POLICY: LimitsPolicy = {
  defaults: {
    uploadConcurrency: 4,
    maxConcurrentTransfers: 8,
    uploadBytesPerSec: 40 * MBPS,
    downloadBytesPerSec: 40 * MBPS,
    requestsPerMinute: 3000,
    nodeCreatesPerMinute: 300,
    maxActiveLinks: 200,
    maxOpenRequests: 50,
  },
  global: {
    uploadBytesPerSec: 400 * MBPS,
    downloadBytesPerSec: 80 * MBPS,
    maxConcurrentTransfers: 64,
    queueTimeoutSec: 20,
    abuseRateLimitedPerHour: 100,
  },
  anon: {
    perLinkBytesPerSec: 16 * MBPS,
    perOwnerBytesPerSec: 40 * MBPS,
    totalBytesPerSec: 64 * MBPS,
    maxConcurrentTransfers: 16,
    perLinkConcurrentTransfers: 4,
  },
  users: {},
};

/** Límites efectivos de un usuario: los de su rol más su override. */
export function effectiveUserLimits(
  policy: LimitsPolicy,
  user: { id: string; role: 'admin' | 'user' },
): UserLimits {
  const base = user.role === 'admin' ? UNLIMITED_USER_LIMITS : policy.defaults;
  return { ...base, ...policy.users[user.id] };
}

// --- Métricas (sin contenido ni nombres: solo contadores por usuario) ---------------------------

export const metricsWindowSchema = z.enum(['hour', 'day', 'month']);
export type MetricsWindow = z.infer<typeof metricsWindowSchema>;

export const usageCountersSchema = z.object({
  bytesUp: z.number(),
  bytesDown: z.number(),
  requests: z.number(),
  /** Respuestas 429 recibidas. */
  limited: z.number(),
});
export type UsageCounters = z.infer<typeof usageCountersSchema>;

/** Serie de las últimas 24 h, una entrada por hora (la última es la hora en curso). */
export const usageSeriesSchema = z.array(
  usageCountersSchema.extend({ hour: z.string() /* ISO del inicio de la hora */ }),
);
export type UsageSeries = z.infer<typeof usageSeriesSchema>;

export const adminUserMetricsSchema = z.object({
  id: uuidSchema,
  username: z.string(),
  role: z.enum(['admin', 'user']),
  status: z.enum(['pending_setup', 'active', 'disabled']),
  windows: z.object({
    hour: usageCountersSchema,
    day: usageCountersSchema,
    month: usageCountersSchema,
  }),
  series: usageSeriesSchema,
  activeUploads: z.number(),
  activeTransfers: z.number(),
  usedBytes: z.number(),
  quotaBytes: z.number().nullable(),
  lastActiveAt: z.string().nullable(),
  limits: userLimitsSchema,
  override: userLimitsOverrideSchema,
});
export type AdminUserMetrics = z.infer<typeof adminUserMetricsSchema>;

export const abuseEventSchema = z.object({
  id: z.number(),
  at: z.string(),
  event: z.string(),
  /** Usuario afectado (si lo hay): nombre visible para el admin, nunca IP ni contenido. */
  username: z.string().nullable(),
  count: z.number().nullable(),
});
export type AbuseEvent = z.infer<typeof abuseEventSchema>;

export const adminMetricsResponseSchema = z.object({
  at: z.string(),
  global: z.object({
    windows: z.object({
      hour: usageCountersSchema,
      day: usageCountersSchema,
      month: usageCountersSchema,
    }),
    series: usageSeriesSchema,
    activeTransfers: z.number(),
    queuedTransfers: z.number(),
    anonActiveTransfers: z.number(),
    /** Conexiones HTTP abiertas con la app (frente a `FD_MAX_CONNECTIONS`). */
    openConnections: z.number(),
    maxConnections: z.number(),
    anon: z.object({
      hour: usageCountersSchema,
      day: usageCountersSchema,
      month: usageCountersSchema,
    }),
  }),
  users: z.array(adminUserMetricsSchema),
  abuse: z.array(abuseEventSchema),
});
export type AdminMetrics = z.infer<typeof adminMetricsResponseSchema>;

export const adminLimitsResponseSchema = z.object({
  policy: limitsPolicySchema,
  initial: limitsPolicyRequestSchema,
});
export type AdminLimits = z.infer<typeof adminLimitsResponseSchema>;
