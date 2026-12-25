import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  KDF_V1,
  createDecryptStream,
  createEncryptStream,
  deriveContentKeys,
  decryptNodeMeta,
  deriveLinkKeys,
  encryptNodeMeta,
  encryptRequestTitle,
  encryptVersionMeta,
  generateIdentity,
  generateKey,
  generateRequestKeyPair,
  openSealedNodeKeyForRequest,
  rekeySealedFile,
  requestAuth,
  requestFragmentSecret,
  rotateSubtree,
  sealNodeKeyForRequest,
  signEncryptionKey,
  unwrapContentKey,
  unwrapLinkNodeKey,
  unwrapNodeKey,
  wrapContentKey,
  wrapLinkNodeKey,
  wrapLinkOwnerCopy,
  wrapNodeKey,
  wrapRequestOwnerKey,
} from '@fers-drive/crypto';
import { chunkSpan, fromBase64Url, toBase64Url } from '@fers-drive/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import {
  auditLog,
  fileRequests,
  fileVersions,
  links,
  nodes,
  pendingRotations,
  sessions,
  uploads,
  users,
} from '../src/db/schema.js';
import type { StorageService } from '../src/storage/service.js';
import { Client, cutBeforeBegin, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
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
  rootId: string;
  rootNk: Uint8Array;
  mk: Uint8Array;
  identity: Awaited<ReturnType<typeof generateIdentity>>;
  client: Client;
}

