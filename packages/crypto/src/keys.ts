import { type Bytes, memzero, u32be, u64be, u8, utf8 } from './bytes.js';
import { openEnvelope, sealEnvelope, contextAad } from './envelope.js';
import { CryptoError } from './errors.js';
import { LABELS, deriveSubkey } from './hkdf.js';
import { type Id, idToBytes } from './ids.js';
import { randomBytes } from './rng.js';

/**
 * Envolturas tipadas de la jerarquía de claves (§1). Cada función fija la clave envolvente y el
 * AAD exacto; el AAD nunca se almacena, se reconstruye de los ids.
 *
 * | Objeto      | Clave envolvente              | AAD                                              |
 * |-------------|-------------------------------|--------------------------------------------------|
 * | MK          | KEK_pw / KEK_rec              | `fd/v1/mk ‖ 0 ‖ userId ‖ u8(kind)` (pw=1, rec=2)  |
 * | sk_enc/sign | K_mkwrap = HKDF(MK, mk-wrap)  | `fd/v1/sk ‖ 0 ‖ userId ‖ u32(keyVersion) ‖ u8(t)` |
 * | NK raíz     | K_mkwrap                      | `fd/v1/nk-root ‖ 0 ‖ userId ‖ nodeId`             |
 * | NK hijo     | K_wrap = HKDF(NK_padre, wrap) | `fd/v1/nk ‖ 0 ‖ childId ‖ parentId ‖ u32(epoch)`  |
 * | CVK         | K_wrap(NK_nodo)               | `fd/v1/cvk ‖ 0 ‖ versionId ‖ nodeId ‖ u32(epoch)` |
 * | sk_req      | K_wrap(NK_carpeta)            | `fd/v1/req ‖ 0 ‖ requestId ‖ folderId`            |
 * | linkSecret  | K_wrap(NK_nodo)               | `fd/v1/link ‖ 0 ‖ linkId ‖ nodeId`                |
 * | enlace (11) | K_owner = HKDF(MK, owner-wrap)| `fd/v1/link-owner ‖ 0 ‖ linkId ‖ nodeId ‖ u32(e)` |
 * | sk_req (11) | K_owner                       | `fd/v1/req-owner ‖ 0 ‖ reqId ‖ folderId ‖ u32(e)` |
 *
 * Desde el change 11 (D-026) las copias del dueño de `linkSecret` y `sk_req` van con K_owner, que
 * solo deriva quien tiene la MK: un editor o un destinatario revocado (que conocen NK) no pueden
 * abrirlas. Las envolturas con K_wrap(NK) se conservan para los vectores v1, sin uso en la app.
 * | enc_prefs   | K_prefs = HKDF(MK, prefs)     | `fd/v1/prefs ‖ 0 ‖ userId ‖ u64 counter` (JSON)   |
 * | local (12)  | K_local = HKDF(MK, local)     | `fd/v1/local ‖ 0 ‖ userId ‖ utf8(purpose)` (JSON)  |
 */
export const KEY_BYTES = 32;

export type MasterKeyKind = 'pw' | 'rec';
export type SecretKeyType = 'enc' | 'sign';

const MK_KIND: Record<MasterKeyKind, number> = { pw: 1, rec: 2 };
const SK_TYPE: Record<SecretKeyType, number> = { enc: 1, sign: 2 };

