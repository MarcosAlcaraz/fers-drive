import { type Bytes, concatBytes, toBytes, u64be, utf8 } from './bytes.js';
import { CryptoError } from './errors.js';
import { LABELS } from './hkdf.js';
import { type Id, idToBytes } from './ids.js';
import { padme } from './metadata.js';
import { randomBytes } from './rng.js';

/**
 * Formato de archivo cifrado v1 (§3.2).
 *
 * Cabecera (64 B): `"FDRV" ‖ format_version=1 ‖ content_alg=1 ‖ chunk_log2 ‖ flags ‖ blobId(16) ‖
 * HMAC-SHA256(K_commit, bytes[0..24)) ‖ 0×8`. Trozo i: `nonce(12) ‖ AES-256-GCM(K_content, pt_i)`
 * con AAD `"FDC1" ‖ blobId ‖ u64be(i) ‖ u8(final)`. Todos los trozos miden C salvo el último
 * (1..C; archivo vacío = un trozo vacío).
 *
 * `blobId` (D-018) identifica el contenido cifrado, no la versión: es aleatorio y único por cada
 * cifrado con una CVK. Copiar un archivo crea una versión nueva que apunta a una copia física del
 * blob con el mismo blobId y la misma CVK re-envuelta bajo la NK del nodo nuevo.
 */
export const FILE_MAGIC = utf8('FDRV');
export const FORMAT_VERSION = 1;
export const CONTENT_ALG_AES_GCM = 1;
export const HEADER_BYTES = 64;
export const CHUNK_NONCE_BYTES = 12;
export const CHUNK_TAG_BYTES = 16;
export const CHUNK_OVERHEAD = CHUNK_NONCE_BYTES + CHUNK_TAG_BYTES;
export const DEFAULT_CHUNK_LOG2 = 20;
/** Tamaños de trozo admitidos al leer (la escritura usa 1 MiB; los menores sirven para pruebas). */
export const MIN_CHUNK_LOG2 = 12;
export const MAX_CHUNK_LOG2 = 24;
export const FLAG_PADDED = 0x01;

const CHUNK_AAD_PREFIX = utf8('FDC1');

/** `CryptoKey` de WebCrypto (alias portable: con tipos de Node no es global). */
export type WebCryptoKey = Awaited<ReturnType<typeof globalThis.crypto.subtle.importKey>>;

export interface ContentKeys {
  readonly blobId: Bytes;
  readonly chunkLog2: number;
  readonly content: WebCryptoKey;
  readonly commit: WebCryptoKey;
}

function assertChunkLog2(log2: number): void {
  if (!Number.isInteger(log2) || log2 < MIN_CHUNK_LOG2 || log2 > MAX_CHUNK_LOG2) {
    throw new CryptoError('invalid_header', 'tamaño de trozo no soportado');
  }
}

export function chunkSize(chunkLog2 = DEFAULT_CHUNK_LOG2): number {
  assertChunkLog2(chunkLog2);
  return 2 ** chunkLog2;
}

/**
 * K_content (AES-256-GCM) y K_commit (HMAC-SHA256) = HKDF(CVK, "fd/v1/content" | "fd/v1/commit"),
 * como `CryptoKey` no extraíbles.
 */
export async function deriveContentKeys(
  cvk: Uint8Array,
  blobId: Id,
  options: { chunkLog2?: number } = {},
): Promise<ContentKeys> {
  if (cvk.byteLength !== 32) throw new TypeError('CVK de 32 bytes requerida');
  const chunkLog2 = options.chunkLog2 ?? DEFAULT_CHUNK_LOG2;
  assertChunkLog2(chunkLog2);
  const subtle = globalThis.crypto.subtle;
  const base = await subtle.importKey('raw', toBytes(cvk), 'HKDF', false, ['deriveKey']);
  const hkdf = (label: string) => ({
    name: 'HKDF',
    hash: 'SHA-256',
    salt: new Uint8Array(0),
    info: utf8(label),
  });
  const [content, commit] = await Promise.all([
    subtle.deriveKey(hkdf(LABELS.content), base, { name: 'AES-GCM', length: 256 }, false, [
      'encrypt',
      'decrypt',
    ]),
    subtle.deriveKey(
      hkdf(LABELS.commit),
      base,
      { name: 'HMAC', hash: 'SHA-256', length: 256 },
      false,
      ['sign', 'verify'],
    ),
  ]);
  return { blobId: idToBytes(blobId), chunkLog2, content, commit };
}

