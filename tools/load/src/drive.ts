/**
 * Operaciones de un usuario con el protocolo real: carpetas y archivos con metadatos cifrados,
 * subidas reanudables por trozos cifrados (AES-GCM, formato v1), descargas con Range verificadas
 * descifrando, sincronización, papelera, compartir (NK sellada y grant firmado) y enlaces públicos
 * (clave en el fragmento, visitante anónimo).
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  createHeader,
  decryptChunk,
  deriveContentKeys,
  deriveLinkKeys,
  encryptChunk,
  encryptNodeMeta,
  encryptVersionMeta,
  generateKey,
  sealNodeKeyForUser,
  signGrant,
  wrapContentKey,
  wrapLinkNodeKey,
  wrapLinkOwnerCopy,
  wrapNodeKey,
  type ContentKeys,
} from '@fers-drive/crypto';
import {
  UPLOAD_CHUNK_BYTES,
  chunkCountForPlain,
  chunkSpan,
  cipherSizeForPlain,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import type { Session } from './account.js';
import { type Client, sleep } from './http.js';
import { HttpFailure } from './stats.js';

const b = toBase64Url;
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

/** Contenido en claro reutilizado (el cifrado lo hace único: CVK, blobId y nonce nuevos). */
const PLAIN = randomBytes(UPLOAD_CHUNK_BYTES);

export interface NodeRef {
  id: string;
  nk: Uint8Array;
  parentId: string;
}

export interface FileRef extends NodeRef {
  versionId: string;
  size: number;
  cipherSize: number;
  keys: ContentKeys;
}

export async function createFolder(c: Client, parent: { id: string; nk: Uint8Array }) {
  const id = randomUUID();
  const nk = generateKey();
  await c.post(
    '/api/nodes',
    {
      id,
      parentId: parent.id,
      encMeta: b(await encryptNodeMeta(nk, id, { name: `carpeta-${id.slice(0, 6)}` })),
      wrappedKey: b(
        await wrapNodeKey(parent.nk, nk, { childId: id, parentId: parent.id, epoch: 0 }),
      ),
    },
    { op: 'POST /api/nodes (carpeta)' },
  );
  return { id, nk, parentId: parent.id } satisfies NodeRef;
}

async function encryptedGroup(keys: ContentKeys, size: number, from: number, count: number) {
  const n = chunkCountForPlain(size);
  const parts: Uint8Array[] = [];
  for (let i = from; i < Math.min(n, from + count); i++) {
    const final = i === n - 1;
    const len = final ? size - i * UPLOAD_CHUNK_BYTES : UPLOAD_CHUNK_BYTES;
    parts.push(await encryptChunk(keys, i, final, PLAIN.subarray(0, len)));
  }
  return Buffer.concat(parts);
}

export interface UploadOptions {
  /** Trozos de 1 MiB por petición (la web usa 32; máximo 47). */
  chunksPerRequest?: number;
  /** Simula un corte a mitad de una petición y reanuda leyendo el estado de la subida. */
  interrupt?: boolean;
  /** Reintentar los 429/503 con su `Retry-After` (como la bandeja de la web). */
  retryBusy?: boolean;
  /** Para de reintentar en esta fecha (ms). */
  deadline?: number;
}

/** Sube un archivo nuevo de `size` bytes en claro (alta + trozos + completar). */
export async function uploadFile(
  c: Client,
  parent: { id: string; nk: Uint8Array },
  size: number,
  opts: UploadOptions = {},
): Promise<FileRef> {
  const per = opts.chunksPerRequest ?? 32;
  const id = randomUUID();
  const nk = generateKey();
  const cvk = generateKey();
  const blobId = randomUUID();
  const versionId = randomUUID();
  const keys = await deriveContentKeys(cvk, blobId);
  const cipherSize = cipherSizeForPlain(size);
  const created = await c.post(
    '/api/files',
    {
      id,
      parentId: parent.id,
      encMeta: b(await encryptNodeMeta(nk, id, { name: `archivo-${id.slice(0, 6)}.bin` })),
      wrappedKey: b(
        await wrapNodeKey(parent.nk, nk, { childId: id, parentId: parent.id, epoch: 0 }),
      ),
      version: {
        id: versionId,
        blobId,
        wrappedCvk: b(await wrapContentKey(nk, cvk, { versionId, nodeId: id, epoch: 0 })),
        encVmeta: b(await encryptVersionMeta(cvk, blobId, { size })),
        cipherSize,
        header: b(await createHeader(keys)),
      },
    },
    { op: 'POST /api/files' },
  );
  const upload = created.json!.upload as { id: string; totalChunks: number };
  await sendChunks(c, upload.id, keys, size, upload.totalChunks, per, opts);
  await c.post(`/api/uploads/${upload.id}/complete`);
  return { id, nk, parentId: parent.id, versionId, size, cipherSize, keys };
}

