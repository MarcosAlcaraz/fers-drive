import { type Bytes, concatBytes, fromUtf8, memzero, u64be, utf8 } from './bytes.js';
import { openEnvelope, sealEnvelope } from './envelope.js';
import { CryptoError } from './errors.js';
import { LABELS, deriveSubkey } from './hkdf.js';
import { type Id } from './ids.js';
import { AAD, LOCAL_PURPOSES, type LocalPurpose } from './keys.js';

/**
 * Longitud con relleno para metadatos: `len + 1` (byte 0x80 de ISO/IEC 7816-4) redondeado a
 * múltiplo de 64 B hasta 1 KiB; por encima, Padmé (fuga O(log log L)).
 */
export function paddedLength(length: number): number {
  const min = length + 1;
  if (min <= 1024) return Math.ceil(min / 64) * 64;
  return padme(min);
}

/** Padmé (Nikitin et al., PETS 2019): redondea L dejando como mucho ⌊log2 E⌋+1 bits significativos. */
export function padme(length: number): number {
  if (!Number.isSafeInteger(length) || length < 2) return length;
  const e = Math.floor(Math.log2(length));
  const s = Math.floor(Math.log2(e)) + 1;
  const lastBits = e - s;
  const mask = 2 ** lastBits - 1;
  return Math.ceil(length / (mask + 1)) * (mask + 1);
}

/** Relleno ISO/IEC 7816-4: datos ‖ 0x80 ‖ 0x00… hasta `paddedLength`. */
export function pad(data: Uint8Array): Bytes {
  const out = new Uint8Array(paddedLength(data.byteLength));
  out.set(data);
  out[data.byteLength] = 0x80;
  return out;
}

export function unpad(padded: Uint8Array): Bytes {
  let i = padded.byteLength - 1;
  while (i >= 0 && padded[i] === 0) i--;
  if (i < 0 || padded[i] !== 0x80) throw new CryptoError('invalid_metadata', 'relleno inválido');
  return padded.slice(0, i) as Bytes;
}

/** Metadatos del nodo (`enc_meta`): nombre, tipo y lo que el cliente necesite. */
export interface NodeMeta {
  name: string;
  [key: string]: unknown;
}

/** Metadatos de una versión (`enc_vmeta`): tamaño real en claro y datos opcionales. */
export interface VersionMeta {
  size: number;
  mtime?: number;
  mime?: string;
  sha256?: string;
  [key: string]: unknown;
}

async function sealJson(key: Uint8Array, value: unknown, aad: Uint8Array): Promise<Bytes> {
  const raw = utf8(JSON.stringify(value));
  const padded = pad(raw);
  try {
    return await sealEnvelope(key, padded, aad);
  } finally {
    memzero(raw, padded);
  }
}

async function openJson(key: Uint8Array, envelope: Uint8Array, aad: Uint8Array): Promise<unknown> {
  const padded = await openEnvelope(key, envelope, aad);
  try {
    return JSON.parse(fromUtf8(unpad(padded)));
  } catch (error) {
    if (error instanceof CryptoError) throw error;
    throw new CryptoError('invalid_metadata', 'metadatos ilegibles');
  } finally {
    memzero(padded);
  }
}

/** `enc_meta` con K_meta = HKDF(NK, "fd/v1/meta"), AAD `fd/v1/meta ‖ 0 ‖ nodeId`. */
export async function encryptNodeMeta(nk: Uint8Array, nodeId: Id, meta: NodeMeta): Promise<Bytes> {
  if (typeof meta?.name !== 'string') throw new CryptoError('invalid_metadata', 'falta el nombre');
  const k = await deriveSubkey(nk, LABELS.meta);
  try {
    return await sealJson(k, meta, AAD.meta(nodeId));
  } finally {
    memzero(k);
  }
}

export async function decryptNodeMeta(
  nk: Uint8Array,
  nodeId: Id,
  encMeta: Uint8Array,
): Promise<NodeMeta> {
  const k = await deriveSubkey(nk, LABELS.meta);
  try {
    const value = await openJson(k, encMeta, AAD.meta(nodeId));
    if (!value || typeof value !== 'object' || typeof (value as NodeMeta).name !== 'string') {
      throw new CryptoError('invalid_metadata', 'metadatos de nodo inválidos');
    }
    return value as NodeMeta;
  } finally {
    memzero(k);
  }
}

/**
 * Lo que se pueda rescatar de un `enc_meta` sin nombre válido (p. ej. el remitente declarado): los
 * demás campos si el sobre abre; si no, nada.
 */
export async function salvageNodeMeta(
  nk: Uint8Array,
  nodeId: Id,
  encMeta: Uint8Array,
): Promise<Record<string, unknown>> {
  const k = await deriveSubkey(nk, LABELS.meta);
  try {
    const value = await openJson(k, encMeta, AAD.meta(nodeId));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return { ...value };
  } catch {
    return {};
  } finally {
    memzero(k);
  }
}

