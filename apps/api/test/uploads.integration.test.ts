import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { join } from 'node:path';
import {
  createDecryptStream,
  createEncryptStream,
  deriveContentKeys,
  encryptVersionMeta,
  generateKey,
} from '@fers-drive/crypto';
import { UPLOAD_CHUNK_BYTES, chunkSpan, cipherSizeForPlain, toBase64Url } from '@fers-drive/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { auditLog, fileVersions, nodes, sessions, uploads, users } from '../src/db/schema.js';
import { objectRelPath } from '../src/storage/paths.js';
import type { StorageService } from '../src/storage/service.js';
import { validateHeader } from '../src/uploads.js';
import { Client, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;
const wrapped = () => b(randomBytes(74));
const meta = (n = 106) => b(randomBytes(n));

interface TestUser {
  id: string;
  rootId: string;
  client: Client;
}

/** Blob cifrado real (formato v1) de `plain`, como lo produce el worker de la web. */
async function encryptBlob(plain: Uint8Array) {
  const cvk = generateKey();
  const blobId = randomUUID();
  const keys = await deriveContentKeys(cvk, blobId);
  const stream = new Blob([plain]).stream().pipeThrough(createEncryptStream(keys));
  const blob = new Uint8Array(await new Response(stream).arrayBuffer());
  const encVmeta = await encryptVersionMeta(cvk, blobId, { size: plain.byteLength });
  return { cvk, blobId, keys, blob, encVmeta, header: blob.subarray(0, 64) };
}

type Encrypted = Awaited<ReturnType<typeof encryptBlob>>;

const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

describe.skipIf(!hasDb)('subidas, descargas y copia (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let storage: StorageService;
  let root: string;
  let clock = Date.now();

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 6 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });

  async function setup(opts: Parameters<typeof makeStorage>[1] = {}, uploadLimits = {}) {
    await truncateAll(handle);
    clock = Date.now();
    ({ storage, root } = await makeStorage(handle, opts));
    app = await makeApp(handle, { storage, now: () => clock, uploadLimits });
  }

  beforeEach(async () => setup());
  afterEach(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function user(username: string, role: 'user' | 'admin' = 'user'): Promise<TestUser> {
    const id = randomUUID();
    const rootId = randomUUID();
    await handle.db
      .insert(users)
      .values({ id, username, role, status: 'active', totpEnabled: role === 'admin' });
    await handle.db.insert(nodes).values({
      id: rootId,
      ownerId: id,
      type: 'folder',
      encMeta: randomBytes(106),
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
    return { id, rootId, client };
  }

  function versionBody(enc: Encrypted, overrides: Record<string, unknown> = {}) {
    return {
      id: randomUUID(),
      blobId: enc.blobId,
      wrappedCvk: wrapped(),
      encVmeta: b(enc.encVmeta),
      cipherSize: enc.blob.byteLength,
      header: b(enc.header),
      ...overrides,
    };
  }

  async function createFile(u: TestUser, enc: Encrypted, parentId = u.rootId) {
    const nodeId = randomUUID();
    const version = versionBody(enc);
    const res = await u.client.post('/api/files', {
      id: nodeId,
      parentId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version,
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as {
      node: { id: string; currentVersionId: string | null };
      upload: { id: string; totalChunks: number; received: [number, number][]; versionId: string };
    };
    return { nodeId, versionId: version.id, upload: body.upload, node: body.node };
  }

  function putChunks(
    u: TestUser,
    uploadId: string,
    enc: Encrypted,
    from: number,
    count: number,
    opts: { body?: Uint8Array; sha?: string } = {},
  ) {
    const span = chunkSpan(enc.blob.byteLength, from, count);
    const body = opts.body ?? enc.blob.subarray(span.start, span.end);
    return u.client.req(
      'PUT',
      `/api/uploads/${uploadId}/chunks?from=${from}&count=${count}`,
      Buffer.from(body),
      {
        headers: {
          'content-type': 'application/octet-stream',
          'x-fd-sha256': opts.sha ?? sha(body),
        },
      },
    );
  }

  async function uploadAll(u: TestUser, uploadId: string, enc: Encrypted, total: number) {
    for (let i = 0; i < total; i++) {
      const res = await putChunks(u, uploadId, enc, i, 1);
      expect(res.statusCode, res.body).toBe(200);
    }
  }

  async function download(u: TestUser, versionId: string, range?: string) {
    return u.client.req('GET', `/api/blobs/${versionId}`, undefined, {
      headers: range ? { range } : {},
    });
  }

  async function decrypt(enc: Encrypted, blob: Uint8Array) {
    const stream = new Blob([blob]).stream().pipeThrough(createDecryptStream(enc.keys));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  async function temps() {
    return existsSync(join(root, 'tmp')) ? readdir(join(root, 'tmp')) : [];
  }

  it('sube un archivo por trozos fuera de orden y en paralelo, lo completa y se descarga', async () => {
    const a = await user('ana');
    const plain = randomBytes(2 * UPLOAD_CHUNK_BYTES + 12345);
    const enc = await encryptBlob(plain);
    expect(enc.blob.byteLength).toBe(cipherSizeForPlain(plain.byteLength));
    const { nodeId, versionId, upload, node } = await createFile(a, enc);
    expect(upload.totalChunks).toBe(3);
    expect(node.currentVersionId).toBeNull();
    expect(await temps()).toHaveLength(1);

    // Último trozo primero; luego los otros dos a la vez.
    expect((await putChunks(a, upload.id, enc, 2, 1)).statusCode).toBe(200);
    const [r0, r1] = await Promise.all([
      putChunks(a, upload.id, enc, 0, 1),
      putChunks(a, upload.id, enc, 1, 1),
    ]);
    expect(r0.statusCode, r0.body).toBe(200);
    expect(r1.statusCode, r1.body).toBe(200);
    const state = await a.client.get(`/api/uploads/${upload.id}`);
    expect(state.json().received).toEqual([[0, 3]]);

    const done = await a.client.post(`/api/uploads/${upload.id}/complete`);
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().node.currentVersionId).toBe(versionId);
    expect(done.json().node.cipherBytes).toBe(enc.blob.byteLength);
    expect(await temps()).toHaveLength(0);
    expect(existsSync(join(root, objectRelPath(versionId)))).toBe(true);
    expect(await handle.db.select().from(uploads)).toHaveLength(0);

    const res = await download(a, versionId);
    expect(res.statusCode).toBe(200);
    expect(await decrypt(enc, res.rawPayload)).toEqual(new Uint8Array(plain));

    // Range: el segundo trozo cifrado exacto.
    const span = chunkSpan(enc.blob.byteLength, 1, 1);
    const part = await download(a, versionId, `bytes=${span.start}-${span.end - 1}`);
    expect(part.statusCode).toBe(206);
    expect(
      Buffer.compare(part.rawPayload, Buffer.from(enc.blob.subarray(span.start, span.end))),
    ).toBe(0);

    const versions = await a.client.get(`/api/nodes/${nodeId}/versions`);
    expect(versions.json()).toHaveLength(1);
    expect(versions.json()[0].blobId).toBe(enc.blobId);

    // Ya completada: ni trozos ni completar ni cancelar.
    expect((await putChunks(a, upload.id, enc, 0, 1)).statusCode).toBe(404);
    expect((await a.client.post(`/api/uploads/${upload.id}/complete`)).statusCode).toBe(404);
  });

  it('archivo vacío: un único trozo final vacío', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(new Uint8Array(0));
    const { upload, versionId } = await createFile(a, enc);
    expect(upload.totalChunks).toBe(1);
    await uploadAll(a, upload.id, enc, 1);
    expect((await a.client.post(`/api/uploads/${upload.id}/complete`)).statusCode).toBe(200);
    expect(await decrypt(enc, (await download(a, versionId)).rawPayload)).toEqual(
      new Uint8Array(0),
    );
  });

  it('varios trozos en una petición y reanudación con los rangos recibidos', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(4 * UPLOAD_CHUNK_BYTES + 1));
    const { upload } = await createFile(a, enc);
    expect((await putChunks(a, upload.id, enc, 0, 2)).json().received).toEqual([[0, 2]]);
    expect((await putChunks(a, upload.id, enc, 4, 1)).json().received).toEqual([
      [0, 2],
      [4, 5],
    ]);
    // «Recarga»: el cliente pregunta qué falta.
    const list = await a.client.get('/api/uploads');
    expect(list.json()).toHaveLength(1);
    expect(list.json()[0].received).toEqual([
      [0, 2],
      [4, 5],
    ]);
    expect(list.json()[0].wrappedCvk).toBeTruthy();
    const incomplete = await a.client.post(`/api/uploads/${upload.id}/complete`);
    expect(incomplete.statusCode).toBe(409);
    expect(incomplete.json().error).toBe('upload_incomplete');
    // Reenviar un trozo ya recibido es idempotente.
    expect((await putChunks(a, upload.id, enc, 1, 1)).statusCode).toBe(200);
    expect((await putChunks(a, upload.id, enc, 2, 2)).json().received).toEqual([[0, 5]]);
    expect((await a.client.post(`/api/uploads/${upload.id}/complete`)).statusCode).toBe(200);
  });

  it('rechaza sha256 incorrecto, tamaños que no cuadran y rangos fuera del archivo', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(UPLOAD_CHUNK_BYTES + 10));
    const { upload } = await createFile(a, enc);
    const bad = await putChunks(a, upload.id, enc, 0, 1, { sha: '0'.repeat(64) });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('checksum_mismatch');
    expect((await a.client.get(`/api/uploads/${upload.id}`)).json().received).toEqual([]);

    // Cuerpo más corto o más largo que los trozos pedidos (incluido pasarse de cipher_size).
    const short = enc.blob.subarray(64, 64 + 1000);
    expect((await putChunks(a, upload.id, enc, 0, 1, { body: short })).statusCode).toBe(400);
    const tooLong = new Uint8Array(enc.blob.byteLength - 64 + 5);
    expect((await putChunks(a, upload.id, enc, 1, 1, { body: tooLong })).statusCode).toBe(400);
    // Índices fuera del archivo o demasiados trozos por petición.
    expect(
      (await putChunks(a, upload.id, enc, 2, 1, { body: new Uint8Array(10) })).statusCode,
    ).toBe(400);
    expect(
      (await putChunks(a, upload.id, enc, 0, 48, { body: new Uint8Array(10) })).statusCode,
    ).toBe(400);
    const noSha = await a.client.req(
      'PUT',
      `/api/uploads/${upload.id}/chunks?from=0&count=1`,
      Buffer.alloc(10),
      {
        headers: { 'content-type': 'application/octet-stream' },
      },
    );
    expect(noSha.statusCode).toBe(400);
    const json = await a.client.req(
      'PUT',
      `/api/uploads/${upload.id}/chunks?from=0&count=1`,
      { x: 1 },
      {
        headers: { 'x-fd-sha256': '0'.repeat(64) },
      },
    );
    // D-033: un cuerpo JSON en una ruta de trozos se rechaza antes de analizarlo.
    expect(json.statusCode).toBe(415);
    expect(json.json()).toEqual({ error: 'unsupported_media_type' });
    // Sin anti-CSRF: 403.
    const csrf = await a.client.req(
      'PUT',
      `/api/uploads/${upload.id}/chunks?from=0&count=1`,
      Buffer.alloc(10),
      {
        csrf: false,
        headers: { 'content-type': 'application/octet-stream', 'x-fd-sha256': '0'.repeat(64) },
      },
    );
    expect(csrf.statusCode).toBe(403);
    expect((await a.client.get(`/api/uploads/${upload.id}`)).json().received).toEqual([]);
  });

  it('valida cabecera, cipher_size e ids al crear', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(100));
    const post = (version: Record<string, unknown>, id = randomUUID()) =>
      a.client.post('/api/files', {
        id,
        parentId: a.rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
        version: versionBody(enc, version),
      });
    const other = await encryptBlob(randomBytes(100));
    const wrongBlob = await post({ blobId: other.blobId });
    expect(wrongBlob.statusCode).toBe(400);
    expect(wrongBlob.json().error).toBe('invalid_header');
    const badMagic = Buffer.from(enc.header);
    badMagic[0] = 0;
    expect((await post({ header: b(badMagic) })).statusCode).toBe(400);
    const badReserved = Buffer.from(enc.header);
    badReserved[60] = 1;
    expect((await post({ header: b(badReserved) })).statusCode).toBe(400);
    // Un tamaño cifrado que no corresponde a ningún tamaño en claro (trozo final vacío, n > 1).
    expect((await post({ cipherSize: 64 + UPLOAD_CHUNK_BYTES + 28 + 28 })).statusCode).toBe(400);
    expect((await post({ cipherSize: 10 })).statusCode).toBe(400);
    expect(await handle.db.select().from(nodes)).toHaveLength(1);
    expect(await temps()).toHaveLength(0);

    // Id de versión ya usado: 409 y nada nuevo.
    const first = await createFile(a, enc);
    const dup = await post({ id: first.versionId });
    expect(dup.statusCode).toBe(409);
    // Id de nodo ya usado: 409.
    expect((await post({}, first.nodeId)).statusCode).toBe(409);
    expect(await temps()).toHaveLength(1);
    expect(validateHeader(enc.header, enc.blobId)).toBe(true);
  });

  it('cancelar libera espacio, borra el nodo nuevo y el temporal', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(3000));
    const { upload, nodeId } = await createFile(a, enc);
    expect(await storage.userUsage(a.id)).toBe(enc.blob.byteLength);
    await putChunks(a, upload.id, enc, 0, 1);
    const res = await a.client.req('DELETE', `/api/uploads/${upload.id}`);
    expect(res.statusCode).toBe(204);
    expect(await storage.userUsage(a.id)).toBe(0);
    expect(await temps()).toHaveLength(0);
    const sync = (await a.client.get('/api/sync?since=0')).json();
    expect(sync.nodes.map((n: { id: string }) => n.id)).not.toContain(nodeId);
    expect(sync.tombstones.map((t: { id: string }) => t.id)).toContain(nodeId);
    expect((await a.client.get(`/api/uploads/${upload.id}`)).statusCode).toBe(404);
  });

  it('versión nueva de un archivo existente; cancelarla deja el archivo como estaba', async () => {
    const a = await user('ana');
    const enc1 = await encryptBlob(randomBytes(5000));
    const f = await createFile(a, enc1);
    await uploadAll(a, f.upload.id, enc1, 1);
    await a.client.post(`/api/uploads/${f.upload.id}/complete`);

    const enc2 = await encryptBlob(randomBytes(UPLOAD_CHUNK_BYTES + 7));
    const v2 = versionBody(enc2);
    const created = await a.client.post(`/api/nodes/${f.nodeId}/versions`, v2);
    expect(created.statusCode, created.body).toBe(201);
    const up2 = created.json().upload;
    expect(up2.kind).toBe('version');
    // Cancelar la versión nueva no borra el nodo.
    expect((await a.client.req('DELETE', `/api/uploads/${up2.id}`)).statusCode).toBe(204);
    const [n1] = await handle.db.select().from(nodes).where(eq(nodes.id, f.nodeId));
    expect(n1!.currentVersionId).toBe(f.versionId);

    const v3 = versionBody(enc2);
    const up3 = (await a.client.post(`/api/nodes/${f.nodeId}/versions`, v3)).json().upload;
    await uploadAll(a, up3.id, enc2, 2);
    const done = await a.client.post(`/api/uploads/${up3.id}/complete`);
    expect(done.json().node.currentVersionId).toBe(v3.id);
    expect(done.json().node.cipherBytes).toBe(enc1.blob.byteLength + enc2.blob.byteLength);
    const versions = (await a.client.get(`/api/nodes/${f.nodeId}/versions`)).json();
    expect(versions.map((v: { id: string; current: boolean }) => [v.id, v.current])).toEqual(
      expect.arrayContaining([
        [f.versionId, false],
        [v3.id, true],
      ]),
    );
    // Una carpeta no admite versiones.
    expect(
      (await a.client.post(`/api/nodes/${a.rootId}/versions`, versionBody(enc2))).statusCode,
    ).toBe(409);
  });

  it('aislamiento: B no ve ni toca las subidas, archivos ni carpetas de A', async () => {
    const a = await user('ana');
    const bUser = await user('beto');
    const enc = await encryptBlob(randomBytes(UPLOAD_CHUNK_BYTES * 2));
    const f = await createFile(a, enc);
    await putChunks(a, f.upload.id, enc, 0, 1);

    expect((await bUser.client.get(`/api/uploads/${f.upload.id}`)).statusCode).toBe(404);
    expect((await bUser.client.get('/api/uploads')).json()).toEqual([]);
    expect((await putChunks(bUser, f.upload.id, enc, 1, 1)).statusCode).toBe(404);
    expect((await bUser.client.post(`/api/uploads/${f.upload.id}/complete`)).statusCode).toBe(404);
    expect((await bUser.client.req('DELETE', `/api/uploads/${f.upload.id}`)).statusCode).toBe(404);
    expect((await a.client.get(`/api/uploads/${f.upload.id}`)).json().received).toEqual([[0, 1]]);

    // B no puede crear archivos en la carpeta de A, ni versiones ni copias de sus archivos.
    const intoA = await bUser.client.post('/api/files', {
      id: randomUUID(),
      parentId: a.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(intoA.statusCode).toBe(404);
    expect(
      (await bUser.client.post(`/api/nodes/${f.nodeId}/versions`, versionBody(enc))).statusCode,
    ).toBe(404);
    await putChunks(a, f.upload.id, enc, 1, 1);
    await a.client.post(`/api/uploads/${f.upload.id}/complete`);
    const copy = await bUser.client.post(`/api/nodes/${f.nodeId}/copy`, {
      id: randomUUID(),
      parentId: bUser.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      versionId: randomUUID(),
      wrappedCvk: wrapped(),
    });
    expect(copy.statusCode).toBe(404);
    expect((await download(bUser, f.versionId)).statusCode).toBe(404);
    expect((await bUser.client.get(`/api/uploads/not-a-uuid`)).statusCode).toBe(404);
  });

  it('tope global, espacio libre mínimo y número máximo de subidas', async () => {
    const enc = await encryptBlob(randomBytes(UPLOAD_CHUNK_BYTES));
    await app.close();
    await rm(root, { recursive: true, force: true });
    await setup({ maxBytes: enc.blob.byteLength + 10 });
    const a = await user('ana');
    await createFile(a, enc);
    const res = await a.client.post('/api/files', {
      id: randomUUID(),
      parentId: a.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(res.statusCode).toBe(507);
    expect(res.json().error).toBe('insufficient_storage');
    expect(await temps()).toHaveLength(1);

    await app.close();
    await rm(root, { recursive: true, force: true });
    await setup({ minFreeBytes: Number.MAX_SAFE_INTEGER - 1 });
    const a2 = await user('ana');
    const res2 = await a2.client.post('/api/files', {
      id: randomUUID(),
      parentId: a2.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(res2.statusCode).toBe(507);

    await app.close();
    await rm(root, { recursive: true, force: true });
    await setup({}, { maxActivePerUser: 2 });
    const a3 = await user('ana');
    await createFile(a3, enc);
    await createFile(a3, enc);
    const res3 = await a3.client.post('/api/files', {
      id: randomUUID(),
      parentId: a3.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(res3.statusCode).toBe(409);
    expect(res3.json().error).toBe('upload_limit');
  });

  it('caducidad: la subida abandonada se cancela y el barrido respeta las vivas', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(4000));
    const old = await createFile(a, enc);
    clock += 3600_000;
    const live = await createFile(a, enc);
    // Los temporales vivos sobreviven al barrido aunque sean antiguos.
    expect(await storage.sweepTemps(0, Date.now() + 86400_000 * 2)).toBe(0);
    expect(await temps()).toHaveLength(2);
    clock += 72 * 3600_000 - 1000;
    expect(await app.uploads!.expire()).toBe(1);
    expect(await temps()).toHaveLength(1);
    const ids = (await handle.db.select().from(nodes)).map((n) => n.id);
    expect(ids).not.toContain(old.nodeId);
    expect(ids).toContain(live.nodeId);
    const left = await handle.db.select().from(uploads);
    expect(left.map((u) => u.id)).toEqual([live.upload.id]);
  });

  it('el barrido de 7 días del 04 también borra el nodo vacío de una subida', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(100));
    const f = await createFile(a, enc);
    await handle.db
      .update(fileVersions)
      .set({ createdAt: new Date(Date.now() - 8 * 86400_000) })
      .where(eq(fileVersions.id, f.versionId));
    expect(await storage.expireUploads()).toBe(1);
    expect(await handle.db.select().from(nodes).where(eq(nodes.id, f.nodeId))).toHaveLength(0);
  });

  it('copiar un archivo: copia física, mismo blobId, versión nueva y espacio reservado', async () => {
    const a = await user('ana');
    const plain = randomBytes(UPLOAD_CHUNK_BYTES + 99);
    const enc = await encryptBlob(plain);
    const f = await createFile(a, enc);
    // Copiar algo sin versión completa: 409.
    const body = () => ({
      id: randomUUID(),
      parentId: a.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      versionId: randomUUID(),
      wrappedCvk: wrapped(),
    });
    expect((await a.client.post(`/api/nodes/${f.nodeId}/copy`, body())).statusCode).toBe(409);
    await uploadAll(a, f.upload.id, enc, 2);
    await a.client.post(`/api/uploads/${f.upload.id}/complete`);

    const req = body();
    const res = await a.client.post(`/api/nodes/${f.nodeId}/copy`, req);
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().currentVersionId).toBe(req.versionId);
    const versions = (await a.client.get(`/api/nodes/${req.id}/versions`)).json();
    expect(versions[0].blobId).toBe(enc.blobId);
    expect(versions[0].wrappedCvk).toBe(req.wrappedCvk);
    expect(existsSync(join(root, objectRelPath(req.versionId)))).toBe(true);
    expect(await decrypt(enc, (await download(a, req.versionId)).rawPayload)).toEqual(
      new Uint8Array(plain),
    );
    expect(await storage.userUsage(a.id)).toBe(2 * enc.blob.byteLength);
    // Reutilizar el id de versión: 409.
    expect(
      (await a.client.post(`/api/nodes/${f.nodeId}/copy`, { ...body(), versionId: req.versionId }))
        .statusCode,
    ).toBe(409);
    // Con la CVK de una versión que ya no es la vigente, la copia sería ilegible.
    const stale = await a.client.post(`/api/nodes/${f.nodeId}/copy`, {
      ...body(),
      sourceVersionId: randomUUID(),
    });
    expect([stale.statusCode, stale.json().error]).toEqual([409, 'version_changed']);
    expect(await storage.userUsage(a.id)).toBe(2 * enc.blob.byteLength);
    const fresh = { ...body(), sourceVersionId: f.versionId };
    expect((await a.client.post(`/api/nodes/${f.nodeId}/copy`, fresh)).statusCode).toBe(201);
    // Copiar una carpeta no: el cliente recorre y copia archivo a archivo.
    expect((await a.client.post(`/api/nodes/${a.rootId}/copy`, body())).statusCode).toBe(409);
  });

  /** Cuerpo que entrega la primera mitad y espera a `release()` para el resto. */
  function slowBody(data: Uint8Array) {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let started!: () => void;
    const begun = new Promise<void>((resolve) => (started = resolve));
    const half = Math.floor(data.byteLength / 2);
    const body = Readable.from(
      (async function* () {
        yield Buffer.from(data.subarray(0, half));
        started();
        await gate;
        yield Buffer.from(data.subarray(half));
      })(),
    );
    return { body, release, begun };
  }

  function slowWrite(u: TestUser, uploadId: string, enc: Encrypted, from: number, count: number) {
    const span = chunkSpan(enc.blob.byteLength, from, count);
    const data = enc.blob.subarray(span.start, span.end);
    const slow = slowBody(data);
    const done = app.uploads!.writeChunks(u.id, uploadId, {
      from,
      count,
      sha256: sha(data),
      contentLength: data.byteLength,
      body: slow.body,
    });
    done.catch(() => undefined);
    return { ...slow, done };
  }

  it('dos PUT solapados a la vez: el segundo responde 409 upload_busy', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(3 * UPLOAD_CHUNK_BYTES));
    const f = await createFile(a, enc);
    const slow = slowWrite(a, f.upload.id, enc, 0, 2);
    await slow.begun;
    const clash = await putChunks(a, f.upload.id, enc, 1, 1);
    expect(clash.statusCode).toBe(409);
    expect(clash.json().error).toBe('upload_busy');
    // Un rango que no se solapa sí puede ir en paralelo.
    expect((await putChunks(a, f.upload.id, enc, 2, 1)).statusCode).toBe(200);
    slow.release();
    expect(await slow.done).toEqual([[0, 3]]);
    expect((await putChunks(a, f.upload.id, enc, 1, 1)).statusCode).toBe(200);
  });

  it('subida borrada con una escritura en vuelo: la escritura termina y borra el temporal', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(2 * UPLOAD_CHUNK_BYTES));
    const f = await createFile(a, enc);
    const slow = slowWrite(a, f.upload.id, enc, 0, 1);
    await slow.begun;
    // Purga externa (papelera definitiva, reinicio de cuenta…): la fila cae en cascada.
    await handle.db.delete(fileVersions).where(eq(fileVersions.id, f.versionId));
    expect(await temps()).toHaveLength(1);
    slow.release();
    await expect(slow.done).rejects.toMatchObject({ statusCode: 404 });
    expect(await temps()).toHaveLength(0);
  });

  it('tope de bytes pendientes por usuario y tamaño máximo de archivo', async () => {
    const enc = await encryptBlob(randomBytes(UPLOAD_CHUNK_BYTES));
    const size = enc.blob.byteLength;
    await app.close();
    await rm(root, { recursive: true, force: true });
    await setup({}, { maxPendingBytesPerUser: size + 10 });
    const a = await user('ana');
    const done = await createFile(a, enc);
    await uploadAll(a, done.upload.id, enc, done.upload.totalChunks);
    expect((await a.client.post(`/api/uploads/${done.upload.id}/complete`)).statusCode).toBe(200);
    // Completada ya no cuenta como pendiente.
    await createFile(a, enc);
    const over = await a.client.post('/api/files', {
      id: randomUUID(),
      parentId: a.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(over.statusCode).toBe(409);
    expect(over.json().error).toBe('upload_limit');
    // La copia también reserva y cuenta.
    const copy = await a.client.post(`/api/nodes/${done.nodeId}/copy`, {
      id: randomUUID(),
      parentId: a.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      versionId: randomUUID(),
      wrappedCvk: wrapped(),
    });
    expect(copy.statusCode).toBe(409);
    expect(copy.json().error).toBe('upload_limit');
    expect(await temps()).toHaveLength(1);

    await app.close();
    await rm(root, { recursive: true, force: true });
    await setup({}, { maxFileBytes: size - 1 });
    const a2 = await user('ana');
    const big = await a2.client.post('/api/files', {
      id: randomUUID(),
      parentId: a2.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(big.statusCode).toBe(413);
    expect(big.json().error).toBe('too_large');
    expect(await handle.db.select().from(fileVersions)).toHaveLength(0);
  });

  it('el admin cancela todas las subidas en curso de un usuario (auditado)', async () => {
    const admin = await user('root', 'admin');
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(2 * UPLOAD_CHUNK_BYTES));
    const f1 = await createFile(a, enc);
    await createFile(a, enc);
    // Una con escritura en vuelo: se borra igualmente y el temporal lo borra la escritura.
    const slow = slowWrite(a, f1.upload.id, enc, 0, 1);
    await slow.begun;
    const before = (await admin.client.get('/api/admin/storage')).json();
    const row = before.users.find((u: { id: string }) => u.id === a.id);
    expect(row.uploads).toBe(2);
    expect(row.pendingBytes).toBe(2 * enc.blob.byteLength);
    expect((await a.client.post(`/api/admin/users/${a.id}/uploads/cancel`)).statusCode).toBe(403);
    const res = await admin.client.post(`/api/admin/users/${a.id}/uploads/cancel`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ cancelled: 2 });
    expect(await handle.db.select().from(uploads)).toHaveLength(0);
    expect(await storage.userUsage(a.id)).toBe(0);
    slow.release();
    await expect(slow.done).rejects.toMatchObject({ statusCode: 404 });
    await expect.poll(() => temps()).toHaveLength(0);
    const audit = await handle.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'uploads_cancelled'));
    expect(audit).toHaveLength(1);
    expect(audit[0]!.targetUserId).toBe(a.id);
    // A sí mismo no (como el resto de acciones sobre usuarios).
    expect(
      (await admin.client.post(`/api/admin/users/${admin.id}/uploads/cancel`)).statusCode,
    ).toBe(403);
  });

  it('versión `uploading` sin subida (copia interrumpida) caduca a los N minutos', async () => {
    const a = await user('ana');
    const enc = await encryptBlob(randomBytes(500));
    const f = await createFile(a, enc);
    // Como una copia cortada por un reinicio: versión `uploading` sin fila en `uploads`.
    await handle.db.delete(uploads).where(eq(uploads.id, f.upload.id));
    expect(await app.uploads!.expireOrphanVersions()).toBe(0);
    await handle.db
      .update(fileVersions)
      .set({ createdAt: new Date(clock - 31 * 60_000) })
      .where(eq(fileVersions.id, f.versionId));
    expect(await app.uploads!.expireOrphanVersions()).toBe(1);
    expect(await storage.userUsage(a.id)).toBe(0);
    expect(await handle.db.select().from(nodes).where(eq(nodes.id, f.nodeId))).toHaveLength(0);
  });
});
