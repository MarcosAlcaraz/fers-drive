import {
  derivativeKindSchema,
  type OwnerFileRequest,
  type OwnerLink,
  UPLOAD_MAX_REQUEST_BYTES,
  adoptNodeRequestSchema,
  chunkQuerySchema,
  createFileRequestRequestSchema,
  createLinkRequestSchema,
  linkSessionRequestSchema,
  publicCreateFileSchema,
  publicLinkNodesQuerySchema,
  requestSessionRequestSchema,
  sha256HexSchema,
  toBase64Url,
  updateLinkRequestSchema,
  uuidSchema,
} from '@fers-drive/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import type { DerivativeService } from '../derivatives.js';
import { HttpError, parseBody } from '../http.js';
import type { LinkRow, LinkService } from '../links.js';
import type { FileRequestRow, RequestService } from '../requests.js';
import { QuotaExceededError } from '../storage/errors.js';
import type { StorageService } from '../storage/service.js';
import type { UploadService } from '../uploads.js';
import type { Subject, UsageControl } from '../limits/usage.js';
import { nodeToWire, sendBlob } from './nodes.js';
import { uploadToWire } from './uploads.js';

const b = toBase64Url;

function param(request: FastifyRequest, name: 'id' | 'versionId' | 'uploadId'): string {
  const parsed = uuidSchema.safeParse((request.params as Record<string, unknown>)[name]);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data;
}

function header(request: FastifyRequest, name: string): string | undefined {
  const v = request.headers[name];
  return typeof v === 'string' ? v : undefined;
}

export function linkToWire(l: LinkRow): OwnerLink {
  return {
    id: l.id,
    nodeId: l.nodeId,
    keyEpoch: l.keyEpoch,
    ownerCopy: b(l.ownerCopy),
    hasPassword: l.pwSalt !== null,
    expiresAt: l.expiresAt?.toISOString() ?? null,
    maxDownloads: l.maxDownloads,
    downloadCount: l.downloadCount,
    createdAt: l.createdAt.toISOString(),
  };
}

export function requestToWire(r: FileRequestRow & { pending?: number }): OwnerFileRequest {
  return {
    id: r.id,
    folderId: r.folderId,
    keyEpoch: r.keyEpoch,
    pkReq: b(r.pkReq),
    ownerKey: b(r.ownerKey),
    encTitle: b(r.encTitle),
    askName: r.askName,
    expiresAt: r.expiresAt.toISOString(),
    maxFiles: r.maxFiles,
    maxBytes: r.maxBytes,
    usedFiles: r.usedFiles,
    usedBytes: r.usedBytes,
    closedAt: r.closedAt?.toISOString() ?? null,
    createdAt: r.createdAt.toISOString(),
    pending: r.pending ?? 0,
  };
}

/**
 * Enlaces públicos y solicitudes de archivos (change 11). Rutas del dueño (con sesión) y rutas
 * públicas (`/api/public/*`, sin sesión): todas responden `no-store`, sin nombres ni cifras de la
 * cuota del dueño, con 404 uniforme para ids inexistentes y límites de ritmo por IP y por enlace.
 */