export const AAD = {
  mk: (userId: Id, kind: MasterKeyKind) =>
    contextAad('fd/v1/mk', idToBytes(userId), u8(MK_KIND[kind])),
  sk: (userId: Id, keyVersion: number, type: SecretKeyType) =>
    contextAad('fd/v1/sk', idToBytes(userId), u32be(keyVersion), u8(SK_TYPE[type])),
  nkRoot: (userId: Id, nodeId: Id) =>
    contextAad('fd/v1/nk-root', idToBytes(userId), idToBytes(nodeId)),
  nk: (childId: Id, parentId: Id, epoch: number) =>
    contextAad('fd/v1/nk', idToBytes(childId), idToBytes(parentId), u32be(epoch)),
  cvk: (versionId: Id, nodeId: Id, epoch: number) =>
    contextAad('fd/v1/cvk', idToBytes(versionId), idToBytes(nodeId), u32be(epoch)),
  req: (requestId: Id, folderId: Id) =>
    contextAad('fd/v1/req', idToBytes(requestId), idToBytes(folderId)),
  link: (linkId: Id, nodeId: Id) => contextAad('fd/v1/link', idToBytes(linkId), idToBytes(nodeId)),
  linkNk: (linkId: Id, nodeId: Id) =>
    contextAad('fd/v1/link-nk', idToBytes(linkId), idToBytes(nodeId)),
  /** Copia del dueño de un enlace (linkSecret ‖ K_link) con K_owner = HKDF(MK, owner-wrap). */
  linkOwner: (linkId: Id, nodeId: Id, epoch: number) =>
    contextAad('fd/v1/link-owner', idToBytes(linkId), idToBytes(nodeId), u32be(epoch)),
  /** Copia del dueño de sk_req con K_owner. */
  reqOwner: (requestId: Id, folderId: Id, epoch: number) =>
    contextAad('fd/v1/req-owner', idToBytes(requestId), idToBytes(folderId), u32be(epoch)),
  /** Título de una solicitud (lo lee el remitente con la clave del fragmento). */
  reqTitle: (requestId: Id) => contextAad('fd/v1/req-title', idToBytes(requestId)),
  meta: (nodeId: Id) => contextAad('fd/v1/meta', idToBytes(nodeId)),
  vmeta: (blobId: Id) => contextAad('fd/v1/vmeta', idToBytes(blobId)),
  prefs: (userId: Id, counter: number) =>
    contextAad('fd/v1/prefs', idToBytes(userId), u64be(counter)),
  /** Datos locales del dispositivo (índice de búsqueda, actividad reciente; change 12). */
  local: (userId: Id, purpose: LocalPurpose) =>
    contextAad('fd/v1/local', idToBytes(userId), utf8(purpose)),
} as const;

/** Usos de K_local: cada uno con su AAD, para que un registro no pase por otro. */
export const LOCAL_PURPOSES = ['search-index', 'recent'] as const;
export type LocalPurpose = (typeof LOCAL_PURPOSES)[number];

/** Clave aleatoria de 32 bytes (MK, NK, CVK, linkSecret). */
export function generateKey(): Bytes {
  return randomBytes(KEY_BYTES);
}

async function unwrapKey(
  key: Uint8Array,
  envelope: Uint8Array,
  aad: Uint8Array,
  length = KEY_BYTES,
) {
  const out = await openEnvelope(key, envelope, aad);
  if (out.byteLength !== length) {
    memzero(out);
    throw new CryptoError('invalid_envelope', 'longitud de clave envuelta inesperada');
  }
  return out;
}

async function withSubkey<T>(
  ikm: Uint8Array,
  label: (typeof LABELS)[keyof typeof LABELS],
  fn: (k: Bytes) => Promise<T>,
) {
  const k = await deriveSubkey(ikm, label);
  try {
    return await fn(k);
  } finally {
    memzero(k);
  }
}

// --- MK ---------------------------------------------------------------------------------------

export function wrapMasterKey(
  kek: Uint8Array,
  mk: Uint8Array,
  ctx: { userId: Id; kind: MasterKeyKind },
) {
  return sealEnvelope(kek, mk, AAD.mk(ctx.userId, ctx.kind));
}

export function unwrapMasterKey(
  kek: Uint8Array,
  wrapped: Uint8Array,
  ctx: { userId: Id; kind: MasterKeyKind },
) {
  return unwrapKey(kek, wrapped, AAD.mk(ctx.userId, ctx.kind));
}

/** Subclaves de la MK: K_prefs (llavero, ajustes) y K_local (índice local en IndexedDB). */
export async function deriveMasterSubkeys(mk: Uint8Array): Promise<{ prefs: Bytes; local: Bytes }> {
  const [prefs, local] = await Promise.all([
    deriveSubkey(mk, LABELS.prefs),
    deriveSubkey(mk, LABELS.local),
  ]);
  return { prefs, local };
}

// --- sk_enc / sk_sign (sk_sign se guarda como semilla Ed25519 de 32 bytes) ---------------------

export function wrapSecretKey(
  mk: Uint8Array,
  sk: Uint8Array,
  ctx: { userId: Id; keyVersion: number; type: SecretKeyType },
) {
  return withSubkey(mk, LABELS.mkWrap, (k) =>
    sealEnvelope(k, sk, AAD.sk(ctx.userId, ctx.keyVersion, ctx.type)),
  );
}

