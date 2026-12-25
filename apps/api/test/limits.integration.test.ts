import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { PassThrough } from 'node:stream';
import {
  KDF_V1,
  createEncryptStream,
  deriveContentKeys,
  deriveLinkKeys,
  encryptNodeMeta,
  encryptVersionMeta,
  generateKey,
  wrapContentKey,
  wrapLinkNodeKey,
  wrapLinkOwnerCopy,
  wrapNodeKey,
} from '@fers-drive/crypto';
import {
  type AdminMetrics,
  type LimitsPolicy,
  MBPS,
  UPLOAD_CHUNK_BYTES,
  chunkSpan,
  toBase64Url,
} from '@fers-drive/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { auditLog, nodes, sessions, usageMetrics, users } from '../src/db/schema.js';
import type { StorageService } from '../src/storage/service.js';
import {
  Client,
  OPEN_LIMITS,
  cutBeforeBegin,
  makeApp,
  makeStorage,
  truncateAll,
} from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function encryptBlob(plain: Uint8Array) {
  const cvk = generateKey();
  const blobId = randomUUID();
  const keys = await deriveContentKeys(cvk, blobId);
  const stream = new Blob([plain]).stream().pipeThrough(createEncryptStream(keys));
  const blob = new Uint8Array(await new Response(stream).arrayBuffer());
  const encVmeta = await encryptVersionMeta(cvk, blobId, { size: plain.byteLength });
  return { cvk, blobId, blob, encVmeta, header: blob.subarray(0, 64) };
}
type Encrypted = Awaited<ReturnType<typeof encryptBlob>>;

interface TestUser {
  id: string;
  username: string;
  rootId: string;
  rootNk: Uint8Array;
  client: Client;
}