// --- Tamaños y Range --------------------------------------------------------------------------

export function chunkCount(plainSize: number, chunkLog2 = DEFAULT_CHUNK_LOG2): number {
  if (!Number.isSafeInteger(plainSize) || plainSize < 0) throw new RangeError('tamaño inválido');
  return Math.max(1, Math.ceil(plainSize / chunkSize(chunkLog2)));
}

/** S = 64 + P + 28·n. */
export function cipherSize(plainSize: number, chunkLog2 = DEFAULT_CHUNK_LOG2): number {
  return HEADER_BYTES + plainSize + CHUNK_OVERHEAD * chunkCount(plainSize, chunkLog2);
}

/** Inversa de `cipherSize`; lanza `size_mismatch` si S no corresponde a ningún P. */
export function plainSizeFromCipherSize(size: number, chunkLog2 = DEFAULT_CHUNK_LOG2): number {
  const c = chunkSize(chunkLog2);
  if (!Number.isSafeInteger(size) || size < HEADER_BYTES + CHUNK_OVERHEAD) {
    throw new CryptoError('size_mismatch', 'tamaño cifrado inválido');
  }
  const body = size - HEADER_BYTES;
  const n = Math.ceil(body / (c + CHUNK_OVERHEAD));
  const plain = body - CHUNK_OVERHEAD * n;
  if (plain < 0 || chunkCount(plain, chunkLog2) !== n) {
    throw new CryptoError('size_mismatch', 'tamaño cifrado inválido');
  }
  return plain;
}

/** Desplazamiento del trozo i en el blob: 64 + i·(C + 28). */
export function chunkOffset(index: number, chunkLog2 = DEFAULT_CHUNK_LOG2): number {
  return HEADER_BYTES + index * (chunkSize(chunkLog2) + CHUNK_OVERHEAD);
}

export interface RangePlan {
  /** Rango en claro pedido, inclusivo. */
  start: number;
  end: number;
  firstChunk: number;
  lastChunk: number;
  totalChunks: number;
  /** Rango de bytes cifrados a pedir, inclusivo (para la cabecera HTTP `Range`). */
  cipherStart: number;
  cipherEnd: number;
  /** Bytes a descartar al principio del primer trozo descifrado. */
  skip: number;
  length: number;
}

/** Rango en claro `[start, end]` (inclusivo) → trozos y bytes cifrados (§2.12). */
export function planRange(
  plainSize: number,
  start: number,
  end: number,
  chunkLog2 = DEFAULT_CHUNK_LOG2,
): RangePlan {
  const c = chunkSize(chunkLog2);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end < start ||
    end >= plainSize
  ) {
    throw new CryptoError('invalid_range', 'rango fuera del archivo');
  }
  const totalChunks = chunkCount(plainSize, chunkLog2);
  const firstChunk = Math.floor(start / c);
  const lastChunk = Math.floor(end / c);
  return {
    start,
    end,
    firstChunk,
    lastChunk,
    totalChunks,
    cipherStart: chunkOffset(firstChunk, chunkLog2),
    cipherEnd:
      Math.min(chunkOffset(lastChunk + 1, chunkLog2), cipherSize(plainSize, chunkLog2)) - 1,
    skip: start - firstChunk * c,
    length: end - start + 1,
  };
}

// --- Cabecera ---------------------------------------------------------------------------------

export async function createHeader(keys: ContentKeys, flags = 0): Promise<Bytes> {
  if ((flags & ~FLAG_PADDED) !== 0) throw new RangeError('flags no soportados');
  const header = new Uint8Array(HEADER_BYTES);
  header.set(FILE_MAGIC, 0);
  header[4] = FORMAT_VERSION;
  header[5] = CONTENT_ALG_AES_GCM;
  header[6] = keys.chunkLog2;
  header[7] = flags;
  header.set(keys.blobId, 8);
  const mac = await globalThis.crypto.subtle.sign('HMAC', keys.commit, header.subarray(0, 24));
  header.set(new Uint8Array(mac), 24);
  return header;
}

export interface HeaderInfo {
  readonly flags: number;
  readonly padded: boolean;
}

/**
 * Cabecera verificada. Solo `verifyHeader` puede crearla (registro interno): `decryptRange` la
 * exige, de modo que nunca se descifra un rango sin haber comprobado magic, blobId y compromiso.
 */
export interface VerifiedHeader extends HeaderInfo {
  readonly blobId: Bytes;
  readonly chunkLog2: number;
}

