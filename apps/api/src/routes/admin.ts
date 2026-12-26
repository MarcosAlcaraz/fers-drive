import {
  type AdminStatus,
  NOTICE_PLACEHOLDER_RE,
  accessModeRequestSchema,
  createInvitationRequestSchema,
  createStorageTargetRequestSchema,
  noticeSchema,
  resetAccountRequestSchema,
  storageLimitsRequestSchema,
  policyIsStricter,
  reauthSchema,
  storagePolicyRequestSchema,
  updateStorageTargetRequestSchema,
  userQuotaRequestSchema,
  uuidSchema,
  type AdminMetrics,
  type AdminNotice,
  type LimitsPolicy,
  USER_LIMIT_KEYS,
  limitsPolicyRequestSchema,
  userLimitsOverrideSchema,
} from '@fers-drive/shared';
import { and, asc, count, desc, eq, gt, inArray, isNull, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import type { UsageControl } from '../limits/usage.js';
import { ANON_SUBJECT, sumCounters, sumSeries, zeroCounters } from '../limits/metrics.js';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { INVITE_TTL_MS, createLink, linkUrl, resetAccount } from '../accounts.js';
import type { AuthContext, UserRow } from '../auth/context.js';
import { verifyAuthKey } from '../auth/primitives.js';
import {
  auditLog,
  fileVersions,
  invitations,
  nodes,
  sessions,
  uploads,
  users,
} from '../db/schema.js';
import { HttpError, parseBody } from '../http.js';
import { getNotice, setNotice } from '../notice.js';
import { DEFAULT_AUDIT_RETENTION_DAYS } from '../audit-retention.js';
import type { LifecycleService } from '../lifecycle.js';
import { type StorageService, effectiveQuota, quotaMode } from '../storage/service.js';
import type { UploadService } from '../uploads.js';
import { checkUserTotp } from './auth.js';
import type { BackupService } from '../backup/service.js';
import { APP_VERSION } from '../version.js';
import { safeError } from '../log-safe.js';

/** Datos de configuración que muestra el estado de la instancia (change 15). */
export interface AdminStatusOptions {
  hstsMaxAge: number;
  startedAt: number;
  /** `FD_SOURCE_URL` (AGPLv3 §13); sin él, el estado avisa con `source_url_missing`. */
  sourceUrl?: string | null;
  backups?: BackupService;
  /** Días de `audit_log` (D-038), para la pista junto al editor del aviso. */
  auditRetentionDays?: number;
}
import type { ImportService } from '../import/service.js';
import { importRoutes } from './imports.js';
import type { StorageJobs } from '../storage/migration.js';
import { poolRoutes, reauthAdmin } from './pool.js';

function invitationStatus(row: typeof invitations.$inferSelect, now: number) {
  if (row.usedAt) return 'used' as const;
  if (row.revokedAt) return 'revoked' as const;
  if (row.expiresAt.getTime() <= now) return 'expired' as const;
  return 'active' as const;
}

export async function registerAdminRoutes(
  root: FastifyInstance,
  ctx: AuthContext,
  storage: StorageService,
  uploads: UploadService,
  lifecycle: LifecycleService | undefined,
  usage: UsageControl,
  status: AdminStatusOptions = { hstsMaxAge: 0, startedAt: Date.now() },
  importer?: ImportService,
  storageJobs?: StorageJobs,
): Promise<void> {
  // Ámbito encapsulado: el hook se aplica a todas las rutas de este plugin, sea cual sea la forma
  // de la URL. Todas exigen sesión `full` de un admin.
  await root.register(async (app) => {
    app.addHook('onRequest', async (request) => {
      ctx.requireAdmin(request);
    });
    adminRoutes(app, ctx, storage, uploads, lifecycle, storageJobs, status);
    usageRoutes(app, ctx, storage, usage);
    securityRoutes(app, ctx, storage, usage, status);
    if (importer) importRoutes(app, ctx, importer);
    if (storageJobs) poolRoutes(app, ctx, storage, storageJobs);
  });
}

function adminRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  storage: StorageService,
  uploadsSvc: UploadService,
  lifecycle?: LifecycleService,
  storageJobs?: StorageJobs,
  status: Pick<AdminStatusOptions, 'backups' | 'auditRetentionDays'> = {},
): void {
  const paramId = (request: FastifyRequest) => {
    const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
    if (!parsed.success) throw new HttpError(404, 'not_found');
    return parsed.data;
  };

  async function targetUser(request: FastifyRequest): Promise<UserRow> {
    const id = paramId(request);
    const [user] = await ctx.db.select().from(users).where(eq(users.id, id)).limit(1);
    if (!user) throw new HttpError(404, 'not_found');
    // El admin no se gestiona a sí mismo desde aquí (su TOTP se reinicia por CLI).
    if (user.id === request.auth!.user.id) throw new HttpError(403, 'forbidden');
    return user;
  }

  // --- Invitaciones --------------------------------------------------------------------------
  app.get('/api/admin/invitations', async () => {
    const rows = await ctx.db
      .select({ invitation: invitations, username: users.username })
      .from(invitations)
      .leftJoin(users, eq(users.id, invitations.userId))
      .where(eq(invitations.kind, 'invite'))
      .orderBy(desc(invitations.createdAt))
      .limit(200);
    const now = ctx.now();
    return rows.map(({ invitation: row, username }) => ({
      id: row.id,
      status: invitationStatus(row, now),
      createdAt: row.createdAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      usedAt: row.usedAt?.toISOString() ?? null,
      note: row.note,
      quotaBytes: row.quotaBytes,
      username: username ?? null,
    }));
  });

  // El enlace solo se muestra en esta respuesta; en BD queda el hash del token.
  app.post('/api/admin/invitations', async (request, reply) => {
    const admin = request.auth!.user;
    const body = parseBody(createInvitationRequestSchema, request.body ?? {});
    const link = await createLink(ctx.db, 'invite', {
      createdBy: admin.id,
      ttlMs: INVITE_TTL_MS,
      now: ctx.now(),
      note: body.note || null,
      quotaBytes: body.quotaBytes ?? null,
    });
    await ctx.audit('invitation_created', admin.id, null, {
      invitationId: link.id,
      ...(typeof body.quotaBytes === 'number' ? { quotaBytes: body.quotaBytes } : {}),
    });
    reply.header('cache-control', 'no-store');
    return reply.code(201).send({
      id: link.id,
      url: linkUrl(ctx.publicUrl(request), 'invite', link.token),
      expiresAt: link.expiresAt.toISOString(),
    });
  });

  app.delete('/api/admin/invitations/:id', async (request, reply) => {
    const id = paramId(request);
    const rows = await ctx.db
      .update(invitations)
      .set({ revokedAt: new Date(ctx.now()) })
      .where(
        and(
          eq(invitations.id, id),
          eq(invitations.kind, 'invite'),
          isNull(invitations.usedAt),
          isNull(invitations.revokedAt),
        ),
      )
      .returning({ id: invitations.id });
    if (rows.length !== 1) throw new HttpError(404, 'not_found');
    await ctx.audit('invitation_revoked', request.auth!.user.id, null, { invitationId: id });
    return reply.code(204).send();
  });

  // --- Usuarios (sin datos privados: ni hashes, ni claves, ni material envuelto) -------------
  app.get('/api/admin/users', async () => {
    const rows = await ctx.db
      .select({
        id: users.id,
        username: users.username,
        role: users.role,
        status: users.status,
        totpEnabled: users.totpEnabled,
        createdAt: users.createdAt,
      })
      .from(users)
      .orderBy(asc(users.createdAt));
    return rows.map((row) => ({ ...row, createdAt: row.createdAt.toISOString() }));
  });

  app.post('/api/admin/users/:id/disable', async (request) => {
    const user = await targetUser(request);
    if (user.status !== 'active') throw new HttpError(409, 'conflict');
    await ctx.db.transaction(async (tx) => {
      await tx
        .update(users)
        .set({
          status: 'disabled',
          // Sus cookies de dispositivo conocido dejan de valer (D-033).
          securityEpoch: sql`${users.securityEpoch} + 1`,
          updatedAt: new Date(ctx.now()),
        })
        .where(eq(users.id, user.id));
      await tx.delete(sessions).where(eq(sessions.userId, user.id));
    });
    // Sin sesión desde la siguiente petición; y las transferencias en curso se cortan ya.
    const aborted = request.server.usage?.abortUser(user.id, { links: true }) ?? 0;
    await ctx.audit('user_disabled', request.auth!.user.id, user.id, { aborted });
    return { status: 'disabled' };
  });

  app.post('/api/admin/users/:id/enable', async (request) => {
    const user = await targetUser(request);
    if (user.status !== 'disabled') throw new HttpError(409, 'conflict');
    await ctx.db
      .update(users)
      .set({ status: 'active', updatedAt: new Date(ctx.now()) })
      .where(eq(users.id, user.id));
    await ctx.audit('user_enabled', request.auth!.user.id, user.id);
    return { status: 'active' };
  });

  // Cancelar todas las subidas en curso de un usuario: libera su espacio reservado sin esperar a
  // que caduquen (el admin no ve qué son: solo cuántas había).
  app.post('/api/admin/users/:id/uploads/cancel', async (request) => {
    const user = await targetUser(request);
    const cancelled = await uploadsSvc.cancelAllForUser(user.id);
    await ctx.audit('uploads_cancelled', request.auth!.user.id, user.id, { cancelled });
    return { cancelled };
  });

  // Quitar el TOTP de un usuario (tras verificar su identidad fuera de banda, §2.5).
  app.post('/api/admin/users/:id/remove-totp', async (request) => {
    const user = await targetUser(request);
    if (!user.totpEnabled) throw new HttpError(409, 'conflict');
    await ctx.db
      .update(users)
      .set({ totpSecretEnc: null, totpEnabled: false, totpPendingEnc: null, totpLastStep: null })
      .where(eq(users.id, user.id));
    await ctx.audit('totp_removed', request.auth!.user.id, user.id);
    return { totpEnabled: false };
  });

  /**
   * Reinicio de cuenta (§2.6) con doble confirmación: reautenticación del admin (authKey + TOTP)
   * y el nombre de usuario tecleado. Borra todo lo del usuario y devuelve un enlace de
   * configuración nuevo (se muestra una sola vez).
   */
  app.post('/api/admin/users/:id/reset', async (request, reply) => {
    const admin = request.auth!.user;
    ctx.limit('reauthUser', admin.id);
    const body = parseBody(resetAccountRequestSchema, request.body);
    const user = await targetUser(request);
    if (body.confirmUsername.trim().toLowerCase() !== user.username) {
      throw new HttpError(400, 'confirmation_mismatch');
    }
    if (!(await verifyAuthKey(admin.authHash, body.authKey))) {
      throw new HttpError(401, 'invalid_credentials');
    }
    if (!(await checkUserTotp(ctx, admin, body.totpCode))) throw new HttpError(401, 'invalid_totp');
    const link = await ctx.db.transaction((tx) =>
      resetAccount(tx, user.id, admin.id, ctx.now(), storage),
    );
    request.server.usage?.abortUser(user.id, { links: true });
    await ctx.audit('account_reset', admin.id, user.id);
    void storage
      .processDeletions()
      .catch((error: unknown) =>
        request.log.warn({ err: safeError(error) }, 'blob deletion failed'),
      );
    reply.header('cache-control', 'no-store');
    return {
      id: user.id,
      url: linkUrl(ctx.publicUrl(request), 'setup', link.token),
      expiresAt: link.expiresAt.toISOString(),
    };
  });

  // --- Aviso de privacidad (es/en) -----------------------------------------------------------
  app.get('/api/admin/notice', async (): Promise<AdminNotice> => {
    const notice = await getNotice(ctx.settings);
    // D-038: lo que el admin tiene que declarar en «Conservación», leído de la configuración.
    const backups = status.backups;
    const backupDbDays = backups
      ? await backups
          .getConfig()
          .then((c) => c.dbRetentionDays)
          .catch(() => null)
      : null;
    const backupConfigured = backups
      ? await backups
          .enabledDestinations()
          .then((d) => d.length > 0)
          .catch(() => false)
      : false;
    return {
      ...notice,
      retention: {
        auditLogDays: status.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS,
        backupDbDays,
        backupConfigured,
      },
    };
  });

  app.put('/api/admin/notice', async (request) => {
    const text = parseBody(noticeSchema, request.body);
    const notice = await setNotice(ctx.settings, text);
    await ctx.audit('notice_updated', request.auth!.user.id, null, { version: notice.version });
    return notice;
  });

  // --- Almacenamiento ------------------------------------------------------------------------
  // Uso por usuario en bytes cifrados y número de nodos: nunca nombres de archivos ni claves.
  app.get('/api/admin/storage', async (_request, reply) => {
    const state = await storage.describe();
    const usage = await storage.usageByUser();
    const meta = await storage.metadataUsageByUser();
    const counts = await ctx.db
      .select({ userId: nodes.ownerId, n: count() })
      .from(nodes)
      .groupBy(nodes.ownerId);
    const nodeCounts = new Map(counts.map((c) => [c.userId, Number(c.n)]));
    const pending = await ctx.db
      .select({
        userId: uploads.userId,
        n: count(),
        bytes: sql<string>`coalesce(sum(${fileVersions.cipherSize}), 0)`,
      })
      .from(uploads)
      .innerJoin(fileVersions, eq(fileVersions.id, uploads.versionId))
      .groupBy(uploads.userId);
    const pendingBy = new Map(pending.map((p) => [p.userId, p]));
    const people = await ctx.db
      .select({
        id: users.id,
        username: users.username,
        role: users.role,
        quotaBytes: users.quotaBytes,
        quotaUnlimited: users.quotaUnlimited,
      })
      .from(users)
      .orderBy(asc(users.createdAt));
    const policy = await storage.getPolicy();
    const grace = await storage.getPolicyGrace(ctx.now());
    const job = storageJobs ? await storageJobs.current() : null;
    reply.header('cache-control', 'no-store');
    return {
      ...state,
      job: job && storageJobs ? storageJobs.toWire(job) : null,
      policy,
      policyGraceUntil: grace ? new Date(grace.until).toISOString() : null,
      users: people.map((u) => ({
        id: u.id,
        username: u.username,
        role: u.role,
        usedBytes: usage.get(u.id) ?? 0,
        quotaMode: quotaMode(u),
        quotaCustomBytes: u.quotaBytes,
        quotaBytes: effectiveQuota(u, policy),
        metadataBytes: meta.get(u.id) ?? 0,
        nodes: nodeCounts.get(u.id) ?? 0,
        uploads: Number(pendingBy.get(u.id)?.n ?? 0),
        pendingBytes: Number(pendingBy.get(u.id)?.bytes ?? 0),
      })),
    };
  });

  // Cuota de un usuario (también la del propio admin): la de su rol, sin límite o propia. Bajar la
  // cuota por debajo del uso no borra nada: solo impide reservar más.
  app.put('/api/admin/users/:id/quota', async (request) => {
    const id = paramId(request);
    const body = parseBody(userQuotaRequestSchema, request.body);
    const rows = await ctx.db
      .update(users)
      .set({
        quotaBytes: body.mode === 'custom' ? body.bytes! : null,
        quotaUnlimited: body.mode === 'unlimited',
        updatedAt: new Date(ctx.now()),
      })
      .where(eq(users.id, id))
      .returning({
        role: users.role,
        quotaBytes: users.quotaBytes,
        quotaUnlimited: users.quotaUnlimited,
      });
    if (rows.length !== 1) throw new HttpError(404, 'not_found');
    await ctx.audit('user_quota_updated', request.auth!.user.id, id, {
      mode: body.mode,
      ...(body.bytes !== undefined ? { bytes: body.bytes } : {}),
    });
    const row = rows[0]!;
    return {
      quotaMode: quotaMode(row),
      quotaCustomBytes: row.quotaBytes,
      quotaBytes: effectiveQuota(row, await storage.getPolicy()),
    };
  });

  /**
   * Reautenticación del admin (authKey + TOTP) para acciones que borran datos de otros: como el
   * reinicio de cuenta. Sin credenciales responde `reauth_required` para que la web las pida.
   */
  async function reauth(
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

  // Política: cuota por defecto, retención de versiones y de la papelera. Endurecerla (menos
  // versiones, menos días) exige reautenticación y no borra nada hasta pasada la gracia.
  app.put('/api/admin/storage/policy', async (request) => {
    const { authKey, totpCode, ...next } = parseBody(storagePolicyRequestSchema, request.body);
    const admin = request.auth!.user;
    if (policyIsStricter(await storage.getPolicy(), next)) {
      await reauth(admin, { authKey, totpCode });
    }
    const policy = await storage.setPolicy(next, ctx.now());
    await ctx.audit('storage_policy_updated', request.auth!.user.id, null, {
      defaultQuotaBytes: policy.defaultQuotaBytes ?? 'unlimited',
      versionKeepCount: policy.versionKeepCount,
      versionKeepDays: policy.versionKeepDays,
      trashRetentionDays: policy.trashRetentionDays,
    });
    const grace = await storage.getPolicyGrace(ctx.now());
    return { ...policy, graceUntil: grace ? new Date(grace.until).toISOString() : null };
  });

  // Ejecutar ahora la purga de la papelera y la retención de versiones (sin esperar al ciclo).
  // Respeta la gracia de la política y exige reautenticación.
  app.post('/api/admin/storage/maintenance', async (request) => {
    if (!lifecycle) throw new HttpError(404, 'not_found');
    const admin = request.auth!.user;
    ctx.limit('maintenanceUser', admin.id);
    await reauth(admin, parseBody(reauthSchema.partial(), request.body ?? {}));
    const result = await lifecycle.maintenance();
    await ctx.audit('storage_maintenance_run', request.auth!.user.id, null, result);
    void storage
      .processDeletions()
      .catch((error: unknown) =>
        request.log.warn({ err: safeError(error) }, 'blob deletion failed'),
      );
    return result;
  });

  app.post('/api/admin/storage/targets', async (request, reply) => {
    const body = parseBody(createStorageTargetRequestSchema, request.body);
    const row = await storage.createTarget(body);
    await ctx.audit('storage_target_created', request.auth!.user.id, null, { targetId: row.id });
    return reply.code(201).send({ id: row.id });
  });

  // Sin cambio de ruta: mover datos entre destinos es la migración del change 18.
  app.patch('/api/admin/storage/targets/:id', async (request) => {
    const id = paramId(request);
    const { authKey, totpCode, ...body } = parseBody(
      updateStorageTargetRequestSchema,
      request.body,
    );
    // Cambiar el estado (solo lectura, retirado) cambia qué copias cuentan: con reautenticación.
    if (body.status !== undefined) {
      await reauthAdmin(ctx, request.auth!.user, { authKey, totpCode });
    }
    const row = await storage.updateTarget(id, body);
    if (!row) throw new HttpError(404, 'not_found');
    await ctx.audit('storage_target_updated', request.auth!.user.id, null, { targetId: id });
    return { id: row.id };
  });

  app.put('/api/admin/storage/limits', async (request) => {
    const body = parseBody(storageLimitsRequestSchema, request.body);
    const limits = await storage.setLimits(body);
    await ctx.audit('storage_limits_updated', request.auth!.user.id, null, {
      maxBytes: limits.maxBytes,
      minFreeBytes: limits.minFreeBytes,
    });
    return limits;
  });
}

/** Diferencias entre dos políticas, aplanadas para la auditoría (`sección.campo`: valor). */
function policyDiff(
  before: Record<string, Record<string, number | null>>,
  after: Record<string, Record<string, number | null>>,
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const section of Object.keys(after)) {
    for (const [key, value] of Object.entries(after[section]!)) {
      if (before[section]?.[key] !== value) out[`${section}.${key}`] = value ?? 'unlimited';
    }
  }
  return out;
}