describe.skipIf(!hasDb)('enlaces públicos y solicitudes (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let storage: StorageService;
  let root: string;
  let clock = Date.now();
  const now = () => clock;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 8 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });
  beforeEach(async () => {
    clock = Date.now();
    await truncateAll(handle);
    ({ storage, root } = await makeStorage(handle));
    app = await makeApp(handle, { storage, now });
  });
  afterEach(async () => {
    await app?.close();
    await rm(root, { recursive: true, force: true });
  });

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
      expiresAt: new Date(Date.now() + 365 * 86400_000),
    });
    const client = new Client(app);
    client.cookie = `fd_session=${token}`;
    return { id, rootId, rootNk, mk: generateKey(), identity, client };
  }

  const epochOf = async (id: string) =>
    (await handle.db.select().from(nodes).where(eq(nodes.id, id)))[0]!.keyEpoch;
  const wrappedCvkOf = async (versionId: string) =>
    new Uint8Array(
      (await handle.db.select().from(fileVersions).where(eq(fileVersions.id, versionId)))[0]!
        .wrappedCvk,
    );

  async function folder(u: TestUser, parentId: string, parentNk: Uint8Array) {
    const id = randomUUID();
    const nk = generateKey();
    const res = await u.client.post('/api/nodes', {
      id,
      parentId,
      encMeta: b(await encryptNodeMeta(nk, id, { name: `carpeta-${id.slice(0, 4)}` })),
      wrappedKey: b(await wrapNodeKey(parentNk, nk, { childId: id, parentId, epoch: 0 })),
      parentKeyEpoch: await epochOf(parentId),
    });
    expect(res.statusCode, res.body).toBe(201);
    return { id, nk };
  }

  async function sendAll(
    put: (url: string, body: Buffer, sha: string) => Promise<{ statusCode: number; body: string }>,
    enc: Encrypted,
    total: number,
  ) {
    for (let i = 0; i < total; i++) {
      const span = chunkSpan(enc.blob.byteLength, i, 1);
      const body = enc.blob.subarray(span.start, span.end);
      const res = await put(`chunks?from=${i}&count=1`, Buffer.from(body), sha(body));
      expect(res.statusCode, res.body).toBe(200);
    }
  }

  async function file(u: TestUser, parentId: string, parentNk: Uint8Array, plain: string) {
    const id = randomUUID();
    const nk = generateKey();
    const enc = await encryptBlob(Buffer.from(plain));
    const versionId = randomUUID();
    const res = await u.client.post('/api/files', {
      id,
      parentId,
      encMeta: b(await encryptNodeMeta(nk, id, { name: `archivo-${id.slice(0, 4)}` })),
      wrappedKey: b(await wrapNodeKey(parentNk, nk, { childId: id, parentId, epoch: 0 })),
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
    await sendAll(
      (url, body, digest) =>
        u.client.req('PUT', `/api/uploads/${upload.id}/${url}`, body, {
          headers: { 'content-type': 'application/octet-stream', 'x-fd-sha256': digest },
        }),
      enc,
      upload.totalChunks,
    );
    expect((await u.client.post(`/api/uploads/${upload.id}/complete`)).statusCode).toBe(200);
    return { id, nk, versionId, enc };
  }

  /** El dueño crea un enlace a `nodeId` (como su navegador). */
  async function createLink(
    u: TestUser,
    nodeId: string,
    nk: Uint8Array,
    opts: { password?: string; expiresAt?: string | null; maxDownloads?: number | null } = {},
  ) {
    const id = randomUUID();
    const linkSecret = generateKey();
    const params = { ...KDF_V1, salt: randomBytes(16) };
    const keys = await deriveLinkKeys(
      linkSecret,
      opts.password ? { password: opts.password, params } : undefined,
    );
    const epoch = await epochOf(nodeId);
    const res = await u.client.post(`/api/nodes/${nodeId}/links`, {
      id,
      keyEpoch: epoch,
      wrappedNk: b(await wrapLinkNodeKey(keys.kLink, nk, { linkId: id, nodeId })),
      ownerCopy: b(
        await wrapLinkOwnerCopy(
          u.mk,
          { linkSecret, kLink: keys.kLink },
          { linkId: id, nodeId, epoch },
        ),
      ),
      linkAuth: b(keys.linkAuth),
      password: opts.password
        ? {
            alg: 'argon2id13',
            memKiB: params.memKiB,
            iterations: 3,
            parallelism: 1,
            salt: b(params.salt),
          }
        : null,
      expiresAt: opts.expiresAt ?? null,
      maxDownloads: opts.maxDownloads ?? null,
    });
    return { id, linkSecret, keys, res };
  }

  /** Visitante anónimo: IP propia, sin cookie. */
  const visitor = (ip = '198.51.100.7') => new Client(app, ip);

  async function openLink(v: Client, linkId: string, linkAuth: Uint8Array) {
    const res = await v.post(`/api/public/links/${linkId}/session`, { linkAuth: b(linkAuth) });
    return res;
  }

  it('D-033: el árbol de un enlace se pagina sobre un recorrido acotado a FD_LINK_MAX_NODES', async () => {
    await app.close();
    app = await makeApp(handle, { storage, now, linkMaxNodes: 3 });
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const S1 = await folder(a, F.id, F.nk);
    const S2 = await folder(a, F.id, F.nk);
    const L = await createLink(a, F.id, F.nk);
    expect(L.res.statusCode, L.res.body).toBe(201);
    const v = visitor();
    const token = (await openLink(v, L.id, L.keys.linkAuth)).json().token as string;
    const page = (after?: string) =>
      v.req(
        'GET',
        `/api/public/links/${L.id}/nodes?limit=1${after ? `&after=${after}` : ''}`,
        undefined,
        { headers: { 'x-fd-link-token': token } },
      );
    const seen: string[] = [];
    let after: string | undefined;
    for (let i = 0; i < 3; i++) {
      const res = await page(after);
      expect(res.statusCode, res.body).toBe(200);
      const body = res.json() as { nodes: { id: string }[]; hasMore: boolean };
      expect(body.nodes).toHaveLength(1);
      expect(body.hasMore).toBe(i < 2);
      seen.push(body.nodes[0]!.id);
      after = body.nodes[0]!.id;
    }
    expect(seen).toEqual([F.id, S1.id, S2.id].sort());
    // Un nodo más supera el tope: el árbol ya no se lista y no se pueden crear enlaces nuevos.
    await folder(a, S1.id, S1.nk);
    const tooBig = await page();
    expect(tooBig.statusCode).toBe(409);
    expect(tooBig.json()).toEqual({ error: 'link_too_large' });
    const L2 = await createLink(a, F.id, F.nk);
    expect(L2.res.statusCode).toBe(409);
    expect(L2.res.json()).toEqual({ error: 'link_too_large', limit: 3 });
    // Un subárbol dentro del tope sigue pudiendo enlazarse.
    expect((await createLink(a, S2.id, S2.nk)).res.statusCode).toBe(201);
  });

  it('D-033: las páginas del árbol tienen su propio límite por IP', async () => {
    await app.close();
    app = await makeApp(handle, {
      storage,
      now,
      limits: { linkTreeIp: { max: 2, windowMs: 60_000, perIp: true } },
    });
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const L = await createLink(a, F.id, F.nk);
    const v = visitor('198.51.100.70');
    const token = (await openLink(v, L.id, L.keys.linkAuth)).json().token as string;
    const get = () =>
      v.req('GET', `/api/public/links/${L.id}/nodes`, undefined, {
        headers: { 'x-fd-link-token': token },
      });
    expect((await get()).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(200);
    expect((await get()).statusCode).toBe(429);
  });

  async function downloadPlain(
    v: Client,
    linkId: string,
    token: string,
    node: {
      id: string;
      current: { id: string; blobId: string; wrappedCvk: string; cipherSize: number };
    },
    nk: Uint8Array,
    epoch = 0,
  ) {
    const res = await v.req(
      'GET',
      `/api/public/links/${linkId}/blobs/${node.current.id}`,
      undefined,
      {
        headers: { 'x-fd-link-token': token },
      },
    );
    if (res.statusCode !== 200) return { status: res.statusCode, error: res.json().error };
    const cvk = await unwrapContentKey(nk, fromBase64Url(node.current.wrappedCvk), {
      versionId: node.current.id,
      nodeId: node.id,
      epoch,
    });
    const keys = await deriveContentKeys(cvk, node.current.blobId);
    const plain = await new Response(
      new Blob([res.rawPayload]).stream().pipeThrough(createDecryptStream(keys)),
    ).text();
    return { status: 200, plain };
  }

  // --- Enlaces ---------------------------------------------------------------------------------

  it('enlace a carpeta: sin sesión, prueba del secreto, árbol sin papelera y descarga descifrable', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const S = await folder(a, F.id, F.nk);
    const X = await file(a, S.id, S.nk, 'contenido público');
    const T = await file(a, F.id, F.nk, 'en la papelera');
    expect((await a.client.post(`/api/nodes/${T.id}/trash`)).statusCode).toBe(200);
    const L = await createLink(a, F.id, F.nk);
    expect(L.res.statusCode, L.res.body).toBe(201);
    expect(L.res.json()).toMatchObject({ id: L.id, hasPassword: false, downloadCount: 0 });

    const v = visitor();
    // Con el id solo: los parámetros (sin contraseña: null), ni NK, ni tipo, ni nombres.
    const info = await v.get(`/api/public/links/${L.id}`);
    expect(info.statusCode).toBe(200);
    expect(info.json()).toEqual({ password: null });
    expect(info.headers['referrer-policy']).toBe('no-referrer');
    expect(info.headers['cache-control']).toBe('no-store');
    // Sin token: nada.
    expect((await v.get(`/api/public/links/${L.id}/nodes`)).statusCode).toBe(401);
    // linkAuth equivocado.
    expect((await openLink(v, L.id, randomBytes(32))).statusCode).toBe(401);
    const s = await openLink(v, L.id, L.keys.linkAuth);
    expect(s.statusCode, s.body).toBe(200);
    const session = s.json();
    expect(session).toMatchObject({ nodeId: F.id, type: 'folder' });
    const nkF = await unwrapLinkNodeKey(L.keys.kLink, fromBase64Url(session.wrappedNk), {
      linkId: L.id,
      nodeId: F.id,
    });
    expect(b(nkF)).toBe(b(F.nk));
    const tree = await v.req('GET', `/api/public/links/${L.id}/nodes`, undefined, {
      headers: { 'x-fd-link-token': session.token },
    });
    expect(tree.statusCode).toBe(200);
    const ids = tree
      .json()
      .nodes.map((n: { id: string }) => n.id)
      .sort();
    expect(ids).toEqual([F.id, S.id, X.id].sort());
    const rootNode = tree.json().nodes.find((n: { id: string }) => n.id === F.id);
    expect(rootNode.parentId).toBeNull();
    const xNode = tree.json().nodes.find((n: { id: string }) => n.id === X.id);
    // La NK de X sale de la de S, que sale de la de F (la del enlace).
    const nkS = await unwrapNodeKey(
      nkF,
      fromBase64Url(tree.json().nodes.find((n: { id: string }) => n.id === S.id).wrappedKey),
      {
        childId: S.id,
        parentId: F.id,
        epoch: 0,
      },
    );
    const nkX = await unwrapNodeKey(nkS, fromBase64Url(xNode.wrappedKey), {
      childId: X.id,
      parentId: S.id,
      epoch: 0,
    });
    const dl = await downloadPlain(v, L.id, session.token, xNode, nkX);
    expect(dl).toEqual({ status: 200, plain: 'contenido público' });
    // Un blob fuera del enlace (el de la papelera, u otro cualquiera) no se sirve.
    const tr = await v.req('GET', `/api/public/links/${L.id}/blobs/${T.versionId}`, undefined, {
      headers: { 'x-fd-link-token': session.token },
    });
    expect(tr.statusCode).toBe(404);
    // El token de un enlace no vale para otro.
    const other = await createLink(a, S.id, S.nk);
    const t2 = await v.req('GET', `/api/public/links/${other.id}/nodes`, undefined, {
      headers: { 'x-fd-link-token': session.token },
    });
    expect(t2.statusCode).toBe(401);
    // El dueño ve el contador, nunca el secreto.
    const listed = (await a.client.get(`/api/nodes/${F.id}/links`)).json();
    expect(listed[0].downloadCount).toBe(1);
    expect(JSON.stringify(listed)).not.toContain(b(L.linkSecret));
    // Y el nodo aparece como «compartido» en la sincronización.
    const sync = (await a.client.get('/api/sync?since=0')).json();
    expect(sync.nodes.find((n: { id: string }) => n.id === F.id).shared).toBe(true);
  });

  it('solo el dueño gestiona enlaces; raíz, epoch y fecha pasada rechazadas', async () => {
    const a = await user('alicia');
    const bu = await user('beto');
    const F = await folder(a, a.rootId, a.rootNk);
    expect((await createLink(bu, F.id, F.nk)).res.statusCode).toBe(404);
    expect((await createLink(a, a.rootId, a.rootNk)).res.statusCode).toBe(403);
    expect(
      (await createLink(a, F.id, F.nk, { expiresAt: new Date(clock - 1000).toISOString() })).res
        .statusCode,
    ).toBe(400);
    const L = await createLink(a, F.id, F.nk);
    expect((await bu.client.get(`/api/nodes/${F.id}/links`)).statusCode).toBe(404);
    expect((await bu.client.req('DELETE', `/api/links/${L.id}`)).statusCode).toBe(404);
    expect(
      (await bu.client.req('PATCH', `/api/links/${L.id}`, { maxDownloads: 3 })).statusCode,
    ).toBe(404);
    const stale = await a.client.post(`/api/nodes/${F.id}/links`, {
      ...JSON.parse(JSON.stringify({})),
      id: randomUUID(),
      keyEpoch: 5,
      wrappedNk: b(randomBytes(74)),
      ownerCopy: b(randomBytes(106)),
      linkAuth: b(randomBytes(32)),
      password: null,
      expiresAt: null,
      maxDownloads: null,
    });
    expect(stale.json().error).toBe('stale_key');
    // Formas: sobres de tamaño erróneo.
    const bad = await a.client.post(`/api/nodes/${F.id}/links`, {
      id: randomUUID(),
      keyEpoch: 0,
      wrappedNk: b(randomBytes(73)),
      ownerCopy: b(randomBytes(106)),
      linkAuth: b(randomBytes(32)),
      password: null,
      expiresAt: null,
      maxDownloads: null,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('contraseña: parámetros públicos, límite de intentos por enlace e IP, y el cambio invalida tokens', async () => {
    await app.close();
    app = await makeApp(handle, {
      storage,
      now,
      limits: {
        linkAuthLinkIp: { max: 3, windowMs: 60_000 },
        linkAuthLink: { max: 5, windowMs: 60_000 },
      },
    });
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const L = await createLink(a, F.id, F.nk, { password: 'correcta-y-larga' });
    expect(L.res.json().hasPassword).toBe(true);
    const v = visitor('198.51.100.20');
    const info = (await v.get(`/api/public/links/${L.id}`)).json();
    expect(info.password).toMatchObject({ alg: 'argon2id13', memKiB: 65536, iterations: 3 });
    // Sin la contraseña, el secreto solo no basta.
    const noPw = await deriveLinkKeys(L.linkSecret);
    for (let i = 0; i < 3; i++)
      expect((await openLink(v, L.id, noPw.linkAuth)).statusCode).toBe(401);
    // Agotado el cupo de esta IP, ni siquiera la correcta pasa.
    expect((await openLink(v, L.id, L.keys.linkAuth)).statusCode).toBe(429);
    // Otra IP sí, hasta agotar el cupo del enlace.
    const w = visitor('198.51.100.21');
    const ok = await openLink(w, L.id, L.keys.linkAuth);
    expect(ok.statusCode).toBe(200);
    const token = ok.json().token;
    for (let i = 0; i < 2; i++) await openLink(visitor(`198.51.100.3${i}`), L.id, noPw.linkAuth);
    expect((await openLink(visitor('198.51.100.40'), L.id, L.keys.linkAuth)).statusCode).toBe(429);
    // Cambiar la contraseña: el token anterior deja de valer.
    const linkSecret = L.linkSecret;
    const params = { ...KDF_V1, salt: randomBytes(16) };
    const k2 = await deriveLinkKeys(linkSecret, { password: 'otra-contraseña', params });
    const patched = await a.client.req('PATCH', `/api/links/${L.id}`, {
      credentials: {
        keyEpoch: 0,
        wrappedNk: b(await wrapLinkNodeKey(k2.kLink, F.nk, { linkId: L.id, nodeId: F.id })),
        ownerCopy: b(
          await wrapLinkOwnerCopy(
            a.mk,
            { linkSecret, kLink: k2.kLink },
            { linkId: L.id, nodeId: F.id, epoch: 0 },
          ),
        ),
        linkAuth: b(k2.linkAuth),
        password: {
          alg: 'argon2id13',
          memKiB: 65536,
          iterations: 3,
          parallelism: 1,
          salt: b(params.salt),
        },
      },
    });
    expect(patched.statusCode, patched.body).toBe(200);
    const after = await w.req('GET', `/api/public/links/${L.id}/nodes`, undefined, {
      headers: { 'x-fd-link-token': token },
    });
    expect(after.statusCode).toBe(401);
  });

  it('caducidad, tope de descargas y revocación con rotación pendiente', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const X = await file(a, F.id, F.nk, 'uno');
    const Y = await file(a, F.id, F.nk, 'dos');
    const L = await createLink(a, F.id, F.nk, {
      expiresAt: new Date(clock + 3600_000).toISOString(),
      maxDownloads: 1,
    });
    const v = visitor();
    const token = (await openLink(v, L.id, L.keys.linkAuth)).json().token;
    const tree = (
      await v.req('GET', `/api/public/links/${L.id}/nodes`, undefined, {
        headers: { 'x-fd-link-token': token },
      })
    ).json().nodes as {
      id: string;
      current: { id: string; blobId: string; wrappedCvk: string; cipherSize: number };
    }[];
    const xNode = tree.find((n) => n.id === X.id)!;
    const yNode = tree.find((n) => n.id === Y.id)!;
    expect((await downloadPlain(v, L.id, token, xNode, X.nk)).status).toBe(200);
    // La misma sesión puede volver a pedir rangos del mismo archivo (vista previa + descarga).
    expect((await downloadPlain(v, L.id, token, xNode, X.nk)).status).toBe(200);
    // Otro archivo supera el tope.
    expect(await downloadPlain(v, L.id, token, yNode, Y.nk)).toEqual({
      status: 410,
      error: 'link_exhausted',
    });
    expect((await v.get(`/api/public/links/${L.id}`)).json().error).toBe('link_exhausted');
    // Quitar el tope lo reabre; la caducidad lo cierra.
    await a.client.req('PATCH', `/api/links/${L.id}`, { maxDownloads: null });
    expect((await v.get(`/api/public/links/${L.id}`)).statusCode).toBe(200);
    clock += 2 * 3600_000;
    const exp = await v.get(`/api/public/links/${L.id}`);
    expect(exp.statusCode).toBe(410);
    expect(exp.json().error).toBe('link_expired');
    clock -= 2 * 3600_000;
    // Revocar: se borra el material y queda una rotación pendiente.
    const del = await a.client.req('DELETE', `/api/links/${L.id}`);
    expect(del.json()).toEqual({ rotationRequired: true, nodeId: F.id });
    expect(await handle.db.select().from(links).where(eq(links.id, L.id))).toEqual([]);
    expect((await a.client.get('/api/rotations/pending')).json()).toEqual({ nodeIds: [F.id] });
    expect((await v.get(`/api/public/links/${L.id}`)).statusCode).toBe(404);
    const blob = await v.req('GET', `/api/public/links/${L.id}/blobs/${X.versionId}`, undefined, {
      headers: { 'x-fd-link-token': token },
    });
    expect(blob.statusCode).toBe(404);
    const events = (await handle.db.select().from(auditLog)).map((r) => r.event);
    expect(events).toEqual(
      expect.arrayContaining(['link_created', 'link_updated', 'link_revoked']),
    );
  });

  it('ids inexistentes o mal formados: el mismo 404, con límite por IP', async () => {
    await app.close();
    app = await makeApp(handle, {
      storage,
      now,
      limits: { publicLookupIp: { max: 5, windowMs: 60_000 } },
    });
    const v = visitor('198.51.100.99');
    for (const id of [randomUUID(), randomUUID(), 'no-es-un-id']) {
      const res = await v.get(`/api/public/links/${id}`);
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: 'not_found' });
    }
    expect((await v.get(`/api/public/requests/${randomUUID()}`)).json()).toEqual({
      error: 'not_found',
    });
    await v.get(`/api/public/links/${randomUUID()}`);
    expect((await v.get(`/api/public/links/${randomUUID()}`)).statusCode).toBe(429);
  });

  it('mover algo fuera de una carpeta con enlace deja una rotación pendiente', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const S = await folder(a, F.id, F.nk);
    await createLink(a, F.id, F.nk);
    const moved = await a.client.req('PATCH', `/api/nodes/${S.id}`, {
      parentId: a.rootId,
      expectedParentId: F.id,
      wrappedKey: b(
        await wrapNodeKey(a.rootNk, S.nk, { childId: S.id, parentId: a.rootId, epoch: 0 }),
      ),
      keyEpoch: 0,
      parentKeyEpoch: 0,
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect((await handle.db.select().from(pendingRotations)).map((r) => r.nodeId)).toEqual([S.id]);
  });

  // --- Solicitudes ------------------------------------------------------------------------------

  async function createRequest(
    u: TestUser,
    folderId: string,
    opts: { maxFiles?: number; maxBytes?: number; days?: number } = {},
  ) {
    const id = randomUUID();
    const pair = await generateRequestKeyPair();
    const reqSecret = await requestFragmentSecret(pair.secretKey);
    const epoch = await epochOf(folderId);
    const res = await u.client.post(`/api/nodes/${folderId}/requests`, {
      id,
      keyEpoch: epoch,
      pkReq: b(pair.publicKey),
      ownerKey: b(
        await wrapRequestOwnerKey(u.mk, pair.secretKey, { requestId: id, folderId, epoch }),
      ),
      encTitle: b(await encryptRequestTitle(reqSecret, id, 'Documentos')),
      reqAuth: b(await requestAuth(reqSecret)),
      askName: true,
      expiresAt: new Date(clock + (opts.days ?? 7) * 86400_000).toISOString(),
      maxFiles: opts.maxFiles ?? 5,
      maxBytes: opts.maxBytes ?? 10_000_000,
    });
    return { id, pair, reqSecret, res };
  }

  /** Sesión del remitente: prueba del fragmento (reqAuth). */
  async function reqSession(
    v: Client,
    R: { id: string; reqSecret: Uint8Array },
    extra: Record<string, unknown> = {},
  ) {
    return v.post(`/api/public/requests/${R.id}/session`, {
      reqAuth: b(await requestAuth(R.reqSecret)),
      ...extra,
    });
  }
  async function reqToken(v: Client, R: { id: string; reqSecret: Uint8Array }) {
    const res = await reqSession(v, R);
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }

  /** El remitente (sin cuenta) sube un archivo sellado hacia pk_req. */
  async function anonUpload(
    v: Client,
    requestId: string,
    token: string,
    pkReq: Uint8Array,
    plain: string,
    opts: { complete?: boolean } = {},
  ) {
    const id = randomUUID();
    const nk = generateKey();
    const enc = await encryptBlob(Buffer.from(plain));
    const versionId = randomUUID();
    const res = await v.post(
      `/api/public/requests/${requestId}/files`,
      {
        id,
        encMeta: b(await encryptNodeMeta(nk, id, { name: `de-fuera-${plain}.txt`, sender: 'Ana' })),
        wrappedKey: b(await sealNodeKeyForRequest(pkReq, { nodeId: id, requestId, nk })),
        version: {
          id: versionId,
          blobId: enc.blobId,
          wrappedCvk: b(await wrapContentKey(nk, enc.cvk, { versionId, nodeId: id, epoch: 0 })),
          encVmeta: b(enc.encVmeta),
          cipherSize: enc.blob.byteLength,
          header: b(enc.header),
        },
      },
      { headers: { 'x-fd-request-token': token } },
    );
    if (res.statusCode !== 201) return { res, id, nk, enc, versionId, uploadId: '' };
    const upload = res.json().upload as { id: string; totalChunks: number };
    const base = `/api/public/requests/${requestId}/uploads/${upload.id}`;
    if (opts.complete !== false) {
      await sendAll(
        (url, body, digest) =>
          v.req('PUT', `${base}/${url}`, body, {
            headers: {
              'content-type': 'application/octet-stream',
              'x-fd-sha256': digest,
              'x-fd-request-token': token,
            },
          }),
        enc,
        upload.totalChunks,
      );
      const done = await v.post(
        `${base}/complete`,
        {},
        { headers: { 'x-fd-request-token': token } },
      );
      expect(done.statusCode, done.body).toBe(200);
      expect(done.json()).toEqual({ nodeId: id, done: true });
    }
    return { res, id, nk, enc, versionId, uploadId: upload.id };
  }

  it('solicitud: un anónimo sube dos archivos; el dueño los ve pendientes, los abre y los acepta', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const R = await createRequest(a, F.id);
    expect(R.res.statusCode, R.res.body).toBe(201);
    const v = visitor();
    const info = await v.get(`/api/public/requests/${R.id}`);
    expect(info.statusCode).toBe(200);
    // Sin cifras de la cuota ni del uso del dueño, ni de lo ya recibido.
    expect(Object.keys(info.json()).sort()).toEqual([
      'askName',
      'encTitle',
      'expiresAt',
      'maxBytes',
      'maxFiles',
    ]);
    // Sin token no se sube nada.
    const noTok = await v.post(`/api/public/requests/${R.id}/files`, {});
    expect(noTok.statusCode).toBe(401);
    const token = await reqToken(v, R);
    const forged = await v.post(
      `/api/public/requests/${R.id}/files`,
      { id: randomUUID() },
      { headers: { 'x-fd-request-token': token.slice(0, -2) + 'AA' } },
    );
    expect(forged.statusCode).toBe(401);
    const one = await anonUpload(v, R.id, token, R.pair.publicKey, 'uno');
    const two = await anonUpload(v, R.id, token, R.pair.publicKey, 'dos');
    const sync = (await a.client.get('/api/sync?since=0')).json();
    const pending = sync.nodes.filter((n: { wrapKind: string }) => n.wrapKind === 'sealed_request');
    expect(pending.map((n: { id: string }) => n.id).sort()).toEqual([one.id, two.id].sort());
    const reqs = (await a.client.get(`/api/nodes/${F.id}/requests`)).json();
    expect(reqs[0]).toMatchObject({ id: R.id, usedFiles: 2, pending: 2 });
    // El dueño abre la NK con sk_req y acepta con una NK NUEVA (como una rotación del archivo).
    const n1 = pending.find((n: { id: string }) => n.id === one.id);
    const nk1 = await openSealedNodeKeyForRequest(R.pair, fromBase64Url(n1.wrappedKey), {
      nodeId: one.id,
      requestId: R.id,
    });
    expect(b(nk1)).toBe(b(one.nk));
    const rk = await rekeySealedFile({
      req: R.pair,
      requestId: R.id,
      node: {
        id: one.id,
        parentId: F.id,
        keyEpoch: 0,
        wrappedKey: fromBase64Url(n1.wrappedKey),
        encMeta: fromBase64Url(n1.encMeta),
      },
      parentNk: F.nk,
      versions: [{ id: one.versionId, wrappedCvk: await wrappedCvkOf(one.versionId) }],
    });
    const body = {
      keyEpoch: 0,
      parentKeyEpoch: 0,
      wrappedKey: b(rk.wrappedKey),
      encMeta: b(rk.encMeta),
      versions: rk.versions.map((x) => ({ id: x.id, wrappedCvk: b(x.wrappedCvk) })),
    };
    // Nadie más acepta (ni otro usuario: 404).
    const bu = await user('beto');
    expect((await bu.client.post(`/api/nodes/${one.id}/adopt`, body)).statusCode).toBe(404);
    // Cobertura exacta de versiones y epochs vigentes.
    expect(
      (
        await a.client.post(`/api/nodes/${one.id}/adopt`, {
          ...body,
          versions: [{ id: randomUUID(), wrappedCvk: body.versions[0]!.wrappedCvk }],
        })
      ).json().error,
    ).toBe('rotation_stale');
    expect(
      (await a.client.post(`/api/nodes/${one.id}/adopt`, { ...body, keyEpoch: 1 })).json().error,
    ).toBe('stale_key');
    // Sin aceptar: ni renombrar, ni mover, ni versiones nuevas con la NK del remitente.
    expect(
      (
        await a.client.req('PATCH', `/api/nodes/${two.id}`, {
          keyEpoch: 0,
          encMeta: b(await encryptNodeMeta(two.nk, two.id, { name: 'renombrado' })),
        })
      ).json().error,
    ).toBe('request_pending');
    const adopted = await a.client.post(`/api/nodes/${one.id}/adopt`, body);
    expect(adopted.statusCode, adopted.body).toBe(200);
    expect(adopted.json()).toMatchObject({ wrapKind: 'parent', parentId: F.id, keyEpoch: 1 });
    // La NK que eligió el remitente ya no abre nada del archivo aceptado.
    const [row1] = await handle.db.select().from(nodes).where(eq(nodes.id, one.id));
    const nkNew = await unwrapNodeKey(F.nk, row1!.wrappedKey, {
      childId: one.id,
      parentId: F.id,
      epoch: 1,
    });
    expect(b(nkNew)).not.toBe(b(one.nk));
    await expect(
      unwrapContentKey(one.nk, await wrappedCvkOf(one.versionId), {
        versionId: one.versionId,
        nodeId: one.id,
        epoch: 1,
      }),
    ).rejects.toThrow();
    expect(
      b(
        await unwrapContentKey(nkNew, await wrappedCvkOf(one.versionId), {
          versionId: one.versionId,
          nodeId: one.id,
          epoch: 1,
        }),
      ),
    ).toBe(b(one.enc.cvk));
    expect((await decryptNodeMeta(nkNew, one.id, row1!.encMeta)).name).toBe('de-fuera-uno.txt');
    // Otra vez: ya no está sellado.
    expect((await a.client.post(`/api/nodes/${one.id}/adopt`, body)).statusCode).toBe(409);
    // Descargable por el dueño con la NK normal.
    const blob = await a.client.get(`/api/blobs/${one.versionId}`);
    expect(blob.statusCode).toBe(200);
    // Borrar la solicitud con un archivo aún pendiente: no (se perdería sk_req).
    expect((await a.client.req('DELETE', `/api/requests/${R.id}`)).json().error).toBe(
      'request_pending',
    );
    // La solicitud quedó cerrada al intentarlo: el remitente ya no puede subir.
    const closed = await anonUpload(v, R.id, token, R.pair.publicKey, 'tres');
    expect(closed.res.statusCode).toBe(410);
    expect(closed.res.json().error).toBe('request_closed');
  });

  it('límites de la solicitud, sesiones separadas, cancelación y cierre', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const R = await createRequest(a, F.id, { maxFiles: 2 });
    const v = visitor();
    const t1 = await reqToken(v, R);
    const t2 = await reqToken(v, R);
    const p = await anonUpload(v, R.id, t1, R.pair.publicKey, 'parcial', { complete: false });
    expect(p.res.statusCode).toBe(201);
    // Otra sesión no puede tocar esa subida.
    const steal = await v.req(
      'DELETE',
      `/api/public/requests/${R.id}/uploads/${p.uploadId}`,
      undefined,
      {
        headers: { 'x-fd-request-token': t2 },
      },
    );
    expect(steal.statusCode).toBe(404);
    await anonUpload(v, R.id, t2, R.pair.publicKey, 'completo');
    const full = await anonUpload(v, R.id, t2, R.pair.publicKey, 'de más');
    expect(full.res.json().error).toBe('request_full');
    // Cancelar devuelve el cupo.
    const cancel = await v.req(
      'DELETE',
      `/api/public/requests/${R.id}/uploads/${p.uploadId}`,
      undefined,
      {
        headers: { 'x-fd-request-token': t1 },
      },
    );
    expect(cancel.statusCode).toBe(204);
    const row = (await handle.db.select().from(fileRequests).where(eq(fileRequests.id, R.id)))[0]!;
    expect(row.usedFiles).toBe(1);
    // Una subida en curso se cancela al cerrar y ya no se completa.
    const q = await anonUpload(v, R.id, t1, R.pair.publicKey, 'otra', { complete: false });
    expect(q.res.statusCode).toBe(201);
    expect((await a.client.post(`/api/requests/${R.id}/close`)).json().closedAt).not.toBeNull();
    const done = await v.post(
      `/api/public/requests/${R.id}/uploads/${q.uploadId}/complete`,
      {},
      {
        headers: { 'x-fd-request-token': t1 },
      },
    );
    expect(done.statusCode).toBe(404);
    expect((await v.get(`/api/public/requests/${R.id}`)).json().error).toBe('request_closed');
    // Tope de bytes y caducidad máxima al crear.
    expect((await createRequest(a, F.id, { maxBytes: 10 })).res.statusCode).toBe(400);
    expect((await createRequest(a, F.id, { days: 400 })).res.statusCode).toBe(400);
    // Solo el dueño.
    const bu = await user('beto');
    expect((await createRequest(bu, F.id)).res.statusCode).toBe(404);
    expect((await bu.client.post(`/api/requests/${R.id}/close`)).statusCode).toBe(404);
  });

  it('cuota del dueño agotada: el remitente recibe quota_exceeded sin cifras', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    await handle.db.update(users).set({ quotaBytes: 50 }).where(eq(users.id, a.id));
    const R = await createRequest(a, F.id);
    const v = visitor();
    const t = await reqToken(v, R);
    const up = await anonUpload(v, R.id, t, R.pair.publicKey, 'no cabe');
    expect(up.res.statusCode).toBe(409);
    expect(up.res.json()).toEqual({ error: 'quota_exceeded' });
    const row = (await handle.db.select().from(fileRequests).where(eq(fileRequests.id, R.id)))[0]!;
    expect(row.usedFiles).toBe(0);
  });

  it('tope global de bytes anónimos pendientes', async () => {
    await app.close();
    app = await makeApp(handle, { storage, now, uploadLimits: { maxAnonPendingBytes: 100 } });
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const R = await createRequest(a, F.id);
    const v = visitor();
    const t = await reqToken(v, R);
    const up = await anonUpload(v, R.id, t, R.pair.publicKey, 'más de cien bytes cifrados');
    expect(up.res.statusCode).toBe(409);
    expect(up.res.json()).toEqual({ error: 'upload_limit' });
  });

  it('sesión del remitente: sin el fragmento (reqAuth) no hay token', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const R = await createRequest(a, F.id);
    const v = visitor('198.51.100.40');
    // Solo el id de la solicitud (p. ej. filtrado de un registro): nada.
    expect((await v.post(`/api/public/requests/${R.id}/session`, {})).statusCode).toBe(400);
    const wrong = await v.post(`/api/public/requests/${R.id}/session`, {
      reqAuth: b(randomBytes(32)),
    });
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json().error).toBe('invalid_credentials');
    // El hash guardado no es reqAuth (el servidor no puede presentarse como remitente con él).
    const [row] = await handle.db.select().from(fileRequests).where(eq(fileRequests.id, R.id));
    expect(b(row!.authHash)).not.toBe(b(await requestAuth(R.reqSecret)));
    expect((await reqSession(v, R)).statusCode).toBe(200);
  });

  it('sin aceptar: ni mover, ni restaurar en otro sitio, ni versiones nuevas', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const G = await folder(a, a.rootId, a.rootNk);
    const R = await createRequest(a, F.id);
    const v = visitor();
    const up = await anonUpload(v, R.id, await reqToken(v, R), R.pair.publicKey, 'sellado');
    const moved = await a.client.req('PATCH', `/api/nodes/${up.id}`, {
      keyEpoch: 0,
      parentId: G.id,
      expectedParentId: F.id,
      parentKeyEpoch: 0,
      wrappedKey: b(await wrapNodeKey(G.nk, up.nk, { childId: up.id, parentId: G.id, epoch: 0 })),
    });
    expect(moved.json().error).toBe('request_pending');
    const enc = await encryptBlob(Buffer.from('reemplazo del dueño'));
    const versionId = randomUUID();
    const replaced = await a.client.post(`/api/nodes/${up.id}/versions`, {
      id: versionId,
      blobId: enc.blobId,
      wrappedCvk: b(await wrapContentKey(up.nk, enc.cvk, { versionId, nodeId: up.id, epoch: 0 })),
      encVmeta: b(enc.encVmeta),
      cipherSize: enc.blob.byteLength,
      header: b(enc.header),
    });
    expect(replaced.json().error).toBe('request_pending');
    // A la papelera y de vuelta a su sitio, sí; a otro sitio, no.
    expect((await a.client.post(`/api/nodes/${up.id}/trash`, { keyEpoch: 0 })).statusCode).toBe(
      200,
    );
    const elsewhere = await a.client.post(`/api/nodes/${up.id}/restore`, {
      keyEpoch: 0,
      parentId: G.id,
      parentKeyEpoch: 0,
      wrappedKey: b(await wrapNodeKey(G.nk, up.nk, { childId: up.id, parentId: G.id, epoch: 0 })),
    });
    expect(elsewhere.json().error).toBe('request_pending');
    const [row] = await handle.db.select().from(nodes).where(eq(nodes.id, up.id));
    expect(row).toMatchObject({ wrapKind: 'sealed_request', parentId: F.id });
  });

  it('subidas anónimas: topes por solicitud, por dueño y por archivo; caducan sin progreso', async () => {
    await app.close();
    app = await makeApp(handle, {
      storage,
      now,
      uploadLimits: {
        maxAnonPendingPerRequest: 300,
        maxAnonPendingPerOwner: 500,
        anonMaxMs: 1.5 * 3600_000,
      },
    });
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const R1 = await createRequest(a, F.id);
    const R2 = await createRequest(a, F.id);
    const R3 = await createRequest(a, F.id);
    const v = visitor();
    const t1 = await reqToken(v, R1);
    const p = await anonUpload(v, R1.id, t1, R1.pair.publicKey, 'a'.repeat(150), {
      complete: false,
    });
    expect(p.res.statusCode, p.res.body).toBe(201);
    // Sin progreso, la reserva anónima vive una hora (no los días de una subida con cuenta).
    const [u] = await handle.db.select().from(uploads).where(eq(uploads.id, p.uploadId));
    expect(u!.expiresAt.getTime()).toBe(clock + 3600_000);
    // Un trozo la renueva una hora, pero nunca más allá de `anonMaxMs` (24 h; aquí 1,5 h).
    clock += 0.9 * 3600_000;
    const span = chunkSpan(p.enc.blob.byteLength, 0, 1);
    const blob = p.enc.blob.subarray(span.start, span.end);
    const put = await v.req(
      'PUT',
      `/api/public/requests/${R1.id}/uploads/${p.uploadId}/chunks?from=0&count=1`,
      Buffer.from(blob),
      {
        headers: {
          'content-type': 'application/octet-stream',
          'x-fd-sha256': sha(blob),
          'x-fd-request-token': t1,
        },
      },
    );
    expect(put.statusCode, put.body).toBe(200);
    const [u2] = await handle.db.select().from(uploads).where(eq(uploads.id, p.uploadId));
    expect(u2!.expiresAt.getTime()).toBe(u!.createdAt.getTime() + 1.5 * 3600_000);
    clock -= 0.9 * 3600_000;
    // Otra reserva en la misma solicitud supera su tope.
    const q = await anonUpload(v, R1.id, t1, R1.pair.publicKey, 'b'.repeat(150), {
      complete: false,
    });
    expect(q.res.json()).toEqual({ error: 'upload_limit' });
    // En otra solicitud del mismo dueño cabe, hasta su tope de dueño.
    const t2 = await reqToken(v, R2);
    expect(
      (await anonUpload(v, R2.id, t2, R2.pair.publicKey, 'c'.repeat(150), { complete: false })).res
        .statusCode,
    ).toBe(201);
    const t3 = await reqToken(v, R3);
    const r3 = await anonUpload(v, R3.id, t3, R3.pair.publicKey, 'd'.repeat(150), {
      complete: false,
    });
    expect(r3.res.json()).toEqual({ error: 'upload_limit' });
    await app.close();
    app = await makeApp(handle, { storage, now, uploadLimits: { maxAnonFileBytes: 100 } });
    const t4 = await reqToken(visitor(), R3);
    const big = await anonUpload(visitor(), R3.id, t4, R3.pair.publicKey, 'e'.repeat(150));
    expect(big.res.statusCode).toBe(413);
  });

  it('remitente cortado antes de admitir el trozo: no deja huecos anónimos ocupados', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const R = await createRequest(a, F.id);
    const v = visitor();
    const token = await reqToken(v, R);
    const p = await anonUpload(v, R.id, token, R.pair.publicKey, 'b'.repeat(300), {
      complete: false,
    });
    expect(p.res.statusCode, p.res.body).toBe(201);
    const span = chunkSpan(p.enc.blob.byteLength, 0, 1);
    const blob = Buffer.from(p.enc.blob.subarray(span.start, span.end));
    const url = `/api/public/requests/${R.id}/uploads/${p.uploadId}/chunks?from=0&count=1`;
    const headers = {
      'content-type': 'application/octet-stream',
      'x-fd-sha256': sha(blob),
      'x-fd-request-token': token,
    };
    expect(await cutBeforeBegin(app, { method: 'PUT', url, headers, body: blob })).toMatchObject({
      activeTransfers: 0,
      queuedTransfers: 0,
      anonActiveTransfers: 0,
    });
    const put = await v.req('PUT', url, blob, { headers });
    expect(put.statusCode, put.body).toBe(200);
  });

  it('oráculo de cuota: también se cuenta por solicitud (aunque cambie la IP)', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    await handle.db.update(users).set({ quotaBytes: 50 }).where(eq(users.id, a.id));
    const R = await createRequest(a, F.id, { maxFiles: 100 });
    let last = 0;
    for (let i = 0; i < 21; i++) {
      const v = visitor(`203.0.113.${i + 1}`);
      const up = await anonUpload(v, R.id, await reqToken(v, R), R.pair.publicKey, `x${i}`);
      last = up.res.statusCode;
    }
    expect(last).toBe(429);
  });

  it('enlace a un archivo: el visitante lo descarga y no ve nada más', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const X = await file(a, F.id, F.nk, 'solo este');
    const Y = await file(a, F.id, F.nk, 'este no');
    const L = await createLink(a, X.id, X.nk);
    expect(L.res.statusCode, L.res.body).toBe(201);
    const v = visitor();
    const s = (await openLink(v, L.id, L.keys.linkAuth)).json();
    expect(s).toMatchObject({ nodeId: X.id, type: 'file' });
    const tree = await v.req('GET', `/api/public/links/${L.id}/nodes`, undefined, {
      headers: { 'x-fd-link-token': s.token },
    });
    expect(tree.json().nodes.map((n: { id: string }) => n.id)).toEqual([X.id]);
    const nk = await unwrapLinkNodeKey(L.keys.kLink, fromBase64Url(s.wrappedNk), {
      linkId: L.id,
      nodeId: X.id,
    });
    expect(await downloadPlain(v, L.id, s.token, tree.json().nodes[0], nk)).toEqual({
      status: 200,
      plain: 'solo este',
    });
    const other = await v.req('GET', `/api/public/links/${L.id}/blobs/${Y.versionId}`, undefined, {
      headers: { 'x-fd-link-token': s.token },
    });
    expect(other.statusCode).toBe(404);
  });

  it('Turnstile obligatorio para la sesión del remitente si está configurado', async () => {
    await app.close();
    app = await makeApp(handle, {
      storage,
      now,
      config: { turnstile: { siteKey: 'site', secret: 'secret' } },
      turnstileFetch: async (_url, init) => {
        const body = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            success: body.includes('response=bueno') || body.includes('response=accion'),
            action: body.includes('response=accion') ? 'login' : 'request',
            hostname: 'drive.example.test',
          }),
        );
      },
    });
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const R = await createRequest(a, F.id);
    const v = visitor();
    expect((await reqSession(v, R)).json().error).toBe('turnstile_failed');
    expect((await reqSession(v, R, { turnstile: 'malo' })).statusCode).toBe(400);
    // Un token válido de otro flujo (acción «login») no sirve para una solicitud (change 15, L2).
    expect((await reqSession(v, R, { turnstile: 'accion' })).statusCode).toBe(400);
    expect((await reqSession(v, R, { turnstile: 'bueno' })).statusCode).toBe(200);
  });

  // --- Rotación ---------------------------------------------------------------------------------

  async function rotate(
    owner: TestUser,
    nodeId: string,
    parentNk: Uint8Array,
    opts: { excludeLinkIds?: string[] } = {},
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
      shares: [],
      links: plan.links.map((l: Record<string, unknown>) => ({
        ...l,
        ownerCopy: fromBase64Url(l.ownerCopy as string),
      })),
      requests: plan.requests.map((r: Record<string, unknown>) => ({
        ...r,
        pkReq: fromBase64Url(r.pkReq as string),
        ownerKey: fromBase64Url(r.ownerKey as string),
      })),
      excludeLinkIds: opts.excludeLinkIds,
      signSeed: owner.identity.signSeed,
      masterKey: owner.mk,
    });
    const body = {
      nodes: out.nodes.map((n) => ({ ...n, wrappedKey: b(n.wrappedKey), encMeta: b(n.encMeta) })),
      versions: out.versions.map((v) => ({ id: v.id, wrappedCvk: b(v.wrappedCvk) })),
      shares: [],
      dropShares: [],
      links: out.links.map((l) => ({
        id: l.id,
        wrappedNk: b(l.wrappedNk),
        ownerCopy: b(l.ownerCopy),
      })),
      dropLinks: out.droppedLinks.map((d) => d.id),
      requests: out.requests.map((r) => ({ id: r.id, ownerKey: b(r.ownerKey) })),
      dropRequests: out.droppedRequests.map((d) => d.id),
    };
    return {
      plan,
      out,
      body,
      commit: () => owner.client.post(`/api/nodes/${nodeId}/rotation`, body),
    };
  }

  it('rotar mantiene los enlaces del dueño, acepta lo pendiente de solicitudes y borra lo inventado', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const L = await createLink(a, F.id, F.nk);
    const R = await createRequest(a, F.id);
    const v = visitor();
    const t = await reqToken(v, R);
    const up = await anonUpload(v, R.id, t, R.pair.publicKey, 'pendiente');
    // El servidor (o un editor con la NK) inserta un enlace y una solicitud que el dueño no creó.
    const fakeLink = randomUUID();
    await handle.db.insert(links).values({
      id: fakeLink,
      ownerId: a.id,
      nodeId: F.id,
      keyEpoch: 0,
      wrappedNk: randomBytes(74),
      ownerCopy: Buffer.from(
        await wrapLinkOwnerCopy(
          generateKey(),
          { linkSecret: generateKey(), kLink: generateKey() },
          {
            linkId: fakeLink,
            nodeId: F.id,
            epoch: 0,
          },
        ),
      ),
      authHash: randomBytes(32),
    });
    const fakeReq = randomUUID();
    const evil = await generateRequestKeyPair();
    await handle.db.insert(fileRequests).values({
      id: fakeReq,
      ownerId: a.id,
      folderId: F.id,
      keyEpoch: 0,
      pkReq: Buffer.from(evil.publicKey),
      ownerKey: Buffer.from(
        await wrapRequestOwnerKey(generateKey(), evil.secretKey, {
          requestId: fakeReq,
          folderId: F.id,
          epoch: 0,
        }),
      ),
      encTitle: randomBytes(64),
      authHash: randomBytes(32),
      expiresAt: new Date(clock + 86400_000),
      maxFiles: 1,
      maxBytes: 1_000_000,
    });
    const r = await rotate(a, F.id, a.rootNk);
    expect(r.plan.links).toHaveLength(2);
    expect(r.plan.requests).toHaveLength(2);
    expect(r.plan.nodes.find((n: { id: string }) => n.id === up.id).wrapKind).toBe(
      'sealed_request',
    );
    expect(r.out.droppedLinks).toEqual([{ id: fakeLink, reason: 'signature' }]);
    expect(r.out.droppedRequests).toEqual([{ id: fakeReq, reason: 'signature' }]);
    // Un lote que omite un enlace no se acepta.
    const missing = await a.client.post(`/api/nodes/${F.id}/rotation`, {
      ...r.body,
      dropLinks: [],
    });
    expect(missing.json().error).toBe('rotation_stale');
    const res = await r.commit();
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ droppedLinks: 1, droppedRequests: 1 });
    expect((await handle.db.select().from(links)).map((l) => l.id)).toEqual([L.id]);
    expect((await handle.db.select().from(fileRequests)).map((x) => x.id)).toEqual([R.id]);
    // El archivo pendiente quedó aceptado bajo la NK nueva de la carpeta.
    const [u] = await handle.db.select().from(nodes).where(eq(nodes.id, up.id));
    expect(u!.wrapKind).toBe('parent');
    expect(u!.wrapRef).toBeNull();
    // El visitante, con la misma URL, abre la NK nueva.
    const s = (await openLink(visitor('198.51.100.8'), L.id, L.keys.linkAuth)).json();
    const nkF = await unwrapLinkNodeKey(L.keys.kLink, fromBase64Url(s.wrappedNk), {
      linkId: L.id,
      nodeId: F.id,
    });
    const [fRow] = await handle.db.select().from(nodes).where(eq(nodes.id, F.id));
    const expected = await unwrapNodeKey(a.rootNk, fRow!.wrappedKey, {
      childId: F.id,
      parentId: a.rootId,
      epoch: 1,
    });
    expect(b(nkF)).toBe(b(expected));
    expect(b(nkF)).not.toBe(b(F.nk));
    const [linkRow] = await handle.db.select().from(links).where(eq(links.id, L.id));
    expect(linkRow!.keyEpoch).toBe(1);
  });

  it('un enlace revocado que el servidor repite no se re-envuelve (registro local y epoch)', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const L = await createLink(a, F.id, F.nk);
    const r = await rotate(a, F.id, a.rootNk, { excludeLinkIds: [L.id] });
    expect(r.out.droppedLinks).toEqual([{ id: L.id, reason: 'revoked' }]);
    expect((await r.commit()).statusCode).toBe(200);
    expect(await handle.db.select().from(links)).toEqual([]);
  });
});
