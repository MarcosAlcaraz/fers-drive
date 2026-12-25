/**
 * Prueba de carga (change 16): con 10 subidas a la vez, una reserva que ya tenía el bloqueo global
 * pedía otra conexión al pool (para leer un ajuste) mientras las otras 9 esperaban ese bloqueo: el
 * servidor quedaba colgado para siempre. Con un pool de UNA conexión, cualquier consulta fuera de
 * la transacción mientras se tiene un bloqueo cuelga al momento: cada operación debe terminar.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  createEncryptStream,
  deriveContentKeys,
  encryptVersionMeta,
  generateKey,
} from '@fers-drive/crypto';
import { chunkSpan, toBase64Url } from '@fers-drive/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { nodes, sessions, users } from '../src/db/schema.js';
import { RESERVE_LOCK } from '../src/locks.js';
import type { StorageService } from '../src/storage/service.js';
import { TargetIo } from '../src/storage/target-io.js';
import { Client, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;
const wrapped = () => b(randomBytes(74));
const meta = () => b(randomBytes(106));
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function encryptBlob(plain: Uint8Array) {
  const cvk = generateKey();
  const blobId = randomUUID();
  const keys = await deriveContentKeys(cvk, blobId);
  const stream = new Blob([plain]).stream().pipeThrough(createEncryptStream(keys));
  const blob = new Uint8Array(await new Response(stream).arrayBuffer());
  const encVmeta = await encryptVersionMeta(cvk, blobId, { size: plain.byteLength });
  return { blobId, blob, encVmeta, header: blob.subarray(0, 64) };
}

/** Falla (en vez de colgar la suite) si la operación no termina. */
function within<T>(label: string, p: Promise<T>, ms = 8000): Promise<T> {
  return Promise.race([
    p,
    new Promise<T>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${label}: sin respuesta en ${ms} ms (¿interbloqueo?)`)),
        ms,
      ),
    ),
  ]);
}

describe.skipIf(!hasDb)('sin consultas al pool con un bloqueo tomado (pool de 1 conexión)', () => {
  let setupHandle: DbHandle;
  let handle: DbHandle;
  let app: FastifyInstance;
  let storage: StorageService;
  let root: string;
  let client: Client;
  let rootId: string;

  beforeAll(async () => {
    setupHandle = createDb(TEST_DATABASE_URL, { max: 2 });
    await runMigrations(setupHandle);
    await truncateAll(setupHandle);
    handle = createDb(TEST_DATABASE_URL, { max: 1 });
    // Plazo de llamada normal (60 s); espera de turno interactiva corta para la prueba D-036.
    const made = await makeStorage(handle, { io: new TargetIo({ interactiveWaitMs: 1500 }) });
    root = made.root;
    storage = made.storage;
    app = await makeApp(handle, { storage: made.storage });
    const id = randomUUID();
    rootId = randomUUID();
    await setupHandle.db
      .insert(users)
      .values({ id, username: 'pool', role: 'user', status: 'active' });
    await setupHandle.db.insert(nodes).values({
      id: rootId,
      ownerId: id,
      type: 'folder',
      encMeta: randomBytes(106),
      wrappedKey: randomBytes(74),
      wrapKind: 'master',
    });
    const { token, hash } = randomToken();
    await setupHandle.db.insert(sessions).values({
      userId: id,
      tokenHash: hash,
      stage: 'full',
      sessionSecret: randomBytes(32),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    client = new Client(app);
    client.cookie = `fd_session=${token}`;
  });

  afterAll(async () => {
    await app?.close();
    await handle?.close();
    await truncateAll(setupHandle);
    await setupHandle?.close();
    if (root) await rm(root, { recursive: true, force: true });
  });

  /** `node`: alta de archivo (la versión va dentro); sin él, versión nueva (el cuerpo es la versión). */
  async function upload(path: string, node?: Record<string, unknown>) {
    const enc = await encryptBlob(randomBytes(3000));
    const version = {
      id: randomUUID(),
      blobId: enc.blobId,
      wrappedCvk: wrapped(),
      encVmeta: b(enc.encVmeta),
      cipherSize: enc.blob.byteLength,
      header: b(enc.header),
    };
    const res = await within(path, client.post(path, node ? { ...node, version } : version));
    expect(res.statusCode, `${path}: ${res.body}`).toBe(201);
    const up = res.json().upload as { id: string };
    const span = chunkSpan(enc.blob.byteLength, 0, 1);
    const chunk = Buffer.from(enc.blob.subarray(span.start, span.end));
    const put = await within(
      'chunks',
      client.req('PUT', `/api/uploads/${up.id}/chunks?from=0&count=1`, chunk, {
        headers: { 'content-type': 'application/octet-stream', 'x-fd-sha256': sha(chunk) },
      }),
    );
    expect(put.statusCode, put.body).toBe(200);
    const done = await within('complete', client.post(`/api/uploads/${up.id}/complete`));
    expect(done.statusCode, done.body).toBe(200);
    return version.id;
  }

  it('carpetas, subidas, versiones, copia, papelera y borrado terminan', async () => {
    const folderId = randomUUID();
    const folder = await within(
      'carpeta',
      client.post('/api/nodes', {
        id: folderId,
        parentId: rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
      }),
    );
    expect(folder.statusCode, folder.body).toBe(201);
    const fileId = randomUUID();
    await upload('/api/files', {
      id: fileId,
      parentId: folderId,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
    await upload(`/api/nodes/${fileId}/versions`);
    const copy = await within(
      'copia',
      client.post(`/api/nodes/${fileId}/copy`, {
        id: randomUUID(),
        parentId: rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
        versionId: randomUUID(),
        wrappedCvk: wrapped(),
      }),
    );
    expect(copy.statusCode, copy.body).toBe(201);
    for (const [label, res] of [
      ['papelera', () => client.post(`/api/nodes/${fileId}/trash`)],
      ['restaurar', () => client.post(`/api/nodes/${fileId}/restore`)],
      ['sync', () => client.get('/api/sync?since=0')],
      ['uso', () => client.get('/api/me/usage')],
      ['papelera carpeta', () => client.post(`/api/nodes/${folderId}/trash`)],
      ['borrar', () => client.req('DELETE', `/api/nodes/${folderId}`)],
    ] as const) {
      const r = await within(label, res());
      expect(r.statusCode, `${label}: ${r.body}`).toBeLessThan(300);
    }
  }, 60_000);
  it('D-036: con los turnos de E/S llenos, la subida responde 503 server_busy enseguida y sin retener el bloqueo global', async () => {
    const io = storage.io;
    const targetId = storage.loadedTargets()[0]!.row.id;
    const hold: (() => void)[] = [];
    const held = Array.from({ length: io.concurrency }, () =>
      io.run(targetId, () => new Promise<void>((r) => hold.push(r)), 30_000),
    );
    try {
      const enc = await encryptBlob(randomBytes(3000));
      const started = Date.now();
      const pending = client.post('/api/files', {
        id: randomUUID(),
        parentId: rootId,
        encMeta: meta(),
        wrappedKey: wrapped(),
        version: {
          id: randomUUID(),
          blobId: enc.blobId,
          wrappedCvk: wrapped(),
          encVmeta: b(enc.encVmeta),
          cipherSize: enc.blob.byteLength,
          header: b(enc.header),
        },
      });
      // Mientras la reserva espera turno de E/S, el bloqueo global de reservas está libre.
      await new Promise((r) => setTimeout(r, 500));
      const [lock] = await setupHandle.sql<{ ok: boolean }[]>`
        select pg_try_advisory_lock(${RESERVE_LOCK}) as ok`;
      expect(lock?.ok).toBe(true);
      await setupHandle.sql`select pg_advisory_unlock(${RESERVE_LOCK})`;
      const res = await within('subida ocupada', pending);
      expect(res.statusCode, res.body).toBe(503);
      expect(res.json()).toMatchObject({ error: 'server_busy', retryAfter: 1 });
      // Ocupado, no caído: muy por debajo del plazo de 60 s y el destino sigue disponible.
      expect(Date.now() - started).toBeLessThan(5000);
      expect(storage.isAvailable(targetId)).toBe(true);
    } finally {
      for (const r of hold) r();
      await Promise.all(held);
    }
    // Con turno libre, la misma subida pasa.
    await upload('/api/files', {
      id: randomUUID(),
      parentId: rootId,
      encMeta: meta(),
      wrappedKey: wrapped(),
    });
  }, 30_000);
});
