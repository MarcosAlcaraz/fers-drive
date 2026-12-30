import {
  type IncomingShare,
  type OutgoingShare,
  type PublicIdentity,
  createShareRequestSchema,
  putPrefsRequestSchema,
  rotationCommitSchema,
  sharedTreeQuerySchema,
  toBase64Url,
  updateShareRequestSchema,
  userLookupQuerySchema,
  uuidSchema,
} from '@fers-drive/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import { HttpError, parseBody } from '../http.js';
import type { PublicIdentityRow, ShareRow, SharingService } from '../sharing.js';
import type { UploadService } from '../uploads.js';
import { nodeToWire } from './nodes.js';

const b = toBase64Url;

function paramId(request: FastifyRequest): string {
  const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data;
}

export function identityToWire(u: PublicIdentityRow): PublicIdentity {
  return {
    id: u.id,
    username: u.username,
    pkEnc: b(u.pkEnc),
    pkSign: b(u.pkSign),
    pkSig: b(u.pkSig),
    keyVersion: u.keyVersion,
  };
}

function outgoingToWire(share: ShareRow, grantee: PublicIdentityRow): OutgoingShare {
  return {
    id: share.id,
    nodeId: share.nodeId,
    role: share.role,
    keyEpoch: share.keyEpoch,
    granteeKeyVersion: share.granteeKeyVersion,
    sealedKey: b(share.sealedKey),
    signature: b(share.signature),
    grantee: identityToWire(grantee),
    createdAt: share.createdAt.toISOString(),
  };
}

/**
 * La rotación manda el subárbol entero en una petición (hasta 20 000 nodos y 100 000 versiones).
 * D-033: 32 MiB (antes 64). Con metadatos típicos (encMeta ≈ 300 B), el máximo de nodos y de
 * versiones ocupa ≈ 28 MB de JSON (lo comprueba una prueba); solo se lee con sesión completa y
 * dentro del presupuesto de cuerpos en memoria.
 */
export const ROTATION_BODY_LIMIT = 32 * 1024 * 1024;

/**
 * Elementos (contenedores + comas) máximos del JSON de una rotación: el máximo de cada lista del
 * esquema (20 000 nodos × 6, 100 000 versiones × 3, grants, enlaces, solicitudes…) ronda 760 000.
 * Un cuerpo de 32 MiB hecho de `{}` (≈ 11 millones) se rechaza antes de `JSON.parse` (D-033).
 */
export const ROTATION_MAX_TOKENS = 800_000;

/**
 * Compartir con usuarios (change 10): directorio mínimo, grants, «Compartido conmigo», rotación de
 * claves y llavero de contactos cifrado. Autorización en `SharingService` y en `loadAccessible`.
 */
