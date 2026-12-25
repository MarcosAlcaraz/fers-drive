import {
  type KdfWire,
  inviteCheckRequestSchema,
  loginRequestSchema,
  passwordChangeRequestSchema,
  preloginRequestSchema,
  recoverFinishRequestSchema,
  recoverStartRequestSchema,
  registerRequestSchema,
  setupRequestSchema,
  setupTotpRequestSchema,
  toBase64Url,
  totpRequestSchema,
} from '@fers-drive/shared';
import { and, eq, isNull, ne, sql } from 'drizzle-orm';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  RECOVERY_TTL_MS,
  consumeLink,
  createLink,
  findValidLink,
  insertRootNode,
  materialColumns,
} from '../accounts.js';
import type { AuthContext, UserRow } from '../auth/context.js';
import {
  hashAuthKey,
  hmacSha256,
  safeEqual,
  sha256,
  verifyAuthKey,
  verifyIdentitySignature,
} from '../auth/primitives.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  newTotpSecret,
  totpUri,
  verifyTotp,
} from '../auth/totp.js';
import { resolveBrand } from '../brand.js';
import { invitations, sessions, users } from '../db/schema.js';
import { HttpError, parseBody } from '../http.js';
import { getNotice } from '../notice.js';

/** Parámetros por defecto que se devuelven a usuarios inexistentes (iguales a los de v1). */
const DEFAULT_KDF = {
  alg: 'argon2id13',
  memKiB: 64 * 1024,
  iterations: 3,
  parallelism: 1,
} as const;

export function kdfOf(user: UserRow): KdfWire {
  return {
    alg: 'argon2id13',
    memKiB: user.kdfMemKib!,
    iterations: user.kdfIters!,
    parallelism: 1,
    salt: toBase64Url(user.kdfSalt!),
  };
}

async function findUser(ctx: AuthContext, username: string): Promise<UserRow | null> {
  const rows = await ctx.db.select().from(users).where(eq(users.username, username)).limit(1);
  return rows[0] ?? null;
}

/**
 * Verifica un código TOTP del usuario y registra el paso usado (no reutilizable). Devuelve false
 * si el código no vale o ya se usó.
 */
export async function checkUserTotp(
  ctx: AuthContext,
  user: UserRow,
  code: string | undefined,
): Promise<boolean> {
  if (!code || !user.totpSecretEnc) return false;
  const secret = decryptTotpSecret(ctx.config.totpEncKey, user.totpSecretEnc);
  const step = verifyTotp(secret, code, user.totpLastStep, ctx.now());
  if (step === null) return false;
  // Actualización condicional: dos peticiones simultáneas con el mismo código no pasan ambas.
  const updated = await ctx.db
    .update(users)
    .set({ totpLastStep: step })
    .where(
      and(
        eq(users.id, user.id),
        user.totpLastStep === null
          ? isNull(users.totpLastStep)
          : eq(users.totpLastStep, user.totpLastStep),
      ),
    )
    .returning({ id: users.id });
  return updated.length === 1;
}

/** Comprobación de material de cuenta común a registro y configuración. */
function checkMaterial(
  userId: string,
  body: { pkEnc: Uint8Array; pkSign: Uint8Array; pkSig: Uint8Array },
) {
  if (!verifyIdentitySignature(userId, body.pkEnc, body.pkSign, body.pkSig)) {
    throw new HttpError(400, 'invalid_request');
  }
}

