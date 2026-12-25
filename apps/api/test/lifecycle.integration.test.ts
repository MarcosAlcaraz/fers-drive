import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createDecryptStream,
  createEncryptStream,
  deriveContentKeys,
  encryptVersionMeta,
  generateKey,
} from '@fers-drive/crypto';
import { UPLOAD_CHUNK_BYTES, chunkSpan, toBase64Url } from '@fers-drive/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashAuthKey, randomToken } from '../src/auth/primitives.js';
import { encryptTotpSecret, generateTotp, newTotpSecret } from '../src/auth/totp.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { auditLog, fileVersions, nodes, sessions, users } from '../src/db/schema.js';
import { BACKUP_GATE_LOCK } from '../src/locks.js';
import { objectRelPath } from '../src/storage/paths.js';
import type { StorageService } from '../src/storage/service.js';
import { Client, TEST_TOTP_KEY, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;
const wrapped = () => b(randomBytes(74));
const meta = (n = 106) => b(randomBytes(n));
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const DAY = 86400_000;

interface TestUser {
  id: string;
  rootId: string;
  client: Client;
  /** Solo admins: credenciales para la reautenticación. */
  authKey?: Uint8Array;
  totpSecret?: string;
}

async function encryptBlob(plain: Uint8Array) {
  const cvk = generateKey();
  const blobId = randomUUID();
  const keys = await deriveContentKeys(cvk, blobId);
  const stream = new Blob([plain]).stream().pipeThrough(createEncryptStream(keys));
  const blob = new Uint8Array(await new Response(stream).arrayBuffer());
  const encVmeta = await encryptVersionMeta(cvk, blobId, { size: plain.byteLength });
  return { cvk, blobId, keys, blob, encVmeta, header: blob.subarray(0, 64), plain };
}
type Encrypted = Awaited<ReturnType<typeof encryptBlob>>;

describe.skipIf(!hasDb)('papelera, versiones y cuotas (PostgreSQL)', () => {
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

  async function setup(opts: Parameters<typeof makeStorage>[1] = {}) {
    await truncateAll(handle);
    clock = Date.now();
    ({ storage, root } = await makeStorage(handle, opts));
    app = await makeApp(handle, { storage, now: () => clock });
  }

  beforeEach(async () => setup());

  /** Avanza el reloj de la app y mantiene vivas las sesiones de prueba. */
  async function advance(ms: number) {
    clock += ms;
    await handle.db
      .update(sessions)
      .set({ lastSeen: new Date(clock), expiresAt: new Date(clock + 3600_000) });
  }
  afterEach(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  async function user(username: string, role: 'user' | 'admin' = 'user'): Promise<TestUser> {
    const id = randomUUID();
    const rootId = randomUUID();
    const authKey = randomBytes(32);
    const totpSecret = newTotpSecret();
    await handle.db.insert(users).values({
      id,
      username,
      role,
      status: 'active',
      totpEnabled: role === 'admin',
      ...(role === 'admin'
        ? {
            authHash: await hashAuthKey(authKey),
            totpSecretEnc: encryptTotpSecret(TEST_TOTP_KEY, totpSecret),
          }
        : {}),
    });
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
    return role === 'admin' ? { id, rootId, client, authKey, totpSecret } : { id, rootId, client };
  }

  /** Reautenticación del admin; avanza 30 s para no repetir el paso TOTP. */
  async function reauth(admin: TestUser) {
    await advance(30_000);
    return { authKey: b(admin.authKey!), totpCode: generateTotp(admin.totpSecret!, clock) };
  }

  const POLICY = {
    defaultQuotaBytes: 20e9 as number | null,
    versionKeepCount: 10,
    versionKeepDays: 30,
    trashRetentionDays: 30,
  };
  async function setPolicy(admin: TestUser, policy: Partial<typeof POLICY>, withReauth = true) {
    const res = await admin.client.req('PUT', '/api/admin/storage/policy', {
      ...POLICY,
      ...policy,
      ...(withReauth ? await reauth(admin) : {}),
    });
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }

  function versionBody(enc: Encrypted) {
    return {
      id: randomUUID(),
      blobId: enc.blobId,
      wrappedCvk: wrapped(),
      encVmeta: b(enc.encVmeta),
      cipherSize: enc.blob.byteLength,
      header: b(enc.header),
    };
  }

  async function sendAll(u: TestUser, uploadId: string, enc: Encrypted, total: number) {
    for (let i = 0; i < total; i++) {
      const span = chunkSpan(enc.blob.byteLength, i, 1);
      const body = enc.blob.subarray(span.start, span.end);
      const res = await u.client.req(
        'PUT',
        `/api/uploads/${uploadId}/chunks?from=${i}&count=1`,
        Buffer.from(body),
        { headers: { 'content-type': 'application/octet-stream', 'x-fd-sha256': sha(body) } },
      );
      expect(res.statusCode, res.body).toBe(200);
    }
    const done = await u.client.post(`/api/uploads/${uploadId}/complete`);
    expect(done.statusCode, done.body).toBe(200);
    return done.json().node as { id: string; currentVersionId: string; cipherBytes: number };
  }

  /** Archivo completo nuevo; devuelve ids de nodo y versión. */
  async function uploadFile(u: TestUser, enc: Encrypted, parentId = u.rootId) {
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
    const upload = res.json().upload as { id: string; totalChunks: number };
    await sendAll(u, upload.id, enc, upload.totalChunks);
    return { nodeId, versionId: version.id };
  }

  async function uploadVersion(u: TestUser, nodeId: string, enc: Encrypted) {
    const version = versionBody(enc);
    const res = await u.client.post(`/api/nodes/${nodeId}/versions`, version);
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().upload as { id: string; totalChunks: number };
    await sendAll(u, upload.id, enc, upload.totalChunks);
    return version.id;
  }

  async function folder(u: TestUser, parentId = u.rootId) {
    const id = randomUUID();
    const res = await u.client.post('/api/nodes', {
      id,
      parentId,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    expect(res.statusCode, res.body).toBe(201);
    return id;
  }

  const versionsOf = async (u: TestUser, nodeId: string) =>
    (await u.client.get(`/api/nodes/${nodeId}/versions`)).json() as {
      id: string;
      current: boolean;
      createdBy: string | null;
      cipherSize: number;
    }[];

  const usage = async (u: TestUser) => {
    const res = await u.client.get('/api/me/usage');
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as {
      usedBytes: number;
      quotaBytes: number | null;
      availableBytes: number | null;
      breakdown: { files: number; oldVersions: number; trash: number; uploading: number };
      trashRetentionDays: number;
    };
  };

  async function setQuota(admin: TestUser, userId: string, body: object) {
    const res = await admin.client.req('PUT', `/api/admin/users/${userId}/quota`, body);
    expect(res.statusCode, res.body).toBe(200);
    return res.json();
  }

  async function decrypt(enc: Encrypted, blob: Uint8Array) {
    const stream = new Blob([blob]).stream().pipeThrough(createDecryptStream(enc.keys));
    return new Uint8Array(await new Response(stream).arrayBuffer());
  }

  const blobPath = (versionId: string) => join(root, objectRelPath(versionId));

  // --- Cuotas --------------------------------------------------------------------------------------

  it('cuota por defecto de 20 GB para usuarios y sin cuota para el admin', async () => {
    const ana = await user('ana');
    const admin = await user('admin', 'admin');
    expect((await usage(ana)).quotaBytes).toBe(20_000_000_000);
    expect((await usage(admin)).quotaBytes).toBeNull();
    expect((await usage(admin)).availableBytes).toBeNull();
    expect((await usage(ana)).trashRetentionDays).toBe(30);
  });

  it('cuota en subidas, versiones y copias: 409 quota_exceeded con los bytes disponibles', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const enc = await encryptBlob(randomBytes(4000));
    const size = enc.blob.byteLength;
    await setQuota(admin, ana.id, { mode: 'custom', bytes: size * 2 + 10 });

    const f = await uploadFile(ana, enc);
    await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(4000)));
    expect((await usage(ana)).usedBytes).toBe(size * 2);

    // Subida nueva.
    const enc3 = await encryptBlob(randomBytes(4000));
    const res = await ana.client.post('/api/files', {
      id: randomUUID(),
      parentId: ana.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc3),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({
      error: 'quota_exceeded',
      quotaBytes: size * 2 + 10,
      usedBytes: size * 2,
      availableBytes: 10,
    });
    // Versión nueva.
    const v = await ana.client.post(`/api/nodes/${f.nodeId}/versions`, versionBody(enc3));
    expect(v.statusCode).toBe(409);
    expect(v.json().error).toBe('quota_exceeded');
    // Copia.
    const copy = await ana.client.post(`/api/nodes/${f.nodeId}/copy`, {
      id: randomUUID(),
      parentId: ana.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      versionId: randomUUID(),
      wrappedCvk: wrapped(),
    });
    expect(copy.statusCode).toBe(409);
    expect(copy.json().error).toBe('quota_exceeded');

    // Eliminar la versión antigua libera espacio y la copia ya cabe.
    const old = (await versionsOf(ana, f.nodeId)).find((x) => !x.current)!;
    expect(
      (await ana.client.req('DELETE', `/api/nodes/${f.nodeId}/versions/${old.id}`)).statusCode,
    ).toBe(200);
    const copy2 = await ana.client.post(`/api/nodes/${f.nodeId}/copy`, {
      id: randomUUID(),
      parentId: ana.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      versionId: randomUUID(),
      wrappedCvk: wrapped(),
    });
    expect(copy2.statusCode, copy2.body).toBe(201);
  });

  it('cuota editable por usuario: propia, sin límite y la por defecto; también la del admin', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    expect(await setQuota(admin, ana.id, { mode: 'custom', bytes: 1000 })).toEqual({
      quotaMode: 'custom',
      quotaCustomBytes: 1000,
      quotaBytes: 1000,
    });
    expect((await usage(ana)).quotaBytes).toBe(1000);
    const enc = await encryptBlob(randomBytes(4000));
    const res = await ana.client.post('/api/files', {
      id: randomUUID(),
      parentId: ana.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(res.json().error).toBe('quota_exceeded');

    expect((await setQuota(admin, ana.id, { mode: 'unlimited' })).quotaBytes).toBeNull();
    await uploadFile(ana, enc);
    expect((await setQuota(admin, ana.id, { mode: 'default' })).quotaBytes).toBe(20_000_000_000);

    // La propia del admin.
    expect((await setQuota(admin, admin.id, { mode: 'custom', bytes: 5 })).quotaBytes).toBe(5);
    const adm = await admin.client.post('/api/files', {
      id: randomUUID(),
      parentId: admin.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(enc),
    });
    expect(adm.json().error).toBe('quota_exceeded');
    expect((await setQuota(admin, admin.id, { mode: 'default' })).quotaBytes).toBeNull();

    // Validación, auditoría, solo admin y usuario inexistente.
    expect(
      (await admin.client.req('PUT', `/api/admin/users/${ana.id}/quota`, { mode: 'custom' }))
        .statusCode,
    ).toBe(400);
    expect(
      (
        await admin.client.req('PUT', `/api/admin/users/${ana.id}/quota`, {
          mode: 'unlimited',
          bytes: 5,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (await ana.client.req('PUT', `/api/admin/users/${ana.id}/quota`, { mode: 'unlimited' }))
        .statusCode,
    ).toBe(403);
    expect(
      (await admin.client.req('PUT', `/api/admin/users/${randomUUID()}/quota`, { mode: 'default' }))
        .statusCode,
    ).toBe(404);
    const events = await handle.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'user_quota_updated'));
    expect(events.length).toBe(5);

    // El panel muestra cuota y uso por usuario.
    const panel = (await admin.client.get('/api/admin/storage')).json();
    const anaRow = panel.users.find((u: { id: string }) => u.id === ana.id);
    expect(anaRow).toMatchObject({ role: 'user', quotaMode: 'default', quotaBytes: 20e9 });
    expect(anaRow.usedBytes).toBe(enc.blob.byteLength);
    expect(panel.policy.defaultQuotaBytes).toBe(20e9);
  });

  it('cambiar la cuota por defecto en la política afecta a los usuarios sin cuota propia', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    // Solo la cuota (no borra nada): sin reautenticación.
    await setPolicy(admin, { defaultQuotaBytes: 5_000_000 }, false);
    expect((await usage(ana)).quotaBytes).toBe(5_000_000);
    await setPolicy(admin, { defaultQuotaBytes: null }, false);
    expect((await usage(ana)).quotaBytes).toBeNull();
    // 0 no es «sin límite» ni una cuota válida: mínimo 1 MB o null explícito.
    for (const bad of [0, 999_999]) {
      const res = await admin.client.req('PUT', '/api/admin/storage/policy', {
        ...POLICY,
        defaultQuotaBytes: bad,
      });
      expect(res.statusCode).toBe(400);
    }
    await setPolicy(admin, { versionKeepCount: 5, versionKeepDays: 7, trashRetentionDays: 10 });
    // Los días visibles para el usuario son los que rigen: la anterior durante la gracia.
    expect((await usage(ana)).trashRetentionDays).toBe(30);
    await advance(25 * 3600_000);
    expect((await usage(ana)).trashRetentionDays).toBe(10);
    expect(
      (
        await admin.client.req('PUT', '/api/admin/storage/policy', {
          defaultQuotaBytes: null,
          versionKeepCount: 0,
          versionKeepDays: 7,
          trashRetentionDays: 10,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      (
        await ana.client.req('PUT', '/api/admin/storage/policy', {
          defaultQuotaBytes: null,
          versionKeepCount: 5,
          versionKeepDays: 7,
          trashRetentionDays: 10,
        })
      ).statusCode,
    ).toBe(403);
  });

  it('el uso cuenta archivos, versiones antiguas, papelera y subidas en curso', async () => {
    const ana = await user('ana');
    const e1 = await encryptBlob(randomBytes(3000));
    const e2 = await encryptBlob(randomBytes(5000));
    const e3 = await encryptBlob(randomBytes(7000));
    const f = await uploadFile(ana, e1);
    await uploadVersion(ana, f.nodeId, e2);
    // Carpeta en la papelera con un archivo dentro (papelera implícita).
    const dir = await folder(ana);
    await uploadFile(ana, e3, dir);
    expect((await ana.client.post(`/api/nodes/${dir}/trash`)).statusCode).toBe(200);
    // Subida a medias.
    const e4 = await encryptBlob(randomBytes(UPLOAD_CHUNK_BYTES + 5));
    await ana.client.post('/api/files', {
      id: randomUUID(),
      parentId: ana.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
      version: versionBody(e4),
    });
    const u = await usage(ana);
    expect(u.breakdown).toEqual({
      files: e2.blob.byteLength,
      oldVersions: e1.blob.byteLength,
      trash: e3.blob.byteLength,
      uploading: e4.blob.byteLength,
      previews: 0,
    });
    expect(u.usedBytes).toBe(
      e1.blob.byteLength + e2.blob.byteLength + e3.blob.byteLength + e4.blob.byteLength,
    );
    expect(u.usedBytes).toBe(await storage.userUsage(ana.id));
    expect(u.availableBytes).toBe(20e9 - u.usedBytes);
  });

  it('restaurar desde la papelera no consume cuota nueva', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const enc = await encryptBlob(randomBytes(4000));
    const f = await uploadFile(ana, enc);
    await setQuota(admin, ana.id, { mode: 'custom', bytes: enc.blob.byteLength });
    await ana.client.post(`/api/nodes/${f.nodeId}/trash`);
    const res = await ana.client.post(`/api/nodes/${f.nodeId}/restore`);
    expect(res.statusCode, res.body).toBe(200);
    expect((await usage(ana)).availableBytes).toBe(0);
  });

  // --- Versiones -----------------------------------------------------------------------------------

  it('restaurar una versión la marca como vigente y se descarga su contenido original', async () => {
    const ana = await user('ana');
    const e1 = await encryptBlob(randomBytes(3000));
    const f = await uploadFile(ana, e1);
    const v2 = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(3100)));
    const v3 = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(3200)));
    let list = await versionsOf(ana, f.nodeId);
    expect(list.map((v) => v.id)).toEqual([v3, v2, f.versionId]);
    expect(list.every((v) => v.createdBy === ana.id)).toBe(true);
    const before = await usage(ana);

    const res = await ana.client.post(`/api/nodes/${f.nodeId}/versions/${f.versionId}/restore`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().currentVersionId).toBe(f.versionId);
    list = await versionsOf(ana, f.nodeId);
    expect(list.find((v) => v.current)!.id).toBe(f.versionId);
    expect(list).toHaveLength(3);
    // Sin cuota nueva ni filas nuevas.
    expect((await usage(ana)).usedBytes).toBe(before.usedBytes);
    const blob = (await ana.client.get(`/api/blobs/${f.versionId}`)).rawPayload;
    expect(await decrypt(e1, blob)).toEqual(new Uint8Array(e1.plain));
    // Idempotente.
    expect(
      (await ana.client.post(`/api/nodes/${f.nodeId}/versions/${f.versionId}/restore`)).statusCode,
    ).toBe(200);
  });

  it('eliminar una versión antigua borra su blob; la vigente no se puede eliminar', async () => {
    const ana = await user('ana');
    const e1 = await encryptBlob(randomBytes(3000));
    const e2 = await encryptBlob(randomBytes(3100));
    const f = await uploadFile(ana, e1);
    const v2 = await uploadVersion(ana, f.nodeId, e2);
    const cur = await ana.client.req('DELETE', `/api/nodes/${f.nodeId}/versions/${v2}`);
    expect(cur.statusCode).toBe(409);
    expect(cur.json().error).toBe('version_current');

    const res = await ana.client.req('DELETE', `/api/nodes/${f.nodeId}/versions/${f.versionId}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().cipherBytes).toBe(e2.blob.byteLength);
    await storage.processDeletions();
    expect(existsSync(blobPath(f.versionId))).toBe(false);
    expect(existsSync(blobPath(v2))).toBe(true);
    expect((await versionsOf(ana, f.nodeId)).map((v) => v.id)).toEqual([v2]);
    expect(
      (await ana.client.req('DELETE', `/api/nodes/${f.nodeId}/versions/${f.versionId}`)).statusCode,
    ).toBe(404);
    // Una versión de otro archivo por la ruta de este: 404.
    const g = await uploadFile(ana, await encryptBlob(randomBytes(100)));
    expect(
      (await ana.client.post(`/api/nodes/${f.nodeId}/versions/${g.versionId}/restore`)).statusCode,
    ).toBe(404);
    expect((await ana.client.post(`/api/nodes/${f.nodeId}/versions/nope/restore`)).statusCode).toBe(
      404,
    );
  });

  it('aislamiento: otro usuario no ve, restaura, elimina ni descarga versiones ajenas', async () => {
    const ana = await user('ana');
    const bob = await user('bob');
    const f = await uploadFile(ana, await encryptBlob(randomBytes(3000)));
    const v2 = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(3000)));
    expect((await bob.client.get(`/api/nodes/${f.nodeId}/versions`)).statusCode).toBe(404);
    const restore = await bob.client.post(`/api/nodes/${f.nodeId}/versions/${f.versionId}/restore`);
    expect(restore.statusCode).toBe(404);
    expect(restore.json()).toEqual({ error: 'not_found' });
    expect(
      (await bob.client.req('DELETE', `/api/nodes/${f.nodeId}/versions/${f.versionId}`)).statusCode,
    ).toBe(404);
    expect((await bob.client.get(`/api/blobs/${f.versionId}`)).statusCode).toBe(404);
    const [node] = await handle.db.select().from(nodes).where(eq(nodes.id, f.nodeId));
    expect(node!.currentVersionId).toBe(v2);
    expect(await handle.db.select().from(fileVersions)).toHaveLength(2);
  });

  it('restaurar una versión de un archivo en la papelera: 409 trashed', async () => {
    const ana = await user('ana');
    const f = await uploadFile(ana, await encryptBlob(randomBytes(3000)));
    await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(3000)));
    await ana.client.post(`/api/nodes/${f.nodeId}/trash`);
    const res = await ana.client.post(`/api/nodes/${f.nodeId}/versions/${f.versionId}/restore`);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('trashed');
  });

  it('retención por número: al completar se borran las que pasan de N y tienen más de los días', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    await setPolicy(admin, { versionKeepCount: 3 });
    const f = await uploadFile(ana, await encryptBlob(randomBytes(500)));
    const ids = [f.versionId];
    for (let i = 0; i < 4; i++) {
      ids.push(await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(500 + i))));
    }
    // Recientes: aunque pasen de 3, tienen menos de 30 días → se conservan.
    expect(await versionsOf(ana, f.nodeId)).toHaveLength(5);

    // 31 días después, la siguiente versión aplica la retención al completar.
    await advance(31 * DAY);
    const last = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(600)));
    const kept = (await versionsOf(ana, f.nodeId)).map((v) => v.id);
    expect(kept).toEqual([last, ids[4], ids[3]]);
    const [node] = await handle.db.select().from(nodes).where(eq(nodes.id, f.nodeId));
    const sizes = await handle.db
      .select({ s: sql<string>`sum(${fileVersions.cipherSize})` })
      .from(fileVersions)
      .where(eq(fileVersions.nodeId, f.nodeId));
    expect(node!.cipherBytes).toBe(Number(sizes[0]!.s));
    await storage.processDeletions();
    for (const id of ids.slice(0, 3)) expect(existsSync(blobPath(id))).toBe(false);
  });

  it('retención por días en el mantenimiento; la vigente nunca se borra aunque sea antigua', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    await setPolicy(admin, { versionKeepCount: 1 });
    const f = await uploadFile(ana, await encryptBlob(randomBytes(500)));
    const v2 = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(500)));
    const v3 = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(500)));
    // La primera vuelve a ser la vigente: la más antigua no se borra.
    await ana.client.post(`/api/nodes/${f.nodeId}/versions/${f.versionId}/restore`);

    await advance(29 * DAY);
    expect(await app.lifecycle!.maintenance()).toEqual({ versions: 0, trash: 0 });
    await advance(2 * DAY);
    expect(await app.lifecycle!.maintenance()).toEqual({ versions: 2, trash: 0 });
    expect((await versionsOf(ana, f.nodeId)).map((v) => v.id)).toEqual([f.versionId]);
    expect(await storage.processDeletions()).toBe(2);
    expect(existsSync(blobPath(v2))).toBe(false);
    expect(existsSync(blobPath(v3))).toBe(false);
    expect(existsSync(blobPath(f.versionId))).toBe(true);
  });

  it('la retención respeta la compuerta de respaldos: los blobs esperan al respaldo', async () => {
    const ana = await user('ana');
    const f = await uploadFile(ana, await encryptBlob(randomBytes(500)));
    const v2 = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(500)));
    // El «respaldo» va en su propio pool: con el de la app reducido a una conexión
    // (FD_TEST_DB_POOL_MAX=1) reservarla aquí dejaría a la app sin ninguna.
    const backupHandle = createDb(TEST_DATABASE_URL, { max: 1 });
    const other = await backupHandle.sql.reserve();
    try {
      await other`select pg_advisory_lock(${BACKUP_GATE_LOCK})`;
      const res = await ana.client.req('DELETE', `/api/nodes/${f.nodeId}/versions/${f.versionId}`);
      expect(res.statusCode).toBe(200);
      expect(await storage.processDeletions()).toBe(0);
      expect(existsSync(blobPath(f.versionId))).toBe(true);
      await other`select pg_advisory_unlock(${BACKUP_GATE_LOCK})`;
      expect(await storage.processDeletions()).toBe(1);
      expect(existsSync(blobPath(f.versionId))).toBe(false);
      expect(existsSync(blobPath(v2))).toBe(true);
    } finally {
      other.release();
      await backupHandle.close();
    }
  });

  // --- Papelera ------------------------------------------------------------------------------------

  it('purga automática de la papelera a los 30 días (con subárbol y lápidas)', async () => {
    const ana = await user('ana');
    const bob = await user('bob');
    const dir = await folder(ana);
    const inner = await uploadFile(ana, await encryptBlob(randomBytes(800)), dir);
    const loose = await uploadFile(ana, await encryptBlob(randomBytes(800)));
    const keep = await uploadFile(ana, await encryptBlob(randomBytes(800)));
    const bobs = await uploadFile(bob, await encryptBlob(randomBytes(800)));
    await ana.client.post(`/api/nodes/${dir}/trash`);
    await ana.client.post(`/api/nodes/${loose.nodeId}/trash`);
    const trashed = await handle.db.select().from(nodes).where(eq(nodes.id, dir));
    expect(trashed[0]!.trashedBy).toBe(ana.id);

    await advance(29 * DAY);
    expect((await app.lifecycle!.maintenance()).trash).toBe(0);
    // Bob pone algo en la papelera más tarde: no le toca todavía.
    await bob.client.post(`/api/nodes/${bobs.nodeId}/trash`);
    await advance(2 * DAY);
    // Restaurado entretanto: no se purga.
    await ana.client.post(`/api/nodes/${loose.nodeId}/restore`);
    expect((await app.lifecycle!.maintenance()).trash).toBe(1);

    const left = (await handle.db.select({ id: nodes.id }).from(nodes)).map((n) => n.id);
    expect(left).not.toContain(dir);
    expect(left).not.toContain(inner.nodeId);
    expect(left).toEqual(expect.arrayContaining([loose.nodeId, keep.nodeId, bobs.nodeId]));
    await storage.processDeletions();
    expect(existsSync(blobPath(inner.versionId))).toBe(false);
    const sync = (await ana.client.get('/api/sync?since=0')).json();
    expect(sync.tombstones.map((t: { id: string }) => t.id)).toEqual(
      expect.arrayContaining([dir, inner.nodeId]),
    );
    expect((await usage(ana)).breakdown.trash).toBe(0);
  });

  it('el admin puede lanzar el mantenimiento a mano (auditado)', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const f = await uploadFile(ana, await encryptBlob(randomBytes(800)));
    await ana.client.post(`/api/nodes/${f.nodeId}/trash`);
    await advance(31 * DAY);
    // Sin reautenticación, o con credenciales malas, no se ejecuta.
    const bare = await admin.client.post('/api/admin/storage/maintenance');
    expect(bare.statusCode).toBe(403);
    expect(bare.json().error).toBe('reauth_required');
    const bad = await admin.client.post('/api/admin/storage/maintenance', {
      ...(await reauth(admin)),
      authKey: b(new Uint8Array(32)),
    });
    expect(bad.json().error).toBe('invalid_credentials');
    const res = await admin.client.post('/api/admin/storage/maintenance', await reauth(admin));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ versions: 0, trash: 1 });
    expect((await ana.client.post('/api/admin/storage/maintenance')).statusCode).toBe(403);
    const events = await handle.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'storage_maintenance_run'));
    expect(events).toHaveLength(1);
  });
  // --- Revisión de seguridad: reautenticación, gracia y tolerancia a fallos -----------------------

  it('endurecer la política exige reautenticación; relajarla o solo la cuota, no', async () => {
    const admin = await user('admin', 'admin');
    for (const change of [
      { versionKeepCount: 9 },
      { versionKeepDays: 29 },
      { trashRetentionDays: 29 },
    ]) {
      const res = await admin.client.req('PUT', '/api/admin/storage/policy', {
        ...POLICY,
        ...change,
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error).toBe('reauth_required');
    }
    const wrongKey = await admin.client.req('PUT', '/api/admin/storage/policy', {
      ...POLICY,
      trashRetentionDays: 1,
      ...(await reauth(admin)),
      authKey: b(new Uint8Array(32)),
    });
    expect(wrongKey.json().error).toBe('invalid_credentials');
    const wrongCode = await admin.client.req('PUT', '/api/admin/storage/policy', {
      ...POLICY,
      trashRetentionDays: 1,
      ...(await reauth(admin)),
      totpCode: '000000',
    });
    expect(wrongCode.json().error).toBe('invalid_totp');
    // Mínimo de 1 día de papelera.
    expect(
      (
        await admin.client.req('PUT', '/api/admin/storage/policy', {
          ...POLICY,
          trashRetentionDays: 0,
          ...(await reauth(admin)),
        })
      ).statusCode,
    ).toBe(400);
    const ok = await setPolicy(admin, { trashRetentionDays: 1 });
    expect(ok.trashRetentionDays).toBe(1);
    expect(Date.parse(ok.graceUntil)).toBe(clock + 24 * 3600_000);
    expect((await admin.client.get('/api/admin/storage')).json().policyGraceUntil).toBe(
      ok.graceUntil,
    );
    // Relajar: sin reautenticación.
    expect((await setPolicy(admin, { trashRetentionDays: 60 }, false)).graceUntil).toBeNull();
  });

  it('una política más estricta no borra nada durante 24 h y se puede revertir', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const f = await uploadFile(ana, await encryptBlob(randomBytes(800)));
    await ana.client.post(`/api/nodes/${f.nodeId}/trash`);
    await advance(5 * DAY);
    // Error del admin: papelera a 1 día. Durante la gracia rige la anterior (30 días).
    await setPolicy(admin, { trashRetentionDays: 1, versionKeepCount: 1, versionKeepDays: 0 });
    expect(await app.lifecycle!.maintenance()).toEqual({ versions: 0, trash: 0 });
    // Ni el mantenimiento manual se salta la gracia.
    const res = await admin.client.post('/api/admin/storage/maintenance', await reauth(admin));
    expect(res.json()).toEqual({ versions: 0, trash: 0 });
    await advance(23 * 3600_000);
    expect((await app.lifecycle!.maintenance()).trash).toBe(0);
    // Revertir antes de que acabe: relajar no exige reautenticación y no queda gracia pendiente.
    await setPolicy(admin, {}, false);
    await advance(2 * 3600_000);
    expect((await app.lifecycle!.maintenance()).trash).toBe(0);
    expect(await handle.db.select().from(nodes).where(eq(nodes.id, f.nodeId))).toHaveLength(1);

    // Si no se revierte, pasada la gracia se aplica.
    await setPolicy(admin, { trashRetentionDays: 1 });
    await advance(25 * 3600_000);
    expect((await app.lifecycle!.maintenance()).trash).toBe(1);
  });

  it('el mantenimiento manual tiene límite de frecuencia', async () => {
    const admin = await user('admin', 'admin');
    for (let i = 0; i < 5; i++) {
      const res = await admin.client.post('/api/admin/storage/maintenance', await reauth(admin));
      expect(res.statusCode, res.body).toBe(200);
    }
    const res = await admin.client.post('/api/admin/storage/maintenance', await reauth(admin));
    expect(res.statusCode).toBe(429);
  });

  it('un subárbol que falla al purgarse no bloquea la purga del resto (en orden de antigüedad)', async () => {
    const ana = await user('ana');
    const a = await uploadFile(ana, await encryptBlob(randomBytes(800)));
    const c = await uploadFile(ana, await encryptBlob(randomBytes(800)));
    await ana.client.post(`/api/nodes/${a.nodeId}/trash`);
    await advance(DAY);
    await ana.client.post(`/api/nodes/${c.nodeId}/trash`);
    await advance(31 * DAY);
    const lc = app.lifecycle! as unknown as {
      purgeOne: (s: { id: string }, cutoff: Date) => Promise<number>;
    };
    const original = lc.purgeOne.bind(lc);
    const seen: string[] = [];
    const spy = vi.spyOn(lc, 'purgeOne').mockImplementation(async (s, cutoff) => {
      seen.push(s.id);
      if (s.id === a.nodeId) throw new Error('subárbol corrupto');
      return original(s, cutoff);
    });
    try {
      expect((await app.lifecycle!.maintenance()).trash).toBe(1);
    } finally {
      spy.mockRestore();
    }
    expect(seen).toEqual([a.nodeId, c.nodeId]);
    const left = (await handle.db.select({ id: nodes.id }).from(nodes)).map((n) => n.id);
    expect(left).toContain(a.nodeId);
    expect(left).not.toContain(c.nodeId);
  });

  it('la retención de un archivo que falla no bloquea la del resto ni rompe la subida', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    await setPolicy(admin, { versionKeepCount: 1, versionKeepDays: 0 });
    await advance(25 * 3600_000);
    const lc = app.lifecycle!;
    const spy = vi.spyOn(lc, 'pruneNode').mockRejectedValue(new Error('fallo de retención'));
    let f: Awaited<ReturnType<typeof uploadFile>>;
    let g: Awaited<ReturnType<typeof uploadFile>>;
    let v2: string;
    let g2: string;
    try {
      // Las subidas se completan aunque la retención (después del commit) falle.
      f = await uploadFile(ana, await encryptBlob(randomBytes(500)));
      v2 = await uploadVersion(ana, f.nodeId, await encryptBlob(randomBytes(500)));
      g = await uploadFile(ana, await encryptBlob(randomBytes(500)));
      g2 = await uploadVersion(ana, g.nodeId, await encryptBlob(randomBytes(500)));
      expect(await versionsOf(ana, f.nodeId)).toHaveLength(2);
      expect(await versionsOf(ana, g.nodeId)).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
    // Mantenimiento: el primer archivo falla, el segundo se poda igualmente.
    const original = lc.pruneNode.bind(lc);
    const spy2 = vi.spyOn(lc, 'pruneNode').mockImplementation(async (tx, nodeId, policy) => {
      if (nodeId === f.nodeId) throw new Error('fallo de retención');
      return original(tx, nodeId, policy);
    });
    try {
      expect((await lc.maintenance()).versions).toBe(1);
    } finally {
      spy2.mockRestore();
    }
    expect((await versionsOf(ana, g.nodeId)).map((v) => v.id)).toEqual([g2]);
    expect((await versionsOf(ana, f.nodeId)).map((v) => v.id)).toContain(v2);
  });
});
