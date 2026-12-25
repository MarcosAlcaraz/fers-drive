import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  createEncryptStream,
  decryptDerivative,
  deriveContentKeys,
  deriveLinkKeys,
  encryptDerivative,
  encryptNodeMeta,
  encryptVersionMeta,
  generateKey,
  wrapContentKey,
  wrapLinkNodeKey,
  wrapLinkOwnerCopy,
  wrapNodeKey,
} from '@fers-drive/crypto';
import { chunkSpan, derivativeMaxCipherBytes, toBase64Url } from '@fers-drive/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import {
  blobDeletions,
  derivatives,
  fileVersions,
  links,
  nodes,
  sessions,
  shares,
  users,
} from '../src/db/schema.js';
import { TEMP_DIR, objectRelPath } from '../src/storage/paths.js';

import type { StorageService } from '../src/storage/service.js';
import { Client, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** WebP con cabecera VP8L de 200×100 (olfateo y dimensiones) más relleno. */
function webp(size = 2000): Uint8Array {
  const out = new Uint8Array(randomBytes(size));
  out.set(new TextEncoder().encode('RIFF'), 0);
  out.set(new TextEncoder().encode('WEBPVP8L'), 8);
  out.set([0x2f, 199, 192, 24, 0], 20);
  return out;
}

interface TestUser {
  id: string;
  rootId: string;
  rootNk: Uint8Array;
  client: Client;
}

describe.skipIf(!hasDb)('miniaturas y vistas previas cifradas (PostgreSQL)', () => {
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

  async function user(username: string, quotaBytes: number | null = null): Promise<TestUser> {
    const id = randomUUID();
    const rootId = randomUUID();
    const rootNk = generateKey();
    await handle.db
      .insert(users)
      .values({ id, username, role: 'user', status: 'active', quotaBytes });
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
    return { id, rootId, rootNk, client };
  }

  async function folder(u: TestUser, parentId: string, parentNk: Uint8Array) {
    const id = randomUUID();
    const nk = generateKey();
    const res = await u.client.post('/api/nodes', {
      id,
      parentId,
      encMeta: b(await encryptNodeMeta(nk, id, { name: 'carpeta' })),
      wrappedKey: b(await wrapNodeKey(parentNk, nk, { childId: id, parentId, epoch: 0 })),
    });
    expect(res.statusCode, res.body).toBe(201);
    return { id, nk };
  }

  async function file(u: TestUser, parentId: string, parentNk: Uint8Array, size = 3000) {
    const id = randomUUID();
    const nk = generateKey();
    const cvk = generateKey();
    const blobId = randomUUID();
    const keys = await deriveContentKeys(cvk, blobId);
    const blob = new Uint8Array(
      await new Response(
        new Blob([randomBytes(size)]).stream().pipeThrough(createEncryptStream(keys)),
      ).arrayBuffer(),
    );
    const versionId = randomUUID();
    const res = await u.client.post('/api/files', {
      id,
      parentId,
      encMeta: b(await encryptNodeMeta(nk, id, { name: 'foto.jpg' })),
      wrappedKey: b(await wrapNodeKey(parentNk, nk, { childId: id, parentId, epoch: 0 })),
      version: {
        id: versionId,
        blobId,
        wrappedCvk: b(await wrapContentKey(nk, cvk, { versionId, nodeId: id, epoch: 0 })),
        encVmeta: b(await encryptVersionMeta(cvk, blobId, { size })),
        cipherSize: blob.byteLength,
        header: b(blob.subarray(0, 64)),
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().upload as { id: string; totalChunks: number };
    for (let i = 0; i < upload.totalChunks; i++) {
      const span = chunkSpan(blob.byteLength, i, 1);
      const body = Buffer.from(blob.subarray(span.start, span.end));
      const put = await u.client.req(
        'PUT',
        `/api/uploads/${upload.id}/chunks?from=${i}&count=1`,
        body,
        { headers: { 'content-type': 'application/octet-stream', 'x-fd-sha256': sha(body) } },
      );
      expect(put.statusCode, put.body).toBe(200);
    }
    expect((await u.client.post(`/api/uploads/${upload.id}/complete`)).statusCode).toBe(200);
    return { id, nk, cvk, blobId, versionId, blob };
  }

  const putDerivative = (c: Client, versionId: string, kind: string, body: Uint8Array) =>
    c.req('PUT', `/api/versions/${versionId}/derivatives/${kind}`, Buffer.from(body), {
      headers: { 'content-type': 'application/octet-stream' },
    });

  const getDerivative = (c: Client, versionId: string, kind: string) =>
    c.req('GET', `/api/versions/${versionId}/derivatives/${kind}`);

  it('sube y baja una miniatura cifrada; aparece en las versiones y cuenta para la cuota', async () => {
    const a = await user('alicia');
    const f = await file(a, a.rootId, a.rootNk);
    const image = webp();
    const cipher = await encryptDerivative(f.cvk, f.blobId, 'thumb', image);
    const usageBefore = (await a.client.get('/api/me/usage')).json();

    const put = await putDerivative(a.client, f.versionId, 'thumb', cipher);
    expect(put.statusCode, put.body).toBe(200);
    expect(put.json()).toEqual({ kind: 'thumb', cipherSize: cipher.byteLength });

    const got = await getDerivative(a.client, f.versionId, 'thumb');
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('application/octet-stream');
    expect(got.headers['x-content-type-options']).toBe('nosniff');
    expect(got.headers['cache-control']).toBe('private, no-store');
    const plain = await decryptDerivative(f.cvk, f.blobId, 'thumb', new Uint8Array(got.rawPayload));
    expect(plain.data).toEqual(image);

    const versions = (await a.client.get(`/api/nodes/${f.id}/versions`)).json();
    expect(versions[0].derivatives).toEqual(['thumb']);
    expect((await getDerivative(a.client, f.versionId, 'preview')).statusCode).toBe(404);

    const usage = (await a.client.get('/api/me/usage')).json();
    expect(usage.breakdown.previews).toBe(cipher.byteLength);
    expect(usage.usedBytes).toBe(usageBefore.usedBytes + cipher.byteLength);
    expect(await storage.userUsage(a.id)).toBe(usage.usedBytes);
    const [row] = await handle.db.select().from(derivatives);
    expect(existsSync(join(root, objectRelPath(row!.id)))).toBe(true);

    // Reemplazar: el objeto anterior se encola y se borra.
    const again = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp(1500));
    expect((await putDerivative(a.client, f.versionId, 'thumb', again)).statusCode).toBe(200);
    await storage.processDeletions();
    expect(existsSync(join(root, objectRelPath(row!.id)))).toBe(false);
    expect(await handle.db.select().from(derivatives)).toHaveLength(1);
  });

  it('rechaza cuerpos sin forma de blob, de otra versión, demasiado grandes o sin CSRF', async () => {
    const a = await user('alicia');
    const f = await file(a, a.rootId, a.rootNk);
    const other = await file(a, a.rootId, a.rootNk);
    const forOther = await encryptDerivative(other.cvk, other.blobId, 'thumb', webp());
    // blobId de otra versión.
    expect((await putDerivative(a.client, f.versionId, 'thumb', forOther)).json().error).toBe(
      'invalid_header',
    );
    // Basura sin cabecera FDRV.
    const junk = await putDerivative(a.client, f.versionId, 'thumb', randomBytes(500));
    expect(junk.statusCode).toBe(400);
    // Tamaño que no corresponde a ningún blob.
    const ok = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp());
    const truncated = await putDerivative(a.client, f.versionId, 'thumb', ok.subarray(0, 80));
    expect(truncated.statusCode).toBe(400);
    // Por encima del tope de la miniatura (aunque quepa en una vista previa).
    const big = new Uint8Array(derivativeMaxCipherBytes('thumb') + 100);
    big.set(ok.subarray(0, 64));
    expect((await putDerivative(a.client, f.versionId, 'thumb', big)).statusCode).toBe(413);
    // Tipo desconocido.
    expect((await putDerivative(a.client, f.versionId, 'original', ok)).statusCode).toBe(404);
    // Sin CSRF.
    const noCsrf = await a.client.req(
      'PUT',
      `/api/versions/${f.versionId}/derivatives/thumb`,
      Buffer.from(ok),
      { csrf: false, headers: { 'content-type': 'application/octet-stream' } },
    );
    expect(noCsrf.statusCode).toBe(403);
    expect(await handle.db.select().from(derivatives)).toHaveLength(0);
  });

  it('autorización: 404 uniforme para ajenos, 403 al lector, el editor sube y cuenta al dueño', async () => {
    const a = await user('alicia');
    const lector = await user('lector');
    const editor = await user('editor');
    const extra = await user('extra');
    const F = await folder(a, a.rootId, a.rootNk);
    const f = await file(a, F.id, F.nk);
    const cipher = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp());
    expect((await putDerivative(a.client, f.versionId, 'thumb', cipher)).statusCode).toBe(200);

    // Ajeno: 404 idéntico a «no existe» al subir y al bajar (IDOR).
    const missing = randomUUID();
    for (const vid of [f.versionId, missing]) {
      const g = await getDerivative(extra.client, vid, 'thumb');
      expect(g.statusCode).toBe(404);
      expect(g.json()).toEqual({ error: 'not_found' });
      const p = await putDerivative(extra.client, vid, 'thumb', cipher);
      expect(p.statusCode).toBe(404);
      expect(p.json()).toEqual({ error: 'not_found' });
    }

    const grant = (granteeId: string, role: 'reader' | 'editor') =>
      handle.db.insert(shares).values({
        id: randomUUID(),
        nodeId: F.id,
        ownerId: a.id,
        granteeId,
        grantorId: a.id,
        role,
        sealedKey: randomBytes(80),
        signature: randomBytes(64),
        keyEpoch: 0,
        granteeKeyVersion: 1,
      });
    await grant(lector.id, 'reader');
    await grant(editor.id, 'editor');

    // El lector descarga (como el blob) pero no sube.
    expect((await getDerivative(lector.client, f.versionId, 'thumb')).statusCode).toBe(200);
    expect((await putDerivative(lector.client, f.versionId, 'thumb', cipher)).statusCode).toBe(403);

    // El editor sube la vista previa: cuenta en la cuota del dueño, no en la suya.
    const preview = await encryptDerivative(f.cvk, f.blobId, 'preview', webp(50_000));
    const p = await putDerivative(editor.client, f.versionId, 'preview', preview);
    expect(p.statusCode, p.body).toBe(200);
    expect(await storage.userUsage(editor.id)).toBe(0);
    const ownerUsage = (await a.client.get('/api/me/usage')).json();
    expect(ownerUsage.breakdown.previews).toBe(cipher.byteLength + preview.byteLength);

    // En la papelera, el destinatario deja de verlo (como el resto, D-025).
    expect((await a.client.post(`/api/nodes/${F.id}/trash`)).statusCode).toBe(200);
    expect((await getDerivative(lector.client, f.versionId, 'thumb')).statusCode).toBe(404);
  });

  it('cuota del dueño: un derivado que no cabe se rechaza; al editor, sin cifras', async () => {
    const a = await user('alicia');
    const f = await file(a, a.rootId, a.rootNk);
    const used = await storage.userUsage(a.id);
    await handle.db
      .update(users)
      .set({ quotaBytes: used + 100 })
      .where(eq(users.id, a.id));
    const cipher = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp());
    const res = await putDerivative(a.client, f.versionId, 'thumb', cipher);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('quota_exceeded');
    expect(await handle.db.select().from(derivatives)).toHaveLength(0);

    const editor = await user('editor');
    await handle.db.insert(shares).values({
      id: randomUUID(),
      nodeId: f.id,
      ownerId: a.id,
      granteeId: editor.id,
      grantorId: a.id,
      role: 'editor',
      sealedKey: randomBytes(80),
      signature: randomBytes(64),
      keyEpoch: 0,
      granteeKeyVersion: 1,
    });
    const asEditor = await putDerivative(editor.client, f.versionId, 'thumb', cipher);
    expect(asEditor.statusCode).toBe(409);
    expect(asEditor.json()).toEqual({ error: 'quota_exceeded' });
    // M2: el temporal se escribe fuera de la transacción; si la reserva falla, no queda nada.
    expect(await tempFiles()).toEqual([]);
  });

  /** Temporales que quedan en el destino (deben ser 0 tras cada petición). */
  async function tempFiles(): Promise<string[]> {
    return readdir(join(root, TEMP_DIR)).catch(() => []);
  }

  it('B1: un editor crea el derivado que falta pero no sustituye uno existente', async () => {
    const a = await user('alicia');
    const editor = await user('editor');
    const F = await folder(a, a.rootId, a.rootNk);
    const f = await file(a, F.id, F.nk);
    await handle.db.insert(shares).values({
      id: randomUUID(),
      nodeId: F.id,
      ownerId: a.id,
      granteeId: editor.id,
      grantorId: a.id,
      role: 'editor',
      sealedKey: randomBytes(80),
      signature: randomBytes(64),
      keyEpoch: 0,
      granteeKeyVersion: 1,
    });
    const thumb = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp());
    expect((await putDerivative(a.client, f.versionId, 'thumb', thumb)).statusCode).toBe(200);
    const other = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp(3000));
    const replace = await putDerivative(editor.client, f.versionId, 'thumb', other);
    expect(replace.statusCode).toBe(409);
    expect(replace.json()).toEqual({ error: 'derivative_exists' });
    // Crear el que falta, sí; sustituirlo después, ya no (la versión la subió alicia).
    const preview = await encryptDerivative(f.cvk, f.blobId, 'preview', webp(5000));
    expect((await putDerivative(editor.client, f.versionId, 'preview', preview)).statusCode).toBe(
      200,
    );
    expect((await putDerivative(editor.client, f.versionId, 'preview', preview)).statusCode).toBe(
      409,
    );
    // El dueño sí puede regenerar.
    const again = await putDerivative(a.client, f.versionId, 'thumb', other);
    expect(again.statusCode, again.body).toBe(200);
    const got = await getDerivative(a.client, f.versionId, 'thumb');
    expect(new Uint8Array(got.rawPayload)).toEqual(other);
    expect(await tempFiles()).toEqual([]);
  });

  it('archivo de una solicitud sin aceptar: no admite derivados', async () => {
    const a = await user('alicia');
    const f = await file(a, a.rootId, a.rootNk);
    await handle.db.update(nodes).set({ wrapKind: 'sealed_request' }).where(eq(nodes.id, f.id));
    const cipher = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp());
    const res = await putDerivative(a.client, f.versionId, 'thumb', cipher);
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toBe('request_pending');
  });

  it('borrar la versión, purgar el nodo o la retención borran los derivados y sus objetos', async () => {
    const a = await user('alicia');
    const f = await file(a, a.rootId, a.rootNk);
    const cipher = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp());
    expect((await putDerivative(a.client, f.versionId, 'thumb', cipher)).statusCode).toBe(200);
    const [row] = await handle.db.select().from(derivatives);
    const path = join(root, objectRelPath(row!.id));
    expect(existsSync(path)).toBe(true);

    expect((await a.client.post(`/api/nodes/${f.id}/trash`)).statusCode).toBe(200);
    expect((await a.client.req('DELETE', `/api/nodes/${f.id}`)).statusCode).toBe(204);
    expect(await handle.db.select().from(derivatives)).toHaveLength(0);
    await storage.processDeletions();
    expect(existsSync(path)).toBe(false);
    expect(await handle.db.select().from(blobDeletions)).toHaveLength(0);
  });

  it('una versión antigua eliminada se lleva su miniatura (cascada + cola de borrado)', async () => {
    const a = await user('alicia');
    const f = await file(a, a.rootId, a.rootNk);
    const cipher = await encryptDerivative(f.cvk, f.blobId, 'thumb', webp());
    expect((await putDerivative(a.client, f.versionId, 'thumb', cipher)).statusCode).toBe(200);
    const [row] = await handle.db.select().from(derivatives);
    // Lo mismo que hacen la retención y «eliminar versión»: borrar la fila de la versión.
    await handle.db.delete(fileVersions).where(eq(fileVersions.id, f.versionId));
    expect(await handle.db.select().from(derivatives)).toHaveLength(0);
    const queued = await handle.db.select().from(blobDeletions);
    expect(queued.map((q) => q.objectId)).toContain(row!.id);
    // El borrado diferido nunca toca un derivado vivo.
    const live = await file(a, a.rootId, a.rootNk);
    const c2 = await encryptDerivative(live.cvk, live.blobId, 'thumb', webp());
    expect((await putDerivative(a.client, live.versionId, 'thumb', c2)).statusCode).toBe(200);
    const [liveRow] = await handle.db
      .select()
      .from(derivatives)
      .where(eq(derivatives.versionId, live.versionId));
    await handle.db
      .insert(blobDeletions)
      .values({ storageTargetId: liveRow!.storageTargetId, objectId: liveRow!.id });
    await storage.processDeletions();
    expect(existsSync(join(root, objectRelPath(liveRow!.id)))).toBe(true);
  });

  it('enlace público: miniatura de un archivo del enlace sin contar descarga; fuera, 404', async () => {
    const a = await user('alicia');
    const F = await folder(a, a.rootId, a.rootNk);
    const f = await file(a, F.id, F.nk);
    const outside = await file(a, a.rootId, a.rootNk);
    for (const x of [f, outside]) {
      const c = await encryptDerivative(x.cvk, x.blobId, 'thumb', webp());
      expect((await putDerivative(a.client, x.versionId, 'thumb', c)).statusCode).toBe(200);
    }
    const linkId = randomUUID();
    const linkSecret = generateKey();
    const keys = await deriveLinkKeys(linkSecret);
    const created = await a.client.post(`/api/nodes/${F.id}/links`, {
      id: linkId,
      keyEpoch: 0,
      wrappedNk: b(await wrapLinkNodeKey(keys.kLink, F.nk, { linkId, nodeId: F.id })),
      ownerCopy: b(
        await wrapLinkOwnerCopy(
          generateKey(),
          { linkSecret, kLink: keys.kLink },
          { linkId, nodeId: F.id, epoch: 0 },
        ),
      ),
      linkAuth: b(keys.linkAuth),
      password: null,
      expiresAt: null,
      maxDownloads: 1,
    });
    expect(created.statusCode, created.body).toBe(201);
    const v = new Client(app, '198.51.100.9');
    const session = await v.post(`/api/public/links/${linkId}/session`, {
      linkAuth: b(keys.linkAuth),
    });
    const token = session.json().token as string;
    const pub = (versionId: string, kind = 'thumb', t = token) =>
      v.req('GET', `/api/public/links/${linkId}/derivatives/${versionId}/${kind}`, undefined, {
        headers: { 'x-fd-link-token': t },
      });

    const tree = await v.req('GET', `/api/public/links/${linkId}/nodes`, undefined, {
      headers: { 'x-fd-link-token': token },
    });
    const node = tree.json().nodes.find((n: { id: string }) => n.id === f.id);
    expect(node.current.derivatives).toEqual(['thumb']);

    for (let i = 0; i < 3; i++) {
      const res = await pub(f.versionId);
      expect(res.statusCode).toBe(200);
      const plain = await decryptDerivative(
        f.cvk,
        f.blobId,
        'thumb',
        new Uint8Array(res.rawPayload),
      );
      expect(plain.mime).toBe('image/webp');
    }
    const [link] = await handle.db.select().from(links).where(eq(links.id, linkId));
    expect(link!.downloadCount).toBe(0);
    // Fuera del subárbol del enlace, sin token o con un tipo inexistente: nada.
    expect((await pub(outside.versionId)).statusCode).toBe(404);
    expect((await pub(f.versionId, 'preview')).statusCode).toBe(404);
    expect((await pub(f.versionId, 'thumb', 'x')).statusCode).toBe(401);
    // Los visitantes no suben derivados (no hay ruta pública de subida).
    const up = await v.req(
      'PUT',
      `/api/public/links/${linkId}/derivatives/${f.versionId}/thumb`,
      Buffer.from(randomBytes(200)),
      { headers: { 'content-type': 'application/octet-stream', 'x-fd-link-token': token } },
    );
    expect([404, 405]).toContain(up.statusCode);
    // B2: la vista previa (1024 px) cuenta como descarga de la versión; con el tope agotado, otra
    // sesión ya no recibe ni miniaturas.
    const preview = await encryptDerivative(f.cvk, f.blobId, 'preview', webp(5000));
    expect((await putDerivative(a.client, f.versionId, 'preview', preview)).statusCode).toBe(200);
    expect((await pub(f.versionId, 'preview')).statusCode).toBe(200);
    const [after] = await handle.db.select().from(links).where(eq(links.id, linkId));
    expect(after!.downloadCount).toBe(1);
    // La misma sesión sigue viendo lo ya contado.
    expect((await pub(f.versionId, 'thumb')).statusCode).toBe(200);
    const v2 = new Client(app, '198.51.100.10');
    const s2 = await v2.post(`/api/public/links/${linkId}/session`, {
      linkAuth: b(keys.linkAuth),
    });
    if (s2.statusCode === 200) {
      const t2 = s2.json().token as string;
      for (const kind of ['thumb', 'preview']) {
        const r = await v2.req(
          'GET',
          `/api/public/links/${linkId}/derivatives/${f.versionId}/${kind}`,
          undefined,
          { headers: { 'x-fd-link-token': t2 } },
        );
        expect(r.statusCode).toBe(410);
      }
    } else {
      expect(s2.statusCode).toBe(410);
    }
    // Revocar el enlace corta también las miniaturas.
    expect((await a.client.req('DELETE', `/api/links/${linkId}`)).statusCode).toBe(200);
    expect((await pub(f.versionId)).statusCode).toBe(404);
  });

  it('el servidor no recibe nada en claro: solo el blob cifrado', async () => {
    const a = await user('alicia');
    const f = await file(a, a.rootId, a.rootNk);
    const image = webp(4000);
    const cipher = await encryptDerivative(f.cvk, f.blobId, 'thumb', image);
    expect((await putDerivative(a.client, f.versionId, 'thumb', cipher)).statusCode).toBe(200);
    const [row] = await handle.db.select().from(derivatives);
    const { readFile } = await import('node:fs/promises');
    const onDisk = await readFile(join(root, objectRelPath(row!.id)));
    expect(Buffer.from(onDisk).includes(Buffer.from(image.subarray(12, 60)))).toBe(false);
    const dump = await handle.db.execute(sql`select * from derivatives`);
    expect(JSON.stringify(dump)).not.toContain('WEBP');
  });
});
