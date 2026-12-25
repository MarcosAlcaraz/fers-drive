import { type Bytes, concatBytes, utf8 } from './bytes.js';
import { CryptoError } from './errors.js';
import { randomBytes } from './rng.js';
import { getSodium } from './sodium.js';

/**
 * Sobre de objetos pequeños (§3.1): `[ver u8 = 1][alg u8][nonce 24 B][ct ‖ tag 16 B]`.
 * - alg 1: XChaCha20-Poly1305-IETF. El AAD efectivo es `[ver][alg] ‖ aad_contexto`, de modo que la
 *   cabecera del sobre también queda autenticada; el AAD de contexto nunca se guarda: se
 *   reconstruye a partir de los ids conocidos.
 * - alg 2: sealed box X25519 `[1][2][sealed]` (sin AAD; el contexto va dentro del texto en claro).
 */
export const ENVELOPE_VERSION = 1;
export const ALG_XCHACHA = 1;
export const ALG_SEALED_BOX = 2;
const NONCE_BYTES = 24;
const TAG_BYTES = 16;
const KEY_BYTES = 32;

/** AAD de contexto: `etiqueta UTF-8 ‖ 0x00 ‖ campos de longitud fija`. */
export function contextAad(label: string, ...fields: Uint8Array[]): Bytes {
  return concatBytes(utf8(label), Uint8Array.of(0), ...fields);
}

export async function sealEnvelope(
  key: Uint8Array,
  plaintext: Uint8Array,
  aad: Uint8Array,
): Promise<Bytes> {
  if (key.byteLength !== KEY_BYTES) throw new TypeError('clave de 32 bytes requerida');
  const sodium = await getSodium();
  const header = Uint8Array.of(ENVELOPE_VERSION, ALG_XCHACHA);
  const nonce = randomBytes(NONCE_BYTES);
  const ct = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
    plaintext,
    concatBytes(header, aad),
    null,
    nonce,
    key,
  );
  return concatBytes(header, nonce, ct);
}

export async function openEnvelope(
  key: Uint8Array,
  envelope: Uint8Array,
  aad: Uint8Array,
): Promise<Bytes> {
  if (key.byteLength !== KEY_BYTES) throw new TypeError('clave de 32 bytes requerida');
  if (!(envelope instanceof Uint8Array) || envelope.byteLength < 2 + NONCE_BYTES + TAG_BYTES) {
    throw new CryptoError('invalid_envelope', 'sobre demasiado corto');
  }
  if (envelope[0] !== ENVELOPE_VERSION || envelope[1] !== ALG_XCHACHA) {
    throw new CryptoError('unsupported_envelope', 'versión o algoritmo de sobre no soportado');
  }
  const sodium = await getSodium();
  try {
    return sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
      null,
      envelope.subarray(2 + NONCE_BYTES),
      concatBytes(envelope.subarray(0, 2), aad),
      envelope.subarray(2, 2 + NONCE_BYTES),
      key,
    ) as Bytes;
  } catch {
    throw new CryptoError('decrypt_failed', 'no se pudo descifrar el sobre');
  }
}

/** Sealed box hacia `recipientPk` (X25519), envuelto como `[1][2][sealed]`. */
export async function sealToPublicKey(
  recipientPk: Uint8Array,
  plaintext: Uint8Array,
): Promise<Bytes> {
  if (recipientPk.byteLength !== 32) throw new TypeError('clave pública de 32 bytes requerida');
  const sodium = await getSodium();
  return concatBytes(
    Uint8Array.of(ENVELOPE_VERSION, ALG_SEALED_BOX),
    sodium.crypto_box_seal(plaintext, recipientPk),
  );
}

export async function openSealed(
  pk: Uint8Array,
  sk: Uint8Array,
  envelope: Uint8Array,
): Promise<Bytes> {
  if (!(envelope instanceof Uint8Array) || envelope.byteLength < 2 + 48) {
    throw new CryptoError('invalid_envelope', 'sobre sellado demasiado corto');
  }
  if (envelope[0] !== ENVELOPE_VERSION || envelope[1] !== ALG_SEALED_BOX) {
    throw new CryptoError('unsupported_envelope', 'versión o algoritmo de sobre no soportado');
  }
  const sodium = await getSodium();
  try {
    return sodium.crypto_box_seal_open(envelope.subarray(2), pk, sk) as Bytes;
  } catch {
    throw new CryptoError('decrypt_failed', 'no se pudo abrir el sobre sellado');
  }
}
