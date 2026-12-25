import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBase64Url } from '@fers-drive/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { resetAccount } from '../src/accounts.js';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import {
  blobDeletions,
  fileVersions,
  nodes,
  sessions,
  stars,
  storageTargets,
  users,
} from '../src/db/schema.js';
import { StorageError } from '../src/storage/errors.js';
import { objectRelPath } from '../src/storage/paths.js';
import { StorageService } from '../src/storage/service.js';
import { createSettingsStore } from '../src/settings.js';
import { Client, OPEN_LIMITS, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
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

describe.skipIf(!hasDb)('árbol y almacenamiento (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let storage: StorageService;
  let root: string;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 4 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });

  beforeEach(async () => {
    await truncateAll(handle);
    ({ storage, root } = await makeStorage(handle));
    app = await makeApp(handle, { storage });
  });
  afterEach(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  /** Usuario activo con raíz y sesión `full` (sin pasar por el registro: aquí se prueba el árbol). */
  async function user(username: string, role: 'admin' | 'user' = 'user'): Promise<TestUser> {
    const id = randomUUID();
    const rootId = randomUUID();
    await handle.db.insert(users).values({
      id,
      username,
      role,
      status: 'active',
      totpEnabled: role === 'admin',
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
    return { id, rootId, client };
  }

  async function folder(u: TestUser, parentId: string, id = randomUUID()) {
    const res = await u.client.post('/api/nodes', {
      id,
      parentId,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    expect(res.statusCode, res.body).toBe(201);
    return id;
  }

  const patch = (u: TestUser, id: string, body: unknown) =>
    u.client.req('PATCH', `/api/nodes/${id}`, body);

  async function sync(u: TestUser, since = 0, limit?: number) {
    const res = await u.client.get(`/api/sync?since=${since}${limit ? `&limit=${limit}` : ''}`);
    expect(res.statusCode, res.body).toBe(200);
    return res.json() as {
      nodes: {
        id: string;
        parentId: string | null;
        trashedAt: string | null;
        starred: boolean;
        changeSeq: number;
        encMeta: string;
      }[];
      tombstones: { id: string; changeSeq: number }[];
      nextSince: number;
      hasMore: boolean;
    };
  }

  /** Versión completa con un blob real en disco (lo que hará la subida del change 05). */
  async function fileWithBlob(u: TestUser, parentId: string, content: Buffer) {
    const nodeId = randomUUID();
    const versionId = randomUUID();
    await handle.db.transaction(async (tx) => {
      await tx.insert(nodes).values({
        id: nodeId,
        ownerId: u.id,
        parentId,
        type: 'file',
        encMeta: randomBytes(106),
        wrappedKey: randomBytes(74),
        wrapKind: 'parent',
      });
      const r = await storage.reserve(tx, {
        userId: u.id,
        bytes: content.length,
        objectId: versionId,
      });
      const backend = storage.backend(r.targetId);
      const temp = await backend.createTemp();
      await backend.writeAt(temp, 0, content);
      await backend.commit(temp, versionId, content.length);
      await tx.insert(fileVersions).values({
        id: versionId,
        nodeId,
        blobId: randomUUID(),
        wrappedCvk: randomBytes(74),
        encVmeta: randomBytes(106),
        cipherSize: content.length,
        storageTargetId: r.targetId,
        storagePath: r.storagePath,
        status: 'complete',
        createdBy: u.id,
        completedAt: new Date(),
      });
      await tx
        .update(nodes)
        .set({ currentVersionId: versionId, cipherBytes: content.length })
        .where(eq(nodes.id, nodeId));
    });
    return { nodeId, versionId };
  }

  it('crea el destino inicial con marcador y no lo duplica al reiniciar', async () => {
    const targets = await handle.db.select().from(storageTargets);
    expect(targets).toHaveLength(1);
    expect(targets[0]).toMatchObject({ name: 'principal', status: 'active' });
    expect(existsSync(join(root, '.fers-drive-target'))).toBe(true);
    await (await makeStorage(handle, { root })).storage.init();
    expect(await handle.db.select().from(storageTargets)).toHaveLength(1);
  });

  it('crear carpetas, renombrar, mover y sincronizar', async () => {
    const ana = await user('ana');
    const a = await folder(ana, ana.rootId);
    const b2 = await folder(ana, ana.rootId);
    const c = await folder(ana, a);

    let s = await sync(ana);
    expect(s.nodes.map((n) => n.id).sort()).toEqual([ana.rootId, a, b2, c].sort());
    const since = s.nextSince;

    const newMeta = meta();
    expect((await patch(ana, c, { encMeta: newMeta })).statusCode).toBe(200);
    const moved = await patch(ana, c, { parentId: b2, expectedParentId: a, wrappedKey: wrapped() });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json()).toMatchObject({ id: c, parentId: b2, encMeta: newMeta });

    s = await sync(ana, since);
    expect(s.nodes.map((n) => n.id)).toEqual([c]);
    expect(s.nextSince).toBeGreaterThan(since);
    expect((await sync(ana, s.nextSince)).nodes).toEqual([]);
  });

  it('mover: ciclos, padre esperado, destino no carpeta y raíz', async () => {
    const ana = await user('ana');
    const a = await folder(ana, ana.rootId);
    const child = await folder(ana, a);
    const grandchild = await folder(ana, child);

    // A dentro de su nieto o de sí misma: ciclo.
    let res = await patch(ana, a, {
      parentId: grandchild,
      expectedParentId: ana.rootId,
      wrappedKey: wrapped(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'cycle' });
    res = await patch(ana, a, { parentId: a, expectedParentId: ana.rootId, wrappedKey: wrapped() });
    expect(res.json()).toEqual({ error: 'cycle' });
    // Padre esperado desactualizado.
    res = await patch(ana, grandchild, {
      parentId: ana.rootId,
      expectedParentId: a,
      wrappedKey: wrapped(),
    });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'conflict' });
    // La raíz no se mueve ni se renombra.
    res = await patch(ana, ana.rootId, { encMeta: meta() });
    expect(res.statusCode).toBe(403);
    // Campos de mover incompletos.
    res = await patch(ana, a, { parentId: child });
    expect(res.statusCode).toBe(400);
    // Destino que es un archivo.
    const { nodeId: file } = await fileWithBlob(ana, ana.rootId, Buffer.from('x'.repeat(100)));
    res = await patch(ana, a, {
      parentId: file,
      expectedParentId: ana.rootId,
      wrappedKey: wrapped(),
    });
    expect(res.json()).toEqual({ error: 'conflict' });
    res = await ana.client.post('/api/nodes', {
      id: randomUUID(),
      parentId: file,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    expect(res.statusCode).toBe(409);
  });

  it('movimientos concurrentes cruzados no crean un ciclo', async () => {
    const ana = await user('ana');
    const a = await folder(ana, ana.rootId);
    const b2 = await folder(ana, ana.rootId);
    const results = await Promise.all([
      patch(ana, a, { parentId: b2, expectedParentId: ana.rootId, wrappedKey: wrapped() }),
      patch(ana, b2, { parentId: a, expectedParentId: ana.rootId, wrappedKey: wrapped() }),
    ]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
  });

  it('validación: ids, tamaños de enc_meta y claves, id duplicado', async () => {
    const ana = await user('ana');
    const bad = [
      { id: 'no-uuid', parentId: ana.rootId, encMeta: meta(), wrappedKey: wrapped() },
      { id: randomUUID(), parentId: ana.rootId, encMeta: meta(8193), wrappedKey: wrapped() },
      { id: randomUUID(), parentId: ana.rootId, encMeta: meta(10), wrappedKey: wrapped() },
      { id: randomUUID(), parentId: ana.rootId, encMeta: meta(), wrappedKey: b(randomBytes(75)) },
      {
        id: randomUUID().toUpperCase(),
        parentId: ana.rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
      },
    ];
    for (const body of bad)
      expect((await ana.client.post('/api/nodes', body)).statusCode).toBe(400);
    const id = await folder(ana, ana.rootId);
    const dup = await ana.client.post('/api/nodes', {
      id,
      parentId: ana.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    expect(dup.statusCode).toBe(409);
    // Reutilizar como id de carpeta el id de la raíz de otro usuario: 409, sin tocar nada.
    const bob = await user('bob');
    const steal = await ana.client.post('/api/nodes', {
      id: bob.rootId,
      parentId: ana.rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    expect(steal.statusCode).toBe(409);
    const [bobRoot] = await handle.db.select().from(nodes).where(eq(nodes.id, bob.rootId));
    expect(bobRoot!.ownerId).toBe(bob.id);
    // Sin CSRF o sin sesión.
    expect((await ana.client.post('/api/nodes', {}, { csrf: false })).statusCode).toBe(403);
    expect((await new Client(app).get('/api/sync')).statusCode).toBe(401);
    expect((await ana.client.get('/api/sync?since=-1')).statusCode).toBe(400);
    expect((await ana.client.get('/api/sync?limit=5000')).statusCode).toBe(400);
  });

  it('aislamiento: B no ve ni toca nodos de A y recibe el mismo 404 que con un id inexistente', async () => {
    const ana = await user('ana');
    const bob = await user('bob');
    const a = await folder(ana, ana.rootId);
    const { nodeId: file, versionId } = await fileWithBlob(ana, a, Buffer.from('cifrado de ana'));

    const bobSync = await sync(bob);
    expect(bobSync.nodes.map((n) => n.id)).toEqual([bob.rootId]);

    const missing = randomUUID();
    for (const id of [a, file, missing, 'no-es-un-uuid']) {
      const attempts = [
        await patch(bob, id, { encMeta: meta() }),
        await bob.client.post(`/api/nodes/${id}/trash`),
        await bob.client.post(`/api/nodes/${id}/restore`),
        await bob.client.req('DELETE', `/api/nodes/${id}`),
        await bob.client.req('PUT', `/api/nodes/${id}/star`),
        await bob.client.get(`/api/nodes/${id}/versions`),
        await bob.client.get(`/api/blobs/${id}`),
      ];
      for (const res of attempts) {
        expect(res.statusCode, `${id} ${res.body}`).toBe(404);
        expect(res.json()).toEqual({ error: 'not_found' });
      }
    }
    expect((await bob.client.get(`/api/blobs/${versionId}`)).statusCode).toBe(404);
    // Ni crear dentro de una carpeta ajena ni mover a ella / desde ella.
    let res = await bob.client.post('/api/nodes', {
      id: randomUUID(),
      parentId: a,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    expect(res.statusCode).toBe(404);
    const mine = await folder(bob, bob.rootId);
    res = await patch(bob, mine, {
      parentId: a,
      expectedParentId: bob.rootId,
      wrappedKey: wrapped(),
    });
    expect(res.statusCode).toBe(404);
    res = await patch(ana, a, {
      parentId: mine,
      expectedParentId: ana.rootId,
      wrappedKey: wrapped(),
    });
    expect(res.statusCode).toBe(404);
    // Nada cambió en los nodos de Ana.
    const [row] = await handle.db.select().from(nodes).where(eq(nodes.id, a));
    expect(row!.trashedAt).toBeNull();
    expect(row!.parentId).toBe(ana.rootId);
    expect(await handle.db.select().from(stars)).toHaveLength(0);
  });

  it('papelera, restaurar (a la raíz si el padre sigue en la papelera) y destacados', async () => {
    const ana = await user('ana');
    const p = await folder(ana, ana.rootId);
    const child = await folder(ana, p);
    const before = (await sync(ana)).nextSince;

    expect((await ana.client.req('PUT', `/api/nodes/${child}/star`)).statusCode).toBe(204);
    let s = await sync(ana, before);
    expect(s.nodes).toMatchObject([{ id: child, starred: true }]);

    expect((await ana.client.post(`/api/nodes/${child}/trash`)).statusCode).toBe(200);
    expect((await ana.client.post(`/api/nodes/${p}/trash`)).statusCode).toBe(200);
    // Idempotente.
    expect((await ana.client.post(`/api/nodes/${p}/trash`)).statusCode).toBe(200);
    // La raíz no va a la papelera; no se crea ni renombra dentro de algo en la papelera.
    expect((await ana.client.post(`/api/nodes/${ana.rootId}/trash`)).statusCode).toBe(403);
    let res = await ana.client.post('/api/nodes', {
      id: randomUUID(),
      parentId: p,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    expect(res.json()).toEqual({ error: 'trashed' });
    res = await patch(ana, child, { encMeta: meta() });
    expect(res.json()).toEqual({ error: 'trashed' });

    // Restaurar el hijo con el padre aún en la papelera: hace falta re-envolver para otro destino.
    res = await ana.client.post(`/api/nodes/${child}/restore`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'parent_unavailable' });
    res = await ana.client.post(`/api/nodes/${child}/restore`, {
      parentId: p,
      wrappedKey: wrapped(),
    });
    expect(res.json()).toEqual({ error: 'trashed' });
    res = await ana.client.post(`/api/nodes/${child}/restore`, {
      parentId: ana.rootId,
      wrappedKey: wrapped(),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: child, parentId: ana.rootId, trashedAt: null });

    // Restaurar el padre en su sitio.
    res = await ana.client.post(`/api/nodes/${p}/restore`);
    expect(res.statusCode).toBe(200);
    res = await ana.client.post(`/api/nodes/${p}/restore`);
    expect(res.json()).toEqual({ error: 'not_trashed' });

    expect((await ana.client.req('DELETE', `/api/nodes/${child}/star`)).statusCode).toBe(204);
    s = await sync(ana);
    expect(s.nodes.find((n) => n.id === child)).toMatchObject({ starred: false, trashedAt: null });
  });

  it('borrado definitivo: solo desde la papelera, subárbol, lápidas y blobs borrados del disco', async () => {
    const ana = await user('ana');
    const p = await folder(ana, ana.rootId);
    const sub = await folder(ana, p);
    const f1 = await fileWithBlob(ana, sub, Buffer.from('uno'));
    const f2 = await fileWithBlob(ana, p, Buffer.from('dos'));
    await ana.client.req('PUT', `/api/nodes/${sub}/star`);
    const path1 = join(root, objectRelPath(f1.versionId));
    expect(existsSync(path1)).toBe(true);
    const since = (await sync(ana)).nextSince;

    let res = await ana.client.req('DELETE', `/api/nodes/${p}`);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ error: 'not_trashed' });
    // Un hijo de algo en la papelera no está «directamente» en ella.
    await ana.client.post(`/api/nodes/${p}/trash`);
    expect((await ana.client.req('DELETE', `/api/nodes/${sub}`)).statusCode).toBe(409);

    res = await ana.client.req('DELETE', `/api/nodes/${p}`);
    expect(res.statusCode).toBe(204);
    await storage.processDeletions();
    expect(existsSync(path1)).toBe(false);
    expect(existsSync(join(root, objectRelPath(f2.versionId)))).toBe(false);
    expect(await handle.db.select().from(blobDeletions)).toHaveLength(0);
    expect(await handle.db.select().from(fileVersions)).toHaveLength(0);
    expect(await handle.db.select().from(stars)).toHaveLength(0);

    const s = await sync(ana, since);
    expect(s.tombstones.map((t) => t.id).sort()).toEqual([p, sub, f1.nodeId, f2.nodeId].sort());
    expect(s.nodes).toEqual([]);
    expect((await sync(ana, s.nextSince)).tombstones).toEqual([]);
  });

  it('sync paginado sin perder ni repetir cambios', async () => {
    const ana = await user('ana');
    const ids = [ana.rootId];
    for (let i = 0; i < 7; i++) ids.push(await folder(ana, ana.rootId));
    await ana.client.post(`/api/nodes/${ids[3]}/trash`);
    await ana.client.req('DELETE', `/api/nodes/${ids[3]}`);
    const seen = new Set<string>();
    const tombs: string[] = [];
    let since = 0;
    let pages = 0;
    for (;;) {
      const page = await sync(ana, since, 3);
      page.nodes.forEach((n) => {
        expect(seen.has(n.id)).toBe(false);
        seen.add(n.id);
      });
      tombs.push(...page.tombstones.map((t) => t.id));
      since = page.nextSince;
      pages++;
      if (!page.hasMore) break;
    }
    expect(pages).toBeGreaterThan(2);
    expect([...seen].sort()).toEqual(ids.filter((id) => id !== ids[3]).sort());
    expect(tombs).toEqual([ids[3]]);
  });

  it('versiones y blobs: Range, cabeceras, bordes y 416', async () => {
    const ana = await user('ana');
    const content = Buffer.from([...Array(1000).keys()].map((i) => i % 251));
    const { nodeId, versionId } = await fileWithBlob(ana, ana.rootId, content);

    const versions = await ana.client.get(`/api/nodes/${nodeId}/versions`);
    expect(versions.statusCode).toBe(200);
    expect(versions.json()).toMatchObject([{ id: versionId, cipherSize: 1000, current: true }]);

    const url = `/api/blobs/${versionId}`;
    const get = (range?: string) =>
      ana.client.req('GET', url, undefined, { headers: range ? { range } : {} });

    let res = await get();
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('application/octet-stream');
    expect(res.headers['x-content-type-options']).toBe('nosniff');
    expect(res.headers['content-disposition']).toBe('attachment');
    expect(res.headers['accept-ranges']).toBe('bytes');
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.headers['content-length']).toBe('1000');
    expect(res.rawPayload.equals(content)).toBe(true);

    res = await get('bytes=0-0');
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 0-0/1000');
    expect(res.rawPayload.equals(content.subarray(0, 1))).toBe(true);

    res = await get('bytes=990-');
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 990-999/1000');
    expect(res.rawPayload.equals(content.subarray(990))).toBe(true);

    res = await get('bytes=-5');
    expect(res.headers['content-range']).toBe('bytes 995-999/1000');
    expect(res.headers['content-length']).toBe('5');

    res = await get('bytes=500-5000');
    expect(res.statusCode).toBe(206);
    expect(res.headers['content-range']).toBe('bytes 500-999/1000');
    expect(res.rawPayload.length).toBe(500);

    res = await get('bytes=1000-');
    expect(res.statusCode).toBe(416);
    expect(res.headers['content-range']).toBe('bytes */1000');
    expect(res.json()).toEqual({ error: 'range_not_satisfiable' });

    // Varios rangos o sintaxis desconocida: se ignora Range y va entero.
    res = await get('bytes=0-1,4-5');
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.length).toBe(1000);

    // Una versión en subida no se sirve.
    await handle.db
      .update(fileVersions)
      .set({ status: 'uploading' })
      .where(eq(fileVersions.id, versionId));
    expect((await get()).statusCode).toBe(404);
  });

  it('blob ausente del disco o destino sin marcador: 503 sin detalles', async () => {
    const ana = await user('ana');
    const { versionId } = await fileWithBlob(ana, ana.rootId, Buffer.from('abc'));
    await rm(join(root, objectRelPath(versionId)));
    let res = await ana.client.get(`/api/blobs/${versionId}`);
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ error: 'storage_unavailable' });
    // Disco «desmontado»: el marcador falta y el destino queda no disponible.
    await rm(join(root, '.fers-drive-target'));
    await storage.refresh();
    res = await ana.client.get(`/api/blobs/${versionId}`);
    expect(res.statusCode).toBe(503);
    await expect(
      handle.db.transaction((tx) =>
        storage.reserve(tx, { userId: ana.id, bytes: 1, objectId: randomUUID() }),
      ),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('reservas: tope global, espacio libre mínimo, capacidad del destino y gancho de cuota', async () => {
    const ana = await user('ana');
    await fileWithBlob(ana, ana.rootId, Buffer.alloc(600));
    expect(await storage.userUsage(ana.id)).toBe(600);
    expect(await storage.globalUsage()).toBe(600);

    const reserve = (bytes: number) =>
      handle.db.transaction((tx) =>
        storage.reserve(tx, { userId: ana.id, bytes, objectId: randomUUID() }),
      );

    await storage.setLimits({ maxBytes: 1000, minFreeBytes: 0 });
    await expect(reserve(400)).resolves.toMatchObject({
      storagePath: expect.stringMatching(/^objects\//),
    });
    await expect(reserve(401)).rejects.toMatchObject({ code: 'insufficient_storage' });

    // Espacio libre mínimo imposible de cumplir en el disco de pruebas.
    await storage.setLimits({ maxBytes: 1e15, minFreeBytes: Number.MAX_SAFE_INTEGER });
    await expect(reserve(1)).rejects.toMatchObject({ code: 'insufficient_storage' });
    await storage.setLimits({ maxBytes: 1e15, minFreeBytes: 0 });

    // Capacidad propia del destino.
    const [target] = await handle.db.select().from(storageTargets);
    await storage.updateTarget(target!.id, { capacityBytes: 700 });
    await expect(reserve(101)).rejects.toMatchObject({ code: 'insufficient_storage' });
    await storage.updateTarget(target!.id, { capacityBytes: null, status: 'read_only' });
    await expect(reserve(1)).rejects.toMatchObject({ code: 'unavailable' });
    await storage.updateTarget(target!.id, { status: 'active' });

    // Gancho de cuota (07): recibe el uso actual y puede rechazar.
    const calls: unknown[] = [];
    const quota = new StorageService({
      db: handle.db,
      settings: createSettingsStore(handle.db),
      defaults: { root, maxBytes: 1e15, minFreeBytes: 0 },
      quota: async (_tx, input) => {
        calls.push(input);
        if (input.usedBytes + input.bytes > 1000)
          throw new StorageError('insufficient_storage', 'quota');
      },
    });
    await quota.init();
    await expect(
      handle.db.transaction((tx) =>
        quota.reserve(tx, { userId: ana.id, bytes: 500, objectId: randomUUID() }),
      ),
    ).rejects.toThrow(StorageError);
    expect(calls).toEqual([{ userId: ana.id, bytes: 500, usedBytes: 600 }]);
  });

  it('uso por usuario: versiones completas + en subida + papelera', async () => {
    const ana = await user('ana');
    const bob = await user('bob');
    const f = await fileWithBlob(ana, ana.rootId, Buffer.alloc(100));
    await fileWithBlob(ana, ana.rootId, Buffer.alloc(50));
    await fileWithBlob(bob, bob.rootId, Buffer.alloc(7));
    await handle.db
      .update(fileVersions)
      .set({ status: 'uploading' })
      .where(eq(fileVersions.id, f.versionId));
    await ana.client.post(`/api/nodes/${f.nodeId}/trash`);
    const usage = await storage.usageByUser();
    expect(usage.get(ana.id)).toBe(150);
    expect(usage.get(bob.id)).toBe(7);
  });

  it('el reinicio de cuenta borra versiones, destacados, lápidas y blobs del usuario', async () => {
    const ana = await user('ana');
    const bob = await user('bob');
    const f = await fileWithBlob(ana, ana.rootId, Buffer.from('de ana'));
    const g = await fileWithBlob(bob, bob.rootId, Buffer.from('de bob'));
    await ana.client.req('PUT', `/api/nodes/${f.nodeId}/star`);
    const tmp = await folder(ana, ana.rootId);
    await ana.client.post(`/api/nodes/${tmp}/trash`);
    await ana.client.req('DELETE', `/api/nodes/${tmp}`);

    await handle.db.transaction((tx) => resetAccount(tx, ana.id, null, Date.now(), storage));
    await storage.processDeletions();
    expect(existsSync(join(root, objectRelPath(f.versionId)))).toBe(false);
    expect(existsSync(join(root, objectRelPath(g.versionId)))).toBe(true);
    const counts = await handle.db.execute<{ n: number; v: number; s: number; t: number }>(sql`
      select (select count(*)::int from nodes where owner_id = ${ana.id}) as n,
             (select count(*)::int from file_versions v join nodes x on x.id = v.node_id where x.owner_id = ${ana.id}) as v,
             (select count(*)::int from stars where user_id = ${ana.id}) as s,
             (select count(*)::int from node_tombstones where owner_id = ${ana.id}) as t`);
    expect(counts[0]).toEqual({ n: 0, v: 0, s: 0, t: 0 });
    // Sin servicio de almacenamiento no se puede reiniciar a alguien con blobs.
    await expect(handle.db.transaction((tx) => resetAccount(tx, bob.id, null))).rejects.toThrow(
      /storage/,
    );
  });

  describe('admin de almacenamiento', () => {
    it('lista destinos, espacio y uso por usuario sin nombres de archivo; solo admin', async () => {
      const admin = await user('admin', 'admin');
      const ana = await user('ana');
      await fileWithBlob(ana, ana.rootId, Buffer.alloc(42));
      expect((await ana.client.get('/api/admin/storage')).statusCode).toBe(403);
      const res = await admin.client.get('/api/admin/storage');
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json();
      expect(body.limits).toEqual({ maxBytes: 150e9, minFreeBytes: 0 });
      expect(body.usedBytes).toBe(42);
      expect(body.targets).toHaveLength(1);
      expect(body.targets[0]).toMatchObject({ available: true, problem: null, usedBytes: 42 });
      expect(body.targets[0].freeBytes).toBeGreaterThan(0);
      expect(body.users.find((u: { username: string }) => u.username === 'ana')).toMatchObject({
        usedBytes: 42,
        nodes: 2,
      });
      expect(res.body).not.toMatch(/encMeta|enc_meta|wrapped/i);
    });

    it('alta de destinos: ruta existente, directorio, escribible y sin solaparse', async () => {
      const admin = await user('admin', 'admin');
      const extra = await mkdtemp(join(tmpdir(), 'fd-extra-'));
      try {
        const post = (body: unknown) => admin.client.post('/api/admin/storage/targets', body);
        for (const rootPath of [
          'relativa/ruta',
          join(extra, 'no-existe'),
          join(root, 'objects'),
          root,
          '/',
          join(root, '..', root.split('/').pop()!, 'tmp'),
        ]) {
          const res = await post({ name: 'x', rootPath });
          expect(res.statusCode, rootPath).toBe(400);
        }
        // Un enlace simbólico que apunta dentro de otro destino también se solapa.
        await symlink(root, join(extra, 'alias'));
        expect((await post({ name: 'x', rootPath: join(extra, 'alias') })).json()).toEqual({
          error: 'invalid_root',
        });
        await mkdir(join(extra, 'disco2'));
        const ok = await post({ name: 'disco 2', rootPath: join(extra, 'disco2'), priority: 5 });
        expect(ok.statusCode, ok.body).toBe(201);
        expect(existsSync(join(extra, 'disco2', '.fers-drive-target'))).toBe(true);
        // Contener otro destino tampoco.
        expect((await post({ name: 'x', rootPath: extra })).statusCode).toBe(400);
        // Edición básica y límites.
        const id = ok.json().id as string;
        const upd = await admin.client.req('PATCH', `/api/admin/storage/targets/${id}`, {
          priority: 1,
        });
        expect(upd.statusCode, upd.body).toBe(200);
        // Cambiar el estado exige reautenticación (change 18).
        const st = await admin.client.req('PATCH', `/api/admin/storage/targets/${id}`, {
          status: 'read_only',
        });
        expect(st.statusCode).toBe(403);
        expect(st.json().error).toBe('reauth_required');
        const rp = await admin.client.req('PATCH', `/api/admin/storage/targets/${id}`, {
          rootPath: '/tmp',
        });
        expect(rp.statusCode).toBe(400);
        const lim = await admin.client.req('PUT', '/api/admin/storage/limits', {
          maxBytes: 5e9,
          minFreeBytes: 1e9,
        });
        expect(lim.json()).toEqual({ maxBytes: 5e9, minFreeBytes: 1e9 });
        const listed = (await admin.client.get('/api/admin/storage')).json();
        expect(listed.limits).toEqual({ maxBytes: 5e9, minFreeBytes: 1e9 });
        expect(listed.targets.find((t: { id: string }) => t.id === id)).toMatchObject({
          status: 'active',
          priority: 1,
        });
      } finally {
        await rm(extra, { recursive: true, force: true });
      }
    });
  });

  it('barrido de temporales huérfanos del servicio', async () => {
    const [target] = await handle.db.select().from(storageTargets);
    const backend = storage.backend(target!.id);
    await backend.createTemp();
    expect(await storage.sweepTemps(0, Date.now() + 1000)).toBe(1);
  });

  describe('endurecimiento (revisión de seguridad)', () => {
    /** Reinicia la app con otros límites (los usuarios se crean después). */
    async function restart(opts: Parameters<typeof makeApp>[1] = {}) {
      await app.close();
      app = await makeApp(handle, { storage, ...opts });
    }

    /** Cadena de `n` carpetas insertada directamente en la BD (sin pasar por los límites). */
    async function chain(u: TestUser, n: number, from = u.rootId): Promise<string[]> {
      const ids: string[] = [];
      let parent = from;
      for (let i = 0; i < n; i++) {
        const id = randomUUID();
        await handle.db.insert(nodes).values({
          id,
          ownerId: u.id,
          parentId: parent,
          type: 'folder',
          encMeta: randomBytes(106),
          wrappedKey: randomBytes(74),
          wrapKind: 'parent',
        });
        ids.push(id);
        parent = id;
      }
      return ids;
    }

    it('profundidad máxima al crear, mover y restaurar', async () => {
      await restart({ treeLimits: { maxDepth: 4 } });
      const ana = await user('ana');
      const d = [ana.rootId];
      for (let i = 1; i <= 4; i++) d.push(await folder(ana, d[i - 1]!));
      let res = await ana.client.post('/api/nodes', {
        id: randomUUID(),
        parentId: d[4],
        encMeta: meta(),
        wrappedKey: wrapped(),
      });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'too_deep' });
      // Subárbol de altura 1 (x → y) bajo d[3] (profundidad 3): 3 + 1 + 1 = 5 > 4.
      const x = await folder(ana, ana.rootId);
      await folder(ana, x);
      res = await patch(ana, x, {
        parentId: d[3],
        expectedParentId: ana.rootId,
        wrappedKey: wrapped(),
      });
      expect(res.json()).toEqual({ error: 'too_deep' });
      res = await patch(ana, x, {
        parentId: d[2],
        expectedParentId: ana.rootId,
        wrappedKey: wrapped(),
      });
      expect(res.statusCode).toBe(200);
      // Restaurar en un destino demasiado profundo.
      await ana.client.post(`/api/nodes/${x}/trash`);
      res = await ana.client.post(`/api/nodes/${x}/restore`, {
        parentId: d[3],
        wrappedKey: wrapped(),
      });
      expect(res.json()).toEqual({ error: 'too_deep' });
    });

    it('árbol más profundo que el límite: sin ciclos posibles y purga completa', async () => {
      const ana = await user('ana');
      const ids = await chain(ana, 300);
      const bottom = ids[ids.length - 1]!;
      // Mover la cima dentro de su descendiente más profunda: ciclo (no se trunca la cadena).
      let res = await patch(ana, ids[0]!, {
        parentId: bottom,
        expectedParentId: ana.rootId,
        wrappedKey: wrapped(),
      });
      expect(res.json()).toEqual({ error: 'cycle' });
      res = await ana.client.post('/api/nodes', {
        id: randomUUID(),
        parentId: bottom,
        encMeta: meta(),
        wrappedKey: wrapped(),
      });
      expect(res.json()).toEqual({ error: 'too_deep' });
      // Archivos en el fondo y a media altura; la purga encola todos los blobs y deja todas las lápidas.
      const deep = await fileWithBlob(ana, bottom, Buffer.from('al fondo'));
      const mid = await fileWithBlob(ana, ids[150]!, Buffer.from('a media altura'));
      await ana.client.post(`/api/nodes/${ids[0]}/trash`);
      res = await ana.client.req('DELETE', `/api/nodes/${ids[0]}`);
      expect(res.statusCode).toBe(204);
      await storage.processDeletions();
      expect(existsSync(join(root, objectRelPath(deep.versionId)))).toBe(false);
      expect(existsSync(join(root, objectRelPath(mid.versionId)))).toBe(false);
      const [t] = await handle.db.execute<{ n: number }>(
        sql`select count(*)::int as n from node_tombstones where owner_id = ${ana.id}`,
      );
      expect(t!.n).toBe(302);
      expect(await handle.db.select().from(blobDeletions)).toHaveLength(0);
    });

    it('un ciclo corrupto en la BD hace fallar la operación en vez de truncar', async () => {
      const ana = await user('ana');
      const [a, b2] = await chain(ana, 2);
      // Corrupción directa (imposible por la API): a cuelga de su propio hijo.
      await handle.db.update(nodes).set({ parentId: b2! }).where(eq(nodes.id, a!));
      const res = await ana.client.post('/api/nodes', {
        id: randomUUID(),
        parentId: b2,
        encMeta: meta(),
        wrappedKey: wrapped(),
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: 'internal' });
    });

    it('un id con lápida no se reutiliza', async () => {
      const ana = await user('ana');
      const id = await folder(ana, ana.rootId);
      await ana.client.post(`/api/nodes/${id}/trash`);
      await ana.client.req('DELETE', `/api/nodes/${id}`);
      const res = await ana.client.post('/api/nodes', {
        id,
        parentId: ana.rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
      });
      expect(res.statusCode).toBe(409);
    });

    it('límite de nodos por usuario y de frecuencia de altas', async () => {
      await restart({ treeLimits: { maxNodesPerUser: 3 } });
      const ana = await user('ana');
      await folder(ana, ana.rootId);
      await folder(ana, ana.rootId);
      const res = await ana.client.post('/api/nodes', {
        id: randomUUID(),
        parentId: ana.rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
      });
      expect(res.json()).toEqual({ error: 'node_limit' });

      await restart({
        limitsPolicy: {
          ...OPEN_LIMITS,
          defaults: { ...OPEN_LIMITS.defaults, nodeCreatesPerMinute: 2 },
        },
      });
      const bob = await user('bob');
      await folder(bob, bob.rootId);
      await folder(bob, bob.rootId);
      const limited = await bob.client.post('/api/nodes', {
        id: randomUUID(),
        parentId: bob.rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
      });
      expect(limited.statusCode).toBe(429);
    });

    it('blob cuyo tamaño no coincide con cipher_size: 503 controlado', async () => {
      const ana = await user('ana');
      const { versionId } = await fileWithBlob(ana, ana.rootId, Buffer.from('0123456789'));
      await truncate(join(root, objectRelPath(versionId)), 4);
      const res = await ana.client.get(`/api/blobs/${versionId}`);
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ error: 'storage_unavailable' });
    });

    it('expira versiones en subida abandonadas y encola su objeto', async () => {
      const ana = await user('ana');
      const old = await fileWithBlob(ana, ana.rootId, Buffer.from('abandonada'));
      const fresh = await fileWithBlob(ana, ana.rootId, Buffer.from('reciente'));
      await handle.db
        .update(fileVersions)
        .set({ status: 'uploading', createdAt: new Date(Date.now() - 8 * 86400_000) })
        .where(eq(fileVersions.id, old.versionId));
      await handle.db
        .update(fileVersions)
        .set({ status: 'uploading' })
        .where(eq(fileVersions.id, fresh.versionId));
      const result = await storage.maintenance();
      expect(result.expired).toBe(1);
      expect(existsSync(join(root, objectRelPath(old.versionId)))).toBe(false);
      expect(existsSync(join(root, objectRelPath(fresh.versionId)))).toBe(true);
    });

    it('la cola de borrado deja de reintentar tras el tope', async () => {
      const [target] = await handle.db.select().from(storageTargets);
      const objectId = randomUUID();
      // Un directorio donde debería estar el objeto: borrar falla siempre.
      await mkdir(join(root, objectRelPath(objectId)), { recursive: true });
      await handle.db.insert(blobDeletions).values({ storageTargetId: target!.id, objectId });
      for (let i = 0; i < 12; i++) await storage.processDeletions();
      const [row] = await handle.db.select().from(blobDeletions);
      expect(row!.attempts).toBe(10);
    });

    it('dos destinos en el mismo sistema de archivos comparten lo pendiente', async () => {
      const ana = await user('ana');
      const extra = await mkdtemp(join(tmpdir(), 'fd-same-dev-'));
      try {
        await storage.createTarget({ name: 'mismo disco', rootPath: extra, priority: 10 });
        const [first] = await handle.db
          .select()
          .from(storageTargets)
          .where(eq(storageTargets.name, 'principal'));
        const free = (await storage.backend(first!.id).space()).free;
        // Una subida pendiente en el destino principal que ocupa todo el espacio libre.
        const nodeId = randomUUID();
        await handle.db.insert(nodes).values({
          id: nodeId,
          ownerId: ana.id,
          parentId: ana.rootId,
          type: 'file',
          encMeta: randomBytes(106),
          wrappedKey: randomBytes(74),
          wrapKind: 'parent',
        });
        await handle.db.insert(fileVersions).values({
          id: randomUUID(),
          nodeId,
          blobId: randomUUID(),
          wrappedCvk: randomBytes(74),
          encVmeta: randomBytes(106),
          cipherSize: free,
          storageTargetId: first!.id,
          storagePath: 'objects/00/00/x',
          status: 'uploading',
        });
        await storage.setLimits({ maxBytes: Number.MAX_SAFE_INTEGER, minFreeBytes: 0 });
        // Sin cuota (change 07): aquí se prueba el espacio del disco, no la cuota.
        await handle.db.update(users).set({ quotaUnlimited: true }).where(eq(users.id, ana.id));
        await expect(
          handle.db.transaction((tx) =>
            storage.reserve(tx, { userId: ana.id, bytes: 1_000_000, objectId: randomUUID() }),
          ),
        ).rejects.toMatchObject({ code: 'insufficient_storage' });
      } finally {
        await rm(extra, { recursive: true, force: true });
      }
    });

    it('alta de destinos: rutas del sistema, app y raíz por defecto denegadas; ruta resuelta guardada', async () => {
      const admin = await user('admin', 'admin');
      const post = (body: unknown) => admin.client.post('/api/admin/storage/targets', body);
      for (const rootPath of [
        '/etc',
        '/usr/local',
        '/var',
        '/proc',
        process.cwd(),
        join(process.cwd(), 'src'),
      ]) {
        const res = await post({ name: 'x', rootPath });
        expect(res.statusCode, rootPath).toBe(400);
        expect(res.json()).toEqual({ error: 'invalid_root' });
      }
      const extra = await mkdtemp(join(tmpdir(), 'fd-real-'));
      try {
        await mkdir(join(extra, 'disco'));
        await symlink(join(extra, 'disco'), join(extra, 'alias'));
        const ok = await post({ name: 'disco', rootPath: join(extra, 'alias') });
        expect(ok.statusCode, ok.body).toBe(201);
        const [row] = await handle.db
          .select()
          .from(storageTargets)
          .where(eq(storageTargets.id, ok.json().id as string));
        expect(row!.rootPath).toBe(await realpath(join(extra, 'disco')));
        // Un directorio con marcador ajeno se rechaza sin crear tmp/ en él.
        await mkdir(join(extra, 'ajeno'));
        await writeFile(join(extra, 'ajeno', '.fers-drive-target'), '{"targetId":"otro"}');
        expect((await post({ name: 'y', rootPath: join(extra, 'ajeno') })).statusCode).toBe(400);
        expect(existsSync(join(extra, 'ajeno', 'tmp'))).toBe(false);
      } finally {
        await rm(extra, { recursive: true, force: true });
      }
    });

    it('denegación configurable de rutas extra', async () => {
      const extra = await mkdtemp(join(tmpdir(), 'fd-deny-'));
      try {
        const svc = new StorageService({
          db: handle.db,
          settings: createSettingsStore(handle.db),
          defaults: { root, maxBytes: 1e15, minFreeBytes: 0 },
          denyPaths: [extra],
        });
        await svc.init();
        await mkdir(join(extra, 'dentro'));
        await expect(svc.validateNewRoot(join(extra, 'dentro'))).rejects.toMatchObject({
          code: 'invalid_root',
        });
      } finally {
        await rm(extra, { recursive: true, force: true });
      }
    });
  });
});
