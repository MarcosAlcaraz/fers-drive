import {
  type ActiveSession,
  recoveryKeyRotateRequestSchema,
  uuidSchema,
  toBase64Url,
  totpDisableRequestSchema,
  totpBeginRequestSchema,
  totpEnableRequestSchema,
} from '@fers-drive/shared';
import { and, desc, eq, gt, isNull } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import type { AuthContext } from '../auth/context.js';
import type { LifecycleService } from '../lifecycle.js';
import { sha256, verifyAuthKey } from '../auth/primitives.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  newTotpSecret,
  totpUri,
  verifyTotp,
} from '../auth/totp.js';
import { resolveBrand } from '../brand.js';
import { nodes, sessions, users } from '../db/schema.js';
import { HttpError, parseBody } from '../http.js';
import { checkUserTotp, kdfOf } from './auth.js';

export function registerMeRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  lifecycle?: LifecycleService,
): void {
  // Uso y cuota del propio usuario (change 07): solo cifras, nunca nombres.
  app.get('/api/me/usage', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    if (!lifecycle) throw new HttpError(404, 'not_found');
    reply.header('cache-control', 'no-store');
    return lifecycle.usage(user.id);
  });

  app.get('/api/me', async (request) => {
    const { user } = ctx.requireFull(request);
    return {
      id: user.id,
      username: user.username,
      role: user.role,
      totpEnabled: user.totpEnabled,
      failedLogins: user.failedLogins,
      lastFailedLoginAt: user.lastFailedLoginAt?.toISOString() ?? null,
    };
  });

  // El usuario ha visto el aviso de intentos fallidos (change 15): el contador vuelve a cero.
  app.post('/api/me/security/ack', async (request) => {
    const { user } = ctx.requireFull(request);
    await ctx.db.update(users).set({ failedLogins: 0 }).where(eq(users.id, user.id));
    return { failedLogins: 0 };
  });

  // --- Sesiones activas (change 15) ----------------------------------------------------------
  // Solo las del propio usuario y sin el token ni el sessionSecret: id, etiqueta y fechas.
  app.get('/api/me/sessions', async (request, reply): Promise<ActiveSession[]> => {
    const { user, session } = ctx.requireFull(request);
    const rows = await ctx.db
      .select({
        id: sessions.id,
        uaLabel: sessions.uaLabel,
        remember: sessions.remember,
        createdAt: sessions.createdAt,
        lastSeen: sessions.lastSeen,
        expiresAt: sessions.expiresAt,
      })
      .from(sessions)
      .where(
        and(
          eq(sessions.userId, user.id),
          eq(sessions.stage, 'full'),
          gt(sessions.expiresAt, new Date(ctx.now())),
        ),
      )
      .orderBy(desc(sessions.lastSeen))
      .limit(100);
    reply.header('cache-control', 'no-store');
    return rows.map((row) => ({
      id: row.id,
      current: row.id === session.id,
      label: row.uaLabel,
      remember: row.remember,
      createdAt: row.createdAt.toISOString(),
      lastSeen: row.lastSeen.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
    }));
  });

  // Cerrar otra sesión propia (la actual se cierra con /api/auth/logout). Un id ajeno da 404.
  app.delete('/api/me/sessions/:id', async (request, reply) => {
    const { user, session } = ctx.requireFull(request);
    const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
    if (!parsed.success) throw new HttpError(404, 'not_found');
    if (parsed.data === session.id) throw new HttpError(409, 'conflict');
    const rows = await ctx.db
      .delete(sessions)
      .where(and(eq(sessions.id, parsed.data), eq(sessions.userId, user.id)))
      .returning({ id: sessions.id });
    if (rows.length !== 1) throw new HttpError(404, 'not_found');
    request.server.usage?.abortSession(user.id, parsed.data);
    await ctx.audit('session_revoked', user.id, user.id);
    return reply.code(204).send();
  });

  // Material envuelto de la cuenta: solo con sesión `full` y solo el del propio usuario.
  app.get('/api/me/keys', async (request, reply) => {
    const { user } = ctx.requireFull(request);
    const [root] = await ctx.db
      .select({ id: nodes.id, encMeta: nodes.encMeta, wrappedKey: nodes.wrappedKey })
      .from(nodes)
      .where(and(eq(nodes.ownerId, user.id), isNull(nodes.parentId), eq(nodes.wrapKind, 'master')))
      .limit(1);
    reply.header('cache-control', 'no-store');
    return {
      userId: user.id,
      kdf: kdfOf(user),
      wrappedMkPw: toBase64Url(user.wrappedMkPw!),
      pkEnc: toBase64Url(user.pkEnc!),
      pkSign: toBase64Url(user.pkSign!),
      pkSig: toBase64Url(user.pkSig!),
      wrappedSkEnc: toBase64Url(user.wrappedSkEnc!),
      wrappedSkSign: toBase64Url(user.wrappedSkSign!),
      identityKeyVersion: user.identityKeyVersion,
      root: root
        ? {
            id: root.id,
            encMeta: toBase64Url(root.encMeta),
            wrappedKey: toBase64Url(root.wrappedKey),
          }
        : null,
    };
  });

  // --- TOTP opcional para usuarios -----------------------------------------------------------
  // Empezar pide la contraseña (authKey): una sesión robada no puede atar la cuenta a un TOTP
  // del atacante.
  app.post('/api/me/totp/begin', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('reauthUser', user.id);
    const body = parseBody(totpBeginRequestSchema, request.body);
    if (user.totpEnabled) throw new HttpError(409, 'conflict');
    if (!(await verifyAuthKey(user.authHash, body.authKey))) {
      throw new HttpError(401, 'invalid_credentials');
    }
    const secret = newTotpSecret();
    await ctx.db
      .update(users)
      .set({ totpPendingEnc: encryptTotpSecret(ctx.config.totpEncKey, secret) })
      .where(eq(users.id, user.id));
    const brand = await resolveBrand(ctx.config.brand, ctx.settings, request.log);
    return { secret, uri: totpUri(secret, brand.name, user.username) };
  });

  app.post('/api/me/totp/enable', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('totpUser', user.id);
    const { code } = parseBody(totpEnableRequestSchema, request.body);
    if (user.totpEnabled || !user.totpPendingEnc) throw new HttpError(409, 'conflict');
    const secret = decryptTotpSecret(ctx.config.totpEncKey, user.totpPendingEnc);
    const step = verifyTotp(secret, code, null, ctx.now());
    if (step === null) throw new HttpError(400, 'invalid_totp');
    await ctx.db
      .update(users)
      .set({
        totpSecretEnc: user.totpPendingEnc,
        totpEnabled: true,
        totpPendingEnc: null,
        totpLastStep: step,
      })
      .where(eq(users.id, user.id));
    await ctx.audit('totp_enabled', user.id, user.id);
    return { totpEnabled: true };
  });

  // Desactivar pide la contraseña (authKey) y un código. El admin no puede: es obligatorio.
  app.post('/api/me/totp/disable', async (request) => {
    const { user } = ctx.requireFull(request);
    if (user.role === 'admin') throw new HttpError(403, 'forbidden');
    ctx.limit('reauthUser', user.id);
    const body = parseBody(totpDisableRequestSchema, request.body);
    if (!user.totpEnabled) throw new HttpError(409, 'conflict');
    if (!(await verifyAuthKey(user.authHash, body.authKey))) {
      throw new HttpError(401, 'invalid_credentials');
    }
    if (!(await checkUserTotp(ctx, user, body.code))) throw new HttpError(401, 'invalid_totp');
    await ctx.db
      .update(users)
      .set({ totpSecretEnc: null, totpEnabled: false, totpPendingEnc: null, totpLastStep: null })
      .where(eq(users.id, user.id));
    await ctx.audit('totp_disabled', user.id, user.id);
    return { totpEnabled: false };
  });

  // --- Regenerar la clave de recuperación (pide la contraseña) -------------------------------
  app.post('/api/me/recovery-key', async (request) => {
    const { user } = ctx.requireFull(request);
    ctx.limit('reauthUser', user.id);
    const body = parseBody(recoveryKeyRotateRequestSchema, request.body);
    if (!(await verifyAuthKey(user.authHash, body.authKey))) {
      throw new HttpError(401, 'invalid_credentials');
    }
    await ctx.db
      .update(users)
      .set({
        recoveryAuthHash: sha256(body.recAuth),
        wrappedMkRec: Buffer.from(body.wrappedMkRec),
        updatedAt: new Date(ctx.now()),
      })
      .where(eq(users.id, user.id));
    await ctx.audit('recovery_key_rotated', user.id, user.id);
    return { ok: true };
  });
}
