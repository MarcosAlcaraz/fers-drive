import type { ApiErrorCode } from '@fers-drive/shared';
import type { FastifyReply } from 'fastify';
import type { z } from 'zod';

/** Error HTTP con código estable; el cuerpo es siempre `{ error: code }` (sin detalles internos). */
export class HttpError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: ApiErrorCode,
    readonly extra?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'HttpError';
  }
}

export function parseBody<S extends z.ZodType>(schema: S, body: unknown): z.output<S> {
  const parsed = schema.safeParse(body ?? {});
  if (!parsed.success) throw new HttpError(400, 'invalid_request');
  return parsed.data;
}

export function sendError(reply: FastifyReply, error: HttpError): FastifyReply {
  // Todo 429 (y cualquier error con espera sugerida) lleva `Retry-After` además del campo JSON.
  if (typeof error.extra?.retryAfter === 'number') {
    reply.header('retry-after', String(error.extra.retryAfter));
  }
  return reply.code(error.statusCode).send({ error: error.code, ...error.extra });
}
