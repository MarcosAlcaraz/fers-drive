import {
  type SyncNode,
  createFolderRequestSchema,
  restoreNodeRequestSchema,
  syncQuerySchema,
  toBase64Url,
  updateNodeRequestSchema,
  uuidSchema,
} from '@fers-drive/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Database } from '../db/client.js';
import { links, shares, users } from '../db/schema.js';
import type { AuthContext } from '../auth/context.js';
import { derivativeKinds } from '../derivatives.js';
import type { LifecycleService } from '../lifecycle.js';
import type { Transfer, UsageControl } from '../limits/usage.js';
import { HttpError, parseBody } from '../http.js';
import { StorageError } from '../storage/errors.js';
import { objectRelPath } from '../storage/paths.js';
import { parseRange } from '../storage/range.js';
import type { StorageService } from '../storage/service.js';
import {
  type NodeRow,
  type TreeLimits,
  createFolder,
  listVersions,
  loadReadableVersion,
  purgeNode,
  restoreNode,
  setStar,
  syncPage,
  trashNode,
  updateNode,
} from '../tree.js';
import { safeError } from '../log-safe.js';

/**
 * Nodo para el cliente. `viewerId` distinto del dueño (destinatario o editor): sin `wrapRef` ni el
 * tipo de envoltura real de un archivo de solicitud sin aceptar (no revela qué solicitud lo trajo).
 */
export function nodeToWire(
  node: NodeRow & { starred?: boolean; shared?: boolean },
  viewerId?: string,
): SyncNode {
  const foreign = viewerId !== undefined && viewerId !== node.ownerId;
  return {
    id: node.id,
    parentId: node.parentId,
    type: node.type,
    encMeta: toBase64Url(node.encMeta),
    wrappedKey: toBase64Url(node.wrappedKey),
    wrapKind: foreign && node.wrapKind !== 'master' ? 'parent' : node.wrapKind,
    wrapRef: foreign ? null : node.wrapRef,
    keyEpoch: node.keyEpoch,
    currentVersionId: node.currentVersionId,
    cipherBytes: node.cipherBytes,
    starred: Boolean(node.starred),
    shared: Boolean(node.shared),
    trashedAt: node.trashedAt?.toISOString() ?? null,
    trashedBy: node.trashedBy,
    createdAt: node.createdAt.toISOString(),
    updatedAt: node.updatedAt.toISOString(),
    changeSeq: node.changeSeq,
  };
}

/** Id de la ruta: un id mal formado es indistinguible de uno inexistente (404). */
function paramId(request: FastifyRequest): string {
  const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data;
}

function paramVersionId(request: FastifyRequest): string {
  const parsed = uuidSchema.safeParse((request.params as { versionId?: unknown }).versionId);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data;
}

/** Respuesta de una mutación: con el indicador «compartido» real (solo lo ve el propietario). */
async function wireFor(db: Database, userId: string, node: NodeRow): Promise<SyncNode> {
  if (node.ownerId !== userId) return nodeToWire(node, userId);
  const [row] = await db
    .select({ id: shares.id })
    .from(shares)
    .where(eq(shares.nodeId, node.id))
    .limit(1);
  const [link] = row
    ? [row]
    : await db.select({ id: links.id }).from(links).where(eq(links.nodeId, node.id)).limit(1);
  return nodeToWire({ ...node, shared: Boolean(row ?? link) });
}

