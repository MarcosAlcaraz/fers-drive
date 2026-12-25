import { z } from 'zod';

/**
 * Derivados de una versión (change 13, D-028): miniatura de 256 px y vista previa de 1024 px,
 * generadas en el navegador y cifradas con una clave derivada de la CVK. El servidor solo ve su
 * tamaño (y que existen); los guarda como objetos propios ligados a la versión.
 */
export const derivativeKindSchema = z.enum(['thumb', 'preview']);
export type DerivativeKindWire = z.infer<typeof derivativeKindSchema>;

/**
 * Claro relleno máximo de cada derivado: Padmé(4 + imagen máxima de 256 KiB / 2 MiB). Mismos
 * valores que `derivativeMaxPadded` de `@fers-drive/crypto` (lo comprueba una prueba).
 */
export const DERIVATIVE_MAX_PLAIN_BYTES: Readonly<Record<DerivativeKindWire, number>> = {
  thumb: 270_336,
  preview: 2_162_688,
};

/** Tamaño cifrado máximo aceptado por el servidor para cada derivado. */
export function derivativeMaxCipherBytes(kind: DerivativeKindWire): number {
  const plain = DERIVATIVE_MAX_PLAIN_BYTES[kind];
  // Formato v1 (§3.2): cabecera de 64 B y 28 B por trozo de 1 MiB (sin importar upload.ts: ciclo).
  return 64 + plain + 28 * Math.max(1, Math.ceil(plain / 2 ** 20));
}

/** Derivados que existen para una versión (en `GET /api/nodes/:id/versions` y en los enlaces). */
export const derivativeListSchema = z.array(derivativeKindSchema);
