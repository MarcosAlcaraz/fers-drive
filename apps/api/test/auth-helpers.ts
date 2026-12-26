import { mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  DEFAULT_BRAND,
  DEFAULT_LIMITS_POLICY,
  type LimitsPolicy,
  UNLIMITED_USER_LIMITS,
  toBase64Url,
} from '@fers-drive/shared';
import {
  derivePasswordKeys,
  deriveRecoveryKeys,
  encryptNodeMeta,
  generateIdentity,
  generateKey,
  generateRecoveryKey,
  newKdfParams,
  randomId,
  signEncryptionKey,
  wrapMasterKey,
  wrapRootNodeKey,
  wrapSecretKey,
} from '@fers-drive/crypto';
import { sql } from 'drizzle-orm';
import type { FastifyInstance, LightMyRequestResponse } from 'fastify';
import { type AppDeps, buildApp } from '../src/app.js';
import { DEFAULT_NOTICE } from '../src/notice.js';
import type { BackupService } from '../src/backup/service.js';
import type { Limits } from '../src/auth/rate-limit.js';
import type { FetchLike } from '../src/auth/turnstile.js';
import type { Config } from '../src/config.js';
import type { DbHandle } from '../src/db/client.js';
import { createSettingsStore } from '../src/settings.js';
import { StorageService } from '../src/storage/service.js';
import type { TargetIo } from '../src/storage/target-io.js';
import type { TreeLimits } from '../src/tree.js';
import { type UploadLimits, activeUploadTemps } from '../src/uploads.js';

export const TEST_TOTP_KEY = Buffer.alloc(32, 7);

export function testConfig(overrides: Partial<Config> = {}): Config {
  return {
    databaseUrl: 'postgres://unused',
    host: '127.0.0.1',
    port: 3000,
    logLevel: 'silent',
    webDist: undefined,
    brand: { ...DEFAULT_BRAND },
    serverSecret: 'test-server-secret-0123456789abcdef-xyz',
    totpEncKey: TEST_TOTP_KEY,
    publicUrl: 'https://drive.example.test',
    cookieSecure: false,
    sessionIdleMs: 12 * 3600_000,
    sessionRememberMs: 30 * 86400_000,
    sessionMaxMs: 90 * 86400_000,
    hstsMaxAge: 0,
    trustProxy: false,
    clientIpHeader: undefined,
    turnstile: null,
    storageRoot: 'unused',
    storageMaxBytes: 150 * 1e9,
    storageMinFreeBytes: 0,
    treeMaxDepth: 256,
    maxNodesPerUser: 200_000,
    storageDenyPaths: [],
    uploadTtlMs: 72 * 3600_000,
    uploadMaxActive: 100,
    uploadMaxPendingBytes: 25_000_000_000,
    anonMaxPendingBytes: 10_000_000_000,
    maxFileBytes: null,
    uploadOrphanMs: 1_800_000,
    storagePolicy: {
      defaultQuotaBytes: 20_000_000_000,
      versionKeepCount: 10,
      versionKeepDays: 30,
      trashRetentionDays: 30,
    },
    ...overrides,
  };
}

export async function truncateAll(handle: DbHandle): Promise<void> {
  await handle.db.execute(
    sql`truncate table usage_metrics, storage_orphans, storage_jobs, blob_hashes, blob_replicas, backup_runs, backup_destinations, audit_log, sessions, invitations, blob_deletions, uploads, file_versions, stars, node_tombstones, nodes, storage_targets, users, instance_settings restart identity cascade`,
  );
}

export interface TestAppOptions {
  config?: Partial<Config>;
  limits?: Partial<Limits>;
  turnstileFetch?: FetchLike;
  /** Refresco del modo de acceso y de los desbloqueos de la CLI (ms). */
  accessModeRefreshMs?: number;
  now?: () => number;
  /** Servicio de almacenamiento ya inicializado; si no, uno nuevo en un directorio temporal. */
  storage?: StorageService;
  treeLimits?: Partial<TreeLimits>;
  uploadLimits?: Partial<UploadLimits>;
  backups?: BackupService;
  /** Política de límites inicial (change 14); por defecto, sin límites (`OPEN_LIMITS`). */
  limitsPolicy?: LimitsPolicy;
  /** Trabajos del pool (change 18); por defecto no se retoman al arrancar. */
  storageJobs?: NonNullable<AppDeps['auth']>['storageJobs'];
  resumeStorageJobs?: boolean;
  /** Guarda de cuerpos y tiempos (D-033). */
  guard?: AppDeps['guard'];
  /** Nodos máximos de un enlace público (D-033). */
  linkMaxNodes?: number;
  /** Retención de `audit_log` en días (D-038). */
  auditRetentionDays?: number;
  /** Intervalo del mantenimiento (por defecto 0: desactivado). */
  storageMaintenanceMs?: number;
}