export function registerShareRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  sharing: SharingService,
  uploadsSvc: UploadService,
): void {
  // Directorio: un nombre exacto → sus claves públicas. Sin listados ni prefijos; con límite.
  app.get('/api/users/lookup', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('directoryUser', user.id);
    const parsed = userLookupQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw new HttpError(404, 'not_found');
    reply.header('cache-control', 'no-store');
    return identityToWire(await sharing.lookup(user.id, parsed.data.username));
  });

  app.get('/api/nodes/:id/shares', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const r = await sharing.listForNode(user.id, paramId(request));
    reply.header('cache-control', 'no-store');
    return {
      direct: r.direct.map((x) => outgoingToWire(x.share, x.grantee)),
      inherited: r.inherited.map((x) => outgoingToWire(x.share, x.grantee)),
      rotationPending: r.rotationPending,
    };
  });

  app.post('/api/nodes/:id/shares', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('sharesUser', user.id);
    const nodeId = paramId(request);
    const body = parseBody(createShareRequestSchema, request.body);
    const { share, grantee } = await sharing.create(user.id, nodeId, body);
    await ctx.audit('share_created', user.id, grantee.id, {
      shareId: share.id,
      nodeId,
      role: share.role,
    });
    return reply.code(201).send(outgoingToWire(share, grantee));
  });

  app.patch('/api/shares/:id', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('sharesUser', user.id);
    const body = parseBody(updateShareRequestSchema, request.body);
    const share = await sharing.update(user.id, paramId(request), body);
    if (share.role === 'reader') await uploadsSvc.cancelInaccessible(share.granteeId, user.id);
    await ctx.audit('share_updated', user.id, share.granteeId, {
      shareId: share.id,
      role: share.role,
    });
    return { id: share.id, role: share.role, keyEpoch: share.keyEpoch };
  });

  app.delete('/api/shares/:id', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('sharesUser', user.id);
    const { share, rotationRequired } = await sharing.remove(user.id, paramId(request));
    // Sus subidas en curso a lo que ya no puede escribir se cancelan (liberan la cuota del dueño).
    await uploadsSvc.cancelInaccessible(share.granteeId, share.ownerId);
    await ctx.audit('share_removed', user.id, share.granteeId, {
      shareId: share.id,
      nodeId: share.nodeId,
      byGrantee: share.granteeId === user.id,
    });
    return { rotationRequired };
  });

  app.get('/api/shares/received', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const rows = await sharing.received(user.id);
    reply.header('cache-control', 'no-store');
    return rows.map((r): IncomingShare & { nested: boolean } => ({
      id: r.share.id,
      role: r.share.role,
      keyEpoch: r.share.keyEpoch,
      sealedKey: b(r.share.sealedKey),
      signature: b(r.share.signature),
      owner: identityToWire(r.owner),
      node: nodeToWire({ ...r.node, shared: false }, user.id),
      createdAt: r.share.createdAt.toISOString(),
      nested: r.nested,
    }));
  });

  app.get('/api/shares/received/:id/nodes', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const parsed = sharedTreeQuerySchema.safeParse(request.query ?? {});
    if (!parsed.success) throw new HttpError(400, 'invalid_request');
    const page = await sharing.sharedTree(
      user.id,
      paramId(request),
      parsed.data.after,
      parsed.data.limit,
    );
    reply.header('cache-control', 'no-store');
    return { nodes: page.nodes.map((n) => nodeToWire(n, user.id)), hasMore: page.hasMore };
  });

  // --- Rotación --------------------------------------------------------------------------------

  app.get('/api/rotations/pending', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    reply.header('cache-control', 'no-store');
    return { nodeIds: await sharing.pending(user.id) };
  });

  app.get('/api/nodes/:id/rotation', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const p = await sharing.plan(user.id, paramId(request));
    reply.header('cache-control', 'no-store');
    return {
      rootId: p.root.id,
      parentId: p.root.parentId!,
      nodes: p.nodeRows.map((n) => ({
        id: n.id,
        parentId: n.parentId!,
        keyEpoch: n.keyEpoch,
        wrappedKey: b(n.wrappedKey),
        encMeta: b(n.encMeta),
        wrapKind: n.wrapKind,
        wrapRef: n.wrapRef,
      })),
      links: p.linkRows.map((l) => ({
        id: l.id,
        nodeId: l.nodeId,
        keyEpoch: l.keyEpoch,
        ownerCopy: b(l.ownerCopy),
      })),
      requests: p.requestRows.map((r) => ({
        id: r.id,
        folderId: r.folderId,
        keyEpoch: r.keyEpoch,
        pkReq: b(r.pkReq),
        ownerKey: b(r.ownerKey),
      })),
      versions: p.versionRows.map((v) => ({
        id: v.id,
        nodeId: v.nodeId,
        wrappedCvk: b(v.wrappedCvk),
      })),
      shares: p.shareRows.map((r) => ({
        id: r.share.id,
        nodeId: r.share.nodeId,
        role: r.share.role,
        keyEpoch: r.share.keyEpoch,
        granteeKeyVersion: r.share.granteeKeyVersion,
        sealedKey: b(r.share.sealedKey),
        signature: b(r.share.signature),
        grantee: identityToWire(r.grantee),
      })),
    };
  });

  app.post(
    '/api/nodes/:id/rotation',
    {
      bodyLimit: ROTATION_BODY_LIMIT,
      config: {
        bodyAuth: 'full',
        jsonMaxTokens: ROTATION_MAX_TOKENS,
        // Una rotación a la vez en la instancia (D-033): la siguiente recibe 503 `server_busy` y
        // el cliente reintenta.
        concurrency: { global: 1, perUser: 1 },
      },
      // Cuenta antes de leer el cuerpo, salga como salga (también un JSON inválido o enorme que
      // se rechaza al analizarlo; D-033).
      onRequest: async (request) => {
        const a = request.auth;
        // Sin sesión completa, la guarda de cuerpos responde 401 (cerrando la conexión).
        if (a && a.session.stage === 'full') ctx.limit('sharesUser', a.user.id);
      },
    },
    async (request) => {
      const { user } = ctx.requireFull(request);
      const nodeId = paramId(request);
      const body = parseBody(rotationCommitSchema, request.body);
      const r = await sharing.commit(user.id, nodeId, body);
      await ctx.audit('keys_rotated', user.id, user.id, {
        nodeId,
        nodes: r.nodes,
        versions: r.versions,
        quarantined: r.quarantined,
        dropped: r.dropped,
        links: r.links,
        droppedLinks: r.droppedLinks,
        requests: r.requests,
        droppedRequests: r.droppedRequests,
      });
      return {
        node: nodeToWire({ ...r.node, shared: false }, user.id),
        nodes: r.nodes,
        versions: r.versions,
        quarantined: r.quarantined,
        dropped: r.dropped,
        droppedLinks: r.droppedLinks,
        droppedRequests: r.droppedRequests,
      };
    },
  );

  // --- Llavero de contactos (cifrado con K_prefs en el navegador) ------------------------------

  app.get('/api/me/prefs', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const p = await sharing.getPrefs(user);
    reply.header('cache-control', 'no-store');
    return { encPrefs: p.encPrefs ? b(p.encPrefs) : null, version: p.version };
  });

  app.put('/api/me/prefs', { bodyLimit: 512 * 1024 }, async (request) => {
    const { user } = ctx.requireFull(request);
    const body = parseBody(putPrefsRequestSchema, request.body);
    return sharing.putPrefs(user.id, body.encPrefs, body.expectedVersion);
  });
}