async function putGroup(
  c: Client,
  uploadId: string,
  body: Uint8Array,
  from: number,
  count: number,
  opts: UploadOptions,
  signal?: AbortSignal,
) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await c.req('PUT', `/api/uploads/${uploadId}/chunks?from=${from}&count=${count}`, {
        raw: body,
        headers: { 'x-fd-sha256': sha256(body) },
        signal,
        op: signal ? 'PUT /api/uploads/:id/chunks (corte simulado)' : undefined,
      });
    } catch (error) {
      if (signal) throw error;
      // `409 upload_busy`: el servidor aún cierra una petición anterior de ese rango (la web
      // reintenta igual). Transitorio: se reintenta siempre, unas pocas veces.
      if (error instanceof HttpFailure && error.code === 'upload_busy' && attempt < 20) {
        await sleep(500 * (1 + Math.random()));
        continue;
      }
      const busy = error instanceof HttpFailure && (error.status === 429 || error.status === 503);
      if (!busy || !opts.retryBusy || (opts.deadline && Date.now() > opts.deadline)) throw error;
      await sleep(Math.min(10, error.retryAfter ?? 1) * 1000 * (1 + Math.random() / 2));
    }
  }
}

async function sendChunks(
  c: Client,
  uploadId: string,
  keys: ContentKeys,
  size: number,
  total: number,
  per: number,
  opts: UploadOptions,
) {
  let from = 0;
  if (opts.interrupt && total > per) {
    // Primera petición entera, la segunda se corta a mitad (el navegador se cierra).
    await putGroup(c, uploadId, await encryptedGroup(keys, size, 0, per), 0, per, opts);
    const ctl = new AbortController();
    const body = await encryptedGroup(keys, size, per, per);
    setTimeout(() => ctl.abort(), 30);
    await putGroup(c, uploadId, body, per, Math.min(per, total - per), opts, ctl.signal).catch(
      () => undefined,
    );
    // Reanudar: el estado dice qué rangos de trozos ya tiene el servidor.
    const state = await c.get(`/api/uploads/${uploadId}`, {
      op: 'GET /api/uploads/:id (reanudar)',
    });
    const received = (state.json!.received as [number, number][]) ?? [];
    const have = (i: number) => received.some(([a, z]) => i >= a && i < z);
    for (let i = 0; i < total;) {
      if (have(i)) {
        i++;
        continue;
      }
      let count = 0;
      while (i + count < total && count < per && !have(i + count)) count++;
      await putGroup(c, uploadId, await encryptedGroup(keys, size, i, count), i, count, opts);
      i += count;
    }
    return;
  }
  for (; from < total; from += per) {
    const count = Math.min(per, total - from);
    await putGroup(c, uploadId, await encryptedGroup(keys, size, from, count), from, count, opts);
  }
}

/** Cancela las subidas sin terminar del usuario (lo que haría «Cancelar» en la bandeja). */
export async function cancelPendingUploads(c: Client): Promise<number> {
  const res = await c.get('/api/uploads');
  const list = (res.json as unknown as { id: string }[] | null) ?? [];
  for (const u of list) {
    await c.req('DELETE', `/api/uploads/${u.id}`, { expect: [200, 204, 404] });
  }
  return list.length;
}

/** Descarga un trozo con Range y lo descifra (prueba de integridad del extremo a extremo). */
export async function downloadChunk(
  c: Client,
  f: FileRef,
  index: number,
  path = `/api/blobs/${f.versionId}`,
  headers: Record<string, string> = {},
) {
  const n = chunkCountForPlain(f.size);
  const i = Math.min(index, n - 1);
  const span = chunkSpan(f.cipherSize, i, 1);
  const res = await c.get(path, {
    headers: { range: `bytes=${span.start}-${span.end - 1}`, ...headers },
    keepBody: true,
    expect: [206],
    op: `GET ${path.includes('/public/') ? '/api/public/links/:id/blobs/:id' : '/api/blobs/:id'} (Range)`,
  });
  await decryptChunk(f.keys, i, i === n - 1, res.body!);
  return res.body!.byteLength;
}

/** Descarga entera (solo cuenta bytes; la web la descifra en streaming). */
export async function downloadFull(c: Client, f: FileRef, op = 'GET /api/blobs/:id (entero)') {
  const res = await c.get(`/api/blobs/${f.versionId}`, { op });
  if (res.bytes !== f.cipherSize) throw new HttpFailure(op, res.status, 'short_body');
  return res.bytes;
}