/** Política sin topes: las pruebas que no tratan de límites no dependen del ritmo. */
export const OPEN_LIMITS: LimitsPolicy = {
  defaults: { ...UNLIMITED_USER_LIMITS },
  global: {
    ...DEFAULT_LIMITS_POLICY.global,
    uploadBytesPerSec: null,
    downloadBytesPerSec: null,
    maxConcurrentTransfers: 4096,
  },
  anon: {
    perLinkBytesPerSec: null,
    perOwnerBytesPerSec: null,
    totalBytesPerSec: null,
    maxConcurrentTransfers: 1024,
    perLinkConcurrentTransfers: 64,
  },
  users: {},
};

/** Servicio de almacenamiento de pruebas sobre un directorio temporal nuevo. */
export async function makeStorage(
  handle: DbHandle,
  opts: { root?: string; maxBytes?: number; minFreeBytes?: number; io?: TargetIo } = {},
): Promise<{ storage: StorageService; root: string }> {
  const root = opts.root ?? (await mkdtemp(join(tmpdir(), 'fd-storage-')));
  const storage = new StorageService({
    db: handle.db,
    settings: createSettingsStore(handle.db),
    defaults: {
      root,
      maxBytes: opts.maxBytes ?? 150 * 1e9,
      minFreeBytes: opts.minFreeBytes ?? 0,
    },
    activeTemps: () => activeUploadTemps(handle.db),
    ...(opts.io ? { io: opts.io } : {}),
  });
  await storage.init();
  return { storage, root };
}

export async function makeApp(
  handle: DbHandle,
  opts: TestAppOptions = {},
): Promise<FastifyInstance> {
  const config = testConfig(opts.config);
  let storage = opts.storage;
  let ownRoot: string | null = null;
  if (!storage) {
    const made = await makeStorage(handle);
    storage = made.storage;
    ownRoot = made.root;
  }
  const app = await buildApp({
    config,
    settings: createSettingsStore(handle.db),
    logger: false,
    guard: opts.guard,
    auth: {
      db: handle.db,
      config,
      limits: opts.limits,
      turnstileFetch: opts.turnstileFetch,
      now: opts.now,
      limiterPruneMs: 0,
      sweepIntervalMs: 0,
      accessModeRefreshMs: opts.accessModeRefreshMs,
      storage,
      storageMaintenanceMs: opts.storageMaintenanceMs ?? 0,
      auditRetentionDays: opts.auditRetentionDays,
      treeLimits: opts.treeLimits,
      uploadLimits: opts.uploadLimits,
      backups: opts.backups,
      limitsPolicy: opts.limitsPolicy ?? OPEN_LIMITS,
      metricsFlushMs: 0,
      linkMaxNodes: opts.linkMaxNodes,
      storageJobs: opts.storageJobs,
      resumeStorageJobs: opts.resumeStorageJobs ?? false,
    },
  });
  if (ownRoot) {
    const dir = ownRoot;
    app.addHook('onClose', async () => rm(dir, { recursive: true, force: true }));
  }
  return app;
}

/** Cliente con tarro de cookies y cabecera anti-CSRF. */
export class Client {
  cookie: string | undefined;
  /** Cookie de dispositivo conocido (change 15); se manda junto a la de sesión. */
  deviceCookie: string | undefined;
  constructor(
    private readonly app: FastifyInstance,
    readonly ip = '203.0.113.10',
  ) {}

  async req(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    body?: unknown,
    opts: { csrf?: boolean; headers?: Record<string, string> } = {},
  ): Promise<LightMyRequestResponse> {
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.csrf !== false && method !== 'GET') headers['x-fd-csrf'] = '1';
    const cookies = [this.cookie, this.deviceCookie].filter(Boolean);
    if (cookies.length > 0) headers.cookie = cookies.join('; ');
    const res = await this.app.inject({
      method,
      url,
      payload: body === undefined ? undefined : (body as object),
      headers,
      remoteAddress: this.ip,
    });
    const setCookie = res.headers['set-cookie'];
    for (const c of Array.isArray(setCookie) ? setCookie : setCookie ? [setCookie] : []) {
      const [pair] = c.split(';');
      const [name, value] = pair!.split('=');
      if (name === 'fd_session') this.cookie = value ? `fd_session=${value}` : undefined;
      if (name === 'fd_device') this.deviceCookie = value ? `fd_device=${value}` : undefined;
    }
    return res;
  }

  post(url: string, body?: unknown, opts?: { csrf?: boolean; headers?: Record<string, string> }) {
    return this.req('POST', url, body ?? {}, opts);
  }
  get(url: string) {
    return this.req('GET', url);
  }
}