export function registerNodeRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  storage: StorageService,
  limits: TreeLimits,
  lifecycle: LifecycleService | undefined,
  usage: UsageControl,
): void {
  const db = ctx.db;

  app.get('/api/sync', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const parsed = syncQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw new HttpError(400, 'invalid_request');
    const page = await syncPage(db, user.id, parsed.data.since, parsed.data.limit);
    // Versión del llavero (`enc_prefs`): el cliente lo relee si cambió (D-032). Es solo un aviso:
    // el llavero se comprueba con su contador cifrado al leerlo.
    const [prefs] = await db
      .select({ version: users.prefsVersion })
      .from(users)
      .where(eq(users.id, user.id));
    reply.header('cache-control', 'no-store');
    return {
      nodes: page.nodes.map((n) => nodeToWire(n, user.id)),
      tombstones: page.tombstones,
      nextSince: page.nextSince,
      hasMore: page.hasMore,
      prefsVersion: prefs?.version ?? 0,
    };
  });

  app.post('/api/nodes', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    usage.limitNodes(user);
    const body = parseBody(createFolderRequestSchema, request.body);
    const node = await createFolder(db, user.id, body, limits);
    return reply.code(201).send(nodeToWire(node));
  });

  app.patch('/api/nodes/:id', async (request) => {
    const { user } = ctx.requireFull(request);
    const id = paramId(request);
    const body = parseBody(updateNodeRequestSchema, request.body);
    return wireFor(db, user.id, await updateNode(db, user.id, id, body, limits));
  });

  app.put('/api/nodes/:id/star', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    await setStar(db, user.id, paramId(request), true);
    return reply.code(204).send();
  });

  app.delete('/api/nodes/:id/star', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    await setStar(db, user.id, paramId(request), false);
    return reply.code(204).send();
  });

  app.post('/api/nodes/:id/trash', async (request) => {
    const { user } = ctx.requireFull(request);
    return wireFor(db, user.id, await trashNode(db, user.id, paramId(request), ctx.now()));
  });

  app.post('/api/nodes/:id/restore', async (request) => {
    const { user } = ctx.requireFull(request);
    const id = paramId(request);
    const body = parseBody(restoreNodeRequestSchema, request.body);
    return wireFor(db, user.id, await restoreNode(db, user.id, id, body, limits));
  });

  app.delete('/api/nodes/:id', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    await purgeNode(db, storage, user.id, paramId(request));
    // El borrado físico va en segundo plano (y el trabajo periódico lo reintenta).
    void storage
      .processDeletions()
      .catch((error: unknown) =>
        request.log.warn({ err: safeError(error) }, 'blob deletion failed'),
      );
    return reply.code(204).send();
  });

  app.get('/api/nodes/:id/versions', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const { node, rows } = await listVersions(db, user.id, paramId(request));
    reply.header('cache-control', 'no-store');
    const kinds = await derivativeKinds(
      db,
      rows.map((v) => v.id),
    );
    return rows.map((v) => ({
      id: v.id,
      blobId: v.blobId,
      wrappedCvk: toBase64Url(v.wrappedCvk),
      encVmeta: toBase64Url(v.encVmeta),
      formatVersion: v.formatVersion,
      contentAlg: v.contentAlg,
      chunkLog2: v.chunkLog2,
      cipherSize: v.cipherSize,
      current: v.id === node.currentVersionId,
      createdAt: v.createdAt.toISOString(),
      createdBy: v.createdBy,
      derivatives: kinds.get(v.id) ?? [],
    }));
  });

  // Restaurar una versión antigua: pasa a ser la vigente (sin claves en el servidor, change 07).
  app.post('/api/nodes/:id/versions/:versionId/restore', async (request) => {
    const { user } = ctx.requireFull(request);
    if (!lifecycle) throw new HttpError(404, 'not_found');
    const id = paramId(request);
    const versionId = paramVersionId(request);
    return wireFor(db, user.id, await lifecycle.restoreVersion(user.id, id, versionId));
  });

  // Eliminar una versión antigua (nunca la vigente).
  app.delete('/api/nodes/:id/versions/:versionId', async (request) => {
    const { user } = ctx.requireFull(request);
    if (!lifecycle) throw new HttpError(404, 'not_found');
    const id = paramId(request);
    const versionId = paramVersionId(request);
    const node = await lifecycle.deleteVersion(user.id, id, versionId);
    void storage
      .processDeletions()
      .catch((error: unknown) =>
        request.log.warn({ err: safeError(error) }, 'blob deletion failed'),
      );
    return wireFor(db, user.id, node);
  });

  /**
   * Blob cifrado de una versión, con soporte de Range (un solo rango). Siempre como descarga
   * opaca: `application/octet-stream`, `nosniff`, `attachment` y sin caché compartida.
   */
  app.get('/api/blobs/:id', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const version = await loadReadableVersion(db, user.id, paramId(request));
    const transfer = await usage.begin(
      reply,
      { kind: 'user', id: user.id, role: user.role },
      'down',
    );
    return sendBlob(request, reply, storage, version, transfer);
  });
}

