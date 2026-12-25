import { z } from 'zod';

// --- Respaldos (change 08) -----------------------------------------------------------------------

const bytesSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** Zona horaria IANA que el entorno sabe resolver (p. ej. `UTC`, `America/Mexico_City`). */
export function isValidTimeZone(tz: string): boolean {
  if (typeof tz !== 'string' || tz.length === 0 || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/** Frecuencia: manual, diaria a una hora local (`HH:MM`) o cada N horas. */
export const backupScheduleSchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('manual') }).strict(),
  z
    .object({
      mode: z.literal('daily'),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
    })
    .strict(),
  z.object({ mode: z.literal('interval'), hours: z.number().int().min(1).max(168) }).strict(),
]);
export type BackupSchedule = z.infer<typeof backupScheduleSchema>;

export const backupConfigSchema = z
  .object({
    schedule: backupScheduleSchema,
    timezone: z.string().refine(isValidTimeZone, 'invalid time zone'),
    /** Días que se conservan los volcados de la BD (y los blobs que solo ellos referencian). */
    dbRetentionDays: z.number().int().min(1).max(3650),
    /** Espacio libre que debe quedar en el disco de respaldo tras copiar. */
    minFreeBytes: bytesSchema,
    /** Tope de lectura/escritura de blobs en bytes por segundo (0 = sin tope). */
    maxBytesPerSecond: bytesSchema,
    /** Copias de blobs en paralelo (baja: no saturar el disco). */
    concurrency: z.number().int().min(1).max(8),
    /** Releer cada blob copiado y comparar su SHA-256 (más lento, detecta fallos de escritura). */
    verifyCopies: z.boolean(),
    /** Tiempo máximo para copiar un blob (s); al pasarlo se aborta el respaldo. */
    objectTimeoutSeconds: z.number().int().min(60).max(86_400).default(7200),
    /** Tiempo máximo de un respaldo completo (min); al pasarlo se aborta y se liberan bloqueos. */
    runTimeoutMinutes: z.number().int().min(5).max(10_080).default(720),
  })
  .strict();
export type BackupConfig = z.infer<typeof backupConfigSchema>;

export const DEFAULT_BACKUP_CONFIG: BackupConfig = {
  schedule: { mode: 'daily', time: '03:30' },
  timezone: 'UTC',
  dbRetentionDays: 14,
  minFreeBytes: 1_000_000_000,
  maxBytesPerSecond: 100_000_000,
  concurrency: 2,
  verifyCopies: false,
  objectTimeoutSeconds: 7200,
  runTimeoutMinutes: 720,
};

export const createBackupDestinationRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(64),
    rootPath: z.string().min(2).max(4096),
  })
  .strict();

export const updateBackupDestinationRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(64).optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

export const backupRunStatusSchema = z.enum(['running', 'success', 'warning', 'failed']);
export type BackupRunStatus = z.infer<typeof backupRunStatusSchema>;

export const backupRunSchema = z.object({
  id: z.string(),
  destinationId: z.string().nullable(),
  trigger: z.enum(['schedule', 'manual', 'cli']),
  status: backupRunStatusSchema,
  startedAt: z.string(),
  finishedAt: z.string().nullable(),
  dumpName: z.string().nullable(),
  dbBytes: z.number(),
  objectsTotal: z.number(),
  objectsCopied: z.number(),
  bytesCopied: z.number(),
  objectsRemoved: z.number(),
  dumpsRemoved: z.number(),
  missingObjects: z.number(),
  error: z.string().nullable(),
});
export type BackupRun = z.infer<typeof backupRunSchema>;

export const backupDestinationSchema = z.object({
  id: z.string(),
  name: z.string(),
  rootPath: z.string(),
  enabled: z.boolean(),
  /** Espacio del disco medido en el último respaldo (null si nunca se respaldó). */
  lastFreeBytes: z.number().nullable(),
  lastTotalBytes: z.number().nullable(),
  lastSuccessAt: z.string().nullable(),
});
export type BackupDestination = z.infer<typeof backupDestinationSchema>;

export const backupAlertSchema = z.enum(['no_destination', 'never', 'last_failed', 'stale']);
export type BackupAlert = z.infer<typeof backupAlertSchema>;

export const adminBackupsResponseSchema = z.object({
  config: backupConfigSchema,
  destinations: z.array(backupDestinationSchema),
  runs: z.array(backupRunSchema),
  running: z.boolean(),
  lastSuccessAt: z.string().nullable(),
  nextRunAt: z.string().nullable(),
  alerts: z.array(backupAlertSchema),
});
export type AdminBackups = z.infer<typeof adminBackupsResponseSchema>;
