import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  createEncryptStream,
  deriveContentKeys,
  encryptNodeMeta,
  encryptVersionMeta,
  generateIdentity,
  generateKey,
  rotateSubtree,
  sealNodeKeyForUser,
  signEncryptionKey,
  signGrant,
  unwrapContentKey,
  unwrapNodeKey,
  wrapContentKey,
  wrapNodeKey,
} from '@fers-drive/crypto';
import { chunkSpan, fromBase64Url, toBase64Url } from '@fers-drive/shared';
import { eq, inArray } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { fileVersions, nodes, sessions, shares, uploads, users } from '../src/db/schema.js';
import type { StorageService } from '../src/storage/service.js';
import { Client, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

interface TestUser {
  id: string;
  username: string;
  rootId: string;
  rootNk: Uint8Array;
  identity: Awaited<ReturnType<typeof generateIdentity>>;
  client: Client;
}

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

describe.skipIf(!hasDb)('compartir con usuarios (PostgreSQL)', () => {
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
  beforeEach(async () => {
    await truncateAll(handle);
    ({ storage, root } = await makeStorage(handle));
    app = await makeApp(handle, { storage });
  });
  afterEach(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

  /** Usuario activo con identidad real, raíz con NK conocida y sesión `full`. */
  async function user(username: string): Promise<TestUser> {
    const id = randomUUID();
    const rootId = randomUUID();
    const identity = await generateIdentity();
    const rootNk = generateKey();
    await handle.db.insert(users).values({
      id,
      username,
      role: 'user',
      status: 'active',
      pkEnc: Buffer.from(identity.encPublicKey),
      pkSign: Buffer.from(identity.signPublicKey),
      pkSig: Buffer.from(await signEncryptionKey(identity.signSeed, id, identity.encPublicKey)),
    });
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
    return { id, username, rootId, rootNk, identity, client };
  }

  /** NK de cada nodo creado en las pruebas (el «navegador» del propietario). */
  const keys = new Map<string, Uint8Array>();
  const epochOf = async (id: string) =>
    (await handle.db.select().from(nodes).where(eq(nodes.id, id)))[0]!.keyEpoch;

  async function folder(u: TestUser, parentId: string, parentNk: Uint8Array, expect201 = true) {
    const id = randomUUID();
    const nk = generateKey();
    const res = await u.client.post('/api/nodes', {
      id,
      parentId,
      encMeta: b(await encryptNodeMeta(nk, id, { name: `carpeta-${id.slice(0, 4)}` })),
      wrappedKey: b(await wrapNodeKey(parentNk, nk, { childId: id, parentId, epoch: 0 })),
      parentKeyEpoch: await epochOf(parentId),
    });
    if (expect201) expect(res.statusCode, res.body).toBe(201);
    keys.set(id, nk);
    return { id, nk, res };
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
  }

  async function versionBody(enc: Encrypted, nodeId: string, nk: Uint8Array, epoch: number) {
    const id = randomUUID();
    return {
      id,
      blobId: enc.blobId,
      wrappedCvk: b(await wrapContentKey(nk, enc.cvk, { versionId: id, nodeId, epoch })),
      encVmeta: b(enc.encVmeta),
      cipherSize: enc.blob.byteLength,
      header: b(enc.header),
    };
  }

  /** Archivo con una versión completa, subido por `u` en `parentId`. */
  async function file(
    u: TestUser,
    parentId: string,
    parentNk: Uint8Array,
    plain = 'hola',
    opts: { badCvk?: boolean } = {},
  ) {
    const id = randomUUID();
    const nk = generateKey();
    const enc = await encryptBlob(Buffer.from(plain));
    // badCvk: un editor malicioso envuelve la CVK con una clave que no es la NK del archivo.
    const version = await versionBody(enc, id, opts.badCvk ? generateKey() : nk, 0);
    const res = await u.client.post('/api/files', {
      id,
      parentId,
      encMeta: b(await encryptNodeMeta(nk, id, { name: `archivo-${id.slice(0, 4)}` })),
      wrappedKey: b(await wrapNodeKey(parentNk, nk, { childId: id, parentId, epoch: 0 })),
      version,
    });
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().upload as { id: string; totalChunks: number };
    await sendAll(u, upload.id, enc, upload.totalChunks);
    keys.set(id, nk);
    return { id, nk, versionId: version.id, enc };
  }

  async function newVersion(u: TestUser, nodeId: string, nk: Uint8Array, plain: string) {
    const enc = await encryptBlob(Buffer.from(plain));
    const version = await versionBody(enc, nodeId, nk, await epochOf(nodeId));
    const res = await u.client.post(`/api/nodes/${nodeId}/versions`, version);
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().upload as { id: string; totalChunks: number };
    await sendAll(u, upload.id, enc, upload.totalChunks);
    return { versionId: version.id, enc };
  }

  /** El propietario comparte `nodeId` (con NK `nk`) con `to`: sella la NK y firma el grant. */
  async function share(
    owner: TestUser,
    nodeId: string,
    nk: Uint8Array,
    to: TestUser,
    role: 'reader' | 'editor',
  ) {
    const id = randomUUID();
    const epoch = await epochOf(nodeId);
    const sealed = await sealNodeKeyForUser(to.identity.encPublicKey, { nodeId, epoch, nk });
    const signature = await signGrant(owner.identity.signSeed, {
      grantId: id,
      nodeId,
      granteeId: to.id,
      role,
      epoch,
      granteeKeyVersion: 1,
      granteePkEnc: to.identity.encPublicKey,
      sealed,
    });
    const res = await owner.client.post(`/api/nodes/${nodeId}/shares`, {
      id,
      granteeId: to.id,
      role,
      keyEpoch: epoch,
      granteeKeyVersion: 1,
      sealedKey: b(sealed),
      signature: b(signature),
    });
    return { id, res };
  }

  async function shareOk(...args: Parameters<typeof share>) {
    const r = await share(...args);
    expect(r.res.statusCode, r.res.body).toBe(201);
    return r.id;
  }

  /** A (dueña) con F/ (S/, X archivo); B lectora en F, C editora en F, D ajena. */
  async function scenario(suffix = '') {
    const a = await user(`alicia${suffix}`);
    const bUser = await user(`beto${suffix}`);
    const c = await user(`carla${suffix}`);
    const d = await user(`dani${suffix}`);
    const F = await folder(a, a.rootId, a.rootNk);
    const S = await folder(a, F.id, F.nk);
    const X = await file(a, F.id, F.nk, 'contenido de X');
    const shareB = await shareOk(a, F.id, F.nk, bUser, 'reader');
    const shareC = await shareOk(a, F.id, F.nk, c, 'editor');
    return { a, b: bUser, c, d, F, S, X, shareB, shareC };
  }

  const rename = async (u: TestUser, id: string) =>
    u.client.req('PATCH', `/api/nodes/${id}`, {
      encMeta: b(await encryptNodeMeta(keys.get(id)!, id, { name: 'renombrado' })),
    });

  // --- Directorio --------------------------------------------------------------------------------

  it('directorio: solo nombre exacto de un usuario activo con identidad; nunca uno mismo', async () => {
    const a = await user('alicia');
    const bUser = await user('beto');
    const ok = await a.client.get('/api/users/lookup?username=beto');
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({
      id: bUser.id,
      username: 'beto',
      pkEnc: b(bUser.identity.encPublicKey),
      keyVersion: 1,
    });
    for (const q of ['bet', 'BETO ', 'alicia', 'nadie', '', 'b%25', 'x'.repeat(200)]) {
      const res = await a.client.get(`/api/users/lookup?username=${encodeURIComponent(q)}`);
      if (q === 'BETO ') {
        // Se normaliza como los nombres de usuario (minúsculas, sin espacios).
        expect(res.statusCode).toBe(200);
        continue;
      }
      expect(res.statusCode, q).toBe(404);
      expect(res.json()).toEqual({ error: 'not_found' });
    }
    await handle.db.update(users).set({ status: 'disabled' }).where(eq(users.id, bUser.id));
    expect((await a.client.get('/api/users/lookup?username=beto')).statusCode).toBe(404);
  });

  it('directorio con límite de búsquedas por usuario', async () => {
    await app.close();
    app = await makeApp(handle, {
      storage,
      limits: { directoryUser: { max: 3, windowMs: 60_000 } },
    });
    const a = await user('alicia');
    for (let i = 0; i < 3; i++) await a.client.get(`/api/users/lookup?username=nadie${i}`);
    expect((await a.client.get('/api/users/lookup?username=otro')).statusCode).toBe(429);
  });

  // --- Alta de grants ------------------------------------------------------------------------------

  it('solo el propietario comparte; validaciones de nodo, destinatario, epoch y duplicados', async () => {
    const { a, b: bu, c, d, F, S } = await scenario();
    // Duplicado (mismo nodo y destinatario).
    expect((await share(a, F.id, F.nk, bu, 'editor')).res.statusCode).toBe(409);
    // La raíz no se comparte.
    expect((await share(a, a.rootId, a.rootNk, d, 'reader')).res.statusCode).toBe(403);
    // A uno mismo: 404 (como un usuario inexistente).
    expect((await share(a, S.id, S.nk, a, 'reader')).res.statusCode).toBe(404);
    expect((await share(a, S.id, S.nk, d, 'reader')).res.statusCode).toBe(201);
    expect((await share(a, S.id, S.nk, bu, 'reader')).res.statusCode).toBe(201);
    // Epoch que no es el vigente.
    const manual = await a.client.post(`/api/nodes/${S.id}/shares`, {
      id: randomUUID(),
      granteeId: c.id,
      role: 'reader',
      keyEpoch: 3,
      granteeKeyVersion: 1,
      sealedKey: b(randomBytes(118)),
      signature: b(randomBytes(64)),
    });
    expect(manual.statusCode).toBe(409);
    expect(manual.json().error).toBe('stale_key');
    // Clave del destinatario de otra versión (cuenta reiniciada).
    const kv = await a.client.post(`/api/nodes/${S.id}/shares`, {
      id: randomUUID(),
      granteeId: c.id,
      role: 'reader',
      keyEpoch: 0,
      granteeKeyVersion: 2,
      sealedKey: b(randomBytes(118)),
      signature: b(randomBytes(64)),
    });
    expect(kv.json().error).toBe('stale_key');
    // Tamaños de sobre y firma.
    const bad = await a.client.post(`/api/nodes/${S.id}/shares`, {
      id: randomUUID(),
      granteeId: c.id,
      role: 'reader',
      keyEpoch: 0,
      granteeKeyVersion: 1,
      sealedKey: b(randomBytes(117)),
      signature: b(randomBytes(64)),
    });
    expect(bad.statusCode).toBe(400);
    // Un editor no comparte (403: ve el nodo); un ajeno recibe 404.
    expect((await share(c, F.id, F.nk, d, 'reader')).res.statusCode).toBe(403);
    expect((await share(d, F.id, F.nk, c, 'reader')).res.statusCode).toBe(404);
    // Ni lista los grants.
    expect((await c.client.get(`/api/nodes/${F.id}/shares`)).statusCode).toBe(403);
    expect((await d.client.get(`/api/nodes/${F.id}/shares`)).statusCode).toBe(404);
    const list = await a.client.get(`/api/nodes/${S.id}/shares`);
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(
      body.direct.map((s: { grantee: { username: string } }) => s.grantee.username).sort(),
    ).toEqual(['beto', 'dani']);
    expect(
      body.inherited.map((s: { grantee: { username: string } }) => s.grantee.username).sort(),
    ).toEqual(['beto', 'carla']);
    // Papelera: no se comparte lo que está en ella.
    await a.client.post(`/api/nodes/${S.id}/trash`);
    expect((await share(a, S.id, S.nk, c, 'editor')).res.statusCode).toBe(409);
  });

  // --- Matriz de autorización ----------------------------------------------------------------------

  it('matriz lector / editor / ajeno sobre lectura, escritura y estructura', async () => {
    const { a, b: bu, c, d, F, S, X } = await scenario();
    const status = async (u: TestUser, fn: (u: TestUser) => Promise<{ statusCode: number }>) =>
      (await fn(u)).statusCode;

    // Leer versiones y descargar el blob.
    for (const [u, code] of [
      [a, 200],
      [bu, 200],
      [c, 200],
      [d, 404],
    ] as const) {
      expect(await status(u, (x) => x.client.get(`/api/nodes/${X.id}/versions`)), u.username).toBe(
        code,
      );
      expect(await status(u, (x) => x.client.get(`/api/blobs/${X.versionId}`)), u.username).toBe(
        code,
      );
    }
    // Lo inaccesible da exactamente el mismo 404 que lo inexistente.
    const ghost = await d.client.get(`/api/nodes/${randomUUID()}/versions`);
    const hidden = await d.client.get(`/api/nodes/${X.id}/versions`);
    expect(hidden.body).toBe(ghost.body);
    expect((await d.client.get(`/api/blobs/${X.versionId}`)).body).toBe(
      (await d.client.get(`/api/blobs/${randomUUID()}`)).body,
    );
    // Los nodos de la dueña fuera del árbol compartido siguen siendo invisibles.
    const outside = await folder(a, a.rootId, a.rootNk);
    expect((await rename(c, outside.id)).statusCode).toBe(404);
    expect((await bu.client.get(`/api/nodes/${a.rootId}/versions`)).statusCode).toBe(404);

    // Crear dentro: editor sí, lector 403, ajeno 404.
    expect((await folder(c, F.id, F.nk, false)).res.statusCode).toBe(201);
    expect((await folder(bu, F.id, F.nk, false)).res.statusCode).toBe(403);
    expect((await folder(d, F.id, F.nk, false)).res.statusCode).toBe(404);

    // Renombrar: editor sí (incluso la raíz compartida), lector 403, ajeno 404.
    expect((await rename(c, X.id)).statusCode).toBe(200);
    expect((await rename(c, F.id)).statusCode).toBe(200);
    expect((await rename(bu, X.id)).statusCode).toBe(403);
    expect((await rename(d, X.id)).statusCode).toBe(404);

    // Destacar: con acceso de lectura (destacado propio).
    expect((await bu.client.req('PUT', `/api/nodes/${X.id}/star`)).statusCode).toBe(204);
    expect((await d.client.req('PUT', `/api/nodes/${X.id}/star`)).statusCode).toBe(404);

    // Versiones: el editor restaura; eliminar versiones solo la dueña.
    const v2 = await newVersion(c, X.id, X.nk, 'versión de carla');
    expect(
      (await bu.client.post(`/api/nodes/${X.id}/versions/${X.versionId}/restore`)).statusCode,
    ).toBe(403);
    expect(
      (await c.client.post(`/api/nodes/${X.id}/versions/${X.versionId}/restore`)).statusCode,
    ).toBe(200);
    expect(
      (await c.client.req('DELETE', `/api/nodes/${X.id}/versions/${v2.versionId}`)).statusCode,
    ).toBe(403);
    expect(
      (await a.client.req('DELETE', `/api/nodes/${X.id}/versions/${v2.versionId}`)).statusCode,
    ).toBe(200);

    // Mover dentro del árbol compartido: editor sí; la raíz compartida no; fuera del árbol no.
    const rewrap = async (id: string, to: string, toNk: Uint8Array) =>
      b(
        await wrapNodeKey(toNk, keys.get(id)!, {
          childId: id,
          parentId: to,
          epoch: await epochOf(id),
        }),
      );
    const moveTo = async (u: TestUser, id: string, from: string, to: string, toNk: Uint8Array) =>
      u.client.req('PATCH', `/api/nodes/${id}`, {
        parentId: to,
        expectedParentId: from,
        wrappedKey: await rewrap(id, to, toNk),
      });
    expect((await moveTo(bu, X.id, F.id, S.id, S.nk)).statusCode).toBe(403);
    expect((await moveTo(c, X.id, F.id, S.id, S.nk)).statusCode).toBe(200);
    expect((await moveTo(c, F.id, a.rootId, outside.id, outside.nk)).statusCode).toBe(403);
    // A la carpeta de la dueña de fuera del árbol: no la ve (404); a la suya propia: otro dueño.
    expect((await moveTo(c, X.id, S.id, outside.id, outside.nk)).statusCode).toBe(404);
    expect((await moveTo(c, X.id, S.id, c.rootId, c.rootNk)).statusCode).toBe(409);
    // La dueña mueve lo suyo donde quiera.
    expect((await moveTo(a, X.id, S.id, F.id, F.nk)).statusCode).toBe(200);

    // Papelera: el editor tira X a la papelera **de la dueña**; la raíz compartida no.
    expect((await bu.client.post(`/api/nodes/${X.id}/trash`)).statusCode).toBe(403);
    expect((await c.client.post(`/api/nodes/${F.id}/trash`)).statusCode).toBe(403);
    const trashed = await c.client.post(`/api/nodes/${X.id}/trash`);
    expect(trashed.statusCode).toBe(200);
    expect(trashed.json().trashedBy).toBe(c.id);
    const [row] = await handle.db.select().from(nodes).where(eq(nodes.id, X.id));
    expect(row!.ownerId).toBe(a.id);
    expect(row!.trashedBy).toBe(c.id);
    // Desde ese momento ni el editor ni el lector lo ven; restaurar y purgar, solo la dueña.
    for (const u of [bu, c]) {
      expect((await u.client.get(`/api/nodes/${X.id}/versions`)).statusCode).toBe(404);
      expect((await u.client.get(`/api/blobs/${X.versionId}`)).statusCode).toBe(404);
      expect((await u.client.post(`/api/nodes/${X.id}/restore`)).statusCode).toBe(404);
      expect((await u.client.req('DELETE', `/api/nodes/${X.id}`)).statusCode).toBe(404);
    }
    const sync = (await a.client.get('/api/sync?since=0')).json();
    const inTrash = sync.nodes.find((n: { id: string }) => n.id === X.id);
    expect(inTrash.trashedBy).toBe(c.id);
    expect((await a.client.post(`/api/nodes/${X.id}/restore`)).statusCode).toBe(200);
    expect((await bu.client.get(`/api/nodes/${X.id}/versions`)).statusCode).toBe(200);
    // El indicador «compartido» viaja en el sync de la dueña.
    expect(sync.nodes.find((n: { id: string }) => n.id === F.id).shared).toBe(true);
    expect(sync.nodes.find((n: { id: string }) => n.id === S.id).shared).toBe(false);
  });

  it('grants anidados: el rol efectivo es el mayor de la cadena', async () => {
    const a = await user('alicia');
    const bu = await user('beto');
    const F = await folder(a, a.rootId, a.rootNk);
    const S = await folder(a, F.id, F.nk);
    await shareOk(a, F.id, F.nk, bu, 'reader');
    await shareOk(a, S.id, S.nk, bu, 'editor');
    expect((await folder(bu, F.id, F.nk, false)).res.statusCode).toBe(403);
    expect((await folder(bu, S.id, S.nk, false)).res.statusCode).toBe(201);
    // Con editor solo en S, no puede tirar S (es la raíz de su grant de editor).
    expect((await bu.client.post(`/api/nodes/${S.id}/trash`)).statusCode).toBe(403);
    const received = (await bu.client.get('/api/shares/received')).json();
    expect(received).toHaveLength(2);
    expect(received.find((r: { node: { id: string } }) => r.node.id === S.id).nested).toBe(true);
    expect(received.find((r: { node: { id: string } }) => r.node.id === F.id).nested).toBe(false);
    // Quitar el grant de S: conserva la lectura por F, así que no hace falta rotar.
    const shareS = received.find((r: { node: { id: string } }) => r.node.id === S.id).id;
    const removed = await a.client.req('DELETE', `/api/shares/${shareS}`);
    expect(removed.json()).toEqual({ rotationRequired: false });
    expect((await folder(bu, S.id, S.nk, false)).res.statusCode).toBe(403);
  });

  // --- Compartido conmigo ------------------------------------------------------------------------

  it('compartido conmigo: grant con todo lo necesario y árbol sin la papelera, por páginas', async () => {
    const { a, b: bu, d, F, S, X, shareB } = await scenario();
    const inner = await file(a, S.id, S.nk);
    const received = (await bu.client.get('/api/shares/received')).json();
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      id: shareB,
      role: 'reader',
      keyEpoch: 0,
      owner: { id: a.id, username: 'alicia', pkSign: b(a.identity.signPublicKey) },
      node: { id: F.id, shared: false },
    });
    // El destinatario puede abrir la NK con su clave privada y la firma de la dueña.
    const { openGrant } = await import('@fers-drive/crypto');
    const nk = await openGrant(
      { publicKey: bu.identity.encPublicKey, secretKey: bu.identity.encSecretKey },
      {
        grantId: shareB,
        nodeId: F.id,
        granteeId: bu.id,
        role: 'reader',
        epoch: 0,
        granteeKeyVersion: 1,
        sealed: fromBase64Url(received[0].sealedKey),
      },
      fromBase64Url(received[0].signature),
      a.identity.signPublicKey,
    );
    expect(Buffer.from(nk).equals(Buffer.from(F.nk))).toBe(true);

    const all: string[] = [];
    let after: string | undefined;
    for (;;) {
      const page = (
        await bu.client.get(
          `/api/shares/received/${shareB}/nodes?limit=2${after ? `&after=${after}` : ''}`,
        )
      ).json();
      all.push(...page.nodes.map((n: { id: string }) => n.id));
      if (!page.hasMore) break;
      after = page.nodes[page.nodes.length - 1].id;
    }
    expect(all.sort()).toEqual([F.id, S.id, X.id, inner.id].sort());
    // Lo que va a la papelera (y lo que cuelga de ello) deja de aparecer.
    await a.client.post(`/api/nodes/${S.id}/trash`);
    const after2 = (await bu.client.get(`/api/shares/received/${shareB}/nodes`)).json();
    expect(after2.nodes.map((n: { id: string }) => n.id).sort()).toEqual([F.id, X.id].sort());
    // El grant de otro, o uno inventado: 404.
    expect((await d.client.get(`/api/shares/received/${shareB}/nodes`)).statusCode).toBe(404);
    // Si la dueña tira la raíz compartida, desaparece de «compartido conmigo».
    await a.client.post(`/api/nodes/${F.id}/trash`);
    expect((await bu.client.get('/api/shares/received')).json()).toEqual([]);
    expect((await bu.client.get(`/api/shares/received/${shareB}/nodes`)).statusCode).toBe(404);
  });

  // --- Cuota del dueño ---------------------------------------------------------------------------

  it('lo que sube un editor cuenta para la dueña y el quota_exceeded no filtra sus cifras', async () => {
    const { a, c, F } = await scenario();
    const before = (await a.client.get('/api/me/usage')).json().usedBytes;
    const f = await file(c, F.id, F.nk, 'subido por carla');
    const usageA = (await a.client.get('/api/me/usage')).json();
    expect(usageA.usedBytes).toBeGreaterThan(before);
    expect((await c.client.get('/api/me/usage')).json().usedBytes).toBe(0);
    const [ver] = await handle.db.select().from(fileVersions).where(eq(fileVersions.nodeId, f.id));
    expect(ver!.createdBy).toBe(c.id);

    await handle.db
      .update(users)
      .set({ quotaBytes: usageA.usedBytes + 10 })
      .where(eq(users.id, a.id));
    const enc = await encryptBlob(randomBytes(4096));
    const id = randomUUID();
    const nk = generateKey();
    const body = {
      id,
      parentId: F.id,
      encMeta: b(await encryptNodeMeta(nk, id, { name: 'grande' })),
      wrappedKey: b(await wrapNodeKey(F.nk, nk, { childId: id, parentId: F.id, epoch: 0 })),
      version: await versionBody(enc, id, nk, 0),
    };
    const asEditor = await c.client.post('/api/files', body);
    expect(asEditor.statusCode).toBe(409);
    expect(asEditor.json()).toEqual({ error: 'quota_exceeded' });
    // A la propia dueña sí se le dan las cifras.
    const asOwner = await a.client.post('/api/files', { ...body, id: randomUUID() });
    expect(asOwner.statusCode).toBe(409);
    expect(asOwner.json()).toMatchObject({
      error: 'quota_exceeded',
      quotaBytes: usageA.usedBytes + 10,
    });
    // Copiar a la carpeta compartida también cobra a la dueña, sin cifras para el editor.
    const own = await file(c, c.rootId, c.rootNk, 'de carla, en su unidad, más largo que 10 bytes');
    const copy = await c.client.post(`/api/nodes/${own.id}/copy`, {
      id: randomUUID(),
      parentId: F.id,
      encMeta: body.encMeta,
      wrappedKey: body.wrappedKey,
      versionId: randomUUID(),
      wrappedCvk: b(randomBytes(74)),
    });
    expect(copy.statusCode).toBe(409);
    expect(copy.json()).toEqual({ error: 'quota_exceeded' });
  });

  it('un lector copia un archivo compartido a su unidad (se cobra al lector)', async () => {
    const { b: bu, X } = await scenario();
    const copy = await bu.client.post(`/api/nodes/${X.id}/copy`, {
      id: randomUUID(),
      parentId: bu.rootId,
      encMeta: b(randomBytes(106)),
      wrappedKey: b(randomBytes(74)),
      versionId: randomUUID(),
      wrappedCvk: b(randomBytes(74)),
    });
    expect(copy.statusCode, copy.body).toBe(201);
    expect((await bu.client.get('/api/me/usage')).json().usedBytes).toBeGreaterThan(0);
  });

  // --- Cambiar rol y revocar ---------------------------------------------------------------------

  it('cambiar rol exige firma nueva y cancela las subidas que ya no puede terminar', async () => {
    const { a, c, F, shareC } = await scenario();
    // Subida a medias de carla.
    const enc = await encryptBlob(randomBytes(2_500_000));
    const id = randomUUID();
    const nk = generateKey();
    const res = await c.client.post('/api/files', {
      id,
      parentId: F.id,
      encMeta: b(await encryptNodeMeta(nk, id, { name: 'a medias' })),
      wrappedKey: b(await wrapNodeKey(F.nk, nk, { childId: id, parentId: F.id, epoch: 0 })),
      version: await versionBody(enc, id, nk, 0),
    });
    expect(res.statusCode).toBe(201);
    // El dueño recibe su firma: la comprueba antes de firmar el cambio de rol.
    const listed = (await a.client.get(`/api/nodes/${F.id}/shares`)).json().direct as {
      id: string;
      signature: string;
    }[];
    expect(fromBase64Url(listed.find((s) => s.id === shareC)!.signature)).toHaveLength(64);
    const patch = await a.client.req('PATCH', `/api/shares/${shareC}`, {
      role: 'reader',
      keyEpoch: 0,
      signature: b(randomBytes(64)),
    });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(await handle.db.select().from(uploads).where(eq(uploads.userId, c.id))).toHaveLength(0);
    expect((await folder(c, F.id, F.nk, false)).res.statusCode).toBe(403);
    // Ni el destinatario ni un ajeno cambian roles.
    expect(
      (
        await c.client.req('PATCH', `/api/shares/${shareC}`, {
          role: 'editor',
          keyEpoch: 0,
          signature: b(randomBytes(64)),
        })
      ).statusCode,
    ).toBe(404);
  });

  it('revocar: pierde el acceso al momento, queda una rotación pendiente y salir no rota', async () => {
    const { a, b: bu, c, F, X, shareB, shareC } = await scenario();
    expect((await bu.client.req('DELETE', `/api/shares/${shareC}`)).statusCode).toBe(404);
    const del = await a.client.req('DELETE', `/api/shares/${shareB}`);
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ rotationRequired: true });
    expect((await bu.client.get(`/api/nodes/${X.id}/versions`)).statusCode).toBe(404);
    expect((await bu.client.get(`/api/blobs/${X.versionId}`)).statusCode).toBe(404);
    expect((await bu.client.get('/api/shares/received')).json()).toEqual([]);
    expect((await a.client.get('/api/rotations/pending')).json()).toEqual({ nodeIds: [F.id] });
    expect((await a.client.get(`/api/nodes/${F.id}/shares`)).json().rotationPending).toBe(true);
    // carla sigue.
    expect((await c.client.get(`/api/nodes/${X.id}/versions`)).statusCode).toBe(200);
    // carla sale por su cuenta: sin rotación.
    const leave = await c.client.req('DELETE', `/api/shares/${shareC}`);
    expect(leave.json()).toEqual({ rotationRequired: false });
    expect((await c.client.get(`/api/nodes/${X.id}/versions`)).statusCode).toBe(404);
  });

  // --- Rotación ----------------------------------------------------------------------------------

  async function rotate(
    owner: TestUser,
    nodeId: string,
    parentNk: Uint8Array,
    opts: { quarantine?: { id: string; wrappedKey?: string }[] } = {},
  ) {
    const plan = (await owner.client.get(`/api/nodes/${nodeId}/rotation`)).json();
    const out = await rotateSubtree({
      rootId: plan.rootId,
      parentId: plan.parentId,
      parentNk,
      nodes: plan.nodes.map((n: Record<string, unknown>) => ({
        ...n,
        wrappedKey: fromBase64Url(n.wrappedKey as string),
        encMeta: fromBase64Url(n.encMeta as string),
      })),
      versions: plan.versions.map((v: Record<string, unknown>) => ({
        ...v,
        wrappedCvk: fromBase64Url(v.wrappedCvk as string),
      })),
      shares: plan.shares.map(
        (s: {
          id: string;
          nodeId: string;
          role: 'reader' | 'editor';
          keyEpoch: number;
          granteeKeyVersion: number;
          sealedKey: string;
          signature: string;
          grantee: { id: string; pkEnc: string };
        }) => ({
          id: s.id,
          nodeId: s.nodeId,
          role: s.role,
          keyEpoch: s.keyEpoch,
          granteeKeyVersion: s.granteeKeyVersion,
          granteeId: s.grantee.id,
          recipientEncPk: fromBase64Url(s.grantee.pkEnc),
          sealed: fromBase64Url(s.sealedKey),
          signature: fromBase64Url(s.signature),
        }),
      ),
      signSeed: owner.identity.signSeed,
    });
    // Subárboles en cuarentena: fuera del lote (el servidor los cubre por su cuenta).
    const q = new Set<string>();
    const quarantine = opts.quarantine ?? [];
    const stack = quarantine.map((x) => x.id);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      q.add(cur);
      for (const n of plan.nodes as { id: string; parentId: string }[]) {
        if (n.parentId === cur && n.id !== plan.rootId) stack.push(n.id);
      }
    }
    const shareNode = new Map<string, string>(
      (plan.shares as { id: string; nodeId: string }[]).map((s) => [s.id, s.nodeId]),
    );
    const versionNode = new Map<string, string>(
      (plan.versions as { id: string; nodeId: string }[]).map((v) => [v.id, v.nodeId]),
    );
    const body = {
      nodes: out.nodes
        .filter((n) => !q.has(String(n.id)))
        .map((n) => ({ ...n, wrappedKey: b(n.wrappedKey), encMeta: b(n.encMeta) })),
      versions: out.versions
        .filter((v) => !q.has(versionNode.get(String(v.id))!))
        .map((v) => ({ id: v.id, wrappedCvk: b(v.wrappedCvk) })),
      shares: out.shares
        .filter((s) => !q.has(shareNode.get(String(s.id))!))
        .map((s) => ({
          id: s.id,
          sealedKey: b(s.sealedKey),
          signature: b(s.signature),
        })),
      dropShares: out.dropped.map((d) => d.id).filter((id) => !q.has(shareNode.get(String(id))!)),
      quarantine,
    };
    return {
      plan,
      out,
      body,
      commit: () => owner.client.post(`/api/nodes/${nodeId}/rotation`, body),
    };
  }

  it('rotación: NK nuevas, todas las versiones re-envueltas, grants re-sellados y versión antigua restaurable', async () => {
    const { a, b: bu, c, F, S, X, shareB, shareC } = await scenario();
    const v2 = await newVersion(a, X.id, X.nk, 'segunda versión');
    const inner = await file(c, S.id, S.nk, 'subido por carla');
    await a.client.post(`/api/nodes/${inner.id}/trash`);
    await a.client.req('DELETE', `/api/shares/${shareB}`);

    // Solo la dueña ve el plan.
    expect((await c.client.get(`/api/nodes/${F.id}/rotation`)).statusCode).toBe(403);
    expect((await bu.client.get(`/api/nodes/${F.id}/rotation`)).statusCode).toBe(404);
    const r = await rotate(a, F.id, a.rootNk);
    // El plan incluye la papelera y todas las versiones.
    expect(r.plan.nodes.map((n: { id: string }) => n.id).sort()).toEqual(
      [F.id, S.id, X.id, inner.id].sort(),
    );
    expect(r.plan.versions.map((v: { id: string }) => v.id).sort()).toEqual(
      [X.versionId, v2.versionId, inner.versionId].sort(),
    );
    expect(r.plan.shares.map((s: { id: string }) => s.id)).toEqual([shareC]);
    expect((await c.client.post(`/api/nodes/${F.id}/rotation`, r.body)).statusCode).toBe(403);
    const done = await r.commit();
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ nodes: 4, versions: 3 });
    expect((await a.client.get('/api/rotations/pending')).json()).toEqual({ nodeIds: [] });

    // Epochs + 1 y la NK nueva abre la CVK de la versión antigua.
    const rowF = (await handle.db.select().from(nodes).where(eq(nodes.id, F.id)))[0]!;
    const rowX = (await handle.db.select().from(nodes).where(eq(nodes.id, X.id)))[0]!;
    expect(rowF.keyEpoch).toBe(1);
    expect(rowX.keyEpoch).toBe(1);
    const newF = await unwrapNodeKey(a.rootNk, rowF.wrappedKey, {
      childId: F.id,
      parentId: a.rootId,
      epoch: 1,
    });
    const newX = await unwrapNodeKey(newF, rowX.wrappedKey, {
      childId: X.id,
      parentId: F.id,
      epoch: 1,
    });
    expect(Buffer.from(newX).equals(Buffer.from(X.nk))).toBe(false);
    const [oldVersion] = await handle.db
      .select()
      .from(fileVersions)
      .where(eq(fileVersions.id, X.versionId));
    const cvk = await unwrapContentKey(newX, oldVersion!.wrappedCvk, {
      versionId: X.versionId,
      nodeId: X.id,
      epoch: 1,
    });
    expect(Buffer.from(cvk).equals(Buffer.from(X.enc.cvk))).toBe(true);
    const restored = await a.client.post(`/api/nodes/${X.id}/versions/${X.versionId}/restore`);
    expect(restored.statusCode).toBe(200);
    expect(restored.json().currentVersionId).toBe(X.versionId);

    // carla (sigue) recibe su grant re-sellado con el epoch nuevo.
    const recv = (await c.client.get('/api/shares/received')).json();
    expect(recv[0]).toMatchObject({ id: shareC, keyEpoch: 1 });
    const [shareRow] = await handle.db.select().from(shares).where(eq(shares.id, shareC));
    expect(shareRow!.keyEpoch).toBe(1);

    // Un cliente con datos viejos (epoch 0) ya no puede crear ni renombrar con la NK retirada.
    const stale = await c.client.post('/api/nodes', {
      id: randomUUID(),
      parentId: F.id,
      encMeta: b(randomBytes(106)),
      wrappedKey: b(randomBytes(74)),
      parentKeyEpoch: 0,
    });
    expect(stale.json().error).toBe('stale_key');
    const staleRename = await c.client.req('PATCH', `/api/nodes/${X.id}`, {
      encMeta: b(randomBytes(106)),
      keyEpoch: 0,
    });
    expect(staleRename.json().error).toBe('stale_key');
    const staleVersion = await c.client.post(`/api/nodes/${X.id}/versions`, {
      ...(await versionBody(await encryptBlob(Buffer.from('x')), X.id, X.nk, 0)),
      keyEpoch: 0,
    });
    expect(staleVersion.json().error).toBe('stale_key');
  });

  it('rotación: si el subárbol cambia entre el plan y el commit, no se aplica nada', async () => {
    const { a, F, X, shareB } = await scenario();
    await a.client.req('DELETE', `/api/shares/${shareB}`);
    const r = await rotate(a, F.id, a.rootNk);
    await folder(a, F.id, F.nk);
    const res = await r.commit();
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('rotation_stale');
    expect(await epochOf(F.id)).toBe(0);
    // Versión nueva entretanto.
    const r2 = await rotate(a, F.id, a.rootNk);
    await newVersion(a, X.id, X.nk, 'otra');
    expect((await r2.commit()).json().error).toBe('rotation_stale');
    // Lote manipulado (epoch esperado falso, nodo de más o de menos).
    const r3 = await rotate(a, F.id, a.rootNk);
    const tampered = {
      ...r3.body,
      nodes: r3.body.nodes.map((n, i) => (i === 0 ? { ...n, keyEpoch: 5 } : n)),
    };
    expect((await a.client.post(`/api/nodes/${F.id}/rotation`, tampered)).json().error).toBe(
      'rotation_stale',
    );
    const fewer = { ...r3.body, nodes: r3.body.nodes.slice(1) };
    expect((await a.client.post(`/api/nodes/${F.id}/rotation`, fewer)).json().error).toBe(
      'rotation_stale',
    );
    const fewerVersions = { ...r3.body, versions: r3.body.versions.slice(1) };
    expect((await a.client.post(`/api/nodes/${F.id}/rotation`, fewerVersions)).json().error).toBe(
      'rotation_stale',
    );
    expect(await epochOf(F.id)).toBe(0);
    expect((await r3.commit()).statusCode).toBe(200);
    expect(await epochOf(F.id)).toBe(1);
    // La raíz no se rota.
    expect((await a.client.get(`/api/nodes/${a.rootId}/rotation`)).statusCode).toBe(403);
  });

  // --- Carreras (lockOwner) -----------------------------------------------------------------------

  it('carrera revocar ↔ crear: o se creó antes de revocar o recibe 404, nunca después', async () => {
    for (let round = 0; round < 5; round++) {
      const { a, c, F, shareC } = await scenario(`r${round}`);
      const [created, revoked] = await Promise.all([
        folder(c, F.id, F.nk, false),
        a.client.req('DELETE', `/api/shares/${shareC}`),
      ]);
      expect(revoked.statusCode).toBe(200);
      // 409 rotation_pending: vio el grant y, un instante después, la rotación pendiente (B5).
      expect([201, 404, 409], created.res.body).toContain(created.res.statusCode);
      if (created.res.statusCode === 409) expect(created.res.json().error).toBe('rotation_pending');
      if (created.res.statusCode === 201) {
        // Se creó antes de revocar: forma parte del subárbol que se rotará.
        const plan = (await a.client.get(`/api/nodes/${F.id}/rotation`)).json();
        expect(plan.nodes.map((n: { id: string }) => n.id)).toContain(created.id);
      }
    }
  });

  it('carrera rotación ↔ alta con epoch: nunca prosperan las dos', async () => {
    for (let round = 0; round < 5; round++) {
      const { a, F, shareB } = await scenario(`q${round}`);
      await a.client.req('DELETE', `/api/shares/${shareB}`);
      const r = await rotate(a, F.id, a.rootNk);
      // La dueña (los editores no escriben con una rotación pendiente: B5).
      const [committed, created] = await Promise.all([
        r.commit(),
        a.client.post('/api/nodes', {
          id: randomUUID(),
          parentId: F.id,
          encMeta: b(randomBytes(106)),
          wrappedKey: b(randomBytes(74)),
          parentKeyEpoch: 0,
        }),
      ]);
      const ok = [committed.statusCode === 200, created.statusCode === 201];
      expect(ok.filter(Boolean)).toHaveLength(1);
      if (!ok[0]) expect(committed.json().error).toBe('rotation_stale');
      if (!ok[1]) expect(created.json().error).toBe('stale_key');
    }
  });

  // --- Llavero -----------------------------------------------------------------------------------

  it('llavero cifrado con concurrencia optimista', async () => {
    const a = await user('alicia');
    expect((await a.client.get('/api/me/prefs')).json()).toEqual({ encPrefs: null, version: 0 });
    const enc = b(randomBytes(100));
    expect(
      (await a.client.req('PUT', '/api/me/prefs', { encPrefs: enc, expectedVersion: 0 })).json(),
    ).toEqual({
      version: 1,
    });
    const conflict = await a.client.req('PUT', '/api/me/prefs', {
      encPrefs: enc,
      expectedVersion: 0,
    });
    expect(conflict.statusCode).toBe(409);
    expect((await a.client.get('/api/me/prefs')).json()).toEqual({ encPrefs: enc, version: 1 });
    // `/api/sync` anuncia la versión del llavero para que las otras pestañas lo relean (D-032).
    expect((await a.client.get('/api/sync?since=0')).json()).toMatchObject({ prefsVersion: 1 });
  });

  it('reiniciar la cuenta del destinatario borra sus grants recibidos y deja rotación pendiente', async () => {
    const { a, b: bu, F } = await scenario();
    const { resetAccount } = await import('../src/accounts.js');
    await handle.db.transaction((tx) => resetAccount(tx, bu.id, null, Date.now(), storage));
    const left = await handle.db.select().from(shares).where(eq(shares.nodeId, F.id));
    expect(left.map((s) => s.granteeId)).not.toContain(bu.id);
    // B1: beto conserva las NK que vio: la dueña debe rotar.
    expect((await a.client.get('/api/rotations/pending')).json()).toEqual({ nodeIds: [F.id] });
  });

  // --- Servidor malicioso y endurecimiento (revisión de seguridad del PR #12) -------------------

  it('A1: un grant inyectado por el servidor (no firmado por la dueña) no se re-sella y se borra', async () => {
    const { a, c, d, F, shareB, shareC } = await scenario();
    await a.client.req('DELETE', `/api/shares/${shareB}`);
    // El servidor «añade» un grant de editor hacia una cuenta suya (dani) con sobre y firma basura.
    const injected = randomUUID();
    await handle.db.insert(shares).values({
      id: injected,
      nodeId: F.id,
      ownerId: a.id,
      granteeId: d.id,
      grantorId: a.id,
      role: 'editor',
      sealedKey: Buffer.concat([Buffer.from([1, 2]), randomBytes(116)]),
      signature: randomBytes(64),
      keyEpoch: 0,
      granteeKeyVersion: 1,
    });
    const r = await rotate(a, F.id, a.rootNk);
    expect(r.out.dropped).toEqual([{ id: injected, reason: 'signature' }]);
    expect(r.out.shares.map((s) => s.id)).toEqual([shareC]);
    const done = await r.commit();
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().dropped).toBe(1);
    const left = await handle.db.select().from(shares).where(eq(shares.nodeId, F.id));
    expect(left.map((x) => x.id)).toEqual([shareC]);
    expect((await d.client.get(`/api/nodes/${F.id}/versions`)).statusCode).toBe(404);
    expect((await c.client.get('/api/shares/received')).json()[0]).toMatchObject({ keyEpoch: 1 });
  });

  it('M3: una CVK o NK basura de un editor no bloquea la rotación; van a la papelera con su clave antigua', async () => {
    const { a, c, F, S, shareB } = await scenario();
    const poison = await file(c, S.id, S.nk, 'veneno', { badCvk: true });
    const badId = randomUUID();
    const badNk = generateKey();
    const created = await c.client.post('/api/nodes', {
      id: badId,
      parentId: F.id,
      encMeta: b(await encryptNodeMeta(badNk, badId, { name: 'x' })),
      // Envuelta con una clave cualquiera, no con la NK de F.
      wrappedKey: b(
        await wrapNodeKey(generateKey(), badNk, { childId: badId, parentId: F.id, epoch: 0 }),
      ),
      parentKeyEpoch: 0,
    });
    expect(created.statusCode, created.body).toBe(201);
    await a.client.req('DELETE', `/api/shares/${shareB}`);
    const plain = await rotate(a, F.id, a.rootNk);
    expect(plain.out.undecryptable).toEqual({
      nodes: [badId],
      versions: [poison.versionId],
      names: [],
    });
    // Sin cuarentena, el lote no cubre todo: no se aplica nada.
    expect((await plain.commit()).json().error).toBe('rotation_stale');
    // Una entrada no puede solaparse con otra (poison cuelga de S).
    const overlap = await rotate(a, F.id, a.rootNk, {
      quarantine: [{ id: badId }, { id: S.id }, { id: poison.id }],
    });
    expect((await overlap.commit()).json().error).toBe('rotation_stale');
    // El archivo (NK legible) se re-envuelve para la raíz con su NK antigua; la carpeta ilegible
    // se queda con su sobre.
    const rewrapped = b(
      await wrapNodeKey(a.rootNk, poison.nk, { childId: poison.id, parentId: a.rootId, epoch: 0 }),
    );
    const q = await rotate(a, F.id, a.rootNk, {
      quarantine: [{ id: badId }, { id: poison.id, wrappedKey: rewrapped }],
    });
    const done = await q.commit();
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({ quarantined: 2 });
    // Nada se borra: los dos quedan en la papelera, colgando de la raíz, con su epoch antigua.
    const rows = await handle.db
      .select()
      .from(nodes)
      .where(inArray(nodes.id, [badId, poison.id]));
    expect(rows).toHaveLength(2);
    for (const r of rows) {
      expect(r.parentId).toBe(a.rootId);
      expect(r.trashedAt).not.toBeNull();
      expect(r.keyEpoch).toBe(0);
    }
    expect(
      Buffer.from(rows.find((r) => r.id === poison.id)!.wrappedKey).toString('base64url'),
    ).toBe(rewrapped);
    expect(await epochOf(F.id)).toBe(1);
    // La siguiente rotación ya no los ve (están fuera del subárbol).
    const again = await rotate(a, F.id, a.rootNk);
    expect(again.out.undecryptable.nodes).toEqual([]);
    expect(again.out.undecryptable.versions).toEqual([]);
  });

  it('M2: mover algo compartido fuera del árbol del grant deja rotación pendiente', async () => {
    const { a, F, S, X } = await scenario();
    const move = async (id: string, from: string, to: string, toNk: Uint8Array) =>
      a.client.req('PATCH', `/api/nodes/${id}`, {
        parentId: to,
        expectedParentId: from,
        wrappedKey: b(
          await wrapNodeKey(toNk, keys.get(id)!, { childId: id, parentId: to, epoch: 0 }),
        ),
        keyEpoch: 0,
        parentKeyEpoch: 0,
      });
    // Dentro del árbol compartido: los mismos destinatarios, sin rotación.
    expect((await move(X.id, F.id, S.id, S.nk)).statusCode).toBe(200);
    expect((await a.client.get('/api/rotations/pending')).json()).toEqual({ nodeIds: [] });
    // A Mi unidad: beto y carla pierden el acceso heredado → rotación pendiente de X.
    expect((await move(X.id, S.id, a.rootId, a.rootNk)).statusCode).toBe(200);
    expect((await a.client.get('/api/rotations/pending')).json()).toEqual({ nodeIds: [X.id] });
  });

  it('B5/B4: con una rotación pendiente solo escribe la dueña; tras rotar el epoch es obligatorio', async () => {
    const { a, c, F, shareB } = await scenario();
    await a.client.req('DELETE', `/api/shares/${shareB}`);
    const blocked = await folder(c, F.id, F.nk, false);
    expect(blocked.res.statusCode).toBe(409);
    expect(blocked.res.json().error).toBe('rotation_pending');
    await folder(a, F.id, F.nk);
    expect((await (await rotate(a, F.id, a.rootNk)).commit()).statusCode).toBe(200);
    // Ya rotado: sin parentKeyEpoch no se acepta (nada envuelto con una NK de antes de revocar).
    const noEpoch = await a.client.post('/api/nodes', {
      id: randomUUID(),
      parentId: F.id,
      encMeta: b(randomBytes(106)),
      wrappedKey: b(randomBytes(74)),
    });
    expect(noEpoch.json().error).toBe('stale_key');
  });

  it('B6: la raíz recibida no expone el padre real y el destacado de un lector no toca a la dueña', async () => {
    const { b: bu, F, X, shareB } = await scenario();
    const tree = (await bu.client.get(`/api/shares/received/${shareB}/nodes`)).json();
    const root = tree.nodes.find((n: { id: string }) => n.id === F.id);
    expect(root.parentId).toBeNull();
    expect(tree.nodes.every((n: { trashedBy: unknown }) => n.trashedBy === null)).toBe(true);
    const seq = async () =>
      (await handle.db.select().from(nodes).where(eq(nodes.id, X.id)))[0]!.changeSeq;
    const before = await seq();
    expect((await bu.client.req('PUT', `/api/nodes/${X.id}/star`)).statusCode).toBeLessThan(300);
    expect(await seq()).toBe(before);
  });
});
