import { sql } from 'drizzle-orm';
import type { Database } from './db/client.js';

const DAY_MS = 86400_000;

/** Retención por defecto y mínima de `audit_log` en días (`FD_AUDIT_RETENTION_DAYS`). */
export const DEFAULT_AUDIT_RETENTION_DAYS = 90;
export const MIN_AUDIT_RETENTION_DAYS = 7;

export interface AuditPurgeOptions {
  retentionDays: number;
  now?: () => number;
  /** Filas por sentencia (cada lote es su propia transacción implícita). */
  batchSize?: number;
  /** Lotes como mucho por pasada; lo que quede se borra en el siguiente mantenimiento. */
  maxBatches?: number;
}

/**
 * Borra las filas de `audit_log` con más de `retentionDays` días (D-038). Por lotes acotados,
 * cada uno en su propia sentencia fuera de cualquier transacción: solo bloquea las filas que
 * borra y durante lo que dura ese lote, así que nunca retiene a quien escribe en la auditoría.
 * Ninguna lógica de seguridad lee filas antiguas (los bloqueos van en memoria, el contador de
 * intentos fallidos en `users` y el dispositivo conocido en una cookie firmada); el panel solo
 * muestra los 50 eventos de abuso más recientes. El mínimo de 7 días lo impone la configuración;
 * aquí se vuelve a aplicar por si alguien llama sin pasar por ella.
 */
export async function purgeAuditLog(db: Database, opts: AuditPurgeOptions): Promise<number> {
  const days = Math.max(MIN_AUDIT_RETENTION_DAYS, opts.retentionDays);
  const now = opts.now ?? Date.now;
  const batchSize = Math.max(1, opts.batchSize ?? 5000);
  const maxBatches = Math.max(1, opts.maxBatches ?? 40);
  const cutoff = new Date(now() - days * DAY_MS).toISOString();
  let total = 0;
  for (let i = 0; i < maxBatches; i++) {
    // `audit_log_at_idx` acota la subconsulta; `skip locked` evita esperar a otra pasada.
    const rows = await db.execute<{ id: string }>(sql`
      delete from audit_log
       where id in (
         select id from audit_log
          where at < ${cutoff}::timestamptz
          order by at
          limit ${batchSize}
          for update skip locked)
      returning id`);
    const n = [...rows].length;
    total += n;
    if (n < batchSize) break;
    // Cede el bucle de eventos entre lotes.
    await new Promise((resolve) => setImmediate(resolve));
  }
  return total;
}
