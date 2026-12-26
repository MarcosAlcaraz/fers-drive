import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import fastifyCookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import {
  type AboutResponse,
  type HealthResponse,
  type InstanceInfo,
  buildInstanceInfo,
} from '@fers-drive/shared';
import Fastify, {
  type FastifyInstance,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { AuthContext, type AuthDeps } from './auth/context.js';
import { resolveBrand } from './brand.js';
import type { Config } from './config.js';
import { HttpError, sendError } from './http.js';
import type { BackupService } from './backup/service.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerBackupRoutes } from './routes/backups.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerMeRoutes } from './routes/me.js';
import { registerNodeRoutes } from './routes/nodes.js';
import { registerLinkRoutes } from './routes/links.js';
import { registerShareRoutes } from './routes/shares.js';
import { LinkService } from './links.js';
import { RequestService } from './requests.js';
import { registerUploadRoutes } from './routes/uploads.js';
import { registerDerivativeRoutes } from './routes/derivatives.js';
import { DerivativeService } from './derivatives.js';
import { SharingService } from './sharing.js';
import { DEFAULT_UPLOAD_LIMITS, UploadService, type UploadLimits } from './uploads.js';
import { LifecycleService } from './lifecycle.js';
import { DEFAULT_AUDIT_RETENTION_DAYS, purgeAuditLog } from './audit-retention.js';
import {
  TURNSTILE_FILES,
  registerSecurityHeaders,
  turnstileHostMatcher,
} from './security-headers.js';
import { enforceAccessMode } from './access-mode.js';
import { ImportService, importLogError } from './import/service.js';
import type { SettingsStore } from './settings.js';
import { QuotaExceededError, StorageError } from './storage/errors.js';
import { DEFAULT_TREE_LIMITS, type TreeLimits } from './tree.js';
import type { StorageService } from './storage/service.js';
import { StorageJobs, type StorageJobsDeps } from './storage/migration.js';
import { APP_VERSION } from './version.js';
import { DEFAULT_PROTECTION, type ServerProtection } from './config.js';
import { DEFAULT_LIMITS_POLICY, minGlobalBytesPerSec, type LimitsPolicy } from '@fers-drive/shared';
import { ANON_SUBJECT, UsageMetrics } from './limits/metrics.js';
import { LimitsStore } from './limits/policy.js';
import { UsageControl } from './limits/usage.js';
import { registerMetricsRoute } from './routes/metrics.js';
import { safeError } from './log-safe.js';
import { DEFAULT_GUARD, type RequestGuardOptions, installRequestGuard } from './request-guard.js';
import { argon2Gate } from './auth/primitives.js';

export interface AppDeps {
  config: Pick<Config, 'brand' | 'logLevel' | 'webDist'> &
    Partial<
      Pick<
        Config,
        'hstsMaxAge' | 'trustProxy' | 'turnstile' | 'protection' | 'publicUrl' | 'sourceUrl'
      >
    >;
  settings: SettingsStore;
  /** Cuentas y sesiones (requiere base de datos). Sin esto solo hay salud, instancia y web. */
  auth?: Omit<AuthDeps, 'settings'> & {
    /** Intervalo del barrido de caducados en ms (0 = desactivado, p. ej. en pruebas). */
    sweepIntervalMs?: number;
    /** Árbol y almacenamiento (change 04), ya inicializado con `init()`. */
    storage: StorageService;
    /** Límites del árbol (profundidad, nodos por usuario). */
    treeLimits?: Partial<TreeLimits>;
    /** Vida y número máximo de subidas sin completar (change 05). */
    uploadLimits?: Partial<UploadLimits>;
    /** Intervalo del mantenimiento de almacenamiento en ms (0 = desactivado). */
    storageMaintenanceMs?: number;
    /** Módulo de respaldo (change 08); sin él no hay rutas `/api/admin/backups`. */
    backups?: BackupService;
    /** Política de límites inicial (change 14) si aún no hay una guardada. */
    limitsPolicy?: LimitsPolicy;
    /** Intervalo del volcado de métricas en ms (0 = solo al cerrar, p. ej. en pruebas). */
    metricsFlushMs?: number;
    /** Relectura del modo «solo admin» en ms (cambios desde la CLI; 0 = desactivada). */
    accessModeRefreshMs?: number;
    /** Nodos máximos que puede exponer un enlace público (D-033). */
    linkMaxNodes?: number;
    /** Días que se conserva `audit_log` antes de purgarse en el mantenimiento (D-038; 90). */
    auditRetentionDays?: number;
    /** Retomar al arrancar las importaciones interrumpidas (por defecto sí). */
    resumeImports?: boolean;
    /** Trabajos del pool (change 18): ritmo, trozos, intervalos e inyección de fallos (pruebas). */
    storageJobs?: Partial<
      Pick<
        StorageJobsDeps,
        'bytesPerSec' | 'chunkBytes' | 'rebalanceMinGapBytes' | 'maintenanceMs' | 'faults'
      >
    >;
    /** Retomar al arrancar el trabajo de almacenamiento interrumpido (por defecto sí). */
    resumeStorageJobs?: boolean;
  };
  /** Ajustes de la guarda de cuerpos y tiempos (D-033; pruebas). */
  guard?: Partial<Omit<RequestGuardOptions, 'sessionUser' | 'defaultBodyLimit'>>;
  /** `false` desactiva el logger (tests). */
  logger?: boolean;
}

