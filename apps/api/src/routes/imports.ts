import {
  acceptImportRequestSchema,
  createImportRequestSchema,
  importBrowseRequestSchema,
  importScanRequestSchema,
  importUnlockRequestSchema,
  toBase64Url,
  uuidSchema,
} from '@fers-drive/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import { verifyAuthKey } from '../auth/primitives.js';
import { HttpError, parseBody } from '../http.js';
import type { ImportService } from '../import/service.js';
import { checkUserTotp } from './auth.js';
import { nodeToWire } from './nodes.js';

/**
 * Cuerpo máximo de las rutas con listas (selección de rutas de origen, lote de aceptación): por
 * encima del global (1 MiB) en el peor caso permitido por los esquemas (100 rutas de 4096
 * caracteres; 100 nodos con `enc_meta` máximo). Lo pueden mandar solo admins con TOTP, comprobado
 * antes de leer el cuerpo (D-033).
 */
export const IMPORT_BODY_LIMIT = 2 * 1024 * 1024;
const bigAdminBody = () => ({
  bodyLimit: IMPORT_BODY_LIMIT,
  config: { bodyAuth: 'admin' as const },
});

/** Vida del desbloqueo de la importación tras reautenticarse (por sesión, en memoria). */
export const IMPORT_UNLOCK_MS = 15 * 60_000;

/**
 * Rutas de la importación (change 17). Todas son del admin (las registra el ámbito de admin, que
 * exige sesión `full` de un admin). Explorar, recontar, iniciar y reanudar exigen además haberse
 * reautenticado (authKey + TOTP) en los últimos 15 minutos con esta misma sesión. Las rutas de
 * origen van siempre en el cuerpo (nunca en la URL, que acaba en los registros) y las respuestas
 * con nombres llevan `no-store`.
 */
export function importRoutes(app: FastifyInstance, ctx: AuthContext, svc: ImportService): void {
  const unlocked = new Map<string, number>();

  const requireUnlock = (request: FastifyRequest) => {
    const sid = request.auth!.session.id;
    const until = unlocked.get(sid);
    if (!until || until <= ctx.now()) {
      unlocked.delete(sid);
      throw new HttpError(403, 'import_locked');
    }
  };
  const paramId = (request: FastifyRequest) => {
    const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
    if (!parsed.success) throw new HttpError(404, 'not_found');
    return parsed.data;
  };
  const noStore = (reply: FastifyReply) => reply.header('cache-control', 'no-store');
  /**
   * Una sola lectura de fuentes (fuentes, explorar, recontar) a la vez por usuario (L3): un disco
   * lento no acumula peticiones. La siguiente recibe 503 `phase: 'pre'` (no se ejecutó nada; la web
   * la reintenta).
   */
  const reading = new Set<string>();
  const exclusive = async <T>(request: FastifyRequest, fn: () => Promise<T>): Promise<T> => {
    const uid = request.auth!.user.id;
    if (reading.has(uid)) throw new HttpError(503, 'server_busy', { retryAfter: 1, phase: 'pre' });
    reading.add(uid);
    try {
      return await fn();
    } finally {
      reading.delete(uid);
    }
  };

  app.post('/api/admin/import/unlock', async (request) => {
    const admin = request.auth!.user;
    ctx.limit('reauthUser', admin.id);
    // L5: el fallo cuenta también en el tope de TOTP del usuario (apartado antes de comprobar
    // nada, como en el login) y la respuesta es la misma con la contraseña o el código mal: no
    // dice cuál de los dos acertó.
    const attempt = ctx.attempt([['totpUser', admin.id]]);
    try {
      const body = parseBody(importUnlockRequestSchema, request.body);
      const ok =
        (await verifyAuthKey(admin.authHash, body.authKey)) &&
        (await checkUserTotp(ctx, admin, body.totpCode));
      if (!ok) {
        attempt.fail();
        await ctx.audit('import_unlock_failed', admin.id, null);
        throw new HttpError(401, 'invalid_credentials');
      }
    } finally {
      attempt.release();
    }
    const until = ctx.now() + IMPORT_UNLOCK_MS;
    // Acotado: sesiones caducadas fuera.
    for (const [sid, t] of unlocked) if (t <= ctx.now()) unlocked.delete(sid);
    unlocked.set(request.auth!.session.id, until);
    await ctx.audit('import_unlocked', admin.id, null);
    return { unlockedUntil: new Date(until).toISOString() };
  });

  app.get('/api/admin/import/sources', async (request, reply) => {
    requireUnlock(request);
    noStore(reply);
    return exclusive(request, () => svc.sources());
  });

  app.post('/api/admin/import/browse', async (request, reply) => {
    requireUnlock(request);
    ctx.limit('importBrowseUser', request.auth!.user.id);
    const body = parseBody(importBrowseRequestSchema, request.body);
    noStore(reply);
    return exclusive(request, () => svc.browse(body.source, body.path));
  });

  app.post('/api/admin/import/scan', bigAdminBody(), async (request, reply) => {
    requireUnlock(request);
    ctx.limit('importScanUser', request.auth!.user.id);
    const body = parseBody(importScanRequestSchema, request.body);
    noStore(reply);
    return exclusive(request, () => svc.scan(request.auth!.user.id, body.source, body.paths));
  });

  app.get('/api/admin/imports', async (request, reply) => {
    noStore(reply);
    return svc.list(request.auth!.user.id);
  });

  app.post('/api/admin/imports', bigAdminBody(), async (request, reply) => {
    requireUnlock(request);
    const body = parseBody(createImportRequestSchema, request.body);
    const job = await svc.start(request.auth!.user.id, body);
    await ctx.audit('import_started', request.auth!.user.id, null, {
      importId: job.id,
      source: job.source,
    });
    noStore(reply);
    return reply.code(201).send(job);
  });

  app.get('/api/admin/imports/:id', async (request, reply) => {
    noStore(reply);
    return svc.get(request.auth!.user.id, paramId(request));
  });

  // Cancelar no exige reautenticación: es la acción segura.
  app.post('/api/admin/imports/:id/cancel', async (request, reply) => {
    const job = await svc.cancel(request.auth!.user.id, paramId(request));
    await ctx.audit('import_cancelled', request.auth!.user.id, null, { importId: job.id });
    noStore(reply);
    return job;
  });

  app.post('/api/admin/imports/:id/resume', async (request, reply) => {
    requireUnlock(request);
    const job = await svc.resume(request.auth!.user.id, paramId(request));
    await ctx.audit('import_resumed', request.auth!.user.id, null, { importId: job.id });
    noStore(reply);
    return job;
  });

  // Aceptar: el navegador re-cifra con claves propias (sin nombres en claro en la petición).
  app.post('/api/admin/imports/:id/accept', bigAdminBody(), async (request) => {
    const body = parseBody(acceptImportRequestSchema, request.body);
    const out = await svc.accept(request.auth!.user.id, paramId(request), body);
    return {
      accepted: out.accepted,
      nodes: out.nodes.map((n) => nodeToWire(n)),
      versions: out.versions.map((v) => ({
        id: v.id,
        nodeId: v.nodeId,
        wrappedCvk: toBase64Url(v.wrappedCvk),
      })),
    };
  });
}
