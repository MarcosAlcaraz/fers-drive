import { type Bytes, toBytes, toHex } from './bytes.js';
import { randomBytes } from './rng.js';

/**
 * Identificadores (usuarios, nodos, versiones, enlaces, solicitudes, grants, importaciones):
 * UUID de 16 bytes. Se aceptan en texto canónico o como 16 bytes; en AAD y cargas selladas se
 * codifican siempre como 16 bytes, de modo que todas las concatenaciones tienen campos de
 * longitud fija y son inequívocas.
 */
export type Id = string | Uint8Array;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function idToBytes(id: Id): Bytes {
  if (typeof id === 'string') {
    if (!UUID_RE.test(id)) throw new TypeError('id: se esperaba un UUID');
    const hex = id.replace(/-/g, '');
    const out = new Uint8Array(16);
    for (let i = 0; i < 16; i++) out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    return out;
  }
  if (!(id instanceof Uint8Array) || id.byteLength !== 16) {
    throw new TypeError('id: se esperaban 16 bytes');
  }
  return toBytes(id.slice());
}

export function bytesToId(bytes: Uint8Array): string {
  if (bytes.byteLength !== 16) throw new TypeError('id: se esperaban 16 bytes');
  const h = toHex(bytes);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** UUID v4 aleatorio (p. ej. `blobId` de un contenido cifrado nuevo). */
export function randomId(): string {
  const b = randomBytes(16);
  b[6] = ((b[6] as number) & 0x0f) | 0x40;
  b[8] = ((b[8] as number) & 0x3f) | 0x80;
  return bytesToId(b);
}