/** Sincronización completa del árbol (la búsqueda indexa sobre ella) o incremental. */
export async function syncAll(c: Client, since = 0, op = 'GET /api/sync') {
  let cursor = since;
  let nodes = 0;
  for (let page = 0; page < 1000; page++) {
    const res = await c.get(`/api/sync?since=${cursor}&limit=500`, { op });
    const body = res.json as { nodes: unknown[]; nextSince: number; hasMore: boolean };
    nodes += body.nodes.length;
    cursor = body.nextSince;
    if (!body.hasMore) break;
  }
  return { cursor, nodes };
}

export async function trashAndRestore(c: Client, node: NodeRef) {
  await c.post(`/api/nodes/${node.id}/trash`);
  await c.post(`/api/nodes/${node.id}/restore`);
}

/** Comparte `node` con `username` como lector: busca su clave pública, sella la NK y firma. */
export async function share(c: Client, me: Session, node: NodeRef, username: string) {
  const who = (await c.get(`/api/users/lookup?username=${encodeURIComponent(username)}`)).json as {
    id: string;
    pkEnc: string;
    keyVersion: number;
  };
  const id = randomUUID();
  const pkEnc = fromBase64Url(who.pkEnc);
  const sealed = await sealNodeKeyForUser(pkEnc, { nodeId: node.id, epoch: 0, nk: node.nk });
  const signature = await signGrant(me.signSeed, {
    grantId: id,
    nodeId: node.id,
    granteeId: who.id,
    role: 'reader',
    epoch: 0,
    granteeKeyVersion: who.keyVersion,
    granteePkEnc: pkEnc,
    sealed,
  });
  await c.post(`/api/nodes/${node.id}/shares`, {
    id,
    granteeId: who.id,
    role: 'reader',
    keyEpoch: 0,
    granteeKeyVersion: who.keyVersion,
    sealedKey: b(sealed),
    signature: b(signature),
  });
  return id;
}

/** Lo que ve quien recibe: lista de compartidos y los nodos del primero. */
export async function browseReceived(c: Client) {
  const res = await c.get('/api/shares/received');
  const list = (res.json as unknown as { id: string }[] | { shares: { id: string }[] }) ?? [];
  const shares = Array.isArray(list) ? list : (list.shares ?? []);
  if (shares[0]) await c.get(`/api/shares/received/${shares[0].id}/nodes`);
  return shares.length;
}

export interface LinkRef {
  id: string;
  linkAuth: Uint8Array;
}

/** Enlace público sin contraseña a `node` (la clave iría en el `#` de la URL). */
export async function createLink(c: Client, me: Session, node: NodeRef): Promise<LinkRef> {
  const id = randomUUID();
  const linkSecret = generateKey();
  const keys = await deriveLinkKeys(linkSecret);
  await c.post(`/api/nodes/${node.id}/links`, {
    id,
    keyEpoch: 0,
    wrappedNk: b(await wrapLinkNodeKey(keys.kLink, node.nk, { linkId: id, nodeId: node.id })),
    ownerCopy: b(
      await wrapLinkOwnerCopy(
        me.mk,
        { linkSecret, kLink: keys.kLink },
        { linkId: id, nodeId: node.id, epoch: 0 },
      ),
    ),
    linkAuth: b(keys.linkAuth),
    password: null,
    expiresAt: null,
    maxDownloads: null,
  });
  return { id, linkAuth: keys.linkAuth };
}

/** Visitante anónimo: abre el enlace, lista el árbol y devuelve el token. */
export async function openLink(v: Client, link: LinkRef) {
  await v.get(`/api/public/links/${link.id}`);
  const res = await v.post(`/api/public/links/${link.id}/session`, { linkAuth: b(link.linkAuth) });
  const token = res.json!.token as string;
  const page = await v.get(`/api/public/links/${link.id}/nodes?limit=200`, {
    headers: { 'x-fd-link-token': token },
  });
  return { token, nodes: (page.json!.nodes as unknown[]).length };
}

/** Descarga de un archivo dentro de un enlace (un trozo con Range, descifrado). */
export function linkDownloadChunk(v: Client, link: LinkRef, token: string, f: FileRef, i: number) {
  return downloadChunk(v, f, i, `/api/public/links/${link.id}/blobs/${f.versionId}`, {
    'x-fd-link-token': token,
  });
}

/** Descarga entera de un archivo dentro de un enlace. */
export async function linkDownloadFull(v: Client, link: LinkRef, token: string, f: FileRef) {
  const op = 'GET /api/public/links/:id/blobs/:id (entero)';
  const res = await v.get(`/api/public/links/${link.id}/blobs/${f.versionId}`, {
    headers: { 'x-fd-link-token': token },
    op,
  });
  if (res.bytes !== f.cipherSize) throw new HttpFailure(op, res.status, 'short_body');
  return res.bytes;
}