export function registerAuthRoutes(app: FastifyInstance, ctx: AuthContext): void {
  const ip = (request: FastifyRequest) => ctx.ipKey(request);

  app.get('/api/auth/config', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return {
      turnstileSiteKey: ctx.config.turnstile?.siteKey ?? null,
      turnstileOrigin: ctx.config.turnstile?.origin ?? null,
      maintenance: {
        active: ctx.accessMode.adminOnly,
        message: ctx.accessMode.adminOnly ? ctx.accessMode.current.message : null,
      },
    };
  });

  /** Fallo de credencial: aviso a la cuenta (los contadores los lleva el `CredentialAttempt`). */
  const credentialFailed = (userId: string | null | undefined) => {
    ctx.noteFailedCredential(userId);
  };

  app.get('/api/notice', async () => getNotice(ctx.settings));

  // --- Prelogin (§2.2.1): nunca revela si la cuenta existe -----------------------------------
  app.post('/api/auth/prelogin', async (request) => {
    ctx.limit('preloginIp', ip(request));
    const { username } = parseBody(preloginRequestSchema, request.body);
    const user = await findUser(ctx, username);
    if (user && user.status !== 'pending_setup' && user.kdfSalt) return { kdf: kdfOf(user) };
    const salt = hmacSha256(ctx.config.serverSecret, `fd/prelogin/v1\u0000${username}`).subarray(
      0,
      16,
    );
    return { kdf: { ...DEFAULT_KDF, salt: toBase64Url(salt) } };
  });

  // --- Login (§2.2.3) ------------------------------------------------------------------------
  app.post('/api/auth/login', async (request, reply) => {
    const clientIp = ip(request);
    ctx.limit('loginIp', clientIp);
    // Los contadores de credenciales apartan el intento antes de cada espera y solo cuentan si
    // falla (M2): N intentos en paralelo no pasan todos la comprobación.
    const attempt = ctx.attempt([['authFailIp', clientIp]]);
    try {
      const body = parseBody(loginRequestSchema, request.body);
      await ctx.requireTurnstile(request, body.turnstile, 'login');
      const userIpKey = `${body.username}|${clientIp}`;
      attempt.add([['loginUserIp', userIpKey]]);
      const user = await findUser(ctx, body.username);
      // El bloqueo por nombre (para cualquier IP) no se aplica a un dispositivo conocido de la
      // cuenta (M3): un atacante no puede dejar fuera al admin; los bloqueos por IP y por
      // usuario+IP siguen. Solo cuenta la cookie firmada: compartir la IP (NAT) no basta (D-033).
      const trusted = user !== null && ctx.isKnownDevice(request, user);
      if (!trusted) attempt.add([['loginUser', body.username]]);
      const ok = await verifyAuthKey(
        user && user.status !== 'pending_setup' ? user.authHash : null,
        body.authKey,
      );
      if (!user || !ok) {
        attempt.fail();
        credentialFailed(user?.id);
        await ctx.audit('login_failed', null, user?.id ?? null);
        throw new HttpError(401, 'invalid_credentials');
      }
      if (user.status === 'disabled') throw new HttpError(403, 'account_disabled');
      // Modo «solo admin»: solo después de demostrar la contraseña (no revela quién es admin).
      ctx.accessMode.assertAllowed(user.role);
      ctx.resetLimit('loginUserIp', userIpKey, { strikes: true });
      const stage = user.totpEnabled ? 'pending_totp' : 'full';
      await ctx.createSession(reply, user, stage, body.remember);
      if (stage === 'full') await ctx.audit('login_success', user.id, user.id);
      return { stage };
    } finally {
      attempt.release();
    }
  });

  app.post('/api/auth/totp', async (request, reply) => {
    const clientIp = ip(request);
    ctx.limit('totpIp', clientIp);
    const auth = request.auth;
    if (!auth || auth.session.stage !== 'pending_totp') throw new HttpError(401, 'unauthorized');
    const attempt = ctx.attempt([['authFailIp', clientIp]]);
    try {
      ctx.limit('totpUser', auth.user.id);
      const { code } = parseBody(totpRequestSchema, request.body);
      if (!(await checkUserTotp(ctx, auth.user, code))) {
        attempt.fail();
        credentialFailed(auth.user.id);
        await ctx.audit('totp_failed', auth.user.id, auth.user.id);
        throw new HttpError(401, 'invalid_totp');
      }
      // Sesión nueva (token nuevo) al completar la autenticación; la pendiente se borra.
      await ctx.db.delete(sessions).where(eq(sessions.id, auth.session.id));
      await ctx.createSession(reply, auth.user, 'full', auth.session.remember);
      ctx.resetLimit('totpUser', auth.user.id);
      await ctx.audit('login_success', auth.user.id, auth.user.id);
      return { stage: 'full' };
    } finally {
      attempt.release();
    }
  });

  app.post('/api/auth/logout', async (request, reply) => {
    if (request.auth) {
      await ctx.db.delete(sessions).where(eq(sessions.id, request.auth.session.id));
      await ctx.audit('logout', request.auth.user.id, request.auth.user.id);
    }
    ctx.clearCookie(reply);
    return reply.code(204).send();
  });

  app.post('/api/auth/logout-all', async (request, reply) => {
    const auth = ctx.requireFull(request);
    await ctx.db.transaction(async (tx) => {
      await tx.delete(sessions).where(eq(sessions.userId, auth.user.id));
      // Ninguna cookie de dispositivo conocido emitida antes sigue valiendo (D-033).
      await tx
        .update(users)
        .set({ securityEpoch: sql`${users.securityEpoch} + 1` })
        .where(eq(users.id, auth.user.id));
    });
    // Las transferencias en curso de todas sus sesiones se cortan ya (change 14).
    request.server.usage?.abortUser(auth.user.id);
    await ctx.audit('logout_all', auth.user.id, auth.user.id);
    ctx.clearCookie(reply);
    return reply.code(204).send();
  });

  // --- Desbloqueo en recarga (§2.3) ----------------------------------------------------------
  app.post('/api/session/unlock', async (request, reply) => {
    const auth = ctx.requireFull(request);
    reply.header('cache-control', 'no-store');
    return { userId: auth.user.id, sessionSecret: toBase64Url(auth.session.sessionSecret) };
  });

  // --- Cambio de contraseña (§2.4) ----------------------------------------------------------
  // La actualización de KDF (§2.2.5, `rekdf`) no se expone mientras la web no la use: sería un
  // cambio de contraseña sin revocar sesiones. Llegará con parámetros estrictamente más fuertes.
  app.post('/api/auth/password', async (request: FastifyRequest, reply) => {
    const auth = ctx.requireFull(request);
    ctx.limit('reauthUser', auth.user.id);
    const body = parseBody(passwordChangeRequestSchema, request.body);
    if (!(await verifyAuthKey(auth.user.authHash, body.oldAuthKey))) {
      throw new HttpError(401, 'invalid_credentials');
    }
    const authHash = await hashAuthKey(body.newAuthKey);
    const securityEpoch = await ctx.db.transaction(async (tx) => {
      const updated = await tx
        .update(users)
        .set({
          authHash,
          kdfAlg: body.kdf.alg,
          kdfSalt: Buffer.from(body.kdf.salt),
          kdfMemKib: body.kdf.memKiB,
          kdfIters: body.kdf.iterations,
          kdfPar: 1,
          wrappedMkPw: Buffer.from(body.wrappedMkPw),
          // Invalida las cookies de dispositivo conocido de otros navegadores (D-033).
          securityEpoch: sql`${users.securityEpoch} + 1`,
          updatedAt: new Date(ctx.now()),
        })
        // Evita perder una actualización concurrente: solo si el hash no cambió entretanto.
        .where(and(eq(users.id, auth.user.id), eq(users.authHash, auth.user.authHash!)))
        .returning({ id: users.id, securityEpoch: users.securityEpoch });
      if (updated.length !== 1) throw new HttpError(409, 'conflict');
      await tx
        .delete(sessions)
        .where(and(eq(sessions.userId, auth.user.id), ne(sessions.id, auth.session.id)));
      return updated[0]!.securityEpoch;
    });
    // Este navegador sigue siendo un dispositivo conocido, con la época nueva.
    ctx.setKnownDevice(reply, { id: auth.user.id, securityEpoch });
    // Las de las demás sesiones (revocadas) se cortan ya; las de esta siguen.
    request.server.usage?.abortUser(auth.user.id, { exceptSession: auth.session.id });
    await ctx.audit('password_changed', auth.user.id, auth.user.id);
    return { ok: true };
  });

  // --- Recuperación con la clave (§2.5) ------------------------------------------------------
  app.post('/api/auth/recover/start', async (request) => {
    const clientIp = ip(request);
    ctx.limit('recoverIp', clientIp);
    const attempt = ctx.attempt([['authFailIp', clientIp]]);
    try {
      const body = parseBody(recoverStartRequestSchema, request.body);
      await ctx.requireTurnstile(request, body.turnstile, 'recover');
      const userIpKey = `${body.username}|${clientIp}`;
      attempt.add([
        ['recoverUserIp', userIpKey],
        ['recoverUser', body.username],
      ]);
      const user = await findUser(ctx, body.username);
      const valid =
        user !== null &&
        user.status === 'active' &&
        user.recoveryAuthHash !== null &&
        safeEqual(sha256(body.recAuth), user.recoveryAuthHash);
      if (!valid) {
        attempt.fail();
        credentialFailed(user?.id);
        // Se audita siempre (también usuarios inexistentes) para no distinguir por tiempo.
        await ctx.audit('recovery_failed', null, user?.id ?? null);
        throw new HttpError(401, 'invalid_recovery');
      }
      if (user.totpEnabled) {
        if (!body.totpCode) throw new HttpError(401, 'totp_required');
        if (!(await checkUserTotp(ctx, user, body.totpCode))) {
          attempt.fail();
          credentialFailed(user.id);
          await ctx.audit('totp_failed', null, user.id);
          throw new HttpError(401, 'invalid_totp');
        }
      }
      ctx.accessMode.assertAllowed(user.role);
      // Un solo proceso de recuperación vivo por usuario.
      await ctx.db
        .update(invitations)
        .set({ revokedAt: new Date(ctx.now()) })
        .where(and(eq(invitations.userId, user.id), eq(invitations.kind, 'recovery')));
      const link = await createLink(ctx.db, 'recovery', {
        userId: user.id,
        ttlMs: RECOVERY_TTL_MS,
        now: ctx.now(),
      });
      await ctx.audit('recovery_started', null, user.id);
      return { token: link.token, userId: user.id, wrappedMkRec: toBase64Url(user.wrappedMkRec!) };
    } finally {
      attempt.release();
    }
  });

  app.post('/api/auth/recover/finish', async (request, reply) => {
    ctx.limit('recoverIp', ip(request));
    const body = parseBody(recoverFinishRequestSchema, request.body);
    const link = await findValidLink(ctx.db, body.token, 'recovery', ctx.now());
    if (!link?.userId) throw new HttpError(400, 'invalid_link');
    const userId = link.userId;
    if (ctx.accessMode.adminOnly) {
      const [owner] = await ctx.db
        .select({ role: users.role })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      ctx.accessMode.assertAllowed(owner?.role);
    }
    const authHash = await hashAuthKey(body.newAuthKey);
    await ctx.db.transaction(async (tx) => {
      if (!(await consumeLink(tx, link.id, ctx.now()))) throw new HttpError(400, 'invalid_link');
      const updated = await tx
        .update(users)
        .set({
          authHash,
          kdfAlg: body.kdf.alg,
          kdfSalt: Buffer.from(body.kdf.salt),
          kdfMemKib: body.kdf.memKiB,
          kdfIters: body.kdf.iterations,
          kdfPar: 1,
          wrappedMkPw: Buffer.from(body.wrappedMkPw),
          recoveryAuthHash: sha256(body.newRecovery.recAuth),
          wrappedMkRec: Buffer.from(body.newRecovery.wrappedMkRec),
          // Ninguna cookie de dispositivo conocido anterior sigue valiendo (D-033).
          securityEpoch: sql`${users.securityEpoch} + 1`,
          updatedAt: new Date(ctx.now()),
        })
        .where(and(eq(users.id, userId), eq(users.status, 'active')))
        .returning({ id: users.id, securityEpoch: users.securityEpoch });
      if (updated.length !== 1) throw new HttpError(400, 'invalid_link');
      // Revoca todas las sesiones y abre una nueva (la recuperación ya verificó RK y TOTP).
      await tx.delete(sessions).where(eq(sessions.userId, userId));
      await ctx.createSession(reply, updated[0]!, 'full', false, tx);
    });
    request.server.usage?.abortUser(userId);
    await ctx.audit('recovery_completed', userId, userId);
    return { stage: 'full' };
  });

  // --- Enlaces de invitación y configuración (§2.1) ------------------------------------------
  async function linkInfo(token: string) {
    const now = ctx.now();
    const invite = await findValidLink(ctx.db, token, 'invite', now);
    const notice = await getNotice(ctx.settings);
    if (invite) {
      ctx.accessMode.assertAllowed('user');
      return {
        link: invite,
        info: {
          kind: 'invite' as const,
          expiresAt: invite.expiresAt.toISOString(),
          notice,
          totpRequired: false,
        },
      };
    }
    const setup = await findValidLink(ctx.db, token, 'setup', now);
    if (setup?.userId) {
      const [user] = await ctx.db.select().from(users).where(eq(users.id, setup.userId)).limit(1);
      if (user && user.status === 'pending_setup') {
        ctx.accessMode.assertAllowed(user.role);
        return {
          link: setup,
          user,
          info: {
            kind: 'setup' as const,
            expiresAt: setup.expiresAt.toISOString(),
            notice,
            username: user.username,
            userId: user.id,
            totpRequired: user.role === 'admin',
          },
        };
      }
    }
    throw new HttpError(404, 'invalid_link');
  }

  app.post('/api/auth/link', async (request) => {
    ctx.limit('linkIp', ip(request));
    const { token } = parseBody(inviteCheckRequestSchema, request.body);
    return (await linkInfo(token)).info;
  });

  app.post('/api/auth/register', async (request, reply) => {
    ctx.limit('linkIp', ip(request));
    const body = parseBody(registerRequestSchema, request.body);
    await ctx.requireTurnstile(request, body.turnstile, 'register');
    const link = await findValidLink(ctx.db, body.token, 'invite', ctx.now());
    if (!link) throw new HttpError(400, 'invalid_link');
    ctx.accessMode.assertAllowed('user');
    const notice = await getNotice(ctx.settings);
    if (body.noticeVersion !== notice.version) throw new HttpError(409, 'conflict');
    checkMaterial(body.userId, body);
    const authHash = await hashAuthKey(body.authKey);
    const columns = await materialColumns(body, authHash, ctx.now());
    await ctx.db.transaction(async (tx) => {
      if (!(await consumeLink(tx, link.id, ctx.now()))) throw new HttpError(400, 'invalid_link');
      const inserted = await tx
        .insert(users)
        .values({
          id: body.userId,
          username: body.username,
          role: 'user',
          status: 'active',
          ...columns,
          // Cuota inicial de la invitación (change 15); sin ella, la de la política.
          ...(link.quotaBytes !== null ? { quotaBytes: link.quotaBytes } : {}),
        })
        .onConflictDoNothing()
        .returning({ id: users.id });
      if (inserted.length !== 1) throw new HttpError(409, 'username_taken');
      await insertRootNode(tx, body.userId, body.root);
      // La invitación usada apunta a la cuenta creada (el panel muestra quién la usó).
      await tx.update(invitations).set({ userId: body.userId }).where(eq(invitations.id, link.id));
      await ctx.createSession(reply, { id: body.userId, securityEpoch: 0 }, 'full', false, tx);
    });
    await ctx.audit('registered', body.userId, body.userId, { invitationId: link.id });
    return { stage: 'full' };
  });

  // Secreto TOTP propuesto para la configuración del admin (QR generado en el navegador).
  app.post('/api/auth/setup/totp', async (request) => {
    ctx.limit('linkIp', ip(request));
    const { token } = parseBody(setupTotpRequestSchema, request.body);
    const { link, user } = await linkInfo(token);
    if (link.kind !== 'setup' || !user) throw new HttpError(404, 'invalid_link');
    const secret = newTotpSecret();
    await ctx.db
      .update(invitations)
      .set({ totpPendingEnc: encryptTotpSecret(ctx.config.totpEncKey, secret) })
      .where(eq(invitations.id, link.id));
    const brand = await resolveBrand(ctx.config.brand, ctx.settings, request.log);
    return { secret, uri: totpUri(secret, brand.name, user.username) };
  });

  app.post('/api/auth/setup', async (request, reply) => {
    ctx.limit('linkIp', ip(request));
    const body = parseBody(setupRequestSchema, request.body);
    await ctx.requireTurnstile(request, body.turnstile, 'setup');
    const { link, user, info } = await linkInfo(body.token).catch((error: unknown) => {
      if (error instanceof HttpError && error.code === 'maintenance') throw error;
      throw new HttpError(400, 'invalid_link');
    });
    if (link.kind !== 'setup' || !user) throw new HttpError(400, 'invalid_link');
    const notice = await getNotice(ctx.settings);
    if (body.noticeVersion !== notice.version) throw new HttpError(409, 'conflict');
    checkMaterial(user.id, body);
    let totp: { enc: Buffer; step: number } | null = null;
    if (body.totpCode || info.totpRequired) {
      // TOTP obligatorio para el admin: no puede completar la configuración sin activarlo.
      if (!body.totpCode || !link.totpPendingEnc) throw new HttpError(400, 'totp_required');
      const secret = decryptTotpSecret(ctx.config.totpEncKey, link.totpPendingEnc);
      const step = verifyTotp(secret, body.totpCode, null, ctx.now());
      if (step === null) throw new HttpError(400, 'invalid_totp');
      totp = { enc: link.totpPendingEnc, step };
    }
    const authHash = await hashAuthKey(body.authKey);
    const columns = await materialColumns(body, authHash, ctx.now());
    await ctx.db.transaction(async (tx) => {
      if (!(await consumeLink(tx, link.id, ctx.now()))) throw new HttpError(400, 'invalid_link');
      const updated = await tx
        .update(users)
        .set({
          ...columns,
          status: 'active',
          totpSecretEnc: totp?.enc ?? null,
          totpEnabled: totp !== null,
          totpLastStep: totp?.step ?? null,
          totpPendingEnc: null,
        })
        .where(and(eq(users.id, user.id), eq(users.status, 'pending_setup')))
        .returning({ id: users.id });
      if (updated.length !== 1) throw new HttpError(400, 'invalid_link');
      await insertRootNode(tx, user.id, body.root);
      await ctx.createSession(reply, user, 'full', false, tx);
    });
    await ctx.audit('setup_completed', user.id, user.id);
    return { stage: 'full' };
  });
}
