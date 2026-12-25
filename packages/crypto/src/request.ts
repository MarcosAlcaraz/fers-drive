import { type Bytes, concatBytes, fromUtf8, memzero, utf8 } from './bytes.js';
import { openEnvelope, sealEnvelope } from './envelope.js';
import { CryptoError } from './errors.js';
import { LABELS, deriveSubkey } from './hkdf.js';
import {
  type BoxKeyPair,
  boxPublicKeyFromSecret,
  generateBoxKeyPair,
  openSealedNodeKeyForRequest,
} from './identity.js';
import { type Id } from './ids.js';
import { rekeyWithOldKey } from './import.js';
import { AAD } from './keys.js';
import { decodeFragment, encodeFragment } from './link.js';
import { pad, unpad } from './metadata.js';

/**
 * Solicitudes de archivos (§2.9, change 11, D-026).
 *
 * - El dueño genera `(pk_req, sk_req)` (X25519). `sk_req` se guarda envuelta con
 *   K_owner = HKDF(MK, "fd/v1/owner-wrap") y AAD `fd/v1/req-owner ‖ 0 ‖ requestId ‖ folderId ‖ epoch`
 *   (solo el dueño la abre; un revocado que conozca la NK de la carpeta no puede leer lo que se suba
 *   después).
 * - El fragmento del enlace es `base64url(pk_req ‖ reqSecret)`, con
 *   reqSecret = HKDF(sk_req, "fd/v1/req/fragment") (HKDF es de un solo sentido: no revela sk_req).
 *   El remitente usa la `pk_req` del fragmento, nunca una que sirva el servidor.
 * - El título va cifrado con K_title = HKDF(reqSecret, "fd/v1/req/title") y AAD
 *   `fd/v1/req-title ‖ 0 ‖ requestId`: el servidor no lo lee; el remitente sí.
 * - Cada archivo subido lleva su NK sellada hacia `pk_req` (`sealNodeKeyForRequest`).
 */
export const REQUEST_FRAGMENT_BYTES = 64;
export const REQUEST_TITLE_MAX = 200;

export function generateRequestKeyPair(): Promise<BoxKeyPair> {
  return generateBoxKeyPair();
}

export function requestFragmentSecret(skReq: Uint8Array): Promise<Bytes> {
  if (skReq.byteLength !== 32) throw new TypeError('sk_req de 32 bytes requerida');
  return deriveSubkey(skReq, LABELS.reqFragment);
}

/**
 * Prueba de posesión del fragmento para abrir una sesión de remitente: reqAuth =
 * HKDF(reqSecret, "fd/v1/req/auth"). El servidor guarda SHA-256(reqAuth) y compara en tiempo
 * constante: sin el fragmento no se puede subir aunque se conozca el id de la solicitud.
 */
export function requestAuth(reqSecret: Uint8Array): Promise<Bytes> {
  if (reqSecret.byteLength !== 32) throw new TypeError('secreto de 32 bytes requerido');
  return deriveSubkey(reqSecret, LABELS.reqAuth);
}

export function encodeRequestFragment(pkReq: Uint8Array, reqSecret: Uint8Array): string {
  if (pkReq.byteLength !== 32 || reqSecret.byteLength !== 32) {
    throw new TypeError('pk_req y secreto de 32 bytes requeridos');
  }
  return encodeFragment(concatBytes(pkReq, reqSecret));
}

export function decodeRequestFragment(text: string): { pkReq: Bytes; reqSecret: Bytes } {
  const raw = decodeFragment(text, REQUEST_FRAGMENT_BYTES);
  return { pkReq: raw.slice(0, 32), reqSecret: raw.slice(32) };
}

export async function encryptRequestTitle(
  reqSecret: Uint8Array,
  requestId: Id,
  title: string,
): Promise<Bytes> {
  if (title.length > REQUEST_TITLE_MAX) throw new TypeError('título demasiado largo');
  const k = await deriveSubkey(reqSecret, LABELS.reqTitle);
  const raw = utf8(JSON.stringify({ title }));
  const padded = pad(raw);
  try {
    return await sealEnvelope(k, padded, AAD.reqTitle(requestId));
  } finally {
    memzero(k, raw, padded);
  }
}

