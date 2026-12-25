import { derivativeKindSchema, derivativeMaxCipherBytes, uuidSchema } from '@fers-drive/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import type { DerivativeService } from '../derivatives.js';
import { HttpError } from '../http.js';
import type { StorageService } from '../storage/service.js';
import type { UsageControl } from '../limits/usage.js';
import { sendBlob } from './nodes.js';

function params(request: FastifyRequest) {
  const p = request.params as { versionId?: unknown; kind?: unknown };
  const versionId = uuidSchema.safeParse(p.versionId);
  const kind = derivativeKindSchema.safeParse(p.kind);
  if (!versionId.success || !kind.success) throw new HttpError(404, 'not_found');
  return { versionId: versionId.data, kind: kind.data };
}

/**
 * Miniaturas y vistas previas cifradas (change 13, D-028). Ámbito propio: solo aquí se acepta
 * `application/octet-stream` como `Buffer`, con un tope del tamaño máximo de una vista previa.
 */
export async function registerDerivativeRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  svc: DerivativeService,
  storage: StorageService,
  usage: UsageControl,
): Promise<void> {
  const bodyLimit = derivativeMaxCipherBytes('preview');
  await app.register(async (scope) => {
    scope.addContentTypeParser(
      'application/octet-stream',
      { parseAs: 'buffer', bodyLimit },
      (_request, body, done) => done(null, body),
    );

    scope.put(
      '/api/versions/:versionId/derivatives/:kind',
      // D-033: sesión antes de leer el cuerpo y solo binario (el JSON nunca llega a analizarse).
      { bodyLimit, config: { bodyAuth: 'full', binaryOnly: true } },
      async (request, reply) => {
        const { user } = ctx.requireFull(request);
        ctx.limit('derivativesUser', user.id);
        // B3: sin reservas tras muchos `quota_exceeded` en carpetas ajenas (sin oráculo).
        ctx.checkLimit('quotaProbeUser', user.id);
        const { versionId, kind } = params(request);
        if (request.headers['content-type'] !== 'application/octet-stream') {
          throw new HttpError(400, 'invalid_request');
        }
        const body = request.body;
        if (!Buffer.isBuffer(body)) throw new HttpError(400, 'invalid_request');
        // Cuerpo pequeño ya recibido (≤ 2 MiB): se cobra entero en la cubeta de subida (change 14).
        const subject = { kind: 'user', id: user.id, role: user.role } as const;
        await (await usage.begin(reply, subject, 'up')).charge(body.length);
        return svc.put(user.id, versionId, kind, body);
      },
    );

    scope.get('/api/versions/:versionId/derivatives/:kind', async (request, reply) => {
      const { user } = ctx.requireFull(request);
      const { versionId, kind } = params(request);
      const object = await svc.forUser(user.id, versionId, kind);
      const subject = { kind: 'user', id: user.id, role: user.role } as const;
      return sendBlob(request, reply, storage, object, await usage.begin(reply, subject, 'down'));
    });
  });
}