const ABUSE_EVENTS = [
  'login_failed',
  'totp_failed',
  'recovery_failed',
  'abuse_rate_limited',
  'account_locked',
  'ip_locked',
  'link_locked',
];

/**
 * Límites de uso y métricas (change 14). Las métricas son solo contadores por usuario (bytes,
 * peticiones, 429, subidas activas, uso de cuota, último acceso): nunca nombres de archivos, ids de
 * nodos, rutas ni IP.
 */
function usageRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  storage: StorageService,
  usage: UsageControl,
): void {
  const paramId = (request: FastifyRequest) => {
    const parsed = uuidSchema.safeParse((request.params as { id?: unknown }).id);
    if (!parsed.success) throw new HttpError(404, 'not_found');
    return parsed.data;
  };
  const base = (p: LimitsPolicy) => ({ defaults: p.defaults, global: p.global, anon: p.anon });

  app.get('/api/admin/limits', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return { policy: await usage.store.load(), initial: base(usage.store.initial) };
  });

  // Valores por defecto, globales y anónimos: rigen desde la siguiente petición (y para las
  // transferencias en curso, que leen la política trozo a trozo).
  app.put('/api/admin/limits', async (request) => {
    const body = parseBody(limitsPolicyRequestSchema, request.body);
    const before = await usage.store.load();
    const policy = await usage.store.setBase(body);
    usage.policyChanged();
    const changes = policyDiff(base(before), base(policy));
    await ctx.audit('limits_updated', request.auth!.user.id, null, changes);
    return { policy, initial: base(usage.store.initial) };
  });

  // Override de un usuario (también del propio admin). `{}` lo quita.
  app.put('/api/admin/users/:id/limits', async (request) => {
    const id = paramId(request);
    const override = parseBody(userLimitsOverrideSchema, request.body);
    const [user] = await ctx.db
      .select({ id: users.id, role: users.role })
      .from(users)
      .where(eq(users.id, id))
      .limit(1);
    if (!user) throw new HttpError(404, 'not_found');
    const before = (await usage.store.load()).users[id] ?? {};
    const policy = await usage.store.setUser(id, override);
    const details: Record<string, string | number> = {};
    for (const key of USER_LIMIT_KEYS) {
      if (before[key] === override[key]) continue;
      details[key] = key in override ? (override[key] ?? 'unlimited') : 'default';
    }
    await ctx.audit('user_limits_updated', request.auth!.user.id, id, details);
    return { override: policy.users[id] ?? {}, limits: usage.limitsFor(user) };
  });

  app.get('/api/admin/metrics', async (_request, reply): Promise<AdminMetrics> => {
    const people = await ctx.db
      .select({
        id: users.id,
        username: users.username,
        role: users.role,
        status: users.status,
        quotaBytes: users.quotaBytes,
        quotaUnlimited: users.quotaUnlimited,
        lastActiveAt: users.lastActiveAt,
      })
      .from(users)
      .orderBy(asc(users.createdAt));
    const report = await usage.metrics.report();
    const used = await storage.usageByUser();
    const storagePolicy = await storage.getPolicy();
    const policy = usage.policy;
    const target = alias(users, 'target');
    const events = await ctx.db
      .select({
        id: auditLog.id,
        at: auditLog.at,
        event: auditLog.event,
        details: auditLog.details,
        username: target.username,
      })
      .from(auditLog)
      .leftJoin(target, eq(target.id, auditLog.targetUserId))
      .where(inArray(auditLog.event, ABUSE_EVENTS))
      .orderBy(desc(auditLog.at))
      .limit(50);
    const empty = () => ({ hour: zeroCounters(), day: zeroCounters(), month: zeroCounters() });
    const all = [...report.windows.values()];
    const stats = usage.stats();
    reply.header('cache-control', 'no-store');
    return {
      at: new Date(ctx.now()).toISOString(),
      global: {
        windows: {
          hour: sumCounters(all.map((w) => w.hour)),
          day: sumCounters(all.map((w) => w.day)),
          month: sumCounters(all.map((w) => w.month)),
        },
        series: usage.metrics.seriesPoints(sumSeries(report.series.values())),
        ...stats,
        anon: report.windows.get(ANON_SUBJECT) ?? empty(),
      },
      users: people.map((u) => {
        const memActive = usage.metrics.lastActiveOf(u.id);
        const last = Math.max(memActive ?? 0, u.lastActiveAt?.getTime() ?? 0);
        return {
          id: u.id,
          username: u.username,
          role: u.role,
          status: u.status,
          windows: report.windows.get(u.id) ?? {
            ...empty(),
            hour: usage.metrics.lastHour(u.id),
          },
          series: usage.metrics.seriesPoints(report.series.get(u.id)),
          activeUploads: usage.activeUploads(u.id),
          activeTransfers: usage.activeTransfers(u.id),
          usedBytes: used.get(u.id) ?? 0,
          quotaBytes: effectiveQuota(u, storagePolicy),
          lastActiveAt: last > 0 ? new Date(last).toISOString() : null,
          limits: usage.limitsFor(u),
          override: policy.users[u.id] ?? {},
        };
      }),
      abuse: events.map((e) => {
        const d = (e.details ?? {}) as { count?: unknown };
        return {
          id: e.id,
          at: e.at.toISOString(),
          event: e.event,
          username: e.username ?? null,
          count: typeof d.count === 'number' ? d.count : null,
        };
      }),
    };
  });
}