const verifiedHeaders = new WeakMap<VerifiedHeader, ContentKeys>();

/**
 * Verifica la cabecera: magic, versión, algoritmo, tamaño de trozo esperado, blobId esperado,
 * reservado a cero y compromiso HMAC (que liga la CVK a este blob).
 */
export async function verifyHeader(keys: ContentKeys, header: Uint8Array): Promise<VerifiedHeader> {
  if (header.byteLength !== HEADER_BYTES)
    throw new CryptoError('invalid_header', 'cabecera incompleta');
  const fail = (msg: string) => new CryptoError('invalid_header', msg);
  for (let i = 0; i < 4; i++) if (header[i] !== FILE_MAGIC[i]) throw fail('magic incorrecto');
  if (header[4] !== FORMAT_VERSION) throw fail('versión de formato no soportada');
  if (header[5] !== CONTENT_ALG_AES_GCM) throw fail('algoritmo no soportado');
  if (header[6] !== keys.chunkLog2) throw fail('tamaño de trozo inesperado');
  const flags = header[7] as number;
  if ((flags & ~FLAG_PADDED) !== 0) throw fail('flags desconocidos');
  for (let i = 0; i < 16; i++) {
    if (header[8 + i] !== keys.blobId[i]) throw fail('el blob es otro contenido (blobId distinto)');
  }
  for (let i = 56; i < 64; i++) if (header[i] !== 0) throw fail('reservado no nulo');
  const ok = await globalThis.crypto.subtle.verify(
    'HMAC',
    keys.commit,
    toBytes(header.slice(24, 56)),
    toBytes(header.slice(0, 24)),
  );
  if (!ok) throw new CryptoError('header_commit', 'compromiso de cabecera inválido');
  const verified: VerifiedHeader = Object.freeze({
    flags,
    padded: (flags & FLAG_PADDED) !== 0,
    blobId: keys.blobId.slice(),
    chunkLog2: keys.chunkLog2,
  });
  verifiedHeaders.set(verified, keys);
  return verified;
}

// --- Trozos -----------------------------------------------------------------------------------

function chunkAad(keys: ContentKeys, index: number, final: boolean): Bytes {
  return concatBytes(CHUNK_AAD_PREFIX, keys.blobId, u64be(index), Uint8Array.of(final ? 1 : 0));
}

function assertChunkShape(keys: ContentKeys, index: number, final: boolean, plainLength: number) {
  const c = 2 ** keys.chunkLog2;
  if (!Number.isSafeInteger(index) || index < 0) throw new RangeError('índice inválido');
  const ok = final ? plainLength <= c && (plainLength > 0 || index === 0) : plainLength === c;
  if (!ok) throw new RangeError('tamaño de trozo inválido');
}

/** Cifra el trozo `index` → `nonce ‖ ct ‖ tag`. Los no finales deben medir exactamente C. */
export async function encryptChunk(
  keys: ContentKeys,
  index: number,
  final: boolean,
  plaintext: Uint8Array,
): Promise<Bytes> {
  assertChunkShape(keys, index, final, plaintext.byteLength);
  const nonce = randomBytes(CHUNK_NONCE_BYTES);
  const ct = await globalThis.crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: chunkAad(keys, index, final), tagLength: 128 },
    keys.content,
    toBytes(plaintext),
  );
  const out = new Uint8Array(CHUNK_NONCE_BYTES + ct.byteLength);
  out.set(nonce, 0);
  out.set(new Uint8Array(ct), CHUNK_NONCE_BYTES);
  return out;
}

export async function decryptChunk(
  keys: ContentKeys,
  index: number,
  final: boolean,
  data: Uint8Array,
): Promise<Bytes> {
  const c = 2 ** keys.chunkLog2;
  if (data.byteLength < CHUNK_OVERHEAD || data.byteLength > c + CHUNK_OVERHEAD) {
    throw new CryptoError('chunk_failed', 'trozo de tamaño inválido');
  }
  if (!final && data.byteLength !== c + CHUNK_OVERHEAD) {
    throw new CryptoError('chunk_failed', 'trozo intermedio incompleto');
  }
  if (final && index > 0 && data.byteLength === CHUNK_OVERHEAD) {
    // Solo un archivo vacío tiene un trozo final vacío (índice 0).
    throw new CryptoError('chunk_failed', 'trozo final vacío fuera del índice 0');
  }
  try {
    const pt = await globalThis.crypto.subtle.decrypt(
      {
        name: 'AES-GCM',
        iv: toBytes(data.slice(0, CHUNK_NONCE_BYTES)),
        additionalData: chunkAad(keys, index, final),
        tagLength: 128,
      },
      keys.content,
      toBytes(data.subarray(CHUNK_NONCE_BYTES)),
    );
    return new Uint8Array(pt);
  } catch {
    throw new CryptoError('chunk_failed', `no se pudo autenticar el trozo ${index}`);
  }
}

