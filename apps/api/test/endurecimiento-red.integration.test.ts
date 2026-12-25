/**
 * Endurecimiento de red (D-033): autenticación antes del cuerpo, solo binario en las rutas de
 * trozos, cuerpos sin sesión pequeños, presupuesto de cuerpos en memoria, tiempos de cuerpo,
 * limitador sin bloqueo global (LRU por IP y nivel /48), `locks clear --all`, cookie de
 * dispositivo revocable y avisos nuevos del estado.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { connect } from 'node:net';
import { toBase64Url } from '@fers-drive/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashAuthKey, randomToken } from '../src/auth/primitives.js';
import { encryptTotpSecret, newTotpSecret } from '../src/auth/totp.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { instanceSettings, sessions, users } from '../src/db/schema.js';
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
const b = toBase64Url;
const UUID = '00000000-0000-4000-8000-000000000000';

interface RawResult {
  data: string;
  closed: boolean;
  ms: number;
}

/**
 * Petición HTTP a mano: manda `head` y `body` (quizá incompleto respecto a su content-length) y
 * espera hasta `waitMs` a que el servidor responda o cierre.
 */
function rawRequest(port: number, head: string, body: Buffer, waitMs: number): Promise<RawResult> {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = connect(port, '127.0.0.1');
    let data = '';
    let done = false;
    const finish = (closed: boolean) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve({ data, closed, ms: Date.now() - started });
    };
    socket.on('data', (chunk) => {
      data += chunk.toString('latin1');
    });
    socket.on('close', () => finish(true));
    socket.on('error', () => finish(true));
    socket.on('connect', () => {
      socket.write(head);
      socket.write(body);
    });
    setTimeout(() => finish(false), waitMs);
  });
}