/**
 * Seguridad y apertura (change 15): estado de la instancia con la lista de comprobaciones para
 * abrir a testers, bloqueos por intentos fallidos y modo «solo admin».
 */
function securityRoutes(
  app: FastifyInstance,
  ctx: AuthContext,
  storage: StorageService,
  usage: UsageControl,
  opts: AdminStatusOptions,
): void {
  app.get('/api/admin/status', async (_request, reply): Promise<AdminStatus> => {
    const now = ctx.now();
    const described = await storage.describe();
    const backups = opts.backups ? await opts.backups.status().catch(() => null) : null;
    const counts = await ctx.db
      .select({ status: users.status, n: count() })
      .from(users)
      .groupBy(users.status);
    const byStatus = new Map(counts.map((c) => [c.status, Number(c.n)]));
    const notice = await getNotice(ctx.settings);
    const turnstile = !ctx.config.turnstile
      ? 'off'
      : ctx.config.turnstile.origin
        ? 'dedicated'
        : 'same_origin';
    const checks: AdminStatus['checks'] = [];
    const https = ctx.config.publicUrl?.startsWith('https:') ?? false;
    if (turnstile === 'off') checks.push({ id: 'turnstile_off', severity: 'warn' });
    if (turnstile === 'same_origin') checks.push({ id: 'turnstile_same_origin', severity: 'warn' });
    if (!ctx.config.publicUrl) checks.push({ id: 'public_url_missing', severity: 'warn' });
    if (https && opts.hstsMaxAge === 0) checks.push({ id: 'hsts_off', severity: 'warn' });
    if (https && !ctx.config.cookieSecure)
      checks.push({ id: 'cookie_insecure', severity: 'error' });
    if (https && ctx.config.trustProxy === false) {
      checks.push({ id: 'trust_proxy_off', severity: 'warn' });
    }
    // L1 (D-033): `true` o un número de saltos confían en cualquier par TCP directo; en
    // producción hay que dar la IP/CIDR desde la que llega el proxy.
    if (https && (ctx.config.trustProxy === true || typeof ctx.config.trustProxy === 'number')) {
      checks.push({ id: 'trust_proxy_hops', severity: 'warn' });
    }
    // Change 19 (AGPLv3 §13): sin FD_SOURCE_URL, una instancia modificada no ofrece su código.
    if (!opts.sourceUrl) checks.push({ id: 'source_url_missing', severity: 'warn' });
    if (await quotaOvercommitted(ctx, storage, described.limits.maxBytes ?? null, now)) {
      checks.push({ id: 'quota_overcommit', severity: 'warn' });
    }
    if (NOTICE_PLACEHOLDER_RE.test(notice.es) || NOTICE_PLACEHOLDER_RE.test(notice.en)) {
      checks.push({ id: 'notice_placeholders', severity: 'error' });
    }
    if (opts.backups) {
      if (!backups || backups.alerts.includes('no_destination')) {
        checks.push({ id: 'no_backup_destination', severity: 'error' });
      } else if (backups.alerts.length > 0) {
        checks.push({ id: 'backup_problem', severity: 'warn' });
      }
    }
    if (described.targets.some((t) => t.status === 'active' && !t.available)) {
      checks.push({ id: 'storage_problem', severity: 'error' });
    }
    if (ctx.accessMode.adminOnly) checks.push({ id: 'admin_only', severity: 'warn' });
    reply.header('cache-control', 'no-store');
    return {
      version: APP_VERSION,
      startedAt: new Date(opts.startedAt).toISOString(),
      uptimeSec: Math.max(0, Math.round((now - opts.startedAt) / 1000)),
      node: process.version,
      accessMode: ctx.accessMode.current,
      security: {
        turnstile,
        turnstileOrigin: ctx.config.turnstile?.origin ?? null,
        hstsMaxAge: opts.hstsMaxAge,
        cookieSecure: ctx.config.cookieSecure,
        trustProxy: ctx.config.trustProxy !== false,
        publicUrl: ctx.config.publicUrl ?? null,
      },
      storage: {
        usedBytes: described.usedBytes,
        maxBytes: described.limits.maxBytes ?? null,
        targets: described.targets.map((t) => ({
          name: t.name,
          available: t.available,
          freeBytes: t.freeBytes,
          totalBytes: t.totalBytes,
        })),
      },
      backup: backups
        ? {
            lastSuccessAt: backups.lastSuccessAt,
            nextRunAt: backups.nextRunAt,
            alerts: backups.alerts,
          }
        : null,
      users: {
        total: [...byStatus.values()].reduce((a, b) => a + b, 0),
        active: byStatus.get('active') ?? 0,
        disabled: byStatus.get('disabled') ?? 0,
      },
      locks: (await ctx.listLocks()).length,
      checks,
    };
  });

  app.get('/api/admin/security/locks', async (_request, reply) => {
    reply.header('cache-control', 'no-store');
    return ctx.listLocks();
  });

  app.delete('/api/admin/security/locks/:id', async (request, reply) => {
    const id = (request.params as { id?: unknown }).id;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{22}$/.test(id)) {
      throw new HttpError(404, 'not_found');
    }
    const rule = ctx.clearLock(id);
    if (!rule) throw new HttpError(404, 'not_found');
    await ctx.audit('lock_cleared', request.auth!.user.id, null, { rule });
    return reply.code(204).send();
  });

  app.get('/api/admin/access-mode', async () => ctx.accessMode.current);

  // Cerrar o abrir la instancia a quien no es admin. Al cerrar se cortan las transferencias en
  // curso de los demás (también las anónimas de sus enlaces y solicitudes).
  app.put('/api/admin/access-mode', async (request) => {
    const body = parseBody(accessModeRequestSchema, request.body);
    const state = await ctx.accessMode.set(body.mode, body.message ?? null);
    let aborted = 0;
    if (state.mode === 'admin_only') {
      const others = await ctx.db
        .select({ id: users.id })
        .from(users)
        .where(sql`${users.role} <> 'admin'`);
      for (const u of others) aborted += usage.abortUser(u.id, { links: true });
    }
    await ctx.audit('access_mode_changed', request.auth!.user.id, null, {
      mode: state.mode,
      aborted,
    });
    return state;
  });
}