/**
 * Envía el blob cifrado de una versión ya autorizada (usuario o enlace público, change 11), con
 * Range (un solo rango). Siempre como descarga opaca: `application/octet-stream`, `nosniff`,
 * `attachment` y sin caché compartida.
 */
export async function sendBlob(
  request: FastifyRequest,
  reply: FastifyReply,
  storage: StorageService,
  version: {
    id: string;
    storagePath: string;
    storageTargetId: string;
    cipherSize: number;
    blobId?: string;
    kind?: 'version' | 'derivative';
  },
  transfer?: Transfer,
) {
  if (version.storagePath !== objectRelPath(version.id)) {
    request.log.error({ versionId: version.id }, 'storage path does not match the version id');
    throw new Error('storage path mismatch');
  }
  // Copia legible (change 18): la principal o, si falta o no cuadra, una réplica sana (la mala se
  // anota y se repara en segundo plano).
  let backend: Awaited<ReturnType<typeof storage.locate>>['backend'];
  try {
    ({ backend } = await storage.locate(
      {
        kind: version.kind ?? 'version',
        id: version.id,
        targetId: version.storageTargetId,
        size: version.cipherSize,
        blobId: version.blobId,
      },
      { interactive: true },
    ));
  } catch (error) {
    request.log.error({ versionId: version.id }, 'no readable copy of the blob');
    throw error;
  }
  const size = version.cipherSize;
  const range = parseRange(request.headers.range, size);
  if (range === 'unsatisfiable') {
    return reply
      .code(416)
      .header('content-range', `bytes */${size}`)
      .header('cache-control', 'no-store')
      .send({ error: 'range_not_satisfiable' });
  }
  // Los blobs son inmutables; si el archivo cambió entre stat y open (disco manipulado o
  // desmontado), error controlado en vez de un 500 genérico.
  let opened: Awaited<ReturnType<typeof backend.openRead>> | null = null;
  if (size > 0) {
    try {
      opened = await backend.openRead(version.id, range ?? undefined);
    } catch (error) {
      if (!(error instanceof RangeError) && !(error instanceof StorageError)) throw error;
      if (error instanceof StorageError && error.code === 'busy') throw error;
      request.log.error({ versionId: version.id }, 'blob changed or vanished while opening');
      throw new StorageError('unavailable');
    }
    if (!range && opened.size !== size) {
      opened.stream.destroy();
      request.log.error({ versionId: version.id }, 'blob size changed while opening');
      throw new StorageError('unavailable');
    }
  }
  reply
    .header('content-type', 'application/octet-stream')
    .header('x-content-type-options', 'nosniff')
    .header('content-disposition', 'attachment')
    .header('cache-control', 'private, no-store')
    .header('accept-ranges', 'bytes')
    .header('etag', `"${version.id}"`);
  if (!opened) return reply.header('content-length', '0').send(Buffer.alloc(0));
  const { stream } = opened;
  if (range) {
    reply
      .code(206)
      .header('content-range', `bytes ${range.start}-${range.end}/${size}`)
      .header('content-length', String(range.end - range.start + 1));
  } else {
    reply.header('content-length', String(size));
  }
  // Ritmo y métricas de la bajada (change 14), en streaming.
  return reply.send(transfer ? transfer.shapeDownload(stream) : stream);
}
