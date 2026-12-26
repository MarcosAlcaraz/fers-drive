/**
 * D-038: retención de `audit_log` (`FD_AUDIT_RETENTION_DAYS`). La purga corre en el mantenimiento,
 * por lotes acotados; no rompe el bloqueo por intentos ni el contador de fallos (no leen la
 * auditoría) y el panel muestra los días junto al editor del aviso.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { toBase64Url } from '@fers-drive/shared';
import { asc, eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { purgeAuditLog } from '../src/audit-retention.js';
import { hashAuthKey, randomToken } from '../src/auth/primitives.js';
import { encryptTotpSecret, newTotpSecret } from '../src/auth/totp.js';
import { BackupService } from '../src/backup/service.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { auditLog, sessions, users } from '../src/db/schema.js';
import { createSettingsStore } from '../src/settings.js';
import {
  Client,
  type TestAppOptions,
  TEST_TOTP_KEY,
  makeApp,
  makeStorage,
  truncateAll,
} from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const DAY = 86400_000;

describe.skipIf(!hasDb)('retención de audit_log (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance | undefined;
  let clock: number;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 4 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });
  beforeEach(async () => {
    clock = Math.floor(Date.now() / 30_000) * 30_000 + 1000;
    await truncateAll(handle);
  });
  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  async function start(opts: TestAppOptions = {}) {
    await app?.close();
    app = await makeApp(handle, { now: () => clock, ...opts });
    return app;
  }

  /** Filas de auditoría con `at` hace `daysAgo` días (una por elemento). */
  async function seed(daysAgo: number[], event = 'login_failed') {
    if (daysAgo.length === 0) return;
    await handle.db
      .insert(auditLog)
      .values(daysAgo.map((d) => ({ event, at: new Date(clock - d * DAY) })));
  }
  const ages = async () =>
    (await handle.db.select({ at: auditLog.at }).from(auditLog).orderBy(asc(auditLog.at))).map(
      (r) => Math.round((clock - r.at.getTime()) / DAY),
    );

  async function account(username: string, role: 'user' | 'admin' = 'user') {
    const id = randomUUID();
    const authKey = randomBytes(32);
    const totpSecret = role === 'admin' ? newTotpSecret() : null;
    await handle.db.insert(users).values({
      id,
      username,
      role,
      status: 'active',
      authHash: await hashAuthKey(authKey),
      kdfAlg: 'argon2id13',
      kdfSalt: randomBytes(16),
      kdfMemKib: 65536,
      kdfIters: 3,
      kdfPar: 1,
      totpEnabled: role === 'admin',
      totpSecretEnc: totpSecret ? encryptTotpSecret(TEST_TOTP_KEY, totpSecret) : null,
    });
    return { id, username, authKey };
  }

  async function sessionFor(userId: string) {
    const { token, hash } = randomToken();
    await handle.db.insert(sessions).values({
      userId,
      tokenHash: hash,
      stage: 'full',
      sessionSecret: randomBytes(32),
      expiresAt: new Date(clock + 3600_000),
      createdAt: new Date(clock),
      lastSeen: new Date(clock),
    });
    const client = new Client(app!);
    client.cookie = `fd_session=${token}`;
    return client;
  }

  it('borra solo lo que supera la retención y conserva el resto', async () => {
    await seed([200, 91, 90.5, 89, 30, 1, 0]);
    const removed = await purgeAuditLog(handle.db, { retentionDays: 90, now: () => clock });
    expect(removed).toBe(3);
    expect(await ages()).toEqual([89, 30, 1, 0]);
  });

  it('va por lotes acotados: lo que no cabe en una pasada queda para la siguiente', async () => {
    await seed(Array.from({ length: 25 }, (_, i) => 100 + i));
    await seed([10]);
    const opts = { retentionDays: 90, now: () => clock, batchSize: 4, maxBatches: 3 };
    expect(await purgeAuditLog(handle.db, opts)).toBe(12);
    // Primero las más antiguas.
    expect((await ages())[0]).toBe(112);
    expect(await purgeAuditLog(handle.db, opts)).toBe(12);
    expect(await purgeAuditLog(handle.db, opts)).toBe(1);
    expect(await purgeAuditLog(handle.db, opts)).toBe(0);
    expect(await ages()).toEqual([10]);
  });

  it('nunca baja de 7 días aunque se le pida menos', async () => {
    await seed([8, 6, 1]);
    expect(await purgeAuditLog(handle.db, { retentionDays: 1, now: () => clock })).toBe(1);
    expect(await ages()).toEqual([6, 1]);
  });

  it('no espera a filas bloqueadas por otra transacción (skip locked)', async () => {
    await seed([120, 110]);
    const [held] = await handle.db
      .select({ id: auditLog.id })
      .from(auditLog)
      .orderBy(asc(auditLog.at))
      .limit(1);
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));
    let locked!: () => void;
    const isLocked = new Promise<void>((r) => (locked = r));
    // Conexión propia (fuera del pool, que con FD_TEST_DB_POOL_MAX=1 solo tiene una).
    const other = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    const holder = other.begin(async (tx) => {
      await tx`select id from audit_log where id = ${held!.id} for update`;
      locked();
      await released;
    });
    await isLocked;
    const removed = await purgeAuditLog(handle.db, { retentionDays: 90, now: () => clock });
    release();
    await holder;
    await other.end();
    expect(removed).toBe(1);
    expect(await purgeAuditLog(handle.db, { retentionDays: 90, now: () => clock })).toBe(1);
  });

  it('corre en el mantenimiento periódico con FD_AUDIT_RETENTION_DAYS', async () => {
    await seed([31, 29]);
    await start({ auditRetentionDays: 30, storageMaintenanceMs: 3600_000 });
    await app!.ready();
    await expect
      .poll(async () => (await ages()).join(','), { timeout: 10_000, interval: 50 })
      .toBe('29');
  });

  it('purgar la auditoría no levanta un bloqueo ni borra el contador de fallos', async () => {
    await start();
    const ana = await account('ana');
    const attacker = new Client(app!, '198.51.100.7');
    const wrong = toBase64Url(randomBytes(32));
    for (let i = 0; i < 10; i++) {
      await attacker.post('/api/auth/login', { username: 'ana', authKey: wrong });
    }
    const login = () =>
      attacker.post('/api/auth/login', { username: 'ana', authKey: toBase64Url(ana.authKey) });
    expect((await login()).statusCode).toBe(429);
    expect((await handle.db.select().from(auditLog)).length).toBeGreaterThan(0);

    // Todo lo auditado queda «antiguo» para la purga (reloj de la purga un año después).
    await purgeAuditLog(handle.db, { retentionDays: 7, now: () => clock + 365 * DAY });
    expect(await handle.db.select().from(auditLog)).toEqual([]);

    // El bloqueo sigue (vive en el limitador) y el contador del usuario también.
    const res = await login();
    expect(res.statusCode).toBe(429);
    const [row] = await handle.db
      .select({ failed: users.failedLogins })
      .from(users)
      .where(eq(users.id, ana.id));
    expect(row!.failed).toBe(10);

    // Pasado el bloqueo se entra normalmente, ve sus intentos fallidos y el panel sigue funcionando.
    clock += 901_000;
    expect((await login()).json()).toEqual({ stage: 'full' });
    expect((await attacker.get('/api/me')).json().failedLogins).toBe(10);
    const root = await account('root', 'admin');
    const admin = await sessionFor(root.id);
    expect((await admin.get('/api/admin/metrics')).statusCode).toBe(200);
  });

  it('GET /api/admin/notice incluye los días de registros técnicos y de respaldos', async () => {
    await start({ auditRetentionDays: 45 });
    const root = await account('root', 'admin');
    let admin = await sessionFor(root.id);
    let res = await admin.get('/api/admin/notice');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      version: expect.any(Number),
      es: expect.any(String),
      retention: { auditLogDays: 45, backupDbDays: null, backupConfigured: false },
    });

    // Con módulo de respaldos: los días de la BD salen de su configuración.
    const { storage, root: storageRoot } = await makeStorage(handle);
    const backups = new BackupService({
      db: handle.db,
      sql: handle.sql,
      settings: createSettingsStore(handle.db),
      storage,
      serverSecret: 'server-secret-for-tests-0123456789abcdef',
      now: () => clock,
    });
    await backups.setConfig({ ...(await backups.getConfig()), dbRetentionDays: 21 });
    await start({ storage, backups });
    admin = await sessionFor(root.id);
    res = await admin.get('/api/admin/notice');
    expect(res.json().retention).toEqual({
      auditLogDays: 90,
      backupDbDays: 21,
      backupConfigured: false,
    });

    // Solo un admin la ve.
    const ana = await account('ana');
    expect((await (await sessionFor(ana.id)).get('/api/admin/notice')).statusCode).toBe(403);
    await app!.close();
    app = undefined;
    await rm(storageRoot, { recursive: true, force: true });
  });
});