export interface DecryptRangeOptions {
  /** Tamaño real (enc_vmeta). Obligatorio si la cabecera indica relleno; si no, debe ser P. */
  realSize?: number;
}

/**
 * Descifra un rango a partir de los bytes cifrados `[plan.cipherStart, plan.cipherEnd]` y recorta.
 * Exige la cabecera verificada por `verifyHeader` con las mismas claves (cabecera, blobId y
 * compromiso comprobados). `plainSize` es el P del blob (con relleno) y debe cuadrar con S; con
 * relleno, el rango debe quedar dentro de `realSize`.
 */
export async function decryptRange(
  keys: ContentKeys,
  header: VerifiedHeader,
  plainSize: number,
  plan: RangePlan,
  cipherBytes: Uint8Array,
  options: DecryptRangeOptions = {},
): Promise<Bytes> {
  if (verifiedHeaders.get(header) !== keys) {
    throw new CryptoError('invalid_header', 'cabecera no verificada con estas claves');
  }
  const visible = header.padded ? options.realSize : (options.realSize ?? plainSize);
  if (visible === undefined || !Number.isSafeInteger(visible) || visible < 0) {
    throw new CryptoError('size_mismatch', 'falta el tamaño real de un blob con relleno');
  }
  if (header.padded ? padme(visible) !== plainSize : visible !== plainSize) {
    throw new CryptoError('size_mismatch', 'el tamaño real no corresponde al blob');
  }
  if (plan.end >= visible) throw new CryptoError('invalid_range', 'rango fuera del archivo');
  if (cipherBytes.byteLength !== plan.cipherEnd - plan.cipherStart + 1) {
    throw new CryptoError('size_mismatch', 'los bytes recibidos no cubren el rango');
  }
  if (plan.totalChunks !== chunkCount(plainSize, keys.chunkLog2)) {
    throw new CryptoError('size_mismatch', 'el plan no corresponde al tamaño');
  }
  const segment = 2 ** keys.chunkLog2 + CHUNK_OVERHEAD;
  const parts: Bytes[] = [];
  let offset = 0;
  for (let i = plan.firstChunk; i <= plan.lastChunk; i++) {
    const final = i === plan.totalChunks - 1;
    const len = final ? cipherBytes.byteLength - offset : segment;
    parts.push(await decryptChunk(keys, i, final, cipherBytes.subarray(offset, offset + len)));
    offset += len;
  }
  const all = parts.length === 1 ? (parts[0] as Bytes) : concatBytes(...parts);
  return all.slice(plan.skip, plan.skip + plan.length);
}

// --- Streaming --------------------------------------------------------------------------------

export interface EncryptStreamOptions {
  /** Rellena con ceros hasta Padmé(P) y marca la cabecera (tamaño real en enc_vmeta). */
  padding?: boolean;
}

/**
 * TransformStream claro → blob cifrado (cabecera + trozos). No necesita conocer el tamaño:
 * retiene un trozo completo hasta saber si es el último. Memoria O(C).
 */
export function createEncryptStream(
  keys: ContentKeys,
  options: EncryptStreamOptions = {},
): TransformStream<Uint8Array, Uint8Array> {
  const c = 2 ** keys.chunkLog2;
  let buf = new Uint8Array(c);
  let filled = 0;
  let pending: Bytes | null = null;
  let index = 0;
  let total = 0;

  async function push(data: Uint8Array, controller: TransformStreamDefaultController<Uint8Array>) {
    let offset = 0;
    while (offset < data.byteLength) {
      if (pending) {
        controller.enqueue(await encryptChunk(keys, index++, false, pending));
        pending = null;
      }
      const take = Math.min(c - filled, data.byteLength - offset);
      buf.set(data.subarray(offset, offset + take), filled);
      filled += take;
      offset += take;
      if (filled === c) {
        pending = buf;
        buf = new Uint8Array(c);
        filled = 0;
      }
    }
    total += data.byteLength;
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    async start(controller) {
      controller.enqueue(await createHeader(keys, options.padding ? FLAG_PADDED : 0));
    },
    async transform(chunk, controller) {
      await push(chunk, controller);
    },
    async flush(controller) {
      if (options.padding) {
        let missing = padme(total) - total;
        while (missing > 0) {
          const zeros = new Uint8Array(Math.min(missing, c));
          await push(zeros, controller);
          missing -= zeros.byteLength;
        }
      }
      if (pending) controller.enqueue(await encryptChunk(keys, index++, true, pending));
      else controller.enqueue(await encryptChunk(keys, index++, true, buf.subarray(0, filled)));
      pending = null;
      buf.fill(0);
    },
  });
}

