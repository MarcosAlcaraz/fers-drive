/**
 * Utilidades de bytes sin dependencias (isomórficas: navegador, worker y Node 22).
 */

/** Bytes respaldados por un `ArrayBuffer` normal (aceptados por WebCrypto y transferibles). */
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Copia a un `ArrayBuffer` propio si hace falta (p. ej. vistas de `SharedArrayBuffer`). */
export function toBytes(input: Uint8Array): Bytes {
  if (input.buffer instanceof ArrayBuffer) return input as Bytes;
  const out = new Uint8Array(input.byteLength);
  out.set(input);
  return out;
}

export function utf8(text: string): Bytes {
  return encoder.encode(text) as Bytes;
}

export function fromUtf8(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

export function concatBytes(...parts: Uint8Array[]): Bytes {
  let length = 0;
  for (const part of parts) length += part.byteLength;
  const out = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export function u8(value: number): Bytes {
  if (!Number.isInteger(value) || value < 0 || value > 0xff)
    throw new RangeError('u8 fuera de rango');
  return Uint8Array.of(value);
}

export function u32be(value: number): Bytes {
  if (!Number.isInteger(value) || value < 0 || value > 0xffffffff) {
    throw new RangeError('u32 fuera de rango');
  }
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value, false);
  return out;
}

export function u64be(value: number): Bytes {
  if (!Number.isSafeInteger(value) || value < 0) throw new RangeError('u64 fuera de rango');
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value), false);
  return out;
}

/** Comparación en tiempo constante respecto al contenido (la longitud no es secreta). */
export function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false;
  let diff = 0;
  for (let i = 0; i < a.byteLength; i++) diff |= (a[i] as number) ^ (b[i] as number);
  return diff === 0;
}

/**
 * Pone a cero los buffers indicados. JavaScript no garantiza que no queden copias (GC, JIT),
 * pero reduce la ventana en la que un secreto permanece en memoria.
 */
export function memzero(...buffers: (Uint8Array | null | undefined)[]): void {
  for (const buffer of buffers) buffer?.fill(0);
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (const byte of bytes) out += byte.toString(16).padStart(2, '0');
  return out;
}

export function fromHex(hex: string): Bytes {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) throw new TypeError('hex inválido');
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
}

export function assertLength(bytes: Uint8Array, length: number, what: string): void {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== length) {
    throw new TypeError(`${what}: se esperaban ${length} bytes`);
  }
}