describe.skipIf(!hasDb)('endurecimiento de red (PostgreSQL)', () => {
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
    clock = Math.floor(Date.now() / 30_000) * 30_000 + 1000;
    await truncateAll(handle);
    await start();
  });
  afterEach(async () => app?.close());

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

  async function sessionToken(userId: string): Promise<string> {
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
    return token;
  }

  async function sessionFor(userId: string, ip?: string) {
    const client = new Client(app, ip);
    client.cookie = `fd_session=${await sessionToken(userId)}`;
    return client;
  }

  const login = (c: Client, username: string, authKey: Uint8Array) =>
    c.post('/api/auth/login', { username, authKey: b(authKey) });

  async function listen(): Promise<number> {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const address = app.server.address();
    if (!address || typeof address === 'string') throw new Error('no port');
    return address.port;
  }

  // --- H1: cuerpo grande antes de autenticar ---------------------------------------------------

  describe('H1: autenticación antes de leer el cuerpo', () => {
    it('un JSON grande sin sesión nunca llega al analizador (espía del parser)', async () => {
      // El app aún no está listo: se sustituye el analizador JSON por un espía.
      let parsed = 0;
      app.removeContentTypeParser('application/json');
      app.addContentTypeParser(
        'application/json',
        { parseAs: 'string', bodyLimit: 64 * 1024 * 1024 },
        (_request, body, done) => {
          parsed++;
          try {
            done(null, JSON.parse(body as string));
          } catch (error) {
            done(error as Error, undefined);
          }
        },
      );
      const big = '{"nodes":[' + '"x",'.repeat(500_000) + '"x"]}'; // ≈ 2 MB
      const anon = await app.inject({
        method: 'POST',
        url: `/api/nodes/${UUID}/rotation`,
        headers: { 'content-type': 'application/json', 'x-fd-csrf': '1' },
        payload: big,
      });
      expect(anon.statusCode).toBe(401);
      expect(anon.json()).toEqual({ error: 'unauthorized' });
      expect(anon.headers.connection).toBe('close');
      // JSON inválido: si se analizara sería 400; sale 401 sin leerlo.
      const invalid = await app.inject({
        method: 'POST',
        url: `/api/nodes/${UUID}/rotation`,
        headers: { 'content-type': 'application/json', 'x-fd-csrf': '1' },
        payload: '{' + 'x'.repeat(2_000_000),
      });
      expect(invalid.statusCode).toBe(401);
      expect(parsed).toBe(0);
      // Con sesión, el mismo analizador sí se usa.
      const ana = await account('ana');
      const c = await sessionFor(ana.id);
      const authed = await c.post(`/api/nodes/${UUID}/rotation`, { nodes: [] });
      expect(authed.statusCode).not.toBe(401);
      expect(parsed).toBe(1);
    });

    it('responde 401 sin esperar al resto de un cuerpo de 30 MB (socket real)', async () => {
      const port = await listen();
      const head =
        `POST /api/nodes/${UUID}/rotation HTTP/1.1\r\nHost: localhost\r\n` +
        'Content-Type: application/json\r\nX-Fd-Csrf: 1\r\nContent-Length: 30000000\r\n\r\n';
      const res = await rawRequest(port, head, Buffer.from('{"nodes":['), 3000);
      expect(res.data).toMatch(/^HTTP\/1\.1 401/);
      expect(res.ms).toBeLessThan(2500);
    });

    it('rutas de trozos: solo binario y el token anónimo se comprueba antes del cuerpo', async () => {
      const ana = await account('ana');
      const c = await sessionFor(ana.id);
      const json = await c.req('PUT', `/api/uploads/${UUID}/chunks?from=0&count=1`, { x: 1 });
      expect(json.statusCode).toBe(415);
      const anonJson = await new Client(app).req(
        'PUT',
        `/api/public/requests/${UUID}/uploads/${UUID}/chunks?from=0&count=1`,
        { x: 1 },
      );
      expect(anonJson.statusCode).toBe(415);
      const badToken = await app.inject({
        method: 'PUT',
        url: `/api/public/requests/${UUID}/uploads/${UUID}/chunks?from=0&count=1`,
        headers: {
          'content-type': 'application/octet-stream',
          'x-fd-csrf': '1',
          'x-fd-request-token': 'nope',
        },
        payload: Buffer.alloc(2 * 1024 * 1024),
      });
      expect(badToken.statusCode).toBe(401);
      // Miniaturas: sin sesión, 401 antes de leer.
      const deriv = await app.inject({
        method: 'PUT',
        url: `/api/versions/${UUID}/derivatives/thumb`,
        headers: { 'content-type': 'application/octet-stream', 'x-fd-csrf': '1' },
        payload: Buffer.alloc(1024 * 1024 + 10),
      });
      expect(deriv.statusCode).toBe(401);
    });

    it('sin sesión: cuerpo ≤ 64 KiB y con longitud declarada', async () => {
      const c = new Client(app);
      const big = await c.post('/api/auth/login', { username: 'x', pad: 'y'.repeat(70_000) });
      expect(big.statusCode).toBe(413);
      // Un cuerpo normal sigue funcionando.
      expect((await c.post('/api/auth/prelogin', { username: 'ana' })).statusCode).toBe(200);
      // Sin Content-Length (chunked): 411.
      const port = await listen();
      const body = '{"username":"ana"}';
      const head =
        'POST /api/auth/prelogin HTTP/1.1\r\nHost: localhost\r\n' +
        'Content-Type: application/json\r\nX-Fd-Csrf: 1\r\nTransfer-Encoding: chunked\r\n\r\n';
      const res = await rawRequest(
        port,
        head,
        Buffer.from(`${body.length.toString(16)}\r\n${body}\r\n0\r\n\r\n`),
        3000,
      );
      expect(res.data).toMatch(/^HTTP\/1\.1 411/);
      expect(res.data).toContain('length_required');
    });

    it('presupuesto de cuerpos en memoria: por encima, 503 server_busy con retryAfter', async () => {
      await start({ guard: { userPoolBytes: 4096, perUserBytes: 4096 } });
      const ana = await account('ana');
      const c = await sessionFor(ana.id);
      const res = await c.post('/api/nodes', { pad: 'x'.repeat(8000) });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'server_busy', retryAfter: 2, phase: 'pre' });
      // Los pequeños pasan (y el presupuesto se devuelve al terminar).
      for (let i = 0; i < 3; i++) {
        expect((await c.post('/api/nodes', { x: 1 })).statusCode).toBe(400);
      }
    });
  });

  // --- M4: cuerpos lentos -------------------------------------------------------------------------

  describe('M4: tiempos de cuerpo', () => {
    it('un cuerpo normal que no llega a tiempo cierra el socket', async () => {
      await start({ guard: { bodyTimeoutMs: 300, anonBodyTimeoutMs: 300 } });
      const port = await listen();
      const head =
        'POST /api/auth/prelogin HTTP/1.1\r\nHost: localhost\r\n' +
        'Content-Type: application/json\r\nX-Fd-Csrf: 1\r\nContent-Length: 100\r\n\r\n';
      const res = await rawRequest(port, head, Buffer.from('{"user'), 3000);
      expect(res.closed).toBe(true);
      expect(res.data).toBe('');
      expect(res.ms).toBeLessThan(2000);
    });

    it('un cuerpo grande por debajo del ritmo mínimo cierra el socket', async () => {
      await start({ guard: { minBodyWindowMs: 200, minBodyBytesPerSec: 1_000_000 } });
      const ana = await account('ana');
      const token = await sessionToken(ana.id);
      const port = await listen();
      const head =
        `POST /api/nodes/${UUID}/rotation HTTP/1.1\r\nHost: localhost\r\n` +
        `Cookie: fd_session=${token}\r\n` +
        'Content-Type: application/json\r\nX-Fd-Csrf: 1\r\nContent-Length: 2000000\r\n\r\n';
      const res = await rawRequest(port, head, Buffer.from('{"nodes":['), 3000);
      expect(res.closed).toBe(true);
      expect(res.data).toBe('');
      expect(res.ms).toBeLessThan(2000);
    });
  });

  // --- H2: limitador sin bloqueo global -----------------------------------------------------------

  describe('H2: el limitador por IP no falla cerrado', () => {
    it('20 000 /64 de un mismo /48 no dejan fuera a nadie más; el /48 sí se frena', async () => {
      const send = (ip: string) =>
        app.inject({
          method: 'POST',
          url: '/api/auth/login',
          headers: { 'content-type': 'application/json', 'x-fd-csrf': '1' },
          payload: '{}',
          remoteAddress: ip,
        });
      for (let i = 0; i < 20_000; i += 500) {
        await Promise.all(
          Array.from({ length: 500 }, (_, j) => send(`2001:db8:77:${(i + j).toString(16)}::1`)),
        );
      }
      // Una IP nueva (IPv4 u otro /48) sigue pasando el límite (400: cuerpo inválido, no 429).
      expect((await send('192.0.2.200')).statusCode).toBe(400);
      expect((await send('2001:db8:78:1::1')).statusCode).toBe(400);
      // Un /64 nuevo del /48 atacante: frenado por el segundo nivel.
      expect((await send('2001:db8:77:ffff::1')).statusCode).toBe(429);
    }, 120_000);

    it('nivel /48: cupo de 16 veces el de la regla repartido entre todos sus /64', async () => {
      await start({ limits: { preloginIp: { max: 2, windowMs: 60_000, perIp: true } } });
      const prelogin = (ip: string) =>
        new Client(app, ip).post('/api/auth/prelogin', { username: 'ana' });
      for (let i = 0; i < 32; i++) {
        expect((await prelogin(`2001:db8:5:${i.toString(16)}::9`)).statusCode).toBe(200);
      }
      expect((await prelogin('2001:db8:5:ff::9')).statusCode).toBe(429);
      expect((await prelogin('2001:db8:6:ff::9')).statusCode).toBe(200);
      // El /64 sigue con su propio cupo.
      const c = new Client(app, '2001:db8:9:1::1');
      expect((await c.post('/api/auth/prelogin', { username: 'ana' })).statusCode).toBe(200);
      expect((await c.post('/api/auth/prelogin', { username: 'ana' })).statusCode).toBe(200);
      expect((await c.post('/api/auth/prelogin', { username: 'ana' })).statusCode).toBe(429);
    });

    it('locks clear --all quita también los límites de ritmo por IP', async () => {
      await start({
        limits: { preloginIp: { max: 1, windowMs: 60_000, perIp: true } },
        accessModeRefreshMs: 30,
      });
      await new Promise((r) => setTimeout(r, 100));
      const c = new Client(app, '192.0.2.77');
      expect((await c.post('/api/auth/prelogin', { username: 'ana' })).statusCode).toBe(200);
      expect((await c.post('/api/auth/prelogin', { username: 'ana' })).statusCode).toBe(429);
      const value = { generation: 1, username: null, all: true, at: new Date().toISOString() };
      await handle.db
        .insert(instanceSettings)
        .values({ key: 'locks_clear', value })
        .onConflictDoUpdate({ target: instanceSettings.key, set: { value } });
      await new Promise((r) => setTimeout(r, 250));
      expect((await c.post('/api/auth/prelogin', { username: 'ana' })).statusCode).toBe(200);
    });
  });

  // --- L2/L5: cookie de dispositivo conocido -------------------------------------------------------

  describe('L2: cookie de dispositivo conocido revocable', () => {
    it('cerrar todas las sesiones invalida las cookies emitidas', async () => {
      await start({
        limits: { loginUser: { max: 2, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } } },
      });
      const ana = await account('ana');
      const device = new Client(app, '198.51.100.30');
      expect((await login(device, 'ana', ana.authKey)).json()).toEqual({ stage: 'full' });
      const cookie = device.deviceCookie;
      expect(cookie).toMatch(/^fd_device=/);
      for (let i = 0; i < 2; i++) {
        await login(new Client(app, `192.0.2.${i + 1}`), 'ana', randomBytes(32));
      }
      // Bloqueo por nombre: el dispositivo conocido entra igualmente.
      expect((await login(new Client(app, '192.0.2.50'), 'ana', ana.authKey)).statusCode).toBe(429);
      const again = new Client(app, '203.0.113.90');
      again.deviceCookie = cookie;
      expect((await login(again, 'ana', ana.authKey)).json()).toEqual({ stage: 'full' });
      // «Cerrar todas las sesiones» sube la época: la cookie vieja ya no vale.
      expect((await again.post('/api/auth/logout-all')).statusCode).toBe(204);
      const stale = new Client(app, '203.0.113.91');
      stale.deviceCookie = cookie;
      expect((await login(stale, 'ana', ana.authKey)).statusCode).toBe(429);
    });
  });

  // --- Avisos del estado ---------------------------------------------------------------------------

  describe('estado: avisos nuevos', () => {
    it('FD_TRUST_PROXY numérico y cuotas por encima del tope global', async () => {
      const { storage } = await makeStorage(handle, { maxBytes: 1_000_000_000 });
      await start({
        storage,
        config: { publicUrl: 'https://drive.example.test', trustProxy: 1 },
      });
      const root = await account('root', 'admin');
      const admin = await sessionFor(root.id);
      let ids = (await admin.get('/api/admin/status'))
        .json()
        .checks.map((c: { id: string }) => c.id);
      expect(ids).toContain('trust_proxy_hops');
      expect(ids).not.toContain('quota_overcommit');
      // Un usuario con la cuota por defecto (20 GB) supera el tope de 1 GB.
      await account('ana');
      ids = (await admin.get('/api/admin/status')).json().checks.map((c: { id: string }) => c.id);
      expect(ids).toContain('quota_overcommit');
      // Con una lista de IP/CIDR no hay aviso de proxy.
      await start({
        storage,
        config: { publicUrl: 'https://drive.example.test', trustProxy: ['172.16.0.0/12'] },
      });
      const admin2 = await sessionFor(root.id);
      ids = (await admin2.get('/api/admin/status')).json().checks.map((c: { id: string }) => c.id);
      expect(ids).not.toContain('trust_proxy_hops');
    });
  });

  // --- Revisión del PR #21 -------------------------------------------------------------------------

  describe('revisión: memoria y rutas sin guarda', () => {
    const anonHead = (path: string, extra: string) =>
      `POST ${path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n` +
      `X-Fd-Csrf: 1\r\n${extra}\r\n`;

    it('un cuerpo a una ruta inexistente se rechaza (404) sin leerlo, también en chunked', async () => {
      const port = await listen();
      const declared = await rawRequest(
        port,
        anonHead('/api/nope', 'Content-Length: 2000000\r\n'),
        Buffer.from('['),
        3000,
      );
      expect(declared.data).toMatch(/^HTTP\/1\.1 404/);
      expect(declared.data.toLowerCase()).toContain('connection: close');
      expect(declared.ms).toBeLessThan(2000);
      const chunked = await rawRequest(
        port,
        anonHead('/api/x1', 'Transfer-Encoding: chunked\r\n'),
        Buffer.from('1\r\n[\r\n'),
        3000,
      );
      expect(chunked.data).toMatch(/^HTTP\/1\.1 404/);
      expect(chunked.ms).toBeLessThan(2000);
    });

    it('un GET con cuerpo (web, estáticos, API) se rechaza sin leerlo', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/api/health',
        headers: { 'content-type': 'application/json', 'content-length': '5' },
        payload: '{"a":',
      });
      expect(res.statusCode).toBe(400);
      expect(res.headers.connection).toBe('close');
    });

    it('rotación: un JSON de muchos elementos se rechaza antes de JSON.parse', async () => {
      const ana = await account('ana');
      const c = await sessionFor(ana.id);
      // ≈ 3 MB de `{}`: 1 millón de elementos, por encima del tope de la rotación.
      const body = '[' + '{},'.repeat(1_000_000) + '{}]';
      const before = process.memoryUsage().heapUsed;
      const res = await c.req('POST', `/api/nodes/${UUID}/rotation`, undefined, {
        headers: { 'content-type': 'application/json' },
      });
      expect(res.statusCode).toBe(400); // sin cuerpo: el esquema lo rechaza
      const big = await app.inject({
        method: 'POST',
        url: `/api/nodes/${UUID}/rotation`,
        headers: {
          'content-type': 'application/json',
          'x-fd-csrf': '1',
          cookie: c.cookie!,
        },
        payload: body,
      });
      expect(big.statusCode).toBe(413);
      expect(big.json()).toEqual({ error: 'too_large' });
      // Analizarlo habría costado decenas de MB de montón.
      expect(process.memoryUsage().heapUsed - before).toBeLessThan(60 * 1024 * 1024);
      // En una ruta normal, el tope por defecto es mucho menor.
      const small = await c.post('/api/nodes', {
        list: Array.from({ length: 20_000 }, () => ({})),
      });
      expect(small.statusCode).toBe(413);
    });

    it('rotación: una a la vez por usuario (la segunda recibe 503 sin leer su cuerpo)', async () => {
      const ana = await account('ana');
      const token = await sessionToken(ana.id);
      const port = await listen();
      const head =
        `POST /api/nodes/${UUID}/rotation HTTP/1.1\r\nHost: localhost\r\n` +
        `Cookie: fd_session=${token}\r\n` +
        'Content-Type: application/json\r\nX-Fd-Csrf: 1\r\nContent-Length: 2000000\r\n\r\n';
      const first = rawRequest(port, head, Buffer.from('{"nodes":['), 1500);
      await new Promise((r) => setTimeout(r, 200));
      const second = await rawRequest(port, head, Buffer.from('{'), 1500);
      expect(second.data).toMatch(/^HTTP\/1\.1 503/);
      expect(second.data).toContain('server_busy');
      // Un cuerpo lento de otro usuario no ocupa el turno global: la rotación de bea se analiza.
      const bea = await account('bea');
      const other = await sessionFor(bea.id);
      const res = await other.post(`/api/nodes/${UUID}/rotation`, { nodes: [] });
      expect(res.statusCode).not.toBe(503);
      await first;
    });

    it('sockets sin sesión parados no agotan el presupuesto; tope por IP y plazo corto', async () => {
      await start({
        config: { trustProxy: ['127.0.0.1'], clientIpHeader: 'cf-connecting-ip' },
        guard: { anonBodyTimeoutMs: 1500 },
      });
      const port = await listen();
      const idle = (ip: string) =>
        rawRequest(
          port,
          anonHead('/api/auth/prelogin', `CF-Connecting-IP: ${ip}\r\nContent-Length: 65536\r\n`),
          Buffer.from('{'),
          2500,
        );
      // 150 sockets parados (de IP distintas) que declaran 64 KiB: no apartan nada.
      const held = Array.from({ length: 150 }, (_, i) => idle(`192.0.2.${i + 1}`));
      await new Promise((r) => setTimeout(r, 300));
      const res = await fetch(`http://127.0.0.1:${port}/api/auth/prelogin`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fd-csrf': '1',
          'cf-connecting-ip': '198.51.100.9',
        },
        body: '{"username":"ana"}',
      });
      expect(res.status).toBe(200);
      // Una misma IP no puede tener más de 4 cuerpos sin sesión a la vez.
      const sameIp = await Promise.all(Array.from({ length: 5 }, () => idle('203.0.113.250')));
      expect(sameIp.filter((r) => r.data.startsWith('HTTP/1.1 503'))).toHaveLength(1);
      // Y los parados se cortan al vencer el plazo de los cuerpos sin sesión.
      const results = await Promise.all(held);
      expect(results.every((r) => r.closed && r.data === '')).toBe(true);
    });

    it('nivel /48: un /64 ya frenado no gasta el cupo de sus vecinos', async () => {
      await start({ limits: { preloginIp: { max: 2, windowMs: 60_000, perIp: true } } });
      const c = new Client(app, '2a02:1:2:3::5');
      const codes: number[] = [];
      for (let i = 0; i < 200; i++) {
        codes.push((await c.post('/api/auth/prelogin', { username: 'bob' })).statusCode);
      }
      expect(codes.filter((x) => x === 200)).toHaveLength(2);
      const neighbour = new Client(app, '2a02:1:2:99::7');
      expect((await neighbour.post('/api/auth/prelogin', { username: 'bob' })).statusCode).toBe(
        200,
      );
    });
  });

  // --- Segunda revisión del PR #21 (stall2, drip, anonfill) ------------------------------------------

  describe('segunda revisión: bolsas, cuerpos parados y plazos', () => {
    /** Abre un socket, manda cabeceras y parte del cuerpo y lo deja parado. */
    function stalled(port: number, head: string, body: Buffer) {
      const socket = connect(port, '127.0.0.1');
      let data = '';
      const started = Date.now();
      const closed = new Promise<{ data: string; ms: number }>((resolve) => {
        socket.on('close', () => resolve({ data, ms: Date.now() - started }));
      });
      socket.on('error', () => undefined);
      socket.on('data', (chunk) => (data += chunk.toString('latin1')));
      socket.on('connect', () => {
        socket.write(head);
        if (body.length) socket.write(body);
      });
      return { socket, closed };
    }
    const userHead = (token: string, path: string, length: number) =>
      `POST ${path} HTTP/1.1\r\nHost: localhost\r\nCookie: fd_session=${token}\r\n` +
      `Content-Type: application/json\r\nX-Fd-Csrf: 1\r\nContent-Length: ${length}\r\n\r\n`;
    const anonHead = (ip: string, length: number) =>
      'POST /api/auth/login HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n' +
      `X-Fd-Csrf: 1\r\nCF-Connecting-IP: ${ip}\r\nContent-Length: ${length}\r\n\r\n`;
    const prelogin = (port: number, ip: string, cookie?: string) =>
      fetch(`http://127.0.0.1:${port}/api/auth/prelogin`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fd-csrf': '1',
          'cf-connecting-ip': ip,
          ...(cookie ? { cookie } : {}),
        },
        body: '{"username":"ana"}',
      });

    it('stall2: 3 cuentas con cuerpos parados no agotan la bolsa con sesión ni el login', async () => {
      await start({
        config: { trustProxy: ['127.0.0.1'], clientIpHeader: 'cf-connecting-ip' },
        // 3 cuentas en su tope (3 MiB) no llenan la bolsa (4 MiB).
        guard: { userPoolBytes: 4 * 1024 * 1024, perUserBytes: 1024 * 1024, stallMs: 1500 },
      });
      const port = await listen();
      const tokens: string[] = [];
      for (const name of ['ana', 'bea', 'cris', 'dani']) {
        tokens.push(await sessionToken((await account(name)).id));
      }
      // Cada una de las 3 primeras abre 3 sockets con 400 KB de un cuerpo de 512 KB y los para.
      const held = tokens
        .slice(0, 3)
        .flatMap((token) =>
          Array.from({ length: 3 }, () =>
            stalled(
              port,
              userHead(token, '/api/nodes', 512 * 1024),
              Buffer.alloc(400 * 1024, 0x20),
            ),
          ),
        );
      await new Promise((r) => setTimeout(r, 400));
      // El login sin sesión no comparte bolsa con los usuarios.
      expect((await prelogin(port, '198.51.100.30')).status).toBe(200);
      // Una cuarta cuenta todavía puede mandar cuerpos.
      const dani = await fetch(`http://127.0.0.1:${port}/api/nodes`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-fd-csrf': '1',
          cookie: `fd_session=${tokens[3]}`,
        },
        body: JSON.stringify({ pad: 'x'.repeat(100_000) }),
      });
      expect(dani.status).toBe(400);
      // Por usuario solo cabe un cuerpo así: los otros dos de cada cuenta recibieron 503.
      const results = await Promise.all(held.map((h) => h.closed));
      expect(results.filter((r) => r.data.startsWith('HTTP/1.1 503'))).toHaveLength(6);
      // Y los parados se cortan por falta de progreso, mucho antes del plazo de 30 s.
      const silent = results.filter((r) => r.data === '');
      expect(silent).toHaveLength(3);
      expect(Math.max(...silent.map((r) => r.ms))).toBeLessThan(5000);
    });

    it('drip: una rotación que gotea se corta al vencer su plazo total', async () => {
      await start({ guard: { bigBodyDeadlineMs: 1200, minBodyWindowMs: 60_000 } });
      const ana = await account('ana');
      const token = await sessionToken(ana.id);
      const port = await listen();
      const { socket, closed } = stalled(
        port,
        userHead(token, `/api/nodes/${UUID}/rotation`, 4_000_000),
        Buffer.alloc(1_000_000, 0x20),
      );
      const drip = setInterval(() => socket.write(Buffer.alloc(4096, 0x20)), 200);
      const res = await closed;
      clearInterval(drip);
      expect(res.data).toBe('');
      expect(res.ms).toBeGreaterThanOrEqual(1100);
      expect(res.ms).toBeLessThan(4000);
    });

    it('anonfill: los topes por IP se toman con el primer byte y los parados se cortan pronto', async () => {
      await start({
        config: { trustProxy: ['127.0.0.1'], clientIpHeader: 'cf-connecting-ip' },
        guard: { anonStallMs: 600 },
      });
      const port = await listen();
      // 4 sockets de una IP (un NAT) que solo mandan cabeceras no le quitan el sitio a nadie.
      const idle = Array.from({ length: 4 }, () =>
        stalled(port, anonHead('203.0.113.9', 64), Buffer.alloc(0)),
      );
      await new Promise((r) => setTimeout(r, 200));
      expect((await prelogin(port, '203.0.113.9')).status).toBe(200);
      // Con cuerpo parado sí ocupan sitio, pero sin bytes nuevos se cortan en < 3 s.
      const filling = Array.from({ length: 4 }, () =>
        stalled(port, anonHead('203.0.113.10', 64), Buffer.alloc(63, 0x20)),
      );
      await new Promise((r) => setTimeout(r, 200));
      expect((await prelogin(port, '203.0.113.10')).status).toBe(503);
      const cut = await Promise.all(filling.map((f) => f.closed));
      expect(Math.max(...cut.map((r) => r.ms))).toBeLessThan(3000);
      expect((await prelogin(port, '203.0.113.10')).status).toBe(200);
      for (const s of idle) s.socket.destroy();
    });

    it('una rotación inválida (rechazada al analizarla) también cuenta en sharesUser', async () => {
      await start({ limits: { sharesUser: { max: 2, windowMs: 60_000 } } });
      const ana = await account('ana');
      const c = await sessionFor(ana.id);
      const send = () =>
        app.inject({
          method: 'POST',
          url: `/api/nodes/${UUID}/rotation`,
          headers: { 'content-type': 'application/json', 'x-fd-csrf': '1', cookie: c.cookie! },
          payload: '{"nodes":[' + '{},'.repeat(900_000) + '{}]}',
        });
      expect((await send()).statusCode).toBe(413);
      expect((await send()).statusCode).toBe(413);
      expect((await send()).statusCode).toBe(429);
    });
  });
});