/**
 * ¿Superan el tope global las cuotas de los usuarios (sin contar al admin sin cuota) más la cuota
 * de cada invitación pendiente? Un usuario sin límite cuenta como infinito (D-033).
 */
async function quotaOvercommitted(
  ctx: AuthContext,
  storage: StorageService,
  maxBytes: number | null,
  now: number,
): Promise<boolean> {
  if (maxBytes === null) return false;
  const policy = await storage.getPolicy();
  const people = await ctx.db
    .select({
      role: users.role,
      status: users.status,
      quotaBytes: users.quotaBytes,
      quotaUnlimited: users.quotaUnlimited,
    })
    .from(users);
  let total = 0;
  for (const u of people) {
    if (u.status === 'disabled') continue;
    const quota = effectiveQuota(u, policy);
    if (quota === null) {
      if (u.role === 'admin') continue;
      return true;
    }
    total += quota;
  }
  const pending = await ctx.db
    .select({ quotaBytes: invitations.quotaBytes })
    .from(invitations)
    .where(
      and(
        eq(invitations.kind, 'invite'),
        isNull(invitations.usedAt),
        isNull(invitations.revokedAt),
        gt(invitations.expiresAt, new Date(now)),
      ),
    );
  for (const inv of pending) {
    const quota = inv.quotaBytes ?? policy.defaultQuotaBytes;
    if (quota === null) return true;
    total += quota;
  }
  return total > maxBytes;
}
