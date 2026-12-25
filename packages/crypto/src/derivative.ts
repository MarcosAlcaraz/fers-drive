import type { Bytes } from './bytes.js';
import { concatBytes } from './bytes.js';
import { CryptoError } from './errors.js';
import {
  CHUNK_OVERHEAD,
  HEADER_BYTES,
  chunkCount,
  createDecryptStream,
  createEncryptStream,
  deriveContentKeys,
  plainSizeFromCipherSize,
} from './file.js';
import type { Id } from './ids.js';
import { deriveDerivativeKey } from './keys.js';
import { padme } from './metadata.js';

/**
 * Derivados de una versión (change 13, D-028): miniatura (`thumb`, 256 px) y vista previa
 * (`preview`, 1024 px), generados en el navegador y guardados cifrados.
 *
 * - Clave: `CVK_d = HKDF(CVK, "fd/v1/deriv/thumb" | "fd/v1/deriv/preview")`. Como la CVK no cambia
 *   al rotar, al compartir ni al copiar (D-018, D-025), el derivado viaja con ella sin re-cifrar.
 * - Formato: el mismo de los archivos (§3.2) con el `blobId` de la versión. El servidor comprueba
 *   el `blobId` de la cabecera; el compromiso HMAC lo comprueba quien tiene la CVK. Una miniatura
 *   no se puede pasar por la vista previa (otra clave) ni por la de otra versión (otra CVK).
 * - Contenido en claro: `u32be(len) ‖ imagen ‖ ceros` hasta Padmé(4 + len) (el tamaño cifrado
 *   solo deja ver el orden de magnitud). La imagen es WebP o JPEG re-codificada en un canvas (sin
 *   EXIF ni GPS) y su cabecera declara como mucho el lado del derivado: un servidor malicioso no
 *   puede colar un SVG, un HTML ni una bomba de píxeles (D-028).
 */
export type DerivativeKind = 'thumb' | 'preview';
export const DERIVATIVE_KINDS: readonly DerivativeKind[] = ['thumb', 'preview'];

/** Tamaño máximo de la imagen (antes del relleno) de cada derivado. */
export const DERIVATIVE_MAX_PLAIN: Readonly<Record<DerivativeKind, number>> = {
  thumb: 256 * 1024,
  preview: 2 * 1024 * 1024,
};

/** Prefijo de longitud del claro de un derivado. */
const LENGTH_PREFIX = 4;

/** Claro relleno de un derivado: Padmé(4 + longitud de la imagen). */
export function derivativePaddedSize(imageBytes: number): number {
  return padme(LENGTH_PREFIX + imageBytes);
}

/** Claro relleno máximo de cada derivado (lo que acepta el servidor, sin cifrado). */
export function derivativeMaxPadded(kind: DerivativeKind): number {
  return derivativePaddedSize(DERIVATIVE_MAX_PLAIN[kind]);
}

/** Lado mayor de la imagen de cada derivado, en píxeles. */
export const DERIVATIVE_EDGE: Readonly<Record<DerivativeKind, number>> = {
  thumb: 256,
  preview: 1024,
};

export type DerivativeMime = 'image/webp' | 'image/jpeg';

/** Tamaño cifrado máximo de un derivado (mismo cálculo que `cipherSize`). */
export function derivativeMaxCipher(kind: DerivativeKind): number {
  const plain = derivativeMaxPadded(kind);
  return HEADER_BYTES + plain + CHUNK_OVERHEAD * chunkCount(plain);
}

function assertKind(kind: string): asserts kind is DerivativeKind {
  if (kind !== 'thumb' && kind !== 'preview') {
    throw new CryptoError('invalid_argument', 'tipo de derivado desconocido');
  }
}

/** Formato de la imagen por sus bytes mágicos: solo WebP (RIFF…WEBP) o JPEG (FF D8 FF). */
export function sniffDerivativeMime(bytes: Uint8Array): DerivativeMime | null {
  if (bytes.byteLength >= 12) {
    const riff = bytes[0] === 0x52 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x46;
    const webp = bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50;
    if (riff && webp) return 'image/webp';
  }
  if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }
  return null;
}

export interface DerivativeDimensions {
  width: number;
  height: number;
}

function jpegDimensions(b: Uint8Array): DerivativeDimensions | null {
  let o = 2;
  while (o + 9 < b.byteLength) {
    if (b[o] !== 0xff) return null;
    const marker = b[o + 1]!;
    if (marker === 0xff) {
      o++;
      continue;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
      o += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null;
    const len = (b[o + 2]! << 8) | b[o + 3]!;
    if (len < 2) return null;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return {
        height: (b[o + 5]! << 8) | b[o + 6]!,
        width: (b[o + 7]! << 8) | b[o + 8]!,
      };
    }
    o += 2 + len;
  }
  return null;
}