export async function registerLinkRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  linksSvc: LinkService,
  requestsSvc: RequestService,
  uploadsSvc: UploadService,
  storage: StorageService,
  derivativesSvc: DerivativeService,
  usage: UsageControl,
): Promise<void> {
  const linkSubject = (link: LinkRow): Subject => ({
    kind: 'anon',
    key: `link:${link.id}`,
    ownerId: link.ownerId,
  });
  // --- Enlaces: dueño --------------------------------------------------------------------------

  app.get('/api/nodes/:id/links', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    reply.header('cache-control', 'no-store');
    return (await linksSvc.listForNode(user.id, param(request, 'id'))).map(linkToWire);
  });

  app.post('/api/nodes/:id/links', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('linksUser', user.id);
    const nodeId = param(request, 'id');
    const body = parseBody(createLinkRequestSchema, request.body);
    const maxLinks = usage.limitsFor(user).maxActiveLinks;
    if (maxLinks !== null && (await linksSvc.countActive(user.id)) >= maxLinks) {
      throw new HttpError(409, 'link_limit', { limit: maxLinks });
    }
    const link = await linksSvc.create(user.id, nodeId, body);
    await ctx.audit('link_created', user.id, user.id, {
      linkId: link.id,
      nodeId,
      password: link.pwSalt !== null,
    });
    return reply.code(201).send(linkToWire(link));
  });

  app.patch('/api/links/:id', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('linksUser', user.id);
    const body = parseBody(updateLinkRequestSchema, request.body);
    const link = await linksSvc.update(user.id, param(request, 'id'), body);
    await ctx.audit('link_updated', user.id, user.id, { linkId: link.id });
    return linkToWire(link);
  });

  app.delete('/api/links/:id', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('linksUser', user.id);
    const link = await linksSvc.remove(user.id, param(request, 'id'));
    await ctx.audit('link_revoked', user.id, user.id, { linkId: link.id, nodeId: link.nodeId });
    return { rotationRequired: true, nodeId: link.nodeId };
  });

  // --- Enlaces: visitante sin sesión -----------------------------------------------------------

  app.get('/api/public/links/:id', async (request, reply) => {
    ctx.limit('publicLookupIp', ctx.ipKey(request));
    reply.header('cache-control', 'no-store');
    return linksSvc.info(param(request, 'id'));
  });

  app.post('/api/public/links/:id/session', async (request, reply) => {
    const ip = ctx.ipKey(request);
    const id = param(request, 'id');
    // Intentos apartados antes de cada espera y contados solo si fallan (M2). Las claves por
    // enlace solo se crean para enlaces que existen (L3: ids inventados no llenan la tabla).
    const attempt = ctx.attempt([
      ['linkAuthIp', ip],
      ['authFailIp', ip],
    ]);
    try {
      const body = parseBody(linkSessionRequestSchema, request.body);
      const link = await linksSvc.usableLink(id);
      attempt.add([
        ['linkAuthLinkIp', `${id}|${ip}`],
        ['linkAuthLink', id],
      ]);
      const session = await linksSvc.sessionFor(link, body.linkAuth);
      reply.header('cache-control', 'no-store');
      if (!session) {
        attempt.fail();
        throw new HttpError(401, 'invalid_credentials');
      }
      ctx.resetLimit('linkAuthLinkIp', `${id}|${ip}`, { strikes: true });
      return session;
    } finally {
      attempt.release();
    }
  });

  const authorizeLink = async (request: FastifyRequest, kind: 'fetch' | 'tree' = 'fetch') => {
    const id = param(request, 'id');
    ctx.limit(kind === 'tree' ? 'linkTreeIp' : 'linkFetchIp', ctx.ipKey(request));
    const authorized = await linksSvc.authorize(id, header(request, 'x-fd-link-token'));
    // Por enlace, solo con un token válido (L3: ids inventados no crean claves).
    ctx.limit(kind === 'tree' ? 'linkTreeLink' : 'linkFetchLink', id);
    return authorized;
  };

  app.get('/api/public/links/:id/nodes', async (request, reply) => {
    const { link } = await authorizeLink(request, 'tree');
    const q = publicLinkNodesQuerySchema.safeParse(request.query ?? {});
    if (!q.success) throw new HttpError(400, 'invalid_request');
    reply.header('cache-control', 'no-store');
    return linksSvc.tree(link, q.data.after, q.data.limit);
  });

  app.get('/api/public/links/:id/blobs/:versionId', async (request, reply) => {
    const { link, nonce } = await authorizeLink(request);
    const version = await linksSvc.version(link, nonce, param(request, 'versionId'));
    const transfer = await usage.begin(reply, linkSubject(link), 'down');
    return sendBlob(request, reply, storage, version, transfer);
  });

  // Miniatura o vista previa cifrada de un archivo del enlace (change 13): no cuenta descarga.
  app.get('/api/public/links/:id/derivatives/:versionId/:kind', async (request, reply) => {
    const { link, nonce } = await authorizeLink(request);
    const kind = derivativeKindSchema.safeParse((request.params as { kind?: unknown }).kind);
    if (!kind.success) throw new HttpError(404, 'not_found');
    const object = await derivativesSvc.forLink(
      linksSvc,
      link,
      nonce,
      param(request, 'versionId'),
      kind.data,
    );
    const transfer = await usage.begin(reply, linkSubject(link), 'down');
    return sendBlob(request, reply, storage, object, transfer);
  });

  // --- Solicitudes: dueño ----------------------------------------------------------------------

  app.get('/api/requests', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    reply.header('cache-control', 'no-store');
    return (await requestsSvc.list(user.id)).map(requestToWire);
  });

  app.get('/api/nodes/:id/requests', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    reply.header('cache-control', 'no-store');
    return (await requestsSvc.list(user.id, param(request, 'id'))).map(requestToWire);
  });

  app.post('/api/nodes/:id/requests', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('linksUser', user.id);
    const folderId = param(request, 'id');
    const body = parseBody(createFileRequestRequestSchema, request.body);
    const maxRequests = usage.limitsFor(user).maxOpenRequests;
    if (maxRequests !== null && (await requestsSvc.countOpen(user.id)) >= maxRequests) {
      throw new HttpError(409, 'link_limit', { limit: maxRequests });
    }
    const row = await requestsSvc.create(user.id, folderId, body);
    await ctx.audit('request_created', user.id, user.id, { requestId: row.id, folderId });
    return reply.code(201).send(requestToWire(row));
  });

  app.post('/api/requests/:id/close', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('linksUser', user.id);
    const row = await requestsSvc.close(user.id, param(request, 'id'));
    await uploadsSvc.cancelForRequest(row.id);
    await ctx.audit('request_closed', user.id, user.id, { requestId: row.id });
    return requestToWire(row);
  });

  app.delete('/api/requests/:id', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('linksUser', user.id);
    const id = param(request, 'id');
    // Primero se cierra (nada nuevo entra) y se cancelan las subidas en curso.
    await requestsSvc.close(user.id, id);
    await uploadsSvc.cancelForRequest(id);
    await requestsSvc.remove(user.id, id);
    await ctx.audit('request_deleted', user.id, user.id, { requestId: id });
    return reply.code(204).send();
  });

  app.post('/api/nodes/:id/adopt', async (request) => {
    const { user } = ctx.requireFull(request);
    const body = parseBody(adoptNodeRequestSchema, request.body);
    return nodeToWire(await requestsSvc.adopt(user.id, param(request, 'id'), body));
  });

  // --- Solicitudes: remitente sin cuenta -------------------------------------------------------

  app.get('/api/public/requests/:id', async (request, reply) => {
    ctx.limit('publicLookupIp', ctx.ipKey(request));
    reply.header('cache-control', 'no-store');
    return requestsSvc.info(param(request, 'id'));
  });

  app.post('/api/public/requests/:id/session', async (request, reply) => {
    const ip = ctx.ipKey(request);
    const attempt = ctx.attempt([['requestAuthIp', ip]]);
    try {
      ctx.limit('requestSessionIp', ip);
      const id = param(request, 'id');
      const body = parseBody(requestSessionRequestSchema, request.body);
      // Prueba del fragmento (reqAuth) antes de gastar el token de Turnstile: sin el fragmento, el
      // id de la solicitud no basta para subir.
      if (!(await requestsSvc.checkAuth(id, body.reqAuth))) {
        attempt.fail();
        throw new HttpError(401, 'invalid_credentials');
      }
      await ctx.requireTurnstile(request, body.turnstile, 'request');
      reply.header('cache-control', 'no-store');
      return await requestsSvc.session(id);
    } finally {
      attempt.release();
    }
  });

  await app.register(async (scope) => {
    scope.addContentTypeParser('application/octet-stream', (_request, payload, done) => {
      done(null, payload);
    });

    const anon = (request: FastifyRequest) =>
      requestsSvc.authorize(param(request, 'id'), header(request, 'x-fd-request-token'));

    scope.post('/api/public/requests/:id/files', async (request, reply) => {
      const ip = ctx.ipKey(request);
      ctx.limit('requestUploadIp', ip);
      const quotaActor = `anon:${ip}`;
      const actor = anon(request);
      // Tras muchos `quota_exceeded` desde una IP, en una solicitud o hacia un dueño, ninguna
      // reserva (sin oráculo de la cuota aunque se repartan las peticiones entre muchas IP).
      const { ownerId } = await requestsSvc.usable(actor.requestId);
      const probeKeys = [quotaActor, `anon-req:${actor.requestId}`, `anon-owner:${ownerId}`];
      for (const key of probeKeys) ctx.checkLimit('quotaProbeUser', key);
      const body = parseBody(publicCreateFileSchema, request.body);
      let created;
      try {
        created = await uploadsSvc.createRequestFile(actor, body, quotaActor);
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          // La IP la cuenta el manejador de errores; aquí, la solicitud y el dueño.
          for (const key of probeKeys.slice(1)) ctx.countFailure('quotaProbeUser', key);
        }
        throw error;
      }
      return reply.code(201).send({ nodeId: created.nodeRow.id, upload: uploadToWire(created) });
    });

    scope.put(
      '/api/public/requests/:id/uploads/:uploadId/chunks',
      {
        bodyLimit: UPLOAD_MAX_REQUEST_BYTES,
        // D-033: el token de subida anónima se comprueba antes de leer el cuerpo, y solo se
        // acepta binario (en streaming).
        config: {
          bodyAuth: (request) => {
            anon(request);
            return true;
          },
          binaryOnly: true,
          streamBody: true,
        },
      },
      async (request, reply) => {
        ctx.limit('requestChunksIp', ctx.ipKey(request));
        const actor = anon(request);
        const id = param(request, 'uploadId');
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
        // Tráfico anónimo: topes por solicitud, por dueño, total y global (change 14).
        const ownerId = await requestsSvc.ownerOf(actor.requestId);
        const transfer = await usage.begin(
          reply,
          { kind: 'anon', key: `request:${actor.requestId}`, ownerId },
          'up',
        );
        const received = await uploadsSvc.writeChunks(actor, id, {
          from: query.data.from,
          count: query.data.count,
          sha256: sha.data,
          contentLength,
          body: transfer.shapeUpload(body as AsyncIterable<Uint8Array>) as never,
        });
        return { received };
      },
    );

    scope.post('/api/public/requests/:id/uploads/:uploadId/complete', async (request) => {
      ctx.limit('requestChunksIp', ctx.ipKey(request));
      const node = await uploadsSvc.complete(anon(request), param(request, 'uploadId'));
      // El remitente solo sabe que terminó: nada del árbol del dueño.
      return { nodeId: node.id, done: true };
    });

    scope.delete('/api/public/requests/:id/uploads/:uploadId', async (request, reply) => {
      ctx.limit('requestChunksIp', ctx.ipKey(request));
      await uploadsSvc.cancel(anon(request), param(request, 'uploadId'));
      return reply.code(204).send();
    });
  });
}
