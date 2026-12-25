import {
  type UploadState,
  UPLOAD_MAX_REQUEST_BYTES,
  chunkQuerySchema,
  copyFileRequestSchema,
  createFileRequestSchema,
  newVersionRequestSchema,
  sha256HexSchema,
  toBase64Url,
  uuidSchema,
} from '@fers-drive/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import { HttpError, parseBody } from '../http.js';
import type { UploadService, UploadWithVersion } from '../uploads.js';
import type { UsageControl } from '../limits/usage.js';
import { nodeToWire } from './nodes.js';

export function uploadToWire({ upload, version, node }: UploadWithVersion): UploadState {
  return {
    id: upload.id,
    kind: upload.kind,
    nodeId: upload.nodeId,
    versionId: version.id,
    blobId: version.blobId,
    wrappedCvk: toBase64Url(version.wrappedCvk),
    encVmeta: toBase64Url(version.encVmeta),
    keyEpoch: node.keyEpoch,
    cipherSize: version.cipherSize,
    chunkLog2: version.chunkLog2,
    totalChunks: upload.totalChunks,
    received: upload.received,
    createdAt: upload.createdAt.toISOString(),
    expiresAt: upload.expiresAt.toISOString(),
  };
}

function paramId(request: FastifyRequest): string {
  const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data;
}

/**
 * Subidas (§2.11) y copia (§2.13). Rutas en su propio ámbito: solo aquí se acepta
 * `application/octet-stream`, y el cuerpo llega como stream (nunca entero en memoria) a `writeAt`,
 * que lo acota al tamaño de los trozos pedidos y al `cipher_size` declarado.
 */
export async function registerUploadRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  uploadsSvc: UploadService,
  usage: UsageControl,
): Promise<void> {
  await app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_request, payload, done) => {
      done(null, payload);
    });

    scope.post('/api/files', async (request, reply) => {
      const { user } = ctx.requireFull(request);
      ctx.limit('uploadsCreateUser', user.id);
      // B3: tras muchos `quota_exceeded` en carpetas ajenas, ninguna reserva (sin oráculo).
      ctx.checkLimit('quotaProbeUser', user.id);
      usage.limitNodes(user);
      const body = parseBody(createFileRequestSchema, request.body);
      const created = await uploadsSvc.createFile(user.id, body);
      return reply
        .code(201)
        .send({ node: nodeToWire(created.nodeRow, user.id), upload: uploadToWire(created) });
    });

    scope.post('/api/nodes/:id/versions', async (request, reply) => {
      const { user } = ctx.requireFull(request);
      ctx.limit('uploadsCreateUser', user.id);
      // B3: tras muchos `quota_exceeded` en carpetas ajenas, ninguna reserva (sin oráculo).
      ctx.checkLimit('quotaProbeUser', user.id);
      const id = paramId(request);
      const body = parseBody(newVersionRequestSchema, request.body);
      return reply
        .code(201)
        .send({ upload: uploadToWire(await uploadsSvc.createVersion(user.id, id, body)) });
    });

    scope.post('/api/nodes/:id/copy', async (request, reply) => {
      const { user } = ctx.requireFull(request);
      ctx.limit('uploadsCreateUser', user.id);
      // B3: tras muchos `quota_exceeded` en carpetas ajenas, ninguna reserva (sin oráculo).
      ctx.checkLimit('quotaProbeUser', user.id);
      usage.limitNodes(user);
      const id = paramId(request);
      const body = parseBody(copyFileRequestSchema, request.body);
      // La copia física es E/S de disco: se apunta en las cubetas de subida (usuario y global).
      const copied = await uploadsSvc.copy(user.id, id, body, (bytes) =>
        usage.chargeCopy(user, bytes),
      );
      return reply.code(201).send(nodeToWire(copied, user.id));
    });

    scope.get('/api/uploads', async (request, reply) => {
      const { user } = ctx.requireFull(request);
      reply.header('cache-control', 'no-store');
      return (await uploadsSvc.list(user.id)).map(uploadToWire);
    });

    scope.get('/api/uploads/:id', async (request, reply) => {
      const { user } = ctx.requireFull(request);
      reply.header('cache-control', 'no-store');
      return uploadToWire(await uploadsSvc.get(user.id, paramId(request)));
    });

    scope.put(
      '/api/uploads/:id/chunks',
      {
        bodyLimit: UPLOAD_MAX_REQUEST_BYTES,
        // D-033: sesión antes de leer el cuerpo; solo binario, en streaming.
        config: { bodyAuth: 'full', binaryOnly: true, streamBody: true },
      },
      async (request, reply) => {
        const { user } = ctx.requireFull(request);
        ctx.limit('uploadChunksUser', user.id);
        const id = paramId(request);
        const query = chunkQuerySchema.safeParse(request.query ?? {});
        const sha = sha256HexSchema.safeParse(request.headers['x-fd-sha256']);
        if (!query.success || !sha.success) throw new HttpError(400, 'invalid_request');
        if (request.headers['content-type'] !== 'application/octet-stream') {
          throw new HttpError(400, 'invalid_request');
        }
        const rawLength = request.headers['content-length'];
        const contentLength =
          typeof rawLength === 'string' && /^\d{1,10}$/.test(rawLength)
            ? Number(rawLength)
            : undefined;
        if (contentLength === undefined || contentLength > UPLOAD_MAX_REQUEST_BYTES) {
          throw new HttpError(
            contentLength === undefined ? 400 : 413,
            contentLength === undefined ? 'invalid_request' : 'too_large',
          );
        }
        const body = request.body;
        if (!body || typeof body !== 'object') throw new HttpError(400, 'invalid_request');
        // Subidas simultáneas, turno global y ancho de banda (change 14), en streaming.
        const transfer = await usage.begin(
          reply,
          { kind: 'user', id: user.id, role: user.role },
          'up',
          { upload: true },
        );
        const received = await uploadsSvc.writeChunks(user.id, id, {
          from: query.data.from,
          count: query.data.count,
          sha256: sha.data,
          contentLength,
          body: transfer.shapeUpload(body as AsyncIterable<Uint8Array>) as never,
        });
        return { received };
      },
    );

    scope.post('/api/uploads/:id/complete', async (request) => {
      const { user } = ctx.requireFull(request);
      const node = await uploadsSvc.complete(user.id, paramId(request));
      return { node: nodeToWire(node, user.id) };
    });

    scope.delete('/api/uploads/:id', async (request, reply) => {
      const { user } = ctx.requireFull(request);
      await uploadsSvc.cancel(user.id, paramId(request));
      return reply.code(204).send();
    });
  });
}