function webpDimensions(b: Uint8Array): DerivativeDimensions | null {
  if (b.byteLength < 30) return null;
  const tag = String.fromCharCode(b[12]!, b[13]!, b[14]!, b[15]!);
  if (tag === 'VP8 ') {
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return { width: (b[26]! | (b[27]! << 8)) & 0x3fff, height: (b[28]! | (b[29]! << 8)) & 0x3fff };
  }
  if (tag === 'VP8L') {
    if (b[20] !== 0x2f) return null;
    const bits = (b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24)) >>> 0;
    return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
  }
  if (tag === 'VP8X') {
    // Sin animación (bit 1): un derivado es una imagen fija.
    if (b[20]! & 0x02) return null;
    return {
      width: (b[24]! | (b[25]! << 8) | (b[26]! << 16)) + 1,
      height: (b[27]! | (b[28]! << 8) | (b[29]! << 16)) + 1,
    };
  }
  return null;
}

/** Dimensiones declaradas en la cabecera de un WebP o JPEG (sin decodificar). */
export function derivativeDimensions(
  bytes: Uint8Array,
  mime: DerivativeMime,
): DerivativeDimensions | null {
  return mime === 'image/webp' ? webpDimensions(bytes) : jpegDimensions(bytes);
}

/** WebP/JPEG con dimensiones legibles y lado ≤ el del derivado; si no, `null`. */
function checkImage(image: Uint8Array, kind: DerivativeKind): DerivativeMime | null {
  const mime = sniffDerivativeMime(image);
  if (!mime) return null;
  const d = derivativeDimensions(image, mime);
  const edge = DERIVATIVE_EDGE[kind];
  if (!d || d.width < 1 || d.height < 1 || d.width > edge || d.height > edge) return null;
  return mime;
}

async function keysFor(cvk: Uint8Array, blobId: Id, kind: DerivativeKind) {
  const dk = await deriveDerivativeKey(cvk, kind);
  try {
    return await deriveContentKeys(dk, blobId);
  } finally {
    dk.fill(0);
  }
}

async function collect(stream: ReadableStream<Uint8Array>): Promise<Bytes> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return concatBytes(...parts);
}

/** Cifra la imagen de un derivado con la clave derivada de la CVK y el `blobId` de la versión. */
export async function encryptDerivative(
  cvk: Uint8Array,
  blobId: Id,
  kind: DerivativeKind,
  image: Uint8Array,
): Promise<Bytes> {
  assertKind(kind);
  if (image.byteLength === 0 || image.byteLength > DERIVATIVE_MAX_PLAIN[kind]) {
    throw new CryptoError('size_mismatch', 'derivado vacío o demasiado grande');
  }
  if (!checkImage(image, kind)) {
    throw new CryptoError('invalid_argument', 'el derivado no es WebP ni JPEG del tamaño esperado');
  }
  const plain = new Uint8Array(derivativePaddedSize(image.byteLength));
  new DataView(plain.buffer).setUint32(0, image.byteLength);
  plain.set(image, LENGTH_PREFIX);
  const keys = await keysFor(cvk, blobId, kind);
  return collect(new Blob([plain]).stream().pipeThrough(createEncryptStream(keys)));
}

/**
 * Descifra un derivado: tamaño acotado, cabecera (blobId y compromiso), trozos y marca de final, y
 * que el claro sea WebP o JPEG. Cualquier otra cosa se rechaza (nunca se muestra).
 */
export async function decryptDerivative(
  cvk: Uint8Array,
  blobId: Id,
  kind: DerivativeKind,
  cipher: Uint8Array,
): Promise<{ data: Bytes; mime: DerivativeMime }> {
  assertKind(kind);
  if (cipher.byteLength > derivativeMaxCipher(kind)) {
    throw new CryptoError('size_mismatch', 'derivado demasiado grande');
  }
  const plainSize = plainSizeFromCipherSize(cipher.byteLength);
  if (plainSize === 0) throw new CryptoError('size_mismatch', 'derivado vacío');
  const keys = await keysFor(cvk, blobId, kind);
  const data = await collect(
    new Blob([cipher as Uint8Array<ArrayBuffer>])
      .stream()
      .pipeThrough(createDecryptStream(keys, { expectedPlainSize: plainSize })),
  );
  if (data.byteLength < LENGTH_PREFIX) throw new CryptoError('invalid_metadata', 'derivado corto');
  const len = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(0);
  if (
    len === 0 ||
    len > DERIVATIVE_MAX_PLAIN[kind] ||
    derivativePaddedSize(len) !== data.byteLength
  ) {
    throw new CryptoError('invalid_metadata', 'relleno del derivado incorrecto');
  }
  for (let i = LENGTH_PREFIX + len; i < data.byteLength; i++) {
    if (data[i] !== 0) throw new CryptoError('invalid_metadata', 'relleno del derivado incorrecto');
  }
  const image = data.slice(LENGTH_PREFIX, LENGTH_PREFIX + len);
  data.fill(0);
  const mime = checkImage(image, kind);
  if (!mime) {
    throw new CryptoError('invalid_metadata', 'el derivado no es WebP ni JPEG del tamaño esperado');
  }
  return { data: image, mime };
}