declare module 'fastify' {
  interface FastifyInstance {
    /** Servicio de subidas (change 05); presente si hay base de datos. */
    uploads?: UploadService;
    /** Retención de versiones, papelera y uso (change 07); presente si hay base de datos. */
    lifecycle?: LifecycleService;
    /** Límites de uso y métricas (change 14); presente si hay base de datos. */
    usage?: UsageControl;
    /** Importación del admin (change 17); presente si hay base de datos. */
    importer?: ImportService;
    /** Trabajos del pool de destinos (change 18); presente si hay base de datos. */
    storageJobs?: StorageJobs;
  }
}

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
/** `bodyLimit` global; una ruta que lo supere debe declarar `config.bodyAuth` (D-033). */
export const DEFAULT_BODY_LIMIT = 1024 * 1024;

/**
 * Usuario de la guarda de cuerpos (D-033): solo con sesión completa, y `admin` como en
 * `requireAdmin` (rol de admin y TOTP activo).
 */
export function bodySessionUser(
  auth: FastifyRequest['auth'] | undefined,
): { id: string; admin: boolean } | null {
  if (!auth || auth.session.stage !== 'full') return null;
  return { id: auth.user.id, admin: auth.user.role === 'admin' && auth.user.totpEnabled };
}

/**
 * URL para los registros sin los valores de la consulta (change 15): las rutas con ids están bien,
 * pero una consulta puede llevar un nombre de usuario buscado u otros datos del cliente.
 */
export function logUrl(url: string): string {
  const q = url.indexOf('?');
  if (q < 0) return url;
  const keys = url
    .slice(q + 1)
    .split('&')
    .map((part) => part.split('=')[0]!.slice(0, 32))
    .filter(Boolean)
    .slice(0, 8);
  return `${url.slice(0, q)}?${keys.map((k) => `${k}=…`).join('&')}`;
}

/**
 * Ruta de la API según el patrón de la ruta encontrada (no la URL cruda, que puede ir codificada);
 * la URL cruda solo amplía (404 bajo `/api/`), nunca se usa para dejar pasar algo.
 */
function isApi(request: FastifyRequest): boolean {
  const url = request.routeOptions.url ?? request.url;
  return url.startsWith('/api/') || request.url.startsWith('/api/');
}

