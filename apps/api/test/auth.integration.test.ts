import { randomUUID } from 'node:crypto';
import { fromBase64Url, toBase64Url } from '@fers-drive/shared';
import { deriveRecoveryKeys, generateRecoveryKey, wrapMasterKey } from '@fers-drive/crypto';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createLink, createPendingAdmin } from '../src/accounts.js';
import { AuthContext } from '../src/auth/context.js';
import { generateTotp } from '../src/auth/totp.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { auditLog, invitations, nodes, sessions, users } from '../src/db/schema.js';
import {
  type AccountSecrets,
  Client,
  type TestAppOptions,
  makeAccount,
  makeApp,
  newPasswordMaterial,
  testConfig,
  tokenFromUrl,
  truncateAll,
} from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';
import { createSettingsStore } from '../src/settings.js';
import { DEFAULT_NOTICE } from '../src/notice.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;

describe.skipIf(!hasDb)('cuentas y sesiones (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let clock: number;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 4 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });

  async function start(opts: TestAppOptions = {}) {
    await app?.close();
    app = await makeApp(handle, { now: () => clock, ...opts });
  }

  beforeEach(async () => {
    // Paso TOTP fijo al principio de una ventana de 30 s: las pruebas controlan el tiempo.
    clock = Math.floor(Date.now() / 30_000) * 30_000 + 1000;
    await truncateAll(handle);
    await start();
  });
  afterEach(async () => {
    await app?.close();
  });

  /** Avanza el reloj al siguiente paso TOTP (los códigos no se pueden reutilizar). */
  const nextStep = () => {
    clock += 30_000;
  };

  async function setupAdmin(username = 'admin', password = 'admin correct horse battery') {
    const { userId, token } = await createPendingAdmin(handle.db, username);
    const client = new Client(app, '198.51.100.1');
    const info = await client.post('/api/auth/link', { token });
    expect(info.statusCode).toBe(200);
    expect(info.json()).toMatchObject({ kind: 'setup', username, userId, totpRequired: true });
    const totp = (await client.post('/api/auth/setup/totp', { token })).json() as {
      secret: string;
      uri: string;
    };
    const { body, secrets } = await makeAccount(userId, password);
    const res = await client.post('/api/auth/setup', {
      ...body,
      token,
      totpCode: generateTotp(totp.secret, clock),
    });
    expect(res.statusCode, res.body).toBe(200);
    nextStep();
    return { client, secrets, totpSecret: totp.secret, username };
  }

  async function invite(admin: Client): Promise<string> {
    const res = await admin.post('/api/admin/invitations');
    expect(res.statusCode, res.body).toBe(201);
    return tokenFromUrl(res.json().url);
  }

  async function registerUser(
    admin: Client,
    username: string,
    password = `${username} pass phrase long`,
  ) {
    const token = await invite(admin);
    const userId = randomUUID();
    const { body, secrets } = await makeAccount(userId, password);
    const client = new Client(app, '192.0.2.50');
    const res = await client.post('/api/auth/register', { ...body, token, userId, username });
    expect(res.statusCode, res.body).toBe(200);
    return { client, secrets, username };
  }

  async function login(
    username: string,
    secrets: Pick<AccountSecrets, 'authKey'>,
    ip = '192.0.2.77',
    remember = false,
  ) {
    const client = new Client(app, ip);
    const res = await client.post('/api/auth/login', {
      username,
      authKey: b(secrets.authKey),
      remember,
    });
    return { client, res };
  }

  describe('alta del admin', () => {
    it('exige TOTP, consume el enlace y crea la raíz', async () => {
      const { userId, token } = await createPendingAdmin(handle.db, 'root');
      const client = new Client(app);
      const { body } = await makeAccount(userId, 'admin password long enough');
      const noTotp = await client.post('/api/auth/setup', { ...body, token });
      expect(noTotp.json()).toEqual({ error: 'totp_required' });
      const { secret } = (await client.post('/api/auth/setup/totp', { token })).json();
      const bad = await client.post('/api/auth/setup', { ...body, token, totpCode: '000000' });
      expect(bad.json().error).toMatch(/invalid_totp|totp_required/);
      const ok = await client.post('/api/auth/setup', {
        ...body,
        token,
        totpCode: generateTotp(secret, clock),
      });
      expect(ok.statusCode).toBe(200);
      const me = (await client.get('/api/me')).json();
      expect(me).toEqual({
        id: userId,
        username: 'root',
        role: 'admin',
        totpEnabled: true,
        failedLogins: 0,
        lastFailedLoginAt: null,
      });
      const again = await new Client(app).post('/api/auth/link', { token });
      expect(again.statusCode).toBe(404);
      const [root] = await handle.db.select().from(nodes).where(eq(nodes.ownerId, userId));
      expect(root).toMatchObject({
        id: body.root.id,
        wrapKind: 'master',
        parentId: null,
        type: 'folder',
      });
    });

    it('rechaza una firma de identidad que no cuadra', async () => {
      const { userId, token } = await createPendingAdmin(handle.db, 'root');
      const { body } = await makeAccount(randomUUID(), 'admin password long enough');
      const res = await new Client(app).post('/api/auth/setup', {
        ...body,
        token,
        totpCode: '123456',
      });
      expect(res.statusCode).toBe(400);
      const [user] = await handle.db.select().from(users).where(eq(users.id, userId));
      expect(user!.status).toBe('pending_setup');
    });
  });

  describe('prelogin', () => {
    it('no revela si la cuenta existe', async () => {
      const { secrets } = await setupAdmin();
      const c = new Client(app);
      const real = (await c.post('/api/auth/prelogin', { username: 'admin' })).json();
      const fake1 = (await c.post('/api/auth/prelogin', { username: 'nadie' })).json();
      const fake2 = (await c.post('/api/auth/prelogin', { username: 'NADIE' })).json();
      expect(Object.keys(fake1.kdf).sort()).toEqual(Object.keys(real.kdf).sort());
      expect(fake1).toEqual(fake2);
      expect(fromBase64Url(fake1.kdf.salt)).toHaveLength(16);
      expect(real.kdf).toMatchObject({
        alg: 'argon2id13',
        memKiB: 65536,
        iterations: 3,
        parallelism: 1,
      });
      expect(secrets.userId).toBeTruthy();
    });
  });

  describe('login y TOTP', () => {
    it('etapa pending_totp sin acceso a claves y sin reutilizar códigos', async () => {
      const { secrets, totpSecret } = await setupAdmin();
      const { client, res } = await login('admin', secrets);
      expect(res.json()).toEqual({ stage: 'pending_totp' });
      expect((await client.get('/api/me')).statusCode).toBe(401);
      expect((await client.get('/api/me/keys')).statusCode).toBe(401);
      expect((await client.post('/api/session/unlock')).statusCode).toBe(401);
      expect((await client.post('/api/auth/totp', { code: '000000' })).json()).toEqual({
        error: 'invalid_totp',
      });
      const code = generateTotp(totpSecret, clock);
      expect((await client.post('/api/auth/totp', { code })).statusCode).toBe(200);
      const keys = (await client.get('/api/me/keys')).json();
      expect(keys.userId).toBe(secrets.userId);
      expect(keys).not.toHaveProperty('authHash');
      // El mismo código no sirve para otro login.
      const second = await login('admin', secrets);
      const replay = await second.client.post('/api/auth/totp', { code });
      expect(replay.json()).toEqual({ error: 'invalid_totp' });
    });

    it('respuestas uniformes ante usuario inexistente o contraseña incorrecta', async () => {
      const admin = await setupAdmin();
      const { secrets } = await registerUser(admin.client, 'ana');
      const wrong = await login('ana', { authKey: new Uint8Array(32).fill(1) });
      const missing = await login('nadie', { authKey: new Uint8Array(32).fill(1) });
      expect(wrong.res.statusCode).toBe(401);
      expect(missing.res.statusCode).toBe(401);
      expect(wrong.res.body).toBe(missing.res.body);
      const ok = await login('ana', secrets);
      expect(ok.res.json()).toEqual({ stage: 'full' });
    });

    it('limita los intentos por usuario (también inexistente) y por IP', async () => {
      await start({
        limits: { loginUser: { max: 3, windowMs: 60_000 }, loginIp: { max: 5, windowMs: 60_000 } },
      });
      const bad = { authKey: new Uint8Array(32).fill(9) };
      for (let i = 0; i < 3; i++)
        expect((await login('nadie', bad, `10.0.0.${i}`)).res.statusCode).toBe(401);
      const limited = await login('nadie', bad, '10.0.0.9');
      expect(limited.res.statusCode).toBe(429);
      expect(limited.res.headers['retry-after']).toBeDefined();
      for (let i = 0; i < 5; i++) await login(`otro${i}`, bad, '10.9.9.9');
      expect((await login('otro9', bad, '10.9.9.9')).res.statusCode).toBe(429);
    });

    it('límite usuario+IP; los fallos de Turnstile no cuentan contra el usuario', async () => {
      let answer = false;
      await start({
        limits: { loginUserIp: { max: 2, windowMs: 60_000 } },
        config: { turnstile: { siteKey: 'site', secret: 'secret' } },
        turnstileFetch: async () =>
          new Response(
            JSON.stringify({ success: answer, action: 'login', hostname: 'drive.example.test' }),
          ),
      });
      const bad = { username: 'victima', authKey: b(new Uint8Array(32).fill(3)), turnstile: 't' };
      const c = new Client(app, '10.1.1.1');
      for (let i = 0; i < 5; i++)
        expect((await c.post('/api/auth/login', bad)).json()).toEqual({
          error: 'turnstile_failed',
        });
      answer = true;
      expect((await c.post('/api/auth/login', bad)).statusCode).toBe(401);
      expect((await c.post('/api/auth/login', bad)).statusCode).toBe(401);
      expect((await c.post('/api/auth/login', bad)).statusCode).toBe(429);
      // Otra IP no queda bloqueada por el contador usuario+IP.
      expect((await new Client(app, '10.1.1.2').post('/api/auth/login', bad)).statusCode).toBe(401);
    });

    it('la cabecera de IP del cliente solo cuenta si viene de un proxy de confianza', async () => {
      await start({
        limits: { loginIp: { max: 1, windowMs: 60_000 } },
        config: { clientIpHeader: 'cf-connecting-ip', trustProxy: ['10.0.0.1'] },
      });
      const bad = { username: 'x1y', authKey: b(new Uint8Array(32)) };
      const direct = new Client(app, '192.0.2.200');
      const h = (ip: string) => ({ headers: { 'cf-connecting-ip': ip } });
      expect((await direct.post('/api/auth/login', bad, h('1.1.1.1'))).statusCode).toBe(401);
      // Falsificar la cabecera sin pasar por el proxy no da un cupo nuevo.
      expect((await direct.post('/api/auth/login', bad, h('2.2.2.2'))).statusCode).toBe(429);
      const proxy = new Client(app, '10.0.0.1');
      expect((await proxy.post('/api/auth/login', bad, h('3.3.3.3'))).statusCode).toBe(401);
      expect((await proxy.post('/api/auth/login', bad, h('4.4.4.4'))).statusCode).toBe(401);
      expect((await proxy.post('/api/auth/login', bad, h('3.3.3.3'))).statusCode).toBe(429);
      // IPv6 del mismo /64 comparte cupo.
      expect((await proxy.post('/api/auth/login', bad, h('2001:db8::1'))).statusCode).toBe(401);
      expect((await proxy.post('/api/auth/login', bad, h('2001:db8::2'))).statusCode).toBe(429);
    });

    it('usuario deshabilitado: sin sesiones y sin login', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const list = (await admin.client.get('/api/admin/users')).json() as {
        id: string;
        username: string;
      }[];
      const anaRow = list.find((u) => u.username === 'ana')!;
      expect((await admin.client.post(`/api/admin/users/${anaRow.id}/disable`)).statusCode).toBe(
        200,
      );
      expect((await ana.client.get('/api/me')).statusCode).toBe(401);
      expect((await login('ana', ana.secrets)).res.json()).toEqual({ error: 'account_disabled' });
      await admin.client.post(`/api/admin/users/${anaRow.id}/enable`);
      expect((await login('ana', ana.secrets)).res.statusCode).toBe(200);
    });
  });

  describe('sesiones', () => {
    it('CSRF: sin cabecera o desde otro sitio se rechaza', async () => {
      const c = new Client(app);
      expect(
        (await c.post('/api/auth/prelogin', { username: 'x' }, { csrf: false })).json(),
      ).toEqual({ error: 'csrf' });
      const cross = await c.post(
        '/api/auth/prelogin',
        { username: 'x' },
        { headers: { 'sec-fetch-site': 'cross-site' } },
      );
      expect(cross.statusCode).toBe(403);
    });

    it('caduca por inactividad (12 h) y dura 30 días con «recordar»', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const short = await login('ana', ana.secrets, '192.0.2.1', false);
      const long = await login('ana', ana.secrets, '192.0.2.2', true);
      // Cookie de sesión (además va la de dispositivo conocido, change 15).
      const sessionCookie = (res: { headers: Record<string, unknown> }) =>
        [res.headers['set-cookie']]
          .flat()
          .map(String)
          .find((c) => c.startsWith('fd_session=')) ?? '';
      expect(sessionCookie(long.res)).toContain('Max-Age=');
      expect(sessionCookie(short.res)).not.toContain('Max-Age=');
      expect(sessionCookie(short.res)).toContain('SameSite=Strict');
      expect(sessionCookie(short.res)).toContain('HttpOnly');
      const device = [short.res.headers['set-cookie']]
        .flat()
        .map(String)
        .find((c) => c.startsWith('fd_device='));
      expect(device).toContain('HttpOnly');
      expect(device).toContain('SameSite=Strict');
      clock += 11 * 3600_000;
      expect((await short.client.get('/api/me')).statusCode).toBe(200); // renueva
      clock += 11 * 3600_000;
      expect((await short.client.get('/api/me')).statusCode).toBe(200);
      clock += 13 * 3600_000;
      expect((await short.client.get('/api/me')).statusCode).toBe(401);
      expect((await long.client.get('/api/me')).statusCode).toBe(200);
      clock += 31 * 86400_000;
      expect((await long.client.get('/api/me')).statusCode).toBe(401);
    });

    it('caducidad absoluta desde la creación aunque haya actividad', async () => {
      await start({ config: { sessionMaxMs: 40 * 3600_000 } });
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const long = await login('ana', ana.secrets, '192.0.2.3', true);
      for (let i = 0; i < 3; i++) {
        clock += 11 * 3600_000;
        expect((await long.client.get('/api/me')).statusCode).toBe(200);
      }
      clock += 8 * 3600_000; // 41 h desde el login
      expect((await long.client.get('/api/me')).statusCode).toBe(401);
    });

    it('el barrido borra sesiones caducadas y enlaces viejos', async () => {
      const admin = await setupAdmin();
      await registerUser(admin.client, 'ana');
      await invite(admin.client);
      const ctx = new AuthContext({
        db: handle.db,
        config: testConfig(),
        settings: createSettingsStore(handle.db),
        now: () => clock,
        limiterPruneMs: 0,
      });
      expect(await ctx.sweep()).toEqual({ sessions: 0, invitations: 0 });
      clock += 8 * 86400_000; // sesiones (12 h) caducadas; enlaces aún en retención
      expect((await ctx.sweep()).sessions).toBeGreaterThanOrEqual(2);
      expect((await ctx.sweep()).invitations).toBe(0);
      clock += 31 * 86400_000;
      expect((await ctx.sweep()).invitations).toBe(3); // setup, invitación usada y pendiente
      ctx.close();
    });

    it('sessionSecret estable por sesión y distinto entre sesiones; logout-all revoca todo', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const other = await login('ana', ana.secrets);
      const s1 = (await ana.client.post('/api/session/unlock')).json();
      const s1b = (await ana.client.post('/api/session/unlock')).json();
      const s2 = (await other.client.post('/api/session/unlock')).json();
      expect(fromBase64Url(s1.sessionSecret)).toHaveLength(32);
      expect(s1.sessionSecret).toBe(s1b.sessionSecret);
      expect(s1.sessionSecret).not.toBe(s2.sessionSecret);
      expect((await other.client.post('/api/auth/logout-all')).statusCode).toBe(204);
      expect((await ana.client.get('/api/me')).statusCode).toBe(401);
      expect((await other.client.get('/api/me')).statusCode).toBe(401);
    });

    it('logout borra la sesión del servidor', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const cookie = ana.client.cookie;
      expect((await ana.client.post('/api/auth/logout')).statusCode).toBe(204);
      const reuse = new Client(app);
      reuse.cookie = cookie;
      expect((await reuse.get('/api/me')).statusCode).toBe(401);
    });
  });

  describe('invitaciones y registro', () => {
    it('un solo uso, caducidad de 7 días y revocación', async () => {
      const admin = await setupAdmin();
      const token = await invite(admin.client);
      const userId = randomUUID();
      const { body } = await makeAccount(userId, 'ana long password');
      const first = await new Client(app).post('/api/auth/register', {
        ...body,
        token,
        userId,
        username: 'ana',
      });
      expect(first.statusCode).toBe(200);
      const userId2 = randomUUID();
      const { body: body2 } = await makeAccount(userId2, 'bea long password');
      const reuse = await new Client(app).post('/api/auth/register', {
        ...body2,
        token,
        userId: userId2,
        username: 'bea',
      });
      expect(reuse.json()).toEqual({ error: 'invalid_link' });

      const expiring = await invite(admin.client);
      clock += 7 * 86400_000 + 1000;
      const expired = await new Client(app).post('/api/auth/register', {
        ...body2,
        token: expiring,
        userId: userId2,
        username: 'bea',
      });
      expect(expired.json()).toEqual({ error: 'invalid_link' });
      clock -= 7 * 86400_000 + 1000;

      const revocable = await admin.client.post('/api/admin/invitations');
      expect(
        (await admin.client.req('DELETE', `/api/admin/invitations/${revocable.json().id}`))
          .statusCode,
      ).toBe(204);
      const revoked = await new Client(app).post('/api/auth/register', {
        ...body2,
        token: tokenFromUrl(revocable.json().url),
        userId: userId2,
        username: 'bea',
      });
      expect(revoked.json()).toEqual({ error: 'invalid_link' });

      const list = (await admin.client.get('/api/admin/invitations')).json() as {
        status: string;
      }[];
      expect(list.map((i) => i.status).sort()).toEqual(['active', 'revoked', 'used']);
      expect(JSON.stringify(list)).not.toContain('token');
    });

    it('un id de raíz repetido da 409 y no consume la invitación', async () => {
      const admin = await setupAdmin();
      const first = await registerUser(admin.client, 'ana');
      const token = await invite(admin.client);
      const userId = randomUUID();
      const { body } = await makeAccount(userId, 'otra frase larga de prueba');
      const res = await new Client(app).post('/api/auth/register', {
        ...body,
        root: { ...body.root, id: first.secrets.rootId },
        token,
        userId,
        username: 'beto',
      });
      expect(res.statusCode, res.body).toBe(409);
      expect((await new Client(app).post('/api/auth/link', { token })).statusCode).toBe(200);
    });

    it('nombre ocupado y aviso desactualizado', async () => {
      const admin = await setupAdmin();
      const token = await invite(admin.client);
      const userId = randomUUID();
      const { body } = await makeAccount(userId, 'admin dup password');
      const dup = await new Client(app).post('/api/auth/register', {
        ...body,
        token,
        userId,
        username: 'admin',
      });
      expect(dup.json()).toEqual({ error: 'username_taken' });
      // La invitación no se consumió (transacción revertida).
      const [row] = await handle.db
        .select()
        .from(invitations)
        .where(eq(invitations.kind, 'invite'));
      expect(row!.usedAt).toBeNull();
      await admin.client.req('PUT', '/api/admin/notice', { es: 'Aviso nuevo', en: 'New notice' });
      const stale = await new Client(app).post('/api/auth/register', {
        ...body,
        token,
        userId,
        username: 'ana',
      });
      expect(stale.json()).toEqual({ error: 'conflict' });
      const notice = (await new Client(app).get('/api/notice')).json();
      expect(notice).toEqual({
        es: 'Aviso nuevo',
        en: 'New notice',
        version: DEFAULT_NOTICE.version + 1,
      });
    });
  });

  describe('cambio de contraseña y recuperación', () => {
    it('cambia la contraseña, revoca las demás sesiones y conserva la actual', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const other = await login('ana', ana.secrets);
      const next = await newPasswordMaterial(
        ana.secrets.userId,
        'ana new long password',
        ana.secrets.mk,
      );
      const bad = await ana.client.post('/api/auth/password', {
        ...next.body,
        oldAuthKey: b(new Uint8Array(32)),
      });
      expect(bad.json()).toEqual({ error: 'invalid_credentials' });
      const ok = await ana.client.post('/api/auth/password', {
        ...next.body,
        oldAuthKey: b(ana.secrets.authKey),
      });
      expect(ok.statusCode).toBe(200);
      expect((await ana.client.get('/api/me')).statusCode).toBe(200);
      expect((await other.client.get('/api/me')).statusCode).toBe(401);
      expect((await login('ana', ana.secrets)).res.statusCode).toBe(401);
      expect((await login('ana', { authKey: next.authKey })).res.statusCode).toBe(200);
    });

    it('recupera con la clave (con TOTP), rota la RK y revoca sesiones', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      // Activa TOTP de ana.
      const { secret } = (
        await ana.client.post('/api/me/totp/begin', { authKey: b(ana.secrets.authKey) })
      ).json();
      expect(
        (await ana.client.post('/api/me/totp/enable', { code: generateTotp(secret, clock) }))
          .statusCode,
      ).toBe(200);
      nextStep();

      const c = new Client(app, '192.0.2.99');
      const wrongRk = await deriveRecoveryKeys(generateRecoveryKey());
      const bad = await c.post('/api/auth/recover/start', {
        username: 'ana',
        recAuth: b(wrongRk.recAuth),
      });
      const missing = await c.post('/api/auth/recover/start', {
        username: 'nadie',
        recAuth: b(wrongRk.recAuth),
      });
      expect(bad.json()).toEqual({ error: 'invalid_recovery' });
      expect(missing.body).toBe(bad.body);
      const needTotp = await c.post('/api/auth/recover/start', {
        username: 'ana',
        recAuth: b(ana.secrets.recAuth),
      });
      expect(needTotp.json()).toEqual({ error: 'totp_required' });
      const start = await c.post('/api/auth/recover/start', {
        username: 'ana',
        recAuth: b(ana.secrets.recAuth),
        totpCode: generateTotp(secret, clock),
      });
      expect(start.statusCode, start.body).toBe(200);
      const { token, wrappedMkRec, userId } = start.json();
      expect(userId).toBe(ana.secrets.userId);
      expect(fromBase64Url(wrappedMkRec)).toHaveLength(74);

      const next = await newPasswordMaterial(userId, 'ana recovered password', ana.secrets.mk);
      const rk2 = await deriveRecoveryKeys(generateRecoveryKey());
      const finishBody = {
        ...next.body,
        token,
        newRecovery: {
          recAuth: b(rk2.recAuth),
          wrappedMkRec: b(await wrapMasterKey(rk2.kekRec, ana.secrets.mk, { userId, kind: 'rec' })),
        },
      };
      const finish = await c.post('/api/auth/recover/finish', finishBody);
      expect(finish.statusCode, finish.body).toBe(200);
      expect((await c.get('/api/me')).statusCode).toBe(200);
      expect((await ana.client.get('/api/me')).statusCode).toBe(401);
      expect((await c.post('/api/auth/recover/finish', finishBody)).json()).toEqual({
        error: 'invalid_link',
      });
      nextStep();
      const old = await c.post('/api/auth/recover/start', {
        username: 'ana',
        recAuth: b(ana.secrets.recAuth),
        totpCode: generateTotp(secret, clock),
      });
      expect(old.json()).toEqual({ error: 'invalid_recovery' });
      expect((await login('ana', { authKey: next.authKey })).res.json()).toEqual({
        stage: 'pending_totp',
      });
    });

    it('recover/start audita siempre, también usuarios inexistentes', async () => {
      const rk = await deriveRecoveryKeys(generateRecoveryKey());
      await new Client(app).post('/api/auth/recover/start', {
        username: 'nadie',
        recAuth: b(rk.recAuth),
      });
      const rows = await handle.db.execute(
        sql`select event, target_user_id from audit_log where event = 'recovery_failed'`,
      );
      expect(rows).toEqual([{ event: 'recovery_failed', target_user_id: null }]);
    });

    it('limita los intentos de recuperación', async () => {
      await start({ limits: { recoverUser: { max: 2, windowMs: 60_000 } } });
      const c = new Client(app);
      const rk = await deriveRecoveryKeys(generateRecoveryKey());
      for (let i = 0; i < 2; i++)
        await c.post('/api/auth/recover/start', { username: 'x1y', recAuth: b(rk.recAuth) });
      expect(
        (await c.post('/api/auth/recover/start', { username: 'x1y', recAuth: b(rk.recAuth) }))
          .statusCode,
      ).toBe(429);
    });
  });

  describe('administración y aislamiento', () => {
    it('un usuario no accede a /api/admin/* ni sin sesión', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      for (const [method, url] of [
        ['GET', '/api/admin/users'],
        ['GET', '/api/admin/invitations'],
        ['POST', '/api/admin/invitations'],
        ['PUT', '/api/admin/notice'],
        ['POST', `/api/admin/users/${admin.secrets.userId}/disable`],
        ['POST', `/api/admin/users/${admin.secrets.userId}/reset`],
      ] as const) {
        expect(
          (await ana.client.req(method, url, method === 'GET' ? undefined : {})).statusCode,
        ).toBe(403);
        expect(
          (await new Client(app).req(method, url, method === 'GET' ? undefined : {})).statusCode,
        ).toBe(401);
      }
      // Ruta codificada: el hook del ámbito admin se aplica igual.
      expect((await ana.client.get('/api/%61dmin/users')).statusCode).not.toBe(200);
      // Las claves que recibe son solo las suyas.
      const keys = (await ana.client.get('/api/me/keys')).json();
      expect(keys.userId).toBe(ana.secrets.userId);
    });

    it('la lista de usuarios no expone datos privados', async () => {
      const admin = await setupAdmin();
      await registerUser(admin.client, 'ana');
      const list = (await admin.client.get('/api/admin/users')).json() as Record<string, unknown>[];
      expect(list).toHaveLength(2);
      for (const u of list) {
        expect(Object.keys(u).sort()).toEqual([
          'createdAt',
          'id',
          'role',
          'status',
          'totpEnabled',
          'username',
        ]);
      }
    });

    it('reinicio con doble confirmación: borra todo y deja un enlace de configuración', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const url = `/api/admin/users/${ana.secrets.userId}/reset`;
      const base = {
        authKey: b(admin.secrets.authKey),
        totpCode: generateTotp(admin.totpSecret, clock),
      };
      expect((await admin.client.post(url, { ...base, confirmUsername: 'otra' })).json()).toEqual({
        error: 'confirmation_mismatch',
      });
      expect(
        (
          await admin.client.post(url, {
            ...base,
            authKey: b(new Uint8Array(32)),
            confirmUsername: 'ana',
          })
        ).json(),
      ).toEqual({ error: 'invalid_credentials' });
      expect(
        (
          await admin.client.post(`/api/admin/users/${admin.secrets.userId}/reset`, {
            ...base,
            confirmUsername: 'admin',
          })
        ).statusCode,
      ).toBe(403);
      const res = await admin.client.post(url, { ...base, confirmUsername: 'ANA' });
      expect(res.statusCode, res.body).toBe(200);
      const [row] = await handle.db.select().from(users).where(eq(users.id, ana.secrets.userId));
      expect(row).toMatchObject({
        status: 'pending_setup',
        authHash: null,
        wrappedMkPw: null,
        pkEnc: null,
      });
      expect(
        await handle.db.select().from(nodes).where(eq(nodes.ownerId, ana.secrets.userId)),
      ).toEqual([]);
      expect(
        await handle.db.select().from(sessions).where(eq(sessions.userId, ana.secrets.userId)),
      ).toEqual([]);
      expect((await ana.client.get('/api/me')).statusCode).toBe(401);
      expect((await login('ana', ana.secrets)).res.statusCode).toBe(401);
      // Configuración de nuevo, sin TOTP (opcional para usuarios).
      const token = tokenFromUrl(res.json().url);
      const info = (await new Client(app).post('/api/auth/link', { token })).json();
      expect(info).toMatchObject({ kind: 'setup', username: 'ana', totpRequired: false });
      const { body } = await makeAccount(ana.secrets.userId, 'ana fresh start password');
      const c = new Client(app);
      expect((await c.post('/api/auth/setup', { ...body, token })).statusCode).toBe(200);
      expect((await c.get('/api/me')).json().username).toBe('ana');
      const events = (await handle.db.select().from(auditLog)).map((e) => e.event);
      expect(events).toContain('account_reset');
    });

    it('quitar TOTP de un usuario; el admin sin TOTP no entra al panel', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const { secret } = (
        await ana.client.post('/api/me/totp/begin', { authKey: b(ana.secrets.authKey) })
      ).json();
      await ana.client.post('/api/me/totp/enable', { code: generateTotp(secret, clock) });
      expect(
        (await admin.client.post(`/api/admin/users/${ana.secrets.userId}/remove-totp`)).statusCode,
      ).toBe(200);
      expect((await ana.client.get('/api/me')).json().totpEnabled).toBe(false);
      expect(
        (await admin.client.post(`/api/admin/users/${admin.secrets.userId}/remove-totp`))
          .statusCode,
      ).toBe(403);
      // Como `reset-admin-totp` de la CLI.
      await handle.db
        .update(users)
        .set({ totpEnabled: false, totpSecretEnc: null })
        .where(eq(users.id, admin.secrets.userId));
      expect((await admin.client.get('/api/admin/users')).json()).toEqual({
        error: 'totp_required',
      });
    });

    it('activar TOTP pide la contraseña; rekdf no existe', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      expect((await ana.client.post('/api/me/totp/begin')).statusCode).toBe(400);
      const wrong = await ana.client.post('/api/me/totp/begin', {
        authKey: b(new Uint8Array(32).fill(5)),
      });
      expect(wrong.json()).toEqual({ error: 'invalid_credentials' });
      const [row] = await handle.db.execute(
        sql`select totp_pending_enc from users where username = 'ana'`,
      );
      expect((row as { totp_pending_enc: unknown }).totp_pending_enc).toBeNull();
      expect((await ana.client.post('/api/auth/rekdf', {})).statusCode).toBe(404);
    });

    it('TOTP opcional: desactivar pide contraseña y código', async () => {
      const admin = await setupAdmin();
      const ana = await registerUser(admin.client, 'ana');
      const { secret, uri } = (
        await ana.client.post('/api/me/totp/begin', { authKey: b(ana.secrets.authKey) })
      ).json();
      expect(uri).toMatch(/^otpauth:\/\/totp\//);
      expect((await ana.client.post('/api/me/totp/enable', { code: '111111' })).statusCode).toBe(
        400,
      );
      await ana.client.post('/api/me/totp/enable', { code: generateTotp(secret, clock) });
      nextStep();
      const noPw = await ana.client.post('/api/me/totp/disable', {
        authKey: b(new Uint8Array(32)),
        code: generateTotp(secret, clock),
      });
      expect(noPw.statusCode).toBe(401);
      const ok = await ana.client.post('/api/me/totp/disable', {
        authKey: b(ana.secrets.authKey),
        code: generateTotp(secret, clock),
      });
      expect(ok.statusCode).toBe(200);
      expect(
        (
          await admin.client.post('/api/me/totp/disable', {
            authKey: b(admin.secrets.authKey),
            code: '123456',
          })
        ).statusCode,
      ).toBe(403);
    });
  });

  describe('Turnstile y cabeceras', () => {
    it('exige Turnstile si está configurado y falla cerrado', async () => {
      let answer: 'ok' | 'no' | 'throw' = 'no';
      await start({
        config: { turnstile: { siteKey: 'site', secret: 'secret' } },
        turnstileFetch: async () => {
          if (answer === 'throw') throw new Error('timeout');
          return new Response(
            JSON.stringify({
              success: answer === 'ok',
              action: 'login',
              hostname: 'drive.example.test',
            }),
          );
        },
      });
      const c = new Client(app);
      expect((await c.get('/api/auth/config')).json()).toEqual({
        turnstileSiteKey: 'site',
        turnstileOrigin: null,
        maintenance: { active: false, message: null },
      });
      const body = { username: 'nadie', authKey: b(new Uint8Array(32)) };
      expect((await c.post('/api/auth/login', body)).json()).toEqual({ error: 'turnstile_failed' });
      answer = 'throw';
      expect((await c.post('/api/auth/login', { ...body, turnstile: 'tok' })).json()).toEqual({
        error: 'turnstile_failed',
      });
      answer = 'ok';
      expect((await c.post('/api/auth/login', { ...body, turnstile: 'tok' })).json()).toEqual({
        error: 'invalid_credentials',
      });
      const csp = String((await c.get('/api/health')).headers['content-security-policy']);
      expect(csp).toContain("frame-src 'self'");
    });

    it('envía la CSP estricta y HSTS configurable', async () => {
      await start({ config: { hstsMaxAge: 31536000 } });
      const res = await new Client(app).get('/api/health');
      const csp = String(res.headers['content-security-policy']);
      expect(csp).toContain("default-src 'none'");
      expect(csp).toContain("script-src 'self' 'wasm-unsafe-eval'");
      expect(csp).toContain("frame-ancestors 'none'");
      expect(csp).toContain("require-trusted-types-for 'script'");
      expect(csp).not.toContain('frame-src');
      expect(res.headers['referrer-policy']).toBe('no-referrer');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['strict-transport-security']).toBe('max-age=31536000; includeSubDomains');
    });
  });

  it('la auditoría no guarda secretos', async () => {
    const admin = await setupAdmin();
    await registerUser(admin.client, 'ana');
    await login('nadie', { authKey: new Uint8Array(32) });
    const rows = await handle.db.execute(sql`select row_to_json(a)::text as j from audit_log a`);
    const dump = (rows as unknown as { j: string }[]).map((r) => r.j).join('\n');
    expect(dump).not.toContain(b(admin.secrets.authKey));
    expect(dump).not.toMatch(/password|authKey|recAuth|token"/i);
  });

  it('createLink guarda solo el hash del token', async () => {
    const link = await createLink(handle.db, 'invite', { ttlMs: 1000 });
    const rows = await handle.db.execute(sql`select row_to_json(i)::text as j from invitations i`);
    expect(JSON.stringify(rows)).not.toContain(link.token);
  });
});
