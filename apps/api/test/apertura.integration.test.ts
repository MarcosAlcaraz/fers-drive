/**
 * Change 15 (apertura a testers): cabeceras en todas las respuestas, CSRF en toda mutación,
 * bloqueo progresivo por intentos fallidos con aviso al usuario y en el panel, modo «solo admin»,
 * invitaciones con nota y cuota, sesiones activas, origen dedicado de Turnstile y estado.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toBase64Url } from '@fers-drive/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashAuthKey, randomToken } from '../src/auth/primitives.js';
import { generateTotp } from '../src/auth/totp.js';
import { encryptTotpSecret, newTotpSecret } from '../src/auth/totp.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import {
  auditLog,
  instanceSettings,
  invitations,
  links,
  nodes,
  sessions,
  users,
} from '../src/db/schema.js';
import {
  Client,
  type TestAppOptions,
  TEST_TOTP_KEY,
  makeAccount,
  makeApp,
  tokenFromUrl,
  truncateAll,
} from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;

/** Web mínima para servir estáticos (incluidos los del widget de Turnstile, el SW y pdf.js). */
async function makeWebDist(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'fd-web-'));
  await writeFile(join(dir, 'index.html'), '<!doctype html><title>x</title>');
  await writeFile(join(dir, 'turnstile.html'), '<!doctype html><title>t</title>');
  await writeFile(join(dir, 'turnstile.js'), '/* t */');
  await writeFile(join(dir, 'turnstile.css'), 'html{}');
  await writeFile(join(dir, 'sw.js'), '/* sw */');
  await mkdir(join(dir, 'pdfjs', 'wasm'), { recursive: true });
  await writeFile(join(dir, 'pdfjs', 'wasm', 'x.wasm'), Buffer.from([0, 97, 115, 109]));
  return dir;
}

/** Rutas de mutación declaradas en el código (para comprobar el CSRF en todas). */
async function mutatingRoutes(): Promise<{ method: string; url: string }[]> {
  const src = fileURLToPath(new URL('../src/', import.meta.url));
  const files = [
    join(src, 'app.ts'),
    ...(await readdir(join(src, 'routes'))).map((f) => join(src, 'routes', f)),
  ];
  const out: { method: string; url: string }[] = [];
  for (const file of files) {
    const text = await readFile(file, 'utf8');
    for (const m of text.matchAll(/\b\w+\.(post|put|patch|delete)\(\s*'(\/[^']+)'/g)) {
      out.push({
        method: m[1]!.toUpperCase(),
        url: m[2]!.replace(/:[A-Za-z]+/g, '00000000-0000-4000-8000-000000000000'),
      });
    }
  }
  return out;
}

const SECURITY_HEADERS = [
  'content-security-policy',
  'referrer-policy',
  'x-content-type-options',
  'cross-origin-opener-policy',
  'cross-origin-resource-policy',
  'permissions-policy',
  'origin-agent-cluster',
];