export function unwrapSecretKey(
  mk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { userId: Id; keyVersion: number; type: SecretKeyType },
) {
  return withSubkey(mk, LABELS.mkWrap, (k) =>
    unwrapKey(k, wrapped, AAD.sk(ctx.userId, ctx.keyVersion, ctx.type)),
  );
}

// --- NK ---------------------------------------------------------------------------------------

export function wrapRootNodeKey(mk: Uint8Array, nk: Uint8Array, ctx: { userId: Id; nodeId: Id }) {
  return withSubkey(mk, LABELS.mkWrap, (k) =>
    sealEnvelope(k, nk, AAD.nkRoot(ctx.userId, ctx.nodeId)),
  );
}

export function unwrapRootNodeKey(
  mk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { userId: Id; nodeId: Id },
) {
  return withSubkey(mk, LABELS.mkWrap, (k) =>
    unwrapKey(k, wrapped, AAD.nkRoot(ctx.userId, ctx.nodeId)),
  );
}

export function wrapNodeKey(
  parentNk: Uint8Array,
  childNk: Uint8Array,
  ctx: { childId: Id; parentId: Id; epoch: number },
) {
  return withSubkey(parentNk, LABELS.wrap, (k) =>
    sealEnvelope(k, childNk, AAD.nk(ctx.childId, ctx.parentId, ctx.epoch)),
  );
}

export function unwrapNodeKey(
  parentNk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { childId: Id; parentId: Id; epoch: number },
) {
  return withSubkey(parentNk, LABELS.wrap, (k) =>
    unwrapKey(k, wrapped, AAD.nk(ctx.childId, ctx.parentId, ctx.epoch)),
  );
}

// --- CVK --------------------------------------------------------------------------------------

export function wrapContentKey(
  nk: Uint8Array,
  cvk: Uint8Array,
  ctx: { versionId: Id; nodeId: Id; epoch: number },
) {
  return withSubkey(nk, LABELS.wrap, (k) =>
    sealEnvelope(k, cvk, AAD.cvk(ctx.versionId, ctx.nodeId, ctx.epoch)),
  );
}

export function unwrapContentKey(
  nk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { versionId: Id; nodeId: Id; epoch: number },
) {
  return withSubkey(nk, LABELS.wrap, (k) =>
    unwrapKey(k, wrapped, AAD.cvk(ctx.versionId, ctx.nodeId, ctx.epoch)),
  );
}

/** CVK de un derivado (miniatura o vista previa) de la versión: mismo formato de archivo. */
export function deriveDerivativeKey(cvk: Uint8Array, kind: 'thumb' | 'preview'): Promise<Bytes> {
  return deriveSubkey(cvk, kind === 'thumb' ? LABELS.derivThumb : LABELS.derivPreview);
}

// --- sk_req y linkSecret ----------------------------------------------------------------------

export function wrapRequestSecretKey(
  folderNk: Uint8Array,
  skReq: Uint8Array,
  ctx: { requestId: Id; folderId: Id },
) {
  return withSubkey(folderNk, LABELS.wrap, (k) =>
    sealEnvelope(k, skReq, AAD.req(ctx.requestId, ctx.folderId)),
  );
}

export function unwrapRequestSecretKey(
  folderNk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { requestId: Id; folderId: Id },
) {
  return withSubkey(folderNk, LABELS.wrap, (k) =>
    unwrapKey(k, wrapped, AAD.req(ctx.requestId, ctx.folderId)),
  );
}

export function wrapLinkSecret(
  nk: Uint8Array,
  linkSecret: Uint8Array,
  ctx: { linkId: Id; nodeId: Id },
) {
  return withSubkey(nk, LABELS.wrap, (k) =>
    sealEnvelope(k, linkSecret, AAD.link(ctx.linkId, ctx.nodeId)),
  );
}

export function unwrapLinkSecret(
  nk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { linkId: Id; nodeId: Id },
) {
  return withSubkey(nk, LABELS.wrap, (k) =>
    unwrapKey(k, wrapped, AAD.link(ctx.linkId, ctx.nodeId)),
  );
}