/** `enc_vmeta` con K_vmeta = HKDF(CVK, "fd/v1/vmeta"), AAD `fd/v1/vmeta ‖ 0 ‖ blobId`. */
export async function encryptVersionMeta(
  cvk: Uint8Array,
  blobId: Id,
  meta: VersionMeta,
): Promise<Bytes> {
  if (!Number.isSafeInteger(meta?.size) || meta.size < 0) {
    throw new CryptoError('invalid_metadata', 'tamaño inválido');
  }
  const k = await deriveSubkey(cvk, LABELS.vmeta);
  try {
    return await sealJson(k, meta, AAD.vmeta(blobId));
  } finally {
    memzero(k);
  }
}

export async function decryptVersionMeta(
  cvk: Uint8Array,
  blobId: Id,
  encVmeta: Uint8Array,
): Promise<VersionMeta> {
  const k = await deriveSubkey(cvk, LABELS.vmeta);
  try {
    const value = await openJson(k, encVmeta, AAD.vmeta(blobId));
    const size = (value as VersionMeta | null)?.size;
    if (!Number.isSafeInteger(size) || (size as number) < 0) {
      throw new CryptoError('invalid_metadata', 'metadatos de versión inválidos');
    }
    return value as VersionMeta;
  } finally {
    memzero(k);
  }
}

/**
 * `enc_prefs` del usuario (llavero de contactos fijados, ajustes; change 10): JSON con relleno,
 * K_prefs = HKDF(MK, "fd/v1/prefs"). Formato: `u64 counter ‖ sobre`, con AAD
 * `fd/v1/prefs ‖ 0 ‖ userId ‖ u64 counter` y el mismo contador dentro del JSON. El contador es
 * monótono: el navegador recuerda el máximo visto y rechaza un llavero anterior (el servidor no
 * puede devolver una versión vieja sin que se note; change 10, A2).
 */
export async function encryptPrefs(
  mk: Uint8Array,
  userId: Id,
  prefs: unknown,
  counter: number,
): Promise<Bytes> {
  if (!Number.isSafeInteger(counter) || counter < 1) throw new TypeError('contador no válido');
  const k = await deriveSubkey(mk, LABELS.prefs);
  try {
    const env = await sealJson(k, { counter, prefs }, AAD.prefs(userId, counter));
    return concatBytes(u64be(counter), env);
  } finally {
    memzero(k);
  }
}

export async function decryptPrefs(
  mk: Uint8Array,
  userId: Id,
  encPrefs: Uint8Array,
): Promise<{ counter: number; prefs: unknown }> {
  if (encPrefs.byteLength < 9)
    throw new CryptoError('invalid_envelope', 'enc_prefs demasiado corto');
  const view = new DataView(encPrefs.buffer, encPrefs.byteOffset, 8);
  const counter = Number(view.getBigUint64(0));
  if (!Number.isSafeInteger(counter) || counter < 1) {
    throw new CryptoError('invalid_envelope', 'contador de enc_prefs no válido');
  }
  const k = await deriveSubkey(mk, LABELS.prefs);
  try {
    const out = (await openJson(k, encPrefs.subarray(8), AAD.prefs(userId, counter))) as {
      counter?: unknown;
      prefs?: unknown;
    };
    if (!out || out.counter !== counter) {
      throw new CryptoError('context_mismatch', 'contador de enc_prefs incoherente');
    }
    return { counter, prefs: out.prefs };
  } finally {
    memzero(k);
  }
}

/**
 * Datos locales del dispositivo (change 12): índice de nombres y actividad reciente guardados en
 * IndexedDB, nunca en claro. K_local = HKDF(MK, "fd/v1/local"), AAD
 * `fd/v1/local ‖ 0 ‖ userId ‖ utf8(purpose)`: un registro no se abre con otra cuenta ni con otro uso.
 * Nunca sale del navegador.
 */
export async function encryptLocal(
  mk: Uint8Array,
  userId: Id,
  purpose: LocalPurpose,
  value: unknown,
): Promise<Bytes> {
  if (!LOCAL_PURPOSES.includes(purpose)) throw new TypeError('uso local no válido');
  const k = await deriveSubkey(mk, LABELS.local);
  try {
    return await sealJson(k, value, AAD.local(userId, purpose));
  } finally {
    memzero(k);
  }
}

export async function decryptLocal(
  mk: Uint8Array,
  userId: Id,
  purpose: LocalPurpose,
  envelope: Uint8Array,
): Promise<unknown> {
  if (!LOCAL_PURPOSES.includes(purpose)) throw new TypeError('uso local no válido');
  const k = await deriveSubkey(mk, LABELS.local);
  try {
    return await openJson(k, envelope, AAD.local(userId, purpose));
  } finally {
    memzero(k);
  }
}