export interface AccountSecrets {
  userId: string;
  password: string;
  authKey: Uint8Array;
  kekPw: Uint8Array;
  rk: Uint8Array;
  recAuth: Uint8Array;
  mk: Uint8Array;
  rootId: string;
}

const b = toBase64Url;

/** Genera en Node el material de cuenta igual que el navegador (§2.1 paso 3). */
export async function makeAccount(
  userId: string,
  password: string,
  noticeVersion = DEFAULT_NOTICE.version,
) {
  const kdf = newKdfParams();
  const { authKey, kekPw } = await derivePasswordKeys(password, kdf);
  const rk = generateRecoveryKey();
  const { recAuth, kekRec } = await deriveRecoveryKeys(rk);
  const mk = generateKey();
  const id = await generateIdentity();
  const rootId = randomId();
  const rootNk = generateKey();
  const body = {
    kdf: {
      alg: kdf.alg,
      memKiB: kdf.memKiB,
      iterations: kdf.iterations,
      parallelism: 1,
      salt: b(kdf.salt),
    },
    authKey: b(authKey),
    recAuth: b(recAuth),
    wrappedMkPw: b(await wrapMasterKey(kekPw, mk, { userId, kind: 'pw' })),
    wrappedMkRec: b(await wrapMasterKey(kekRec, mk, { userId, kind: 'rec' })),
    pkEnc: b(id.encPublicKey),
    pkSign: b(id.signPublicKey),
    pkSig: b(await signEncryptionKey(id.signSeed, userId, id.encPublicKey)),
    wrappedSkEnc: b(
      await wrapSecretKey(mk, id.encSecretKey, { userId, keyVersion: 1, type: 'enc' }),
    ),
    wrappedSkSign: b(await wrapSecretKey(mk, id.signSeed, { userId, keyVersion: 1, type: 'sign' })),
    root: {
      id: rootId,
      encMeta: b(await encryptNodeMeta(rootNk, rootId, { name: 'Mi unidad' })),
      wrappedKey: b(await wrapRootNodeKey(mk, rootNk, { userId, nodeId: rootId })),
    },
    noticeVersion,
  };
  const secrets: AccountSecrets = { userId, password, authKey, kekPw, rk, recAuth, mk, rootId };
  return { body, secrets };
}

/** Nuevo authKey/KEK/wrapped MK para cambiar contraseña (misma MK). */
export async function newPasswordMaterial(userId: string, password: string, mk: Uint8Array) {
  const kdf = newKdfParams();
  const { authKey, kekPw } = await derivePasswordKeys(password, kdf);
  return {
    authKey,
    body: {
      newAuthKey: b(authKey),
      kdf: {
        alg: kdf.alg,
        memKiB: kdf.memKiB,
        iterations: kdf.iterations,
        parallelism: 1,
        salt: b(kdf.salt),
      },
      wrappedMkPw: b(await wrapMasterKey(kekPw, mk, { userId, kind: 'pw' })),
    },
  };
}

export function tokenFromUrl(url: string): string {
  return url.split('#')[1]!;
}

/**
 * Petición por un socket real que el cliente corta justo cuando la ruta va a llamar a
 * `usage.begin` (como si se fuera durante la consulta a la BD): el `close` de la respuesta ya se
 * emitió al entrar en `begin`. Devuelve las estadísticas tras asentarse (change 14, revisión).
 */
export async function cutBeforeBegin(
  app: FastifyInstance,
  opts: { method: string; url: string; headers: Record<string, string>; body?: Buffer },
) {
  const usage = app.usage!;
  const original = usage.begin.bind(usage);
  let reached!: () => void;
  const entered = new Promise<void>((r) => (reached = r));
  usage.begin = async (reply, ...rest) => {
    reached();
    if (!reply.raw.destroyed) await new Promise((r) => reply.raw.once('close', r));
    return original(reply, ...rest);
  };
  try {
    if (!app.server.listening) await app.listen({ port: 0, host: '127.0.0.1' });
    const { port } = app.server.address() as net.AddressInfo;
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => undefined);
    const headers: Record<string, string> = { host: 'x', 'x-fd-csrf': '1', ...opts.headers };
    if (opts.body) headers['content-length'] = String(opts.body.length);
    socket.write(
      `${opts.method} ${opts.url} HTTP/1.1\r\n${Object.entries(headers)
        .map(([k, v]) => `${k}: ${v}`)
        .join('\r\n')}\r\n\r\n`,
    );
    // El cuerpo se envía entero salvo en los trozos (que `begin` precede a leer).
    if (opts.body) socket.write(opts.body);
    await Promise.race([entered, new Promise((r) => setTimeout(r, 5000))]);
    socket.destroy();
    await new Promise((r) => setTimeout(r, 200));
    return usage.stats();
  } finally {
    usage.begin = original;
  }
}
