import { base64urlnopad } from '@scure/base';
import { type Bytes, concatBytes, memzero } from './bytes.js';
import { openEnvelope, sealEnvelope } from './envelope.js';
import { CryptoError } from './errors.js';
import { LABELS, deriveSubkey } from './hkdf.js';
import { type Id } from './ids.js';
import { type KdfParams, argon2id } from './kdf.js';
import { AAD } from './keys.js';

/**
 * Enlaces públicos (§2.8). Sin contraseña: K_link = HKDF(linkSecret, "fd/v1/link/wrap") y
 * linkAuth = HKDF(linkSecret, "fd/v1/link/auth"). Con contraseña: pwk = Argon2id(pw, link_salt),
 * K_link = HKDF(linkSecret ‖ pwk, …/wrap) y linkAuth = HKDF(linkSecret ‖ pwk, …/auth). El servidor
 * guarda sha256(linkAuth): exige la prueba también sin contraseña (change 11), así que conocer solo
 * el `linkId` no da acceso ni a los sobres.
 */
export interface LinkKeys {
  kLink: Bytes;
  linkAuth: Bytes;
}

export async function deriveLinkKeys(
  linkSecret: Uint8Array,
  password?: { password: string; params: KdfParams },
): Promise<LinkKeys> {
  if (linkSecret.byteLength !== 32) throw new TypeError('linkSecret de 32 bytes requerido');
  if (!password) {
    const [kLink, linkAuth] = await Promise.all([
      deriveSubkey(linkSecret, LABELS.linkWrap),
      deriveSubkey(linkSecret, LABELS.linkAuth),
    ]);
    return { kLink, linkAuth };
  }
  const pwk = await argon2id(password.password, password.params);
  const ikm = concatBytes(linkSecret, pwk);
  try {
    const [kLink, linkAuth] = await Promise.all([
      deriveSubkey(ikm, LABELS.linkWrap),
      deriveSubkey(ikm, LABELS.linkAuth),
    ]);
    return { kLink, linkAuth };
  } finally {
    memzero(pwk, ikm);
  }
}

/** `wrapped_nk` del enlace: XChaCha(K_link, NK) con AAD `fd/v1/link-nk ‖ 0 ‖ linkId ‖ nodeId`. */
export function wrapLinkNodeKey(
  kLink: Uint8Array,
  nk: Uint8Array,
  ctx: { linkId: Id; nodeId: Id },
) {
  return sealEnvelope(kLink, nk, AAD.linkNk(ctx.linkId, ctx.nodeId));
}

export async function unwrapLinkNodeKey(
  kLink: Uint8Array,
  wrapped: Uint8Array,
  ctx: { linkId: Id; nodeId: Id },
) {
  const nk = await openEnvelope(kLink, wrapped, AAD.linkNk(ctx.linkId, ctx.nodeId));
  if (nk.byteLength !== 32) throw new CryptoError('invalid_envelope', 'longitud de NK inesperada');
  return nk;
}

/**
 * Copia del dueño de un enlace (change 11, D-026): `linkSecret ‖ K_link` (64 B) cifrados con
 * K_owner = HKDF(MK, "fd/v1/owner-wrap") y AAD `fd/v1/link-owner ‖ 0 ‖ linkId ‖ nodeId ‖ epoch`.
 * Sirve para volver a copiar la URL y para re-envolver la NK nueva al rotar sin conocer la
 * contraseña. Solo la abre quien tiene la MK: la autenticación del sobre prueba que el enlace lo
 * creó el dueño (un enlace inventado por el servidor o por alguien con la NK no abre), y la epoch
 * impide repetir un enlace ya revocado tras una rotación.
 */
export async function wrapLinkOwnerCopy(
  mk: Uint8Array,
  copy: { linkSecret: Uint8Array; kLink: Uint8Array },
  ctx: { linkId: Id; nodeId: Id; epoch: number },
): Promise<Bytes> {
  if (copy.linkSecret.byteLength !== 32 || copy.kLink.byteLength !== 32) {
    throw new TypeError('linkSecret y K_link de 32 bytes requeridos');
  }
  const k = await deriveSubkey(mk, LABELS.ownerWrap);
  const plain = concatBytes(copy.linkSecret, copy.kLink);
  try {
    return await sealEnvelope(k, plain, AAD.linkOwner(ctx.linkId, ctx.nodeId, ctx.epoch));
  } finally {
    memzero(k, plain);
  }
}

export async function unwrapLinkOwnerCopy(
  mk: Uint8Array,
  wrapped: Uint8Array,
  ctx: { linkId: Id; nodeId: Id; epoch: number },
): Promise<{ linkSecret: Bytes; kLink: Bytes }> {
  const k = await deriveSubkey(mk, LABELS.ownerWrap);
  try {
    const plain = await openEnvelope(k, wrapped, AAD.linkOwner(ctx.linkId, ctx.nodeId, ctx.epoch));
    if (plain.byteLength !== 64) {
      memzero(plain);
      throw new CryptoError('invalid_envelope', 'copia de enlace de longitud inesperada');
    }
    const out = { linkSecret: plain.slice(0, 32), kLink: plain.slice(32) };
    memzero(plain);
    return out;
  } finally {
    memzero(k);
  }
}

/** base64url sin relleno, para el fragmento `#` (linkSecret, pk_req). */
export function encodeFragment(bytes: Uint8Array): string {
  return base64urlnopad.encode(bytes);
}

export function decodeFragment(text: string, expectedLength = 32): Bytes {
  let out: Uint8Array;
  try {
    out = base64urlnopad.decode(text);
  } catch {
    throw new CryptoError('invalid_envelope', 'fragmento inválido');
  }
  if (out.byteLength !== expectedLength)
    throw new CryptoError('invalid_envelope', 'fragmento de longitud inválida');
  return out as Bytes;
}
