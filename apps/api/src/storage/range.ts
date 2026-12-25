import type { ByteRange } from './backend.js';

/**
 * Interpreta una cabecera `Range` (RFC 9110 §14) para un objeto de `size` bytes.
 * - `null`: sin Range, sintaxis no admitida o varios rangos → se responde 200 con todo.
 * - `'unsatisfiable'`: rango válido fuera del objeto → 416.
 * - Un rango inclusivo recortado al tamaño → 206.
 */
export function parseRange(
  header: string | undefined,
  size: number,
): ByteRange | 'unsatisfiable' | null {
  if (header === undefined) return null;
  const m = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  if (a === '') {
    // Sufijo: los últimos n bytes.
    const n = Number(b);
    if (n === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - n), end: size - 1 };
  }
  const start = Number(a);
  const end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
  if (b !== '' && Number(b) < start) return null; // rango inválido: se ignora (RFC 9110 §14.1.1)
  if (start >= size) return 'unsatisfiable';
  return { start, end };
}