describe.skipIf(!hasDb)('apertura a testers (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let web: string;
  let clock: number;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 4 });
    await runMigrations(handle);
    web = await makeWebDist();
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
    await rm(web, { recursive: true, force: true });
  });

  async function start(opts: TestAppOptions = {}) {
    await app?.close();
    app = await makeApp(handle, { now: () => clock, ...opts });
  }
  beforeEach(async () => {
    clock = Math.floor(Date.now() / 30_000) * 30_000 + 1000;
    await truncateAll(handle);
    await start();
  });
  afterEach(async () => app?.close());

  /** Usuario con contraseña conocida (authKey) y, si es admin, TOTP. */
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
    return { id, username, authKey, totpSecret };
  }

  /** Sesión `full` directa (sin pasar por el login). */
  async function sessionFor(userId: string, ip?: string) {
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
    const client = new Client(app, ip);
    client.cookie = `fd_session=${token}`;
    return client;
  }

  const login = (c: Client, username: string, authKey: Uint8Array) =>
    c.post('/api/auth/login', { username, authKey: b(authKey) });

  // --- Cabeceras -------------------------------------------------------------------------------

  describe('cabeceras', () => {
    it('van en todas las respuestas: API, errores, 404, estáticos, SW y pdf.js', async () => {
      await start({ config: { webDist: web, hstsMaxAge: 31536000 } });
      const c = new Client(app);
      const responses = [
        await c.get('/api/health'),
        await c.get('/api/nope'),
        await c.get('/api/me'),
        await c.post('/api/auth/login', {}, { csrf: false }),
        await c.req('POST', '/api/auth/login', undefined, {
          headers: { 'content-type': 'application/json', 'x-fd-csrf': '1' },
        }),
        await app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { 'content-type': 'application/json', 'x-fd-csrf': '1' },
          payload: '{nope',
        }),
        await c.get('/'),
        await c.get('/carpeta/alguna'),
        await c.get('/sw.js'),
        await c.get('/pdfjs/wasm/x.wasm'),
        await c.get('/no-existe.js'),
      ];
      for (const res of responses) {
        for (const name of SECURITY_HEADERS) expect(res.headers[name], name).toBeTruthy();
        expect(res.headers['strict-transport-security']).toBe(
          'max-age=31536000; includeSubDomains',
        );
        expect(res.headers['x-powered-by']).toBeUndefined();
        expect(res.headers.server).toBeUndefined();
        expect(res.headers['x-frame-options']).toBe('DENY');
        expect(String(res.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
        // Cuerpos de error sin detalles internos.
        if (res.statusCode >= 400 && res.headers['content-type']?.includes('json')) {
          expect(Object.keys(res.json())).toEqual(['error']);
        }
      }
      expect(responses[0]!.headers['permissions-policy']).toContain('camera=()');
      expect(responses[0]!.headers['cache-control']).toBe('no-store');
    });

    it('sin FD_HSTS_MAX_AGE no hay HSTS', async () => {
      const res = await new Client(app).get('/api/health');
      expect(res.headers['strict-transport-security']).toBeUndefined();
    });
  });

  // --- CSRF ------------------------------------------------------------------------------------

  describe('CSRF', () => {
    it('toda ruta de mutación (pública, de usuario y de admin) exige la cabecera y el origen', async () => {
      await start({ config: { publicUrl: 'https://drive.example.test' } });
      const routes = await mutatingRoutes();
      expect(routes.length).toBeGreaterThan(50);
      expect(routes.some((r) => r.url.startsWith('/api/admin/'))).toBe(true);
      expect(routes.some((r) => r.url.startsWith('/api/public/'))).toBe(true);
      const c = new Client(app);
      for (const r of routes) {
        const method = r.method as 'POST';
        const noHeader = await c.req(method, r.url, {}, { csrf: false });
        expect(noHeader.json(), `${r.method} ${r.url}`).toEqual({ error: 'csrf' });
        const crossSite = await c.req(
          method,
          r.url,
          {},
          { headers: { 'sec-fetch-site': 'cross-site' } },
        );
        expect(crossSite.json(), `${r.method} ${r.url}`).toEqual({ error: 'csrf' });
        const badOrigin = await c.req(
          method,
          r.url,
          {},
          { headers: { origin: 'https://evil.test' } },
        );
        expect(badOrigin.json(), `${r.method} ${r.url}`).toEqual({ error: 'csrf' });
      }
      // El origen propio pasa el filtro (aquí falla después por credenciales, no por CSRF).
      const ok = await c.post(
        '/api/auth/login',
        { username: 'nadie', authKey: b(new Uint8Array(32)) },
        { headers: { origin: 'https://drive.example.test', 'sec-fetch-site': 'same-origin' } },
      );
      expect(ok.json()).toEqual({ error: 'invalid_credentials' });
      // También fuera de la API.
      const nonApi = await c.req('POST', '/cualquier/cosa', {}, { csrf: false });
      expect(nonApi.json()).toEqual({ error: 'csrf' });
    });
  });

  // --- Bloqueo progresivo ----------------------------------------------------------------------

  describe('bloqueo progresivo por intentos fallidos', () => {
    it('usuario+IP: bloqueos que se duplican, aviso al usuario y desbloqueo desde el panel', async () => {
      const ana = await account('ana');
      const root = await account('root', 'admin');
      const attacker = new Client(app, '198.51.100.7');
      const wrong = randomBytes(32);
      for (let i = 0; i < 10; i++) {
        expect((await login(attacker, 'ana', wrong)).json()).toEqual({
          error: 'invalid_credentials',
        });
      }
      let res = await login(attacker, 'ana', ana.authKey);
      expect(res.statusCode).toBe(429);
      expect(res.json().retryAfter).toBe(900);
      // Otra IP no está bloqueada por usuario+IP.
      expect((await login(new Client(app, '198.51.100.8'), 'ana', wrong)).statusCode).toBe(401);

      // Segundo bloqueo seguido: el doble.
      clock += 901_000;
      for (let i = 0; i < 10; i++) await login(attacker, 'ana', wrong);
      res = await login(attacker, 'ana', ana.authKey);
      expect(res.statusCode).toBe(429);
      expect(res.json().retryAfter).toBe(1800);

      // El panel lo lista (IP enmascarada) y el admin lo quita.
      const admin = await sessionFor(root.id);
      const locks = (await admin.get('/api/admin/security/locks')).json() as {
        id: string;
        kind: string;
        username: string;
        ip: string;
        strikes: number;
      }[];
      const lock = locks.find((l) => l.kind === 'user_ip')!;
      expect(lock).toMatchObject({ username: 'ana', ip: '198.51.100.x', strikes: 2 });
      expect(JSON.stringify(locks)).not.toContain('198.51.100.7');
      expect((await admin.req('DELETE', `/api/admin/security/locks/${lock.id}`)).statusCode).toBe(
        204,
      );
      res = await login(attacker, 'ana', ana.authKey);
      expect(res.json()).toEqual({ stage: 'full' });

      // Aviso al usuario: 21 intentos fallidos desde el último aviso leído.
      const me = (await attacker.get('/api/me')).json();
      expect(me.failedLogins).toBe(21);
      expect(me.lastFailedLoginAt).toEqual(expect.any(String));
      await attacker.post('/api/me/security/ack');
      expect((await attacker.get('/api/me')).json().failedLogins).toBe(0);

      // Auditado y visible en los eventos de abuso del panel.
      const events = await handle.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.event, 'account_locked'));
      expect(events.length).toBe(2);
      expect(events[0]!.targetUserId).toBe(ana.id);
      expect(JSON.stringify(events)).not.toContain('198.51.100');
      const metrics = (await admin.get('/api/admin/metrics')).json();
      expect(metrics.abuse.some((e: { event: string }) => e.event === 'account_locked')).toBe(true);
    });

    it('un nombre inexistente se bloquea igual (sin enumerar cuentas)', async () => {
      await account('ana');
      const c = new Client(app, '198.51.100.9');
      const wrong = b(randomBytes(32));
      const bodies: string[] = [];
      for (const username of ['ana', 'nadie']) {
        for (let i = 0; i < 10; i++) {
          bodies.push((await c.post('/api/auth/login', { username, authKey: wrong })).body);
        }
        const res = await c.post('/api/auth/login', { username, authKey: wrong });
        bodies.push(`${res.statusCode}:${res.json().retryAfter}`);
      }
      expect(bodies.slice(0, 11)).toEqual(bodies.slice(11));
    });

    it('fallos de credenciales por IP (todas las cuentas) y TOTP por usuario', async () => {
      await start({
        limits: { authFailIp: { max: 5, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } } },
      });
      const c = new Client(app, '203.0.113.50');
      for (let i = 0; i < 5; i++) {
        await c.post('/api/auth/login', { username: `u${i}x`, authKey: b(randomBytes(32)) });
      }
      const res = await c.post('/api/auth/login', {
        username: 'otro',
        authKey: b(randomBytes(32)),
      });
      expect(res.statusCode).toBe(429);
      const ipEvents = await handle.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.event, 'ip_locked'));
      expect(ipEvents).toHaveLength(1);
    });

    it('la contraseña de un enlace cuenta en el bloqueo por IP', async () => {
      await start({
        limits: { authFailIp: { max: 3, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } } },
      });
      const owner = await account('ana');
      const nodeId = randomUUID();
      await handle.db.insert(nodes).values({
        id: nodeId,
        ownerId: owner.id,
        type: 'folder',
        encMeta: randomBytes(64),
        wrappedKey: randomBytes(74),
        wrapKind: 'master',
      });
      const linkId = randomUUID();
      await handle.db.insert(links).values({
        id: linkId,
        ownerId: owner.id,
        nodeId,
        keyEpoch: 0,
        wrappedNk: randomBytes(74),
        ownerCopy: randomBytes(90),
        authHash: randomBytes(32),
      });
      const c = new Client(app, '203.0.113.51');
      for (let i = 0; i < 3; i++) {
        const res = await c.post(`/api/public/links/${linkId}/session`, {
          linkAuth: b(randomBytes(32)),
        });
        expect(res.json()).toEqual({ error: 'invalid_credentials' });
      }
      const res = await c.post('/api/auth/login', { username: 'ana', authKey: b(randomBytes(32)) });
      expect(res.statusCode).toBe(429);
    });
  });

  // --- Modo «solo admin» -----------------------------------------------------------------------

  describe('modo «solo admin»', () => {
    it('bloquea login, registro, sesiones y enlaces públicos de quien no es admin', async () => {
      const ana = await account('ana');
      const root = await account('root', 'admin');
      const admin = await sessionFor(root.id);
      const anaSession = await sessionFor(ana.id);
      const invite = (await admin.post('/api/admin/invitations', {})).json();

      const message = { es: 'Cerrado un momento', en: 'Closed for a moment' };
      const set = await admin.req('PUT', '/api/admin/access-mode', { mode: 'admin_only', message });
      expect(set.json()).toMatchObject({ mode: 'admin_only', message });

      const anon = new Client(app);
      expect((await anon.get('/api/auth/config')).json().maintenance).toEqual({
        active: true,
        message,
      });
      // Sesión existente de ana: cortada (sin borrarla).
      const blocked = await anaSession.get('/api/me');
      expect(blocked.statusCode).toBe(503);
      expect(blocked.json()).toEqual({ error: 'maintenance', message });
      // Puede cerrar sesión.
      expect((await anaSession.post('/api/auth/logout')).statusCode).toBe(204);
      // Login: credenciales malas siguen siendo 401 (no revela quién es admin); buenas → 503.
      expect((await login(anon, 'ana', randomBytes(32))).statusCode).toBe(401);
      expect((await login(anon, 'ana', ana.authKey)).statusCode).toBe(503);
      expect(anon.cookie).toBeUndefined();
      // Registro y enlaces de invitación.
      const token = tokenFromUrl(invite.url);
      expect((await anon.post('/api/auth/link', { token })).statusCode).toBe(503);
      const { body } = await makeAccount(randomUUID(), 'x');
      const reg = await anon.post('/api/auth/register', {
        ...body,
        token,
        userId: randomUUID(),
        username: 'beto',
      });
      expect(reg.statusCode).toBe(503);
      // Rutas públicas de enlaces.
      expect((await anon.get(`/api/public/links/${randomUUID()}`)).statusCode).toBe(503);
      // Salud e instancia siguen.
      expect((await anon.get('/api/health')).statusCode).toBe(200);
      // El admin entra.
      const adminLogin = await login(new Client(app), 'root', root.authKey);
      expect(adminLogin.json()).toEqual({ stage: 'pending_totp' });
      expect((await admin.get('/api/admin/status')).json().checks).toContainEqual({
        id: 'admin_only',
        severity: 'warn',
      });

      // Reabrir.
      await admin.req('PUT', '/api/admin/access-mode', { mode: 'open' });
      expect((await login(new Client(app), 'ana', ana.authKey)).json()).toEqual({ stage: 'full' });
      expect((await anon.post('/api/auth/link', { token })).statusCode).toBe(200);
      const audit = await handle.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.event, 'access_mode_changed'));
      expect(audit).toHaveLength(2);
    });

    it('solo el admin lo cambia', async () => {
      const ana = await account('ana');
      const c = await sessionFor(ana.id);
      expect(
        (await c.req('PUT', '/api/admin/access-mode', { mode: 'admin_only' })).statusCode,
      ).toBe(403);
    });
  });

  // --- Invitaciones ----------------------------------------------------------------------------

  describe('invitaciones', () => {
    it('con nota y cuota: la cuenta nace con esa cuota y el panel muestra quién la usó', async () => {
      const root = await account('root', 'admin');
      const admin = await sessionFor(root.id);
      const created = await admin.post('/api/admin/invitations', {
        note: 'Para Beto',
        quotaBytes: 5_000_000_000,
      });
      expect(created.statusCode).toBe(201);
      const bad = await admin.post('/api/admin/invitations', { note: 'x'.repeat(201) });
      expect(bad.statusCode).toBe(400);
      const userId = randomUUID();
      const { body } = await makeAccount(userId, 'contraseña de beto');
      const reg = await new Client(app).post('/api/auth/register', {
        ...body,
        token: tokenFromUrl(created.json().url),
        userId,
        username: 'beto',
      });
      expect(reg.json()).toEqual({ stage: 'full' });
      const [beto] = await handle.db.select().from(users).where(eq(users.id, userId));
      expect(beto!.quotaBytes).toBe(5_000_000_000);
      const list = (await admin.get('/api/admin/invitations')).json();
      expect(list[0]).toMatchObject({
        status: 'used',
        note: 'Para Beto',
        quotaBytes: 5_000_000_000,
        username: 'beto',
      });
      // Sin nota ni cuota: cuota por defecto.
      const plain = (await admin.post('/api/admin/invitations')).json();
      const [row] = await handle.db.select().from(invitations).where(eq(invitations.id, plain.id));
      expect(row).toMatchObject({ note: null, quotaBytes: null });
    });
  });

  // --- Sesiones activas ------------------------------------------------------------------------

  describe('sesiones activas', () => {
    it('lista las propias con etiqueta y cierra otra; no toca las de otros', async () => {
      const ana = await account('ana');
      const beto = await account('beto');
      const first = new Client(app);
      await first.req(
        'POST',
        '/api/auth/login',
        { username: 'ana', authKey: b(ana.authKey) },
        {
          headers: {
            'user-agent': 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0',
          },
        },
      );
      const second = await sessionFor(ana.id);
      const betoSession = await sessionFor(beto.id);
      const list = (await first.get('/api/me/sessions')).json();
      expect(list).toHaveLength(2);
      const current = list.find((s: { current: boolean }) => s.current);
      expect(current.label).toBe('Firefox · Linux');
      expect(JSON.stringify(list)).not.toMatch(/token|secret/i);
      const other = list.find((s: { current: boolean }) => !s.current);
      // La actual no se cierra por aquí; una ajena es 404.
      expect((await first.req('DELETE', `/api/me/sessions/${current.id}`)).statusCode).toBe(409);
      const betoList = (await betoSession.get('/api/me/sessions')).json();
      expect((await first.req('DELETE', `/api/me/sessions/${betoList[0].id}`)).statusCode).toBe(
        404,
      );
      expect((await first.req('DELETE', `/api/me/sessions/${other.id}`)).statusCode).toBe(204);
      expect((await second.get('/api/me')).statusCode).toBe(401);
      expect((await betoSession.get('/api/me')).statusCode).toBe(200);
    });
  });

  // --- Turnstile en un origen dedicado ---------------------------------------------------------

  describe('origen de Turnstile', () => {
    const turnstile = {
      siteKey: 'site',
      secret: 'secret',
      origin: 'https://turnstile-drive.example.test',
    };
    const host = (h: string) => ({ headers: { host: h } });

    it('modo dedicado: solo los archivos del widget, con su CSP y frame-ancestors del origen principal', async () => {
      await start({
        config: { webDist: web, publicUrl: 'https://drive.example.test', turnstile },
      });
      const t = (url: string, method: 'GET' | 'POST' = 'GET') =>
        app.inject({ method, url, ...host('turnstile-drive.example.test') });
      const doc = await t('/turnstile.html');
      expect(doc.statusCode).toBe(200);
      const csp = String(doc.headers['content-security-policy']);
      expect(csp).toContain('frame-ancestors https://drive.example.test');
      expect(csp).toContain("script-src 'self' https://challenges.cloudflare.com");
      expect(doc.headers['x-frame-options']).toBeUndefined();
      expect((await t('/turnstile.js')).statusCode).toBe(200);
      expect((await t('/turnstile.css')).statusCode).toBe(200);
      for (const url of ['/', '/index.html', '/api/health', '/api/auth/config', '/sw.js']) {
        expect((await t(url)).statusCode, url).toBe(404);
      }
      // Una mutación en el origen dedicado tampoco llega a la API.
      expect([403, 404]).toContain((await t('/api/auth/login', 'POST')).statusCode);

      // Origen principal: sin documento del widget y con frame-src al origen dedicado.
      const main = (url: string) =>
        app.inject({ method: 'GET', url, ...host('drive.example.test') });
      expect((await main('/turnstile.html')).statusCode).toBe(404);
      const index = await main('/');
      expect(String(index.headers['content-security-policy'])).toContain(
        'frame-src https://turnstile-drive.example.test',
      );
      expect(index.headers['x-frame-options']).toBe('DENY');
      const config = (await main('/api/auth/config')).json();
      expect(config.turnstileOrigin).toBe('https://turnstile-drive.example.test');
      const status = await (
        await sessionFor((await account('root', 'admin')).id)
      ).get('/api/admin/status');
      expect(status.json().security.turnstile).toBe('dedicated');
    });

    it('modo de compatibilidad (sin origen): documento en el mismo origen', async () => {
      await start({ config: { webDist: web, turnstile: { siteKey: 'site', secret: 'secret' } } });
      const c = new Client(app);
      const doc = await c.get('/turnstile.html');
      expect(doc.statusCode).toBe(200);
      expect(String(doc.headers['content-security-policy'])).toContain("frame-ancestors 'self'");
      expect(doc.headers['x-frame-options']).toBe('SAMEORIGIN');
      expect(String((await c.get('/')).headers['content-security-policy'])).toContain(
        "frame-src 'self'",
      );
      expect((await c.get('/api/auth/config')).json().turnstileOrigin).toBeNull();
    });
  });

  // --- Estado y «Acerca de» --------------------------------------------------------------------

  describe('estado de la instancia', () => {
    it('versión, uptime, almacenamiento y comprobaciones para abrir', async () => {
      await start({ config: { publicUrl: 'https://drive.example.test' } });
      const root = await account('root', 'admin');
      const admin = await sessionFor(root.id);
      clock += 5000;
      const status = (await admin.get('/api/admin/status')).json();
      expect(status.version).toEqual(expect.any(String));
      expect(status.storage.targets.length).toBeGreaterThan(0);
      const ids = status.checks.map((c: { id: string }) => c.id);
      // Sin Turnstile, sin HSTS y con el aviso por defecto (marcadores sin completar).
      expect(ids).toEqual(
        expect.arrayContaining([
          'turnstile_off',
          'hsts_off',
          'notice_placeholders',
          'source_url_missing',
        ]),
      );
      await admin.req('PUT', '/api/admin/notice', { es: 'Aviso completo', en: 'Full notice' });
      const after = (await admin.get('/api/admin/status')).json();
      expect(after.checks.map((c: { id: string }) => c.id)).not.toContain('notice_placeholders');
      const ana = await account('ana');
      expect((await (await sessionFor(ana.id)).get('/api/admin/status')).statusCode).toBe(403);
    });

    it('con FD_SOURCE_URL no avisa de que falta el código (AGPLv3 §13)', async () => {
      await start({ config: { sourceUrl: 'https://example.test/src' } });
      const root = await account('root', 'admin');
      const status = (await (await sessionFor(root.id)).get('/api/admin/status')).json();
      expect(status.checks.map((c: { id: string }) => c.id)).not.toContain('source_url_missing');
    });

    it('«Acerca de» es público y declara la licencia', async () => {
      await start({ config: { sourceUrl: 'https://example.test/src' } });
      const about = (await new Client(app).get('/api/about')).json();
      expect(about).toEqual({
        version: expect.any(String),
        license: 'AGPL-3.0-or-later',
        sourceUrl: 'https://example.test/src',
      });
    });
  });

  it('TOTP: el código fallido cuenta para el aviso de la cuenta', async () => {
    const root = await account('root', 'admin');
    const c = new Client(app, '203.0.113.60');
    expect((await login(c, 'root', root.authKey)).json()).toEqual({ stage: 'pending_totp' });
    expect((await c.post('/api/auth/totp', { code: '000000' })).statusCode).toBe(401);
    expect(
      (await c.post('/api/auth/totp', { code: generateTotp(root.totpSecret!, clock) })).json(),
    ).toEqual({ stage: 'full' });
    await new Promise((r) => setTimeout(r, 50));
    expect((await c.get('/api/me')).json().failedLogins).toBe(1);
  });

  // --- Revisión de seguridad del PR (M1–M3, L3) -----------------------------------------------

  describe('revisión de seguridad', () => {
    async function linkRow(ownerId: string) {
      const nodeId = randomUUID();
      await handle.db.insert(nodes).values({
        id: nodeId,
        ownerId,
        type: 'folder',
        encMeta: randomBytes(64),
        wrappedKey: randomBytes(74),
        wrapKind: 'master',
      });
      const id = randomUUID();
      await handle.db.insert(links).values({
        id,
        ownerId,
        nodeId,
        keyEpoch: 0,
        wrappedNk: randomBytes(74),
        ownerCopy: randomBytes(90),
        authHash: randomBytes(32),
      });
      return id;
    }

    it('M1: el modo «solo admin» decide por la ruta encontrada, no por la URL cruda', async () => {
      const ana = await account('ana');
      const root = await account('root', 'admin');
      const admin = await sessionFor(root.id);
      const anaSession = await sessionFor(ana.id);
      const linkId = await linkRow(ana.id);
      await admin.req('PUT', '/api/admin/access-mode', { mode: 'admin_only' });
      for (const url of ['/%61pi/me', '/%61pi/nodes', '/api/%6De', '/%2561pi/me']) {
        const res = await anaSession.get(url);
        expect([503, 404], url).toContain(res.statusCode);
        expect(res.statusCode === 503 || res.json().error === 'not_found', url).toBe(true);
      }
      expect((await anaSession.get('/%61pi/me')).statusCode).toBe(503);
      const anon = new Client(app);
      expect((await anon.get(`/%61pi/public/links/${linkId}`)).statusCode).toBe(503);
      expect((await anon.get(`/api/%70ublic/links/${linkId}`)).statusCode).toBe(503);
      // La API codificada también lleva no-store.
      await admin.req('PUT', '/api/admin/access-mode', { mode: 'open' });
      const me = await anaSession.get('/%61pi/me');
      expect(me.statusCode).toBe(200);
      expect(me.headers['cache-control']).toBe('no-store');
    });

    it('M1: en modo dedicado, `/turnstile%2ehtml` tampoco sirve el widget en el origen principal', async () => {
      await start({
        config: {
          webDist: web,
          publicUrl: 'https://drive.example.test',
          turnstile: {
            siteKey: 'site',
            secret: 'secret',
            origin: 'https://turnstile-drive.example.test',
          },
        },
      });
      for (const url of ['/turnstile%2ehtml', '/turnstile%2Ehtml', '/%74urnstile.html']) {
        const res = await app.inject({
          method: 'GET',
          url,
          headers: { host: 'drive.example.test' },
        });
        expect(res.statusCode, url).toBe(404);
      }
      // Host con puerto por defecto y punto final: sigue siendo el origen dedicado.
      for (const h of ['turnstile-drive.example.test:443', 'Turnstile-Drive.example.test.']) {
        const res = await app.inject({ method: 'GET', url: '/api/health', headers: { host: h } });
        expect(res.statusCode, h).toBe(404);
        const doc = await app.inject({
          method: 'GET',
          url: '/turnstile.html',
          headers: { host: h },
        });
        expect(doc.statusCode, h).toBe(200);
      }
    });

    it('M2: intentos de contraseña de enlace en paralelo no pasan del límite', async () => {
      await start({
        limits: {
          linkAuthLinkIp: { max: 5, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } },
        },
        // Aquí se prueba el limitador, no el tope de cuerpos sin sesión por IP (D-033).
        guard: { anonBodiesPerIp: 100 },
      });
      const owner = await account('ana');
      const linkId = await linkRow(owner.id);
      const c = new Client(app, '203.0.113.70');
      const results = await Promise.all(
        Array.from({ length: 30 }, () =>
          c.post(`/api/public/links/${linkId}/session`, { linkAuth: b(randomBytes(32)) }),
        ),
      );
      const codes = results.map((r) => r.statusCode);
      expect(codes.filter((x) => x === 401)).toHaveLength(5);
      expect(codes.filter((x) => x === 429)).toHaveLength(25);
    });

    it('M2: contraseñas en paralelo contra usuario+IP no pasan del límite', async () => {
      await start({
        limits: {
          loginUserIp: { max: 4, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } },
        },
        // Aquí se prueba el limitador, no el tope de cuerpos sin sesión por IP (D-033).
        guard: { anonBodiesPerIp: 100 },
      });
      await account('ana');
      const c = new Client(app, '203.0.113.71');
      const results = await Promise.all(
        Array.from({ length: 20 }, () => login(c, 'ana', randomBytes(32))),
      );
      const codes = results.map((r) => r.statusCode);
      expect(codes.filter((x) => x === 401)).toHaveLength(4);
      expect(codes.filter((x) => x === 429)).toHaveLength(16);
    });

    it('L3: un enlace inexistente no crea claves por enlace', async () => {
      const c = new Client(app, '203.0.113.72');
      for (let i = 0; i < 5; i++) {
        const res = await c.post(`/api/public/links/${randomUUID()}/session`, {
          linkAuth: b(randomBytes(32)),
        });
        expect(res.statusCode).toBe(404);
        const blob = await c.get(`/api/public/links/${randomUUID()}/nodes`);
        expect([401, 404]).toContain(blob.statusCode);
      }
      const locks = (
        await (
          await sessionFor((await account('root', 'admin')).id)
        ).get('/api/admin/security/locks')
      ).json();
      expect(locks).toEqual([]);
    });

    it('M3: el bloqueo por nombre no deja fuera a un dispositivo conocido (la IP sola no basta, D-033)', async () => {
      await start({
        limits: { loginUser: { max: 3, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } } },
      });
      const root = await account('root', 'admin');
      // El admin entra una vez desde su navegador (dispositivo conocido) y desde su IP de casa.
      const device = new Client(app, '198.51.100.20');
      expect((await login(device, 'root', root.authKey)).json()).toEqual({
        stage: 'pending_totp',
      });
      expect(
        (
          await device.post('/api/auth/totp', { code: generateTotp(root.totpSecret!, clock) })
        ).json(),
      ).toEqual({ stage: 'full' });
      expect(device.deviceCookie).toMatch(/^fd_device=/);
      await device.post('/api/auth/logout');
      // Un atacante desde muchas IP agota el bloqueo por nombre.
      for (let i = 0; i < 3; i++) {
        await login(new Client(app, `192.0.2.${i + 1}`), 'root', randomBytes(32));
      }
      const blocked = new Client(app, '192.0.2.99');
      expect((await login(blocked, 'root', root.authKey)).statusCode).toBe(429);
      // El dispositivo conocido entra (desde otra IP) …
      const roaming = new Client(app, '203.0.113.200');
      roaming.deviceCookie = device.deviceCookie;
      expect((await login(roaming, 'root', root.authKey)).json()).toEqual({
        stage: 'pending_totp',
      });
      // … pero compartir la IP (NAT) sin la cookie ya no basta (L5, D-033).
      const sameIp = new Client(app, '198.51.100.20');
      expect((await login(sameIp, 'root', root.authKey)).statusCode).toBe(429);
      // Una cookie manipulada o de otra cuenta no sirve.
      const forged = new Client(app, '203.0.113.201');
      forged.deviceCookie = device.deviceCookie!.replace(/.$/, (c) => (c === 'A' ? 'B' : 'A'));
      expect((await login(forged, 'root', root.authKey)).statusCode).toBe(429);
    });

    it('M3: la CLI quita bloqueos a través de instance_settings (bucle de refresco)', async () => {
      await start({
        limits: { loginUser: { max: 2, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } } },
        accessModeRefreshMs: 30,
      });
      const ana = await account('ana');
      for (let i = 0; i < 2; i++)
        await login(new Client(app, `192.0.2.${i + 10}`), 'ana', randomBytes(32));
      expect((await login(new Client(app, '192.0.2.50'), 'ana', ana.authKey)).statusCode).toBe(429);
      // Lo que hace `cli locks clear --user ana` (otro proceso): sube la generación.
      await handle.db
        .insert(instanceSettings)
        .values({
          key: 'locks_clear',
          value: { generation: 1, username: 'ana', at: new Date().toISOString() },
        })
        .onConflictDoUpdate({
          target: instanceSettings.key,
          set: { value: { generation: 1, username: 'ana', at: new Date().toISOString() } },
        });
      await new Promise((r) => setTimeout(r, 200));
      expect((await login(new Client(app, '192.0.2.50'), 'ana', ana.authKey)).json()).toEqual({
        stage: 'full',
      });
      const audit = await handle.db
        .select()
        .from(auditLog)
        .where(eq(auditLog.event, 'lock_cleared'));
      expect(audit[0]).toMatchObject({ targetUserId: ana.id });
    });
  });
});