describe.skipIf(!hasDb)('límites de uso, protección del servidor y métricas (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let storage: StorageService;
  let root: string;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 8 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });

  async function start(policy: LimitsPolicy = OPEN_LIMITS) {
    await truncateAll(handle);
    ({ storage, root } = await makeStorage(handle));
    app = await makeApp(handle, { storage, limitsPolicy: policy });
  }
  beforeEach(async () => start());
  afterEach(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function user(username: string, role: 'user' | 'admin' = 'user'): Promise<TestUser> {
    const id = randomUUID();
    const rootId = randomUUID();
    const rootNk = generateKey();
    await handle.db
      .insert(users)
      .values({ id, username, role, status: 'active', totpEnabled: role === 'admin' });
    await handle.db.insert(nodes).values({
      id: rootId,
      ownerId: id,
      type: 'folder',
      encMeta: Buffer.from(await encryptNodeMeta(rootNk, rootId, { name: 'Mi unidad' })),
      wrappedKey: randomBytes(74),
      wrapKind: 'master',
    });
    const { token, hash } = randomToken();
    await handle.db.insert(sessions).values({
      userId: id,
      tokenHash: hash,
      stage: 'full',
      sessionSecret: randomBytes(32),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const client = new Client(app);
    client.cookie = `fd_session=${token}`;
    return { id, username, rootId, rootNk, client };
  }

  /** Alta de un archivo (sin subir trozos). */
  async function createFile(u: TestUser, plain: Uint8Array) {
    const id = randomUUID();
    const nk = generateKey();
    const enc = await encryptBlob(plain);
    const versionId = randomUUID();
    const res = await u.client.post('/api/files', {
      id,
      parentId: u.rootId,
      encMeta: b(await encryptNodeMeta(nk, id, { name: `a-${id.slice(0, 4)}` })),
      wrappedKey: b(await wrapNodeKey(u.rootNk, nk, { childId: id, parentId: u.rootId, epoch: 0 })),
      version: {
        id: versionId,
        blobId: enc.blobId,
        wrappedCvk: b(await wrapContentKey(nk, enc.cvk, { versionId, nodeId: id, epoch: 0 })),
        encVmeta: b(enc.encVmeta),
        cipherSize: enc.blob.byteLength,
        header: b(enc.header),
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().upload as { id: string; totalChunks: number };
    return { id, nk, versionId, enc, upload };
  }

  function putChunks(u: TestUser, uploadId: string, enc: Encrypted, from: number, count: number) {
    const span = chunkSpan(enc.blob.byteLength, from, count);
    const body = enc.blob.subarray(span.start, span.end);
    return u.client.req(
      'PUT',
      `/api/uploads/${uploadId}/chunks?from=${from}&count=${count}`,
      Buffer.from(body),
      { headers: { 'content-type': 'application/octet-stream', 'x-fd-sha256': sha(body) } },
    );
  }

  /** PUT de un trozo con un cuerpo que se envía a mano (para mantenerlo en vuelo). */
  function slowPut(u: TestUser, uploadId: string, enc: Encrypted, from: number) {
    const span = chunkSpan(enc.blob.byteLength, from, 1);
    const body = Buffer.from(enc.blob.subarray(span.start, span.end));
    const stream = new PassThrough();
    const response = app.inject({
      method: 'PUT',
      url: `/api/uploads/${uploadId}/chunks?from=${from}&count=1`,
      payload: stream,
      headers: {
        cookie: u.client.cookie!,
        'x-fd-csrf': '1',
        'content-type': 'application/octet-stream',
        'content-length': String(body.length),
        'x-fd-sha256': sha(body),
      },
    });
    stream.write(body.subarray(0, 1000));
    return { response, finish: () => stream.end(body.subarray(1000)) };
  }

  async function uploaded(u: TestUser, plain: Uint8Array) {
    const f = await createFile(u, plain);
    for (let i = 0; i < f.upload.totalChunks; i++) {
      const res = await putChunks(u, f.upload.id, f.enc, i, 1);
      expect(res.statusCode, res.body).toBe(200);
    }
    expect((await u.client.post(`/api/uploads/${f.upload.id}/complete`)).statusCode).toBe(200);
    return f;
  }

  const tick = () => new Promise((r) => setTimeout(r, 50));

  it('peticiones por minuto: override en caliente, 429 con Retry-After y vuelta atrás', async () => {
    const admin = await user('root', 'admin');
    const ana = await user('ana');
    for (let i = 0; i < 40; i++)
      expect((await ana.client.get('/api/uploads')).statusCode).toBe(200);

    const set = await admin.client.req('PUT', `/api/admin/users/${ana.id}/limits`, {
      requestsPerMinute: 30,
    });
    expect(set.statusCode, set.body).toBe(200);
    expect(set.json().limits.requestsPerMinute).toBe(30);
    // Rige desde la siguiente petición, sin reiniciar.
    let limited;
    for (let i = 0; i < 31; i++) limited = await ana.client.get('/api/uploads');
    expect(limited!.statusCode).toBe(429);
    expect(limited!.json()).toMatchObject({ error: 'rate_limited', limit: 'requests' });
    expect(Number(limited!.headers['retry-after'])).toBeGreaterThan(0);
    // Otro usuario no se ve afectado; el admin no tiene límites.
    const beto = await user('beto');
    expect((await beto.client.get('/api/uploads')).statusCode).toBe(200);

    // Quitar el override: vuelve a los valores por defecto (aquí, sin límite).
    expect(
      (await admin.client.req('PUT', `/api/admin/users/${ana.id}/limits`, {})).statusCode,
    ).toBe(200);
    expect((await ana.client.get('/api/uploads')).statusCode).toBe(200);

    // Auditoría del cambio, sin datos sensibles.
    const audits = await handle.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'user_limits_updated'));
    expect(audits).toHaveLength(2);
    expect(audits[0]!.details).toEqual({ requestsPerMinute: 30 });
    expect(audits[1]!.details).toEqual({ requestsPerMinute: 'default' });
  });

  it('valores por defecto en caliente; el admin sin límites salvo override', async () => {
    const admin = await user('root', 'admin');
    const ana = await user('ana');
    const res = await admin.client.req('PUT', '/api/admin/limits', {
      defaults: { ...OPEN_LIMITS.defaults, nodeCreatesPerMinute: 1 },
      global: OPEN_LIMITS.global,
      anon: OPEN_LIMITS.anon,
    });
    expect(res.statusCode, res.body).toBe(200);
    const folder = (u: TestUser) =>
      u.client.post('/api/nodes', {
        id: randomUUID(),
        parentId: u.rootId,
        encMeta: b(randomBytes(106)),
        wrappedKey: b(randomBytes(74)),
      });
    expect((await folder(ana)).statusCode).toBe(201);
    const second = await folder(ana);
    expect(second.statusCode).toBe(429);
    expect(second.json()).toMatchObject({ error: 'rate_limited', limit: 'nodes' });
    // El admin no hereda los valores por defecto.
    expect((await folder(admin)).statusCode).toBe(201);
    expect((await folder(admin)).statusCode).toBe(201);
    const [audit] = await handle.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'limits_updated'));
    expect(audit!.details).toEqual({ 'defaults.nodeCreatesPerMinute': 1 });
    // Validación: un valor absurdo se rechaza.
    const bad = await admin.client.req('PUT', '/api/admin/limits', {
      defaults: { ...OPEN_LIMITS.defaults, uploadConcurrency: 0 },
      global: OPEN_LIMITS.global,
      anon: OPEN_LIMITS.anon,
    });
    expect(bad.statusCode).toBe(400);
    // Solo el admin.
    expect((await ana.client.get('/api/admin/limits')).statusCode).toBe(403);
    expect((await ana.client.req('PUT', `/api/admin/users/${ana.id}/limits`, {})).statusCode).toBe(
      403,
    );
  });

  it('subidas simultáneas: 429 upload_concurrency con Retry-After y libera el hueco al terminar', async () => {
    const admin = await user('root', 'admin');
    const ana = await user('ana');
    await admin.client.req('PUT', `/api/admin/users/${ana.id}/limits`, { uploadConcurrency: 1 });
    const one = await createFile(ana, randomBytes(1000));
    const two = await createFile(ana, randomBytes(1000));
    const slow = slowPut(ana, one.upload.id, one.enc, 0);
    await tick();
    expect(app.usage!.activeUploads(ana.id)).toBe(1);
    const blocked = await putChunks(ana, two.upload.id, two.enc, 0, 1);
    expect(blocked.statusCode).toBe(429);
    expect(blocked.json()).toMatchObject({ error: 'upload_concurrency', retryAfter: 2 });
    expect(blocked.headers['retry-after']).toBe('2');
    slow.finish();
    expect((await slow.response).statusCode).toBe(200);
    expect(app.usage!.activeUploads(ana.id)).toBe(0);
    expect((await putChunks(ana, two.upload.id, two.enc, 0, 1)).statusCode).toBe(200);
    // Las métricas cuentan el 429 recibido.
    const metrics = (await admin.client.get('/api/admin/metrics')).json() as AdminMetrics;
    const row = metrics.users.find((u) => u.id === ana.id)!;
    expect(row.windows.hour.limited).toBe(1);
    expect(row.override).toEqual({ uploadConcurrency: 1 });
  });

  it('ancho de banda por usuario en streaming, en caliente y medido', async () => {
    const admin = await user('root', 'admin');
    const ana = await user('ana');
    // 1 MB/s de subida y bajada (ráfaga de 512 KiB).
    await admin.client.req('PUT', `/api/admin/users/${ana.id}/limits`, {
      uploadBytesPerSec: 1_000_000,
      downloadBytesPerSec: 1_000_000,
    });
    const plain = randomBytes(2 * UPLOAD_CHUNK_BYTES);
    const f = await createFile(ana, plain);
    let t0 = Date.now();
    for (let i = 0; i < f.upload.totalChunks; i++) {
      expect((await putChunks(ana, f.upload.id, f.enc, i, 1)).statusCode).toBe(200);
    }
    const upMs = Date.now() - t0;
    // ≈ (2,1 MB − 0,5 MB de ráfaga) / 1 MB/s ≈ 1,6 s.
    expect(upMs).toBeGreaterThan(1200);
    expect((await ana.client.post(`/api/uploads/${f.upload.id}/complete`)).statusCode).toBe(200);

    t0 = Date.now();
    const down = await ana.client.get(`/api/blobs/${f.versionId}`);
    const downMs = Date.now() - t0;
    expect(down.statusCode).toBe(200);
    expect(down.rawPayload.byteLength).toBe(f.enc.blob.byteLength);
    expect(Buffer.from(down.rawPayload).equals(Buffer.from(f.enc.blob))).toBe(true);
    expect(downMs).toBeGreaterThan(1200);

    // Quitar el límite en caliente: la siguiente descarga va sin esperas.
    await admin.client.req('PUT', `/api/admin/users/${ana.id}/limits`, {
      uploadBytesPerSec: null,
      downloadBytesPerSec: null,
    });
    t0 = Date.now();
    expect((await ana.client.get(`/api/blobs/${f.versionId}`)).statusCode).toBe(200);
    expect(Date.now() - t0).toBeLessThan(800);

    // Métricas: bytes subidos y bajados (cifrados), sin nada más.
    const metrics = (await admin.client.get('/api/admin/metrics')).json() as AdminMetrics;
    const row = metrics.users.find((u) => u.id === ana.id)!;
    expect(row.windows.hour.bytesUp).toBe(f.enc.blob.byteLength - 64);
    expect(row.windows.day.bytesDown).toBe(2 * f.enc.blob.byteLength);
    expect(metrics.global.windows.hour.bytesDown).toBe(2 * f.enc.blob.byteLength);
  });

  it('tope global de transferencias: espera turno y después 429 server_busy', async () => {
    await app.close();
    await start({
      ...OPEN_LIMITS,
      global: { ...OPEN_LIMITS.global, maxConcurrentTransfers: 1, queueTimeoutSec: 1 },
    });
    const ana = await user('ana');
    const beto = await user('beto');
    const f = await uploaded(beto, randomBytes(500));
    const g = await createFile(ana, randomBytes(1000));
    const slow = slowPut(ana, g.upload.id, g.enc, 0);
    await tick();
    const t0 = Date.now();
    const busy = await beto.client.get(`/api/blobs/${f.versionId}`);
    expect(busy.statusCode).toBe(429);
    expect(busy.json()).toMatchObject({ error: 'server_busy', retryAfter: 5 });
    expect(busy.headers['retry-after']).toBe('5');
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
    // Con un turno a la espera, al liberarse el hueco lo recibe.
    const waiting = beto.client.get(`/api/blobs/${f.versionId}`);
    await tick();
    expect(app.usage!.stats().queuedTransfers).toBe(1);
    slow.finish();
    expect((await slow.response).statusCode).toBe(200);
    expect((await waiting).statusCode).toBe(200);
    expect(app.usage!.stats()).toMatchObject({ activeTransfers: 0, queuedTransfers: 0 });
  });

  it('deshabilitar en caliente: la siguiente petición sin sesión y la transferencia en curso se corta', async () => {
    const admin = await user('root', 'admin');
    const ana = await user('ana');
    const f = await createFile(ana, randomBytes(1000));
    const slow = slowPut(ana, f.upload.id, f.enc, 0);
    await tick();
    expect(app.usage!.activeTransfers(ana.id)).toBe(1);
    const res = await admin.client.post(`/api/admin/users/${ana.id}/disable`);
    expect(res.statusCode).toBe(200);
    // El corte no espera al resto del cuerpo: la respuesta llega ya.
    expect((await slow.response).statusCode).toBe(401);
    expect(app.usage!.activeTransfers(ana.id)).toBe(0);
    expect((await ana.client.get('/api/uploads')).statusCode).toBe(401);
  });

  it('tráfico anónimo: tope por enlace y enlaces vigentes por usuario', async () => {
    const admin = await user('root', 'admin');
    const ana = await user('ana');
    const f = await uploaded(ana, randomBytes(UPLOAD_CHUNK_BYTES + 100));
    await admin.client.req('PUT', '/api/admin/limits', {
      defaults: { ...OPEN_LIMITS.defaults, maxActiveLinks: 1 },
      global: OPEN_LIMITS.global,
      anon: { ...OPEN_LIMITS.anon, perLinkBytesPerSec: 500_000 },
    });
    const link = async () => {
      const id = randomUUID();
      const linkSecret = generateKey();
      const keys = await deriveLinkKeys(linkSecret);
      const mk = generateKey();
      const res = await ana.client.post(`/api/nodes/${f.id}/links`, {
        id,
        keyEpoch: 0,
        wrappedNk: b(await wrapLinkNodeKey(keys.kLink, f.nk, { linkId: id, nodeId: f.id })),
        ownerCopy: b(
          await wrapLinkOwnerCopy(
            mk,
            { linkSecret, kLink: keys.kLink },
            { linkId: id, nodeId: f.id, epoch: 0 },
          ),
        ),
        linkAuth: b(keys.linkAuth),
        password: null,
        expiresAt: null,
        maxDownloads: null,
      });
      return { id, keys, res };
    };
    void KDF_V1;
    const first = await link();
    expect(first.res.statusCode, first.res.body).toBe(201);
    const second = await link();
    expect(second.res.statusCode).toBe(409);
    expect(second.res.json()).toMatchObject({ error: 'link_limit' });

    const visitor = new Client(app, '198.51.100.7');
    const session = await visitor.post(`/api/public/links/${first.id}/session`, {
      linkAuth: b(first.keys.linkAuth),
    });
    expect(session.statusCode, session.body).toBe(200);
    const token = session.json().token as string;
    const t0 = Date.now();
    const blob = await visitor.req(
      'GET',
      `/api/public/links/${first.id}/blobs/${f.versionId}`,
      undefined,
      {
        headers: { 'x-fd-link-token': token },
      },
    );
    expect(blob.statusCode, blob.body).toBe(200);
    // ≈ (1,1 MB − 256 KiB de ráfaga) / 0,5 MB/s ≈ 1,6 s.
    expect(Date.now() - t0).toBeGreaterThan(1200);
    const metrics = (await admin.client.get('/api/admin/metrics')).json() as AdminMetrics;
    expect(metrics.global.anon.hour.bytesDown).toBe(f.enc.blob.byteLength);
  });

  it('cliente cortado antes de admitir la transferencia: en cada ruta el hueco vuelve a 0', async () => {
    await app.close();
    await start({
      ...OPEN_LIMITS,
      defaults: { ...OPEN_LIMITS.defaults, maxConcurrentTransfers: 1, uploadConcurrency: 1 },
      global: { ...OPEN_LIMITS.global, maxConcurrentTransfers: 1, queueTimeoutSec: 1 },
      anon: { ...OPEN_LIMITS.anon, perLinkConcurrentTransfers: 1 },
    });
    const ana = await user('ana');
    const f = await uploaded(ana, randomBytes(UPLOAD_CHUNK_BYTES + 100));
    const g = await createFile(ana, randomBytes(1000));
    const span = chunkSpan(g.enc.blob.byteLength, 0, 1);
    const chunk = Buffer.from(g.enc.blob.subarray(span.start, span.end));
    const cookie = ana.client.cookie!;
    const idle = { activeTransfers: 0, queuedTransfers: 0, anonActiveTransfers: 0 };
    // Bajada de un blob.
    expect(
      await cutBeforeBegin(app, {
        method: 'GET',
        url: `/api/blobs/${f.versionId}`,
        headers: { cookie },
      }),
    ).toMatchObject(idle);
    // Trozos de una subida (con parte del cuerpo enviada).
    expect(
      await cutBeforeBegin(app, {
        method: 'PUT',
        url: `/api/uploads/${g.upload.id}/chunks?from=0&count=1`,
        headers: {
          cookie,
          'content-type': 'application/octet-stream',
          'x-fd-sha256': sha(chunk),
        },
        body: chunk,
      }),
    ).toMatchObject(idle);
    expect(app.usage!.activeUploads(ana.id)).toBe(0);
    // Miniatura (cuerpo pequeño ya recibido) y su bajada.
    expect(
      await cutBeforeBegin(app, {
        method: 'PUT',
        url: `/api/versions/${f.versionId}/derivatives/thumb`,
        headers: { cookie, 'content-type': 'application/octet-stream' },
        body: randomBytes(2000),
      }),
    ).toMatchObject(idle);
    // Bajada anónima por un enlace.
    const linkId = randomUUID();
    const linkSecret = generateKey();
    const keys = await deriveLinkKeys(linkSecret);
    const created = await ana.client.post(`/api/nodes/${f.id}/links`, {
      id: linkId,
      keyEpoch: 0,
      wrappedNk: b(await wrapLinkNodeKey(keys.kLink, f.nk, { linkId, nodeId: f.id })),
      ownerCopy: b(
        await wrapLinkOwnerCopy(
          generateKey(),
          { linkSecret, kLink: keys.kLink },
          { linkId, nodeId: f.id, epoch: 0 },
        ),
      ),
      linkAuth: b(keys.linkAuth),
      password: null,
      expiresAt: null,
      maxDownloads: null,
    });
    expect(created.statusCode, created.body).toBe(201);
    const visitor = new Client(app, '198.51.100.9');
    const token = (
      await visitor.post(`/api/public/links/${linkId}/session`, { linkAuth: b(keys.linkAuth) })
    ).json().token as string;
    expect(
      await cutBeforeBegin(app, {
        method: 'GET',
        url: `/api/public/links/${linkId}/blobs/${f.versionId}`,
        headers: { 'x-fd-link-token': token },
      }),
    ).toMatchObject(idle);
    // Con todos los topes a 1, lo legítimo pasa después: nada quedó ocupado.
    expect((await ana.client.get(`/api/blobs/${f.versionId}`)).statusCode).toBe(200);
    expect((await putChunks(ana, g.upload.id, g.enc, 0, 1)).statusCode).toBe(200);
    const pub = await visitor.req(
      'GET',
      `/api/public/links/${linkId}/blobs/${f.versionId}`,
      undefined,
      {
        headers: { 'x-fd-link-token': token },
      },
    );
    expect(pub.statusCode, pub.body).toBe(200);
  });

  it('copia en el servidor: cuenta en la cubeta de subida; con deuda, 429 limit copy', async () => {
    const beto = await user('beto');
    const src = await uploaded(beto, randomBytes(UPLOAD_CHUNK_BYTES + 5));
    // Tope de subida en caliente (tras subir sin topes).
    await app.usage!.store.setUser(beto.id, { uploadBytesPerSec: 100_000 });
    const copy = async () => {
      const id = randomUUID();
      const nk = generateKey();
      const versionId = randomUUID();
      return beto.client.post(`/api/nodes/${src.id}/copy`, {
        id,
        parentId: beto.rootId,
        encMeta: b(await encryptNodeMeta(nk, id, { name: `c-${id.slice(0, 4)}` })),
        wrappedKey: b(
          await wrapNodeKey(beto.rootNk, nk, { childId: id, parentId: beto.rootId, epoch: 0 }),
        ),
        versionId,
        wrappedCvk: b(await wrapContentKey(nk, src.enc.cvk, { versionId, nodeId: id, epoch: 0 })),
      });
    };
    const first = await copy();
    expect(first.statusCode, first.body).toBe(201);
    const second = await copy();
    expect(second.statusCode).toBe(429);
    expect(second.json()).toMatchObject({ error: 'rate_limited', limit: 'copy' });
    expect(Number(second.headers['retry-after'])).toBeGreaterThan(0);
  });

  it('métricas: persistidas por hora, sin datos sensibles; abuso por umbral de 429', async () => {
    await app.close();
    await start({ ...OPEN_LIMITS, global: { ...OPEN_LIMITS.global, abuseRateLimitedPerHour: 3 } });
    const admin = await user('root', 'admin');
    const ana = await user('ana');
    const f = await uploaded(ana, randomBytes(3000));
    await admin.client.req('PUT', `/api/admin/users/${ana.id}/limits`, { requestsPerMinute: 30 });
    for (let i = 0; i < 40; i++) await ana.client.get('/api/uploads');
    await app.usage!.metrics.flush();
    const rows = await handle.db.select().from(usageMetrics);
    expect(rows.map((r) => r.subject).sort()).toEqual([admin.id, ana.id].sort());
    const anaRow = rows.find((r) => r.subject === ana.id)!;
    expect(Number(anaRow.bytesUp)).toBe(f.enc.blob.byteLength - 64);
    expect(Number(anaRow.limited)).toBeGreaterThanOrEqual(3);
    // Columnas: solo contadores.
    expect(Object.keys(anaRow).sort()).toEqual(
      ['bytesDown', 'bytesUp', 'hour', 'limited', 'requests', 'subject'].sort(),
    );
    const [u] = await handle.db.select().from(users).where(eq(users.id, ana.id));
    expect(u!.lastActiveAt).not.toBeNull();

    const res = await admin.client.get('/api/admin/metrics');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const metrics = res.json() as AdminMetrics;
    const text = JSON.stringify(metrics);
    // Nada de ids de nodos o versiones, ni IP, ni rutas.
    for (const secret of [f.id, f.versionId, f.upload.id, ana.rootId, '203.0.113.10', '/api/']) {
      expect(text).not.toContain(secret);
    }
    const row = metrics.users.find((x) => x.id === ana.id)!;
    expect(row.series).toHaveLength(24);
    expect(row.windows.day.requests).toBeGreaterThan(40);
    expect(row.usedBytes).toBe(f.enc.blob.byteLength);
    expect(row.lastActiveAt).not.toBeNull();
    // Evento de abuso (una vez por hora) visible en el panel.
    const abuse = metrics.abuse.filter((e) => e.event === 'abuse_rate_limited');
    expect(abuse).toHaveLength(1);
    expect(abuse[0]).toMatchObject({ username: 'ana' });
    expect(abuse[0]!.count).toBeGreaterThanOrEqual(3);
  });

  it('/metrics de Prometheus solo con token', async () => {
    // Sin token configurado: siempre 404.
    expect((await app.inject({ url: '/metrics' })).statusCode).toBe(404);
    await app.close();
    const token = 'm'.repeat(40);
    ({ storage, root } = await makeStorage(handle));
    app = await makeApp(handle, {
      storage,
      config: {
        protection: {
          maxConnections: 512,
          requestTimeoutMs: 300_000,
          headersTimeoutMs: 30_000,
          connectionTimeoutMs: 120_000,
          globalUploadBytesPerSec: null,
          globalDownloadBytesPerSec: null,
          maxConcurrentTransfers: 64,
          metricsToken: token,
          bodyTimeoutMs: 30_000,
          minBodyBytesPerSec: 8192,
          argon2Concurrency: 2,
        },
      },
    });
    expect((await app.inject({ url: '/metrics' })).statusCode).toBe(404);
    expect(
      (await app.inject({ url: '/metrics', headers: { authorization: 'Bearer nope' } })).statusCode,
    ).toBe(404);
    const ok = await app.inject({ url: '/metrics', headers: { authorization: `Bearer ${token}` } });
    expect(ok.statusCode).toBe(200);
    expect(ok.body).toContain('fd_transfers_active 0');
    expect(ok.body).not.toMatch(/user|[0-9a-f]{8}-[0-9a-f]{4}/);
    // Topes del servidor aplicados al socket HTTP.
    expect(app.server.maxConnections).toBe(512);
    expect(app.server.headersTimeout).toBe(30_000);
    expect(app.server.requestTimeout).toBe(300_000);
  });

  it('rendimiento: sin límites, el limitador no frena la subida (> 100 Mbps)', async () => {
    const ana = await user('ana');
    // 32 MiB en 4 peticiones de 8 trozos.
    const plain = randomBytes(32 * UPLOAD_CHUNK_BYTES - 100);
    const f = await createFile(ana, plain);
    const t0 = process.hrtime.bigint();
    for (let i = 0; i < f.upload.totalChunks; i += 8) {
      const res = await putChunks(
        ana,
        f.upload.id,
        f.enc,
        i,
        Math.min(8, f.upload.totalChunks - i),
      );
      expect(res.statusCode, res.body).toBe(200);
    }
    const seconds = Number(process.hrtime.bigint() - t0) / 1e9;
    const mbps = (f.enc.blob.byteLength * 8) / seconds / 1e6;
    console.info(
      `[medición] subida sin límites: ${mbps.toFixed(0)} Mbps (${seconds.toFixed(2)} s)`,
    );
    expect(mbps).toBeGreaterThan(100);
    void MBPS;
  });
});