export interface DecryptStreamOptions {
  /** Tamaño en claro esperado del blob (P, con relleno si lo hay); si no cuadra, error. */
  expectedPlainSize?: number;
  /** Tamaño real (enc_vmeta): recorta el relleno de los blobs marcados como rellenos. */
  realSize?: number;
}

/**
 * TransformStream blob cifrado → claro. Verifica la cabecera, el orden de los trozos y la marca
 * de final. El texto en claro solo es válido si el stream termina sin error (truncado, añadidos y
 * reordenaciones se detectan, como muy tarde, al final).
 */
export function createDecryptStream(
  keys: ContentKeys,
  options: DecryptStreamOptions = {},
): TransformStream<Uint8Array, Uint8Array> {
  const segment = 2 ** keys.chunkLog2 + CHUNK_OVERHEAD;
  const header = new Uint8Array(HEADER_BYTES);
  let headerFilled = 0;
  let headerInfo: HeaderInfo | null = null;
  let buf = new Uint8Array(segment);
  let filled = 0;
  let pending: Bytes | null = null;
  let index = 0;
  let produced = 0;
  let emitted = 0;

  function emit(pt: Bytes, controller: TransformStreamDefaultController<Uint8Array>) {
    produced += pt.byteLength;
    let out = pt;
    if (options.realSize !== undefined) {
      const room = options.realSize - emitted;
      if (room <= 0) return;
      if (out.byteLength > room) out = out.subarray(0, room) as Bytes;
    }
    emitted += out.byteLength;
    if (out.byteLength > 0) controller.enqueue(out);
  }

  return new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, controller) {
      let offset = 0;
      if (headerFilled < HEADER_BYTES) {
        const take = Math.min(HEADER_BYTES - headerFilled, chunk.byteLength);
        header.set(chunk.subarray(0, take), headerFilled);
        headerFilled += take;
        offset = take;
        if (headerFilled < HEADER_BYTES) return;
        headerInfo = await verifyHeader(keys, header);
        if (headerInfo.padded && options.realSize === undefined) {
          throw new CryptoError('size_mismatch', 'blob con relleno: falta el tamaño real');
        }
        if (
          options.realSize !== undefined &&
          !headerInfo.padded &&
          options.expectedPlainSize === undefined
        ) {
          // Sin relleno, el tamaño real es el tamaño del blob.
          options = { ...options, expectedPlainSize: options.realSize };
        }
      }
      while (offset < chunk.byteLength) {
        if (pending) {
          emit(await decryptChunk(keys, index++, false, pending), controller);
          pending = null;
        }
        const take = Math.min(segment - filled, chunk.byteLength - offset);
        buf.set(chunk.subarray(offset, offset + take), filled);
        filled += take;
        offset += take;
        if (filled === segment) {
          pending = buf;
          buf = new Uint8Array(segment);
          filled = 0;
        }
      }
    },
    async flush(controller) {
      if (!headerInfo) throw new CryptoError('truncated', 'falta la cabecera');
      let last: Uint8Array;
      if (pending) last = pending;
      else if (filled >= CHUNK_OVERHEAD) last = buf.subarray(0, filled);
      else throw new CryptoError('truncated', 'falta el trozo final');
      emit(await decryptChunk(keys, index++, true, last), controller);
      if (options.expectedPlainSize !== undefined && produced !== options.expectedPlainSize) {
        throw new CryptoError('size_mismatch', 'el tamaño descifrado no coincide');
      }
      if (options.realSize !== undefined && emitted !== options.realSize) {
        throw new CryptoError('size_mismatch', 'el tamaño real no coincide');
      }
      if (headerInfo.padded && padme(options.realSize as number) !== produced) {
        throw new CryptoError('size_mismatch', 'el relleno no corresponde al tamaño real');
      }
    },
  });
}
