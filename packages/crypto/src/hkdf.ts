import { type Bytes, toBytes, utf8 } from './bytes.js';

/**
 * Etiquetas HKDF-SHA256 v1 (salt vacío, contexto en `info`). Cambiar la semántica implica `fd/v2/`.
 */
export const LABELS = {
  auth: 'fd/v1/auth',
  pwKek: 'fd/v1/pw-kek',
  recAuth: 'fd/v1/rec-auth',
  recKek: 'fd/v1/rec-kek',
  mkWrap: 'fd/v1/mk-wrap',
  prefs: 'fd/v1/prefs',
  local: 'fd/v1/local',
  wrap: 'fd/v1/wrap',
  meta: 'fd/v1/meta',
  content: 'fd/v1/content',
  commit: 'fd/v1/commit',
  vmeta: 'fd/v1/vmeta',
  derivThumb: 'fd/v1/deriv/thumb',
  derivPreview: 'fd/v1/deriv/preview',
  linkWrap: 'fd/v1/link/wrap',
  linkAuth: 'fd/v1/link/auth',
  /** Copias del dueño de enlaces y solicitudes (change 11, D-026): solo la MK las abre. */
  ownerWrap: 'fd/v1/owner-wrap',
  /** Secreto del fragmento de una solicitud, derivado de sk_req (no revela sk_req). */
  reqFragment: 'fd/v1/req/fragment',
  /** Clave del título de una solicitud, derivada del secreto del fragmento. */
  reqTitle: 'fd/v1/req/title',
  /** Prueba de que el remitente tiene el fragmento (el servidor guarda solo su SHA-256). */
  reqAuth: 'fd/v1/req/auth',
} as const;

export type HkdfLabel = (typeof LABELS)[keyof typeof LABELS];

/** HKDF-SHA256 (RFC 5869) con WebCrypto. */
export async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  length: number,
): Promise<Bytes> {
  const key = await globalThis.crypto.subtle.importKey('raw', toBytes(ikm), 'HKDF', false, [
    'deriveBits',
  ]);
  const bits = await globalThis.crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: toBytes(salt), info: toBytes(info) },
    key,
    length * 8,
  );
  return new Uint8Array(bits);
}

/** Subclave de 32 bytes con salt vacío y la etiqueta `fd/v1/...` como `info`. */
export function deriveSubkey(ikm: Uint8Array, label: HkdfLabel, length = 32): Promise<Bytes> {
  return hkdfSha256(ikm, new Uint8Array(0), utf8(label), length);
}
