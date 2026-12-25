import { z } from 'zod';

/**
 * Binarios en JSON: base64url sin relleno (RFC 4648 §5). Implementación con `atob`/`btoa`, que
 * existen en Node 22 y en los navegadores, para no añadir dependencias a `@fers-drive/shared`.
 */
export function toBase64Url(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const BASE64URL_RE = /^[A-Za-z0-9_-]*$/;

export function fromBase64Url(text: string): Uint8Array<ArrayBuffer> {
  if (!BASE64URL_RE.test(text) || text.length % 4 === 1) throw new TypeError('invalid base64url');
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** Longitud en caracteres base64url sin relleno de `n` bytes. */
const encodedLength = (n: number) => Math.ceil((n * 4) / 3);

/**
 * Esquema zod de un binario en base64url: valida el formato y la longitud en bytes (exacta o
 * rango) y lo transforma en `Uint8Array`.
 */
export function b64Bytes(opts: { length: number } | { min: number; max: number }) {
  const min = 'length' in opts ? opts.length : opts.min;
  const max = 'length' in opts ? opts.length : opts.max;
  return z
    .string()
    .max(encodedLength(max))
    .regex(BASE64URL_RE)
    .transform((value, ctx) => {
      try {
        const bytes = fromBase64Url(value);
        if (bytes.length < min || bytes.length > max) {
          ctx.addIssue({ code: 'custom', message: 'invalid length' });
          return z.NEVER;
        }
        return bytes;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'invalid base64url' });
        return z.NEVER;
      }
    });
}