export async function decryptRequestTitle(
  reqSecret: Uint8Array,
  requestId: Id,
  encTitle: Uint8Array,
): Promise<string> {
  const k = await deriveSubkey(reqSecret, LABELS.reqTitle);
  try {
    const padded = await openEnvelope(k, encTitle, AAD.reqTitle(requestId));
    try {
      const value = JSON.parse(fromUtf8(unpad(padded))) as { title?: unknown };
      if (typeof value.title !== 'string' || value.title.length > REQUEST_TITLE_MAX) {
        throw new CryptoError('invalid_metadata', 'título ilegible');
      }
      return value.title;
    } catch (error) {
      if (error instanceof CryptoError) throw error;
      throw new CryptoError('invalid_metadata', 'título ilegible');
    } finally {
      memzero(padded);
    }
  } finally {
    memzero(k);
  }
}

export async function wrapRequestOwnerKey(
  mk: Uint8Array,
  skReq: Uint8Array,
  ctx: { requestId: Id; folderId: Id; epoch: number },
): Promise<Bytes> {
  if (skReq.byteLength !== 32) throw new TypeError('sk_req de 32 bytes requerida');
  const k = await deriveSubkey(mk, LABELS.ownerWrap);
  try {
    return await sealEnvelope(k, skReq, AAD.reqOwner(ctx.requestId, ctx.folderId, ctx.epoch));
  } finally {
    memzero(k);
  }
}

/**
 * Abre la copia del dueño de sk_req y comprueba que corresponde a `pkReq` (la que el servidor
 * publica para la solicitud): un servidor no puede emparejar una sk_req con otra pk_req.
 */
export async function unwrapRequestOwnerKey(
  mk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { requestId: Id; folderId: Id; epoch: number; pkReq: Uint8Array },
): Promise<Bytes> {
  const k = await deriveSubkey(mk, LABELS.ownerWrap);
  let sk: Bytes | null = null;
  try {
    sk = await openEnvelope(k, wrapped, AAD.reqOwner(ctx.requestId, ctx.folderId, ctx.epoch));
    if (sk.byteLength !== 32) throw new CryptoError('invalid_envelope', 'sk_req inesperada');
    const pk = await boxPublicKeyFromSecret(sk);
    if (pk.byteLength !== ctx.pkReq.byteLength || !pk.every((x, i) => x === ctx.pkReq[i])) {
      throw new CryptoError('context_mismatch', 'sk_req no corresponde a pk_req');
    }
    const out = sk;
    sk = null;
    return out;
  } finally {
    memzero(k, sk);
  }
}

export interface RekeySealedInput {
  /** sk_req ‖ pk_req de la solicitud (abierta por el dueño a la epoch vigente). */
  req: { secretKey: Uint8Array; publicKey: Uint8Array };
  requestId: Id;
  /** El archivo: hoja sellada hacia pk_req, colgando de la carpeta de la solicitud. */
  node: { id: Id; parentId: Id; keyEpoch: number; wrappedKey: Uint8Array; encMeta: Uint8Array };
  /** NK vigente de la carpeta de la solicitud. */
  parentNk: Uint8Array;
  versions: { id: Id; wrappedCvk: Uint8Array }[];
}

export interface RekeySealedOutput {
  /** Epoch nueva (`keyEpoch + 1`): la de `wrappedKey` y la de las CVK re-envueltas. */
  keyEpoch: number;
  wrappedKey: Bytes;
  encMeta: Bytes;
  versions: { id: Id; wrappedCvk: Bytes }[];
  /** NK nueva (el llamador la guarda y la borra). */
  nk: Bytes;
  /** Metadatos descifrados (nombre y remitente declarados por quien subió el archivo). */
  meta: Record<string, unknown>;
}

/**
 * Aceptar un archivo recibido por una solicitud (§2.9, D-026). La NK sellada la eligió el
 * remitente (o el servidor, que puede sellar cualquier cosa hacia pk_req): conservarla dejaría a
 * ese tercero leer lo que el dueño escriba después en el nodo. Por eso se acepta como una
 * rotación: NK nueva, `enc_meta` re-cifrado y TODAS las CVK re-envueltas con la epoch siguiente.
 * Una CVK que no abra con la NK sellada hace fallar la aceptación (el archivo queda en cuarentena).
 */
export async function rekeySealedFile(input: RekeySealedInput): Promise<RekeySealedOutput> {
  const { node } = input;
  if (node.keyEpoch >= 2_147_483_646) throw new CryptoError('invalid_argument', 'epoch agotado');
  const oldNk = await openSealedNodeKeyForRequest(input.req, node.wrappedKey, {
    nodeId: node.id,
    requestId: input.requestId,
  });
  try {
    return await rekeyWithOldKey(oldNk, node, input.parentNk, input.versions);
  } finally {
    memzero(oldNk);
  }
}
