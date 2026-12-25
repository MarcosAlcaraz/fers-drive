import {
  poolApplyRequestSchema,
  poolPlanRequestSchema,
  startStorageJobRequestSchema,
  uuidSchema,
} from '@fers-drive/shared';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AuthContext, UserRow } from '../auth/context.js';
import { verifyAuthKey } from '../auth/primitives.js';
import { HttpError, parseBody } from '../http.js';
import { StorageJobError, type StorageJobs } from '../storage/migration.js';
import type { StorageService } from '../storage/service.js';
import { checkUserTotp } from './auth.js';

/** Errores del pool → respuestas HTTP estables (sin rutas ni detalles). */
function mapJobError(error: unknown): never {
  if (error instanceof StorageJobError) {
    if (error.code === 'job_running') throw new HttpError(409, 'storage_job_running');
    throw new HttpError(409, 'invalid_pool', { reason: error.code });
  }
  throw error;
}

function paramId(request: FastifyRequest): string {
  const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
  if (!parsed.success) throw new HttpError(404, 'not_found');
  return parsed.data;
}

/**
 * Reautenticación del admin (contraseña + TOTP) para cambios del almacenamiento que pueden vaciar
 * destinos o quitar copias: aplicar el pool y cambiar el estado de un destino (D-035).
 */
export async function reauthAdmin(
  ctx: AuthContext,
  admin: UserRow,
  body: { authKey?: Uint8Array; totpCode?: string },
): Promise<void> {
  if (!body.authKey || !body.totpCode) throw new HttpError(403, 'reauth_required');
  ctx.limit('reauthUser', admin.id);
  if (!(await verifyAuthKey(admin.authHash, body.authKey))) {
    throw new HttpError(401, 'invalid_credentials');
  }
  if (!(await checkUserTotp(ctx, admin, body.totpCode))) throw new HttpError(401, 'invalid_totp');
}

/**
 * Pool de destinos (change 18, D-035), solo admin (el ámbito ya exige `requireAdmin`):
 * diagnóstico del asistente, plan, aplicar (con reautenticación: puede vaciar destinos y quitar
 * réplicas), trabajos (reequilibrar, verificar) y cancelar. Solo ids, rutas de destinos (que ya
 * conoce el admin), espacio y contadores: nunca nombres de archivos.
 */
export function poolRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  storage: StorageService,
  jobs: StorageJobs,
): void {
  const reauth = (admin: UserRow, body: { authKey?: Uint8Array; totpCode?: string }) =>
    reauthAdmin(ctx, admin, body);

  app.get('/api/admin/storage/wizard', async (_request, reply) => {
    await storage.refresh();
    reply.header('cache-control', 'no-store');
    return { candidates: await storage.candidates() };
  });

  app.post('/api/admin/storage/pool/plan', async (request) => {
    const body = parseBody(poolPlanRequestSchema, request.body);
    return jobs.plan(body);
  });

  app.put('/api/admin/storage/pool', async (request) => {
    const { authKey, totpCode, ...body } = parseBody(poolApplyRequestSchema, request.body);
    const admin = request.auth!.user;
    await reauth(admin, { authKey, totpCode });
    const row = await jobs.apply(body, admin.id).catch(mapJobError);
    await ctx.audit('storage_pool_applied', admin.id, null, {
      mode: body.mode,
      copies: body.copies,
      members: body.members.length,
      drain: body.drain.length,
      jobId: row.id,
    });
    return { job: jobs.toWire(row) };
  });

  app.post('/api/admin/storage/jobs', async (request) => {
    const body = parseBody(startStorageJobRequestSchema, request.body);
    const admin = request.auth!.user;
    ctx.limit('maintenanceUser', admin.id);
    const params = body.kind === 'verify' ? { targetId: body.targetId } : {};
    const row = await jobs.start(body.kind, params, admin.id).catch(mapJobError);
    await ctx.audit('storage_job_started', admin.id, null, { kind: body.kind, jobId: row.id });
    return { job: jobs.toWire(row) };
  });

  app.get('/api/admin/storage/jobs/:id', async (request, reply) => {
    const row = await jobs.get(paramId(request));
    if (!row) throw new HttpError(404, 'not_found');
    reply.header('cache-control', 'no-store');
    return { job: jobs.toWire(row) };
  });

  app.post('/api/admin/storage/jobs/:id/cancel', async (request) => {
    const id = paramId(request);
    const row = await jobs.cancel(id);
    if (!row) throw new HttpError(404, 'not_found');
    await ctx.audit('storage_job_cancelled', request.auth!.user.id, null, { jobId: id });
    return { job: jobs.toWire(row) };
  });
}