export async function buildApp({
  config,
  settings,
  auth,
  guard,
  logger = true,
}: AppDeps): Promise<FastifyInstance> {
  const protection: ServerProtection = { ...DEFAULT_PROTECTION, ...config.protection };
  const options: FastifyServerOptions = {
    // Slowloris y clientes colgados (change 14): petición completa, cabeceras e inactividad.
    requestTimeout: protection.requestTimeoutMs,
    connectionTimeout: protection.connectionTimeoutMs,
    logger: logger
      ? {
          level: config.logLevel,
          // Nunca se registran cabeceras con credenciales (cookie de sesión).
          redact: ['req.headers.cookie', 'req.headers.authorization', 'res.headers["set-cookie"]'],
          // Solo método, ruta (sin valores de consulta) e IP; nunca cabeceras ni cuerpos.
          serializers: {
            req: (request: FastifyRequest) => ({
              method: request.method,
              url: logUrl(request.url),
              remoteAddress: request.ip,
            }),
            // Errores sin parámetros de consultas ni pila (L1): también los que registre Fastify.
            err: (error: Error) => ({ ...safeError(error), stack: '' }),
          },
        }
      : false,
    bodyLimit: DEFAULT_BODY_LIMIT,
    // Un número de saltos se expresa como función (confiar en los n primeros saltos).
    trustProxy:
      typeof config.trustProxy === 'number'
        ? (
            (hops: number) => (_address: string, hop: number) =>
              hop < hops
          )(config.trustProxy)
        : (config.trustProxy ?? false),
  };
  const app = Fastify(options);
  app.server.headersTimeout = Math.min(protection.headersTimeoutMs, protection.requestTimeoutMs);
  app.server.maxConnections = protection.maxConnections;

  const startedAt = Date.now();
  const publicOrigin = config.publicUrl ? new URL(config.publicUrl).origin : null;
  const turnstileOrigin = config.turnstile?.origin ?? null;
  registerSecurityHeaders(app, {
    hstsMaxAge: config.hstsMaxAge ?? 0,
    turnstile: Boolean(config.turnstile),
    turnstileOrigin,
    publicOrigin,
  });

  const webDist = config.webDist ? resolve(config.webDist) : undefined;
  const serveWeb = webDist !== undefined && existsSync(resolve(webDist, 'index.html'));

  // Origen dedicado de Turnstile (change 15): la misma app lo atiende según `Host`, pero en él solo
  // existen los tres archivos del widget; ni la API ni la web. En el origen principal, el documento
  // del widget deja de servirse (solo puede cargarse desde el origen dedicado).
  if (turnstileOrigin) {
    const isTurnstileHost = turnstileHostMatcher(turnstileOrigin);
    app.addHook('onRequest', async (request, reply) => {
      // Patrón de la ruta encontrada (find-my-way decodifica la URL: `/turnstile%2ehtml` es la
      // misma ruta que `/turnstile.html`), no la URL cruda.
      const path = request.routeOptions.url ?? '';
      if (isTurnstileHost(request)) {
        if (
          serveWeb &&
          (request.method === 'GET' || request.method === 'HEAD') &&
          TURNSTILE_FILES.has(path)
        ) {
          return reply.header('cache-control', 'no-cache').sendFile(path.slice(1));
        }
        return reply.code(404).send({ error: 'not_found' });
      }
      if (path === '/turnstile.html') return reply.code(404).send({ error: 'not_found' });
    });
  }

  let countQuotaProbe: ((actorId: string) => void) | null = null;
  app.setErrorHandler((error, request, reply) => {
    if (error instanceof HttpError) return sendError(reply, error);
    if (error instanceof StorageError) {
      if (error instanceof QuotaExceededError && !error.disclose && error.actorId) {
        countQuotaProbe?.(error.actorId);
      }
      const mapped = storageHttpError(error, request.method);
      if (mapped) return sendError(reply, mapped);
      request.log.error({ err: { ...safeError(error), code: error.code } }, 'storage error');
      return reply.code(500).send({ error: 'internal' });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (typeof status === 'number' && status >= 400 && status < 500) {
      return reply.code(status).send({ error: status === 413 ? 'too_large' : 'invalid_request' });
    }
    request.log.error({ err: safeError(error) }, 'unhandled error');
    return reply.code(500).send({ error: 'internal' });
  });

  // Anti-CSRF: además de la cookie SameSite=Strict, toda petición que cambia estado debe traer la
  // cabecera `x-fd-csrf: 1` (un formulario o un <img> de otro sitio no pueden añadirla sin CORS,
  // que la API no habilita) y no venir de otro sitio según Sec-Fetch-Site.
  // Change 15: se aplica a toda mutación, sea o no de la API, y si el navegador manda `Origin`
  // (siempre en POST/PUT/PATCH/DELETE con fetch) tiene que ser el de `FD_PUBLIC_URL`: cubre
  // navegadores sin Sec-Fetch-Site.
  app.addHook('onRequest', async (request) => {
    if (!MUTATING.has(request.method)) return;
    const site = request.headers['sec-fetch-site'];
    const origin = request.headers.origin;
    if (
      request.headers['x-fd-csrf'] !== '1' ||
      (site && site !== 'same-origin' && site !== 'none') ||
      (origin !== undefined && publicOrigin !== null && origin !== publicOrigin)
    ) {
      throw new HttpError(403, 'csrf');
    }
  });

  // Guarda de cuerpos y tiempos (D-033): antes de registrar cualquier ruta, para que todas (también
  // las de changes futuros) la hereden desde `onRoute`.
  argon2Gate.configure({ max: protection.argon2Concurrency });
  // Clave de IP del cliente (con el proxy de confianza) cuando hay cuentas; si no, la IP directa.
  let ipKeyOf: ((request: FastifyRequest) => string) | null = null;
  installRequestGuard(app, {
    ...DEFAULT_GUARD,
    bodyTimeoutMs: protection.bodyTimeoutMs,
    minBodyBytesPerSec: protection.minBodyBytesPerSec,
    ...guard,
    defaultBodyLimit: DEFAULT_BODY_LIMIT,
    sessionUser: (request) => bodySessionUser((request as { auth?: FastifyRequest['auth'] }).auth),
    ipKey: (request) => (ipKeyOf ? ipKeyOf(request) : request.ip),
    log: (request, reason) => request.log.info({ reason }, 'request body rejected'),
  });

  if (auth) {
    const ctx = new AuthContext({ ...auth, settings });
    ipKeyOf = (request) => ctx.ipKey(request);
    // Modo de acceso y generación de desbloqueos de la CLI (la vigente al arrancar no se aplica).
    await ctx.accessMode.refresh();
    ctx.accessMode.start(auth.accessModeRefreshMs ?? 10_000);
    countQuotaProbe = (actorId) => ctx.countFailure('quotaProbeUser', actorId);
    // Límites de uso y métricas (change 14).
    const initial: LimitsPolicy = structuredClone(auth.limitsPolicy ?? DEFAULT_LIMITS_POLICY);
    if (!auth.limitsPolicy) {
      initial.global.uploadBytesPerSec = protection.globalUploadBytesPerSec;
      initial.global.downloadBytesPerSec = protection.globalDownloadBytesPerSec;
      initial.global.maxConcurrentTransfers = protection.maxConcurrentTransfers;
      // Un tope por entorno demasiado bajo para tantas transferencias se sube al mínimo válido.
      const min = minGlobalBytesPerSec(protection.maxConcurrentTransfers);
      for (const key of ['uploadBytesPerSec', 'downloadBytesPerSec'] as const) {
        const rate = initial.global[key];
        if (rate !== null && rate < min) initial.global[key] = min;
      }
    }
    const limitsStore = new LimitsStore(settings, initial, ctx.now, (message, details) =>
      app.log.warn(details, message),
    );
    await limitsStore.load();
    const metrics = new UsageMetrics(auth.db, ctx.now);
    const usage = new UsageControl({
      store: limitsStore,
      metrics,
      limiter: ctx.limiter,
      now: ctx.now,
      onAbuse: (subject, count) => {
        const userId = subject === ANON_SUBJECT ? null : subject;
        void ctx
          .audit('abuse_rate_limited', null, userId, {
            count,
            subject: userId ? 'user' : 'anon',
          })
          .catch(() => undefined);
      },
    });
    app.decorate('usage', usage);
    usage.trackServer(app.server, protection.maxConnections);
    metrics.start(auth.metricsFlushMs ?? 60_000);
    await app.register(fastifyCookie);
    app.decorateRequest('auth', null);
    app.addHook('onRequest', async (request) => {
      request.auth = isApi(request) ? await ctx.resolve(request) : null;
      // Modo «solo admin» (change 15): corta sesiones que no son de admin y las rutas públicas.
      enforceAccessMode(ctx.accessMode, request);
      // Peticiones por minuto del usuario: en caliente y desde la siguiente petición.
      if (request.auth?.session.stage === 'full') usage.checkRequest(request.auth.user);
    });
    // Métricas: solo contadores por usuario (o `anon` para enlaces y solicitudes), sin rutas.
    app.addHook('onResponse', async (request, reply) => {
      if (!isApi(request)) return;
      const user = request.auth?.session.stage === 'full' ? request.auth.user : null;
      if (user) usage.recordResponse(user.id, reply.statusCode, user.id);
      else if (request.routeOptions.url?.startsWith('/api/public/')) {
        usage.recordResponse(ANON_SUBJECT, reply.statusCode);
      }
    });
    registerAuthRoutes(app, ctx);
    const lifecycle = new LifecycleService(auth.db, auth.storage, ctx.now, {
      info: (obj, msg) => app.log.info(obj, msg),
      warn: (obj, msg) => app.log.warn(obj, msg),
      error: (obj, msg) => app.log.error(obj, msg),
    });
    registerMeRoutes(app, ctx, lifecycle);
    const treeLimits = { ...DEFAULT_TREE_LIMITS, ...auth.treeLimits };
    registerNodeRoutes(app, ctx, auth.storage, treeLimits, lifecycle, usage);
    const uploadsSvc = new UploadService(
      auth.db,
      auth.storage,
      { ...DEFAULT_UPLOAD_LIMITS, ...auth.uploadLimits },
      treeLimits,
      ctx.now,
    );
    uploadsSvc.retention = (nodeId) => lifecycle.pruneNodeNow(nodeId);
    app.decorate('lifecycle', lifecycle);
    app.decorate('uploads', uploadsSvc);
    await registerUploadRoutes(app, ctx, uploadsSvc, usage);
    const derivativesSvc = new DerivativeService(auth.db, auth.storage);
    await registerDerivativeRoutes(app, ctx, derivativesSvc, auth.storage, usage);
    registerShareRoutes(app, ctx, new SharingService(auth.db, ctx.now), uploadsSvc);
    await registerLinkRoutes(
      app,
      ctx,
      new LinkService(auth.db, auth.config.serverSecret, ctx.now, auth.linkMaxNodes),
      new RequestService(auth.db, auth.config.serverSecret, ctx.now),
      uploadsSvc,
      auth.storage,
      derivativesSvc,
      usage,
    );
    // Importación del admin desde rutas montadas (change 17).
    const importer = new ImportService({
      db: auth.db,
      storage: auth.storage,
      uploads: uploadsSvc,
      usage,
      config: auth.config.importer ?? { roots: {}, bytesPerSec: 25_000_000, maxNodes: 100_000 },
      serverSecret: auth.config.serverSecret,
      treeLimits,
      maxFileBytes: auth.uploadLimits?.maxFileBytes ?? null,
      now: ctx.now,
      // Modo «solo admin» (change 15): la importación se pausa entre archivos mientras dure.
      paused: () => ctx.accessMode.adminOnly,
      log: {
        info: (obj, msg) => app.log.info(obj, msg),
        warn: (obj, msg) => app.log.warn(obj, msg),
        error: (obj, msg) => app.log.error(obj, msg),
      },
    });
    app.decorate('importer', importer);
    // Pool de destinos (change 18): migración, réplicas, verificación y reparación en segundo plano.
    const storageJobs = new StorageJobs({
      db: auth.db,
      storage: auth.storage,
      bytesPerSec: auth.config.pool?.bytesPerSec ?? 25_000_000,
      paceBackground: (key, bytes, signal) => usage.paceBackground(key, bytes, signal),
      now: ctx.now,
      ...auth.storageJobs,
      log: {
        info: (obj, msg) => app.log.info(obj, msg),
        warn: (obj, msg) => app.log.warn(obj, msg),
        error: (obj, msg) => app.log.error(obj, msg),
      },
    });
    app.decorate('storageJobs', storageJobs);
    await registerAdminRoutes(
      app,
      ctx,
      auth.storage,
      uploadsSvc,
      lifecycle,
      usage,
      {
        hstsMaxAge: config.hstsMaxAge ?? 0,
        sourceUrl: config.sourceUrl ?? null,
        startedAt,
        auditRetentionDays: auth.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS,
        backups: auth.backups,
      },
      importer,
      storageJobs,
    );
    if (auth.resumeImports !== false) {
      app.addHook('onReady', async () => {
        importer.startMaintenance();
        void importer
          .resumeInterrupted()
          .catch((error: unknown) => app.log.warn(importLogError(error), 'import resume failed'));
      });
    }
    if (auth.resumeStorageJobs !== false) {
      app.addHook('onReady', async () => {
        storageJobs.startMaintenance();
        void storageJobs
          .resumeInterrupted()
          .catch((error: unknown) =>
            app.log.warn({ err: safeError(error) }, 'storage job resume failed'),
          );
      });
    }
    registerMetricsRoute(app, usage, protection.metricsToken);
    if (auth.backups) await registerBackupRoutes(app, ctx, auth.backups);
    // Barrido periódico de sesiones y enlaces caducados (al arrancar y luego cada hora).
    const sweepMs = auth.sweepIntervalMs ?? 3600_000;
    let sweeper: ReturnType<typeof setInterval> | null = null;
    const sweep = () =>
      ctx
        .sweep()
        .catch((error: unknown) => app.log.warn({ err: safeError(error) }, 'session sweep failed'));
    if (sweepMs > 0) {
      app.addHook('onReady', async () => {
        void sweep();
        sweeper = setInterval(() => void sweep(), sweepMs);
        sweeper.unref();
      });
    }
    // Mantenimiento: subidas caducadas, papelera y retención de versiones (change 07), cola de
    // borrado y temporales huérfanos (cada 10 min).
    const maintenanceMs = auth.storageMaintenanceMs ?? 600_000;
    const auditRetentionDays = auth.auditRetentionDays ?? DEFAULT_AUDIT_RETENTION_DAYS;
    let maintainer: ReturnType<typeof setInterval> | null = null;
    // Cada paso con su propio manejo de errores: uno que falla no impide los demás.
    const steps: [string, () => Promise<unknown>][] = [
      ['upload expiry', () => uploadsSvc.expire()],
      ['orphan versions', () => uploadsSvc.expireOrphanVersions()],
      ['trash and version retention', () => lifecycle.maintenance()],
      ['storage maintenance', () => auth.storage.maintenance()],
      [
        'audit retention',
        () => purgeAuditLog(auth.db, { retentionDays: auditRetentionDays, now: ctx.now }),
      ],
    ];
    let maintaining = false;
    const maintain = async () => {
      if (maintaining) return;
      maintaining = true;
      try {
        for (const [name, step] of steps) {
          try {
            await step();
          } catch (error) {
            app.log.warn({ err: safeError(error), step: name }, 'storage maintenance step failed');
          }
        }
      } finally {
        maintaining = false;
      }
    };
    if (maintenanceMs > 0) {
      app.addHook('onReady', async () => {
        void maintain();
        maintainer = setInterval(() => void maintain(), maintenanceMs);
        maintainer.unref();
      });
    }
    app.addHook('onClose', async () => {
      await importer.close();
      await storageJobs.close();
      if (maintainer) clearInterval(maintainer);
      if (sweeper) clearInterval(sweeper);
      usage.close();
      await metrics.stop();
      ctx.close();
    });
  }

  app.get('/api/health', async (): Promise<HealthResponse> => ({
    status: 'ok',
    version: APP_VERSION,
  }));

  app.get('/api/about', async (_request, reply): Promise<AboutResponse> => {
    reply.header('cache-control', 'no-cache');
    return {
      version: APP_VERSION,
      license: 'AGPL-3.0-or-later',
      sourceUrl: config.sourceUrl ?? null,
    };
  });

  app.get('/api/instance', async (_request, reply): Promise<InstanceInfo> => {
    const brand = await resolveBrand(config.brand, settings, app.log);
    reply.header('cache-control', 'no-cache');
    return buildInstanceInfo(brand);
  });

  if (webDist && !serveWeb) {
    app.log.warn('FD_WEB_DIST has no index.html; the web app will not be served');
  }
  if (serveWeb) {
    // @fastify/static confina las rutas a `root` (rechaza `..` y enlaces fuera de la raíz).
    await app.register(fastifyStatic, { root: webDist, wildcard: false, index: false });
    app.get('/*', (request, reply) => {
      const path = request.url.split('?')[0] ?? '/';
      if (path === '/api' || path.startsWith('/api/')) {
        return reply.code(404).send({ error: 'not_found' });
      }
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }

  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not_found' }));

  return app;
}

/** Errores de almacenamiento que el cliente puede entender; el resto es un 500 sin detalles. */
function storageHttpError(error: StorageError, method: string): HttpError | null {
  if (error instanceof QuotaExceededError) {
    // A un editor que sube a la carpeta de otro: solo el código, sin el uso ni la cuota del dueño.
    if (!error.disclose) return new HttpError(409, 'quota_exceeded');
    return new HttpError(409, 'quota_exceeded', {
      quotaBytes: error.quotaBytes,
      usedBytes: error.usedBytes,
      availableBytes: error.availableBytes,
    });
  }
  switch (error.code) {
    case 'insufficient_storage':
      return new HttpError(507, 'insufficient_storage');
    case 'unavailable':
      return new HttpError(503, 'storage_unavailable');
    case 'busy':
      // Cola de E/S de un disco llena (D-035): reintentable. Una lectura se repite sola (`phase:
      // 'pre'`, como la guarda); una escritura devuelve el código y el cliente decide.
      return new HttpError(
        503,
        'server_busy',
        method === 'GET' || method === 'HEAD' ? { retryAfter: 1, phase: 'pre' } : { retryAfter: 1 },
      );
    case 'not_found':
      return new HttpError(404, 'not_found');
    case 'invalid_root':
      return new HttpError(400, 'invalid_root');
    case 'integrity':
      return new HttpError(400, 'invalid_request');
    case 'too_large':
      return new HttpError(413, 'invalid_request');
    default:
      return null;
  }
}
