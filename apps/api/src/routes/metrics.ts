import { createHash, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { UsageControl } from '../limits/usage.js';

const digest = (value: string) => createHash('sha256').update(value).digest();

/**
 * `GET /metrics` en formato de texto de Prometheus, solo con `Authorization: Bearer <FD_METRICS_TOKEN>`
 * (comparación en tiempo constante). Solo totales del servidor: nada por usuario, ni nombres, ni IP.
 * Sin token configurado responde siempre 404 (no cae en la web).
 */
export function registerMetricsRoute(
  app: FastifyInstance,
  usage: UsageControl,
  token: string | null,
) {
  const expected = token ? digest(`Bearer ${token}`) : null;
  app.get('/metrics', async (request, reply) => {
    const header = request.headers.authorization ?? '';
    if (!expected || !timingSafeEqual(digest(header), expected)) {
      return reply.code(404).send({ error: 'not_found' });
    }
    const t = usage.metrics.totals;
    const s = usage.stats();
    const policy = usage.policy.global;
    const lines = [
      '# HELP fd_bytes_total Bytes cifrados transferidos desde el arranque.',
      '# TYPE fd_bytes_total counter',
      `fd_bytes_total{direction="up"} ${t.bytesUp}`,
      `fd_bytes_total{direction="down"} ${t.bytesDown}`,
      '# HELP fd_requests_total Peticiones a la API con sesión o anónimas desde el arranque.',
      '# TYPE fd_requests_total counter',
      `fd_requests_total ${t.requests}`,
      '# HELP fd_rate_limited_total Respuestas 429 desde el arranque.',
      '# TYPE fd_rate_limited_total counter',
      `fd_rate_limited_total ${t.limited}`,
      '# HELP fd_transfers_active Transferencias en curso.',
      '# TYPE fd_transfers_active gauge',
      `fd_transfers_active ${s.activeTransfers}`,
      '# HELP fd_transfers_queued Transferencias esperando turno.',
      '# TYPE fd_transfers_queued gauge',
      `fd_transfers_queued ${s.queuedTransfers}`,
      '# HELP fd_transfers_max Tope de transferencias simultáneas.',
      '# TYPE fd_transfers_max gauge',
      `fd_transfers_max ${policy.maxConcurrentTransfers}`,
      '# HELP fd_connections_open Conexiones HTTP abiertas con la app.',
      '# TYPE fd_connections_open gauge',
      `fd_connections_open ${s.openConnections}`,
      '# HELP fd_connections_max Tope de conexiones (FD_MAX_CONNECTIONS).',
      '# TYPE fd_connections_max gauge',
      `fd_connections_max ${s.maxConnections}`,
      '',
    ];
    return reply
      .header('content-type', 'text/plain; version=0.0.4; charset=utf-8')
      .header('cache-control', 'no-store')
      .send(lines.join('\n'));
  });
}
