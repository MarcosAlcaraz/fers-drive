/**
 * Créditos obligatorios del software (AGPLv3, término adicional 7(b); ver
 * LICENSE-ADDITIONAL-TERMS.md). No forman parte de la marca configurable: ni el entorno ni la
 * base de datos pueden cambiarlos.
 */
export const ATTRIBUTION = Object.freeze({
  software: "Fer's Drive",
  author: 'Fernando Alcaraz',
  url: 'https://github.com/MarcosAlcaraz',
} as const);

export type Attribution = typeof ATTRIBUTION;

/**
 * Repositorio público de referencia (AGPLv3 §13). «Acerca de» lo enlaza como versión sin
 * modificar cuando la instancia no configura `FD_SOURCE_URL`; una instancia con cambios propios
 * debe publicar su código y fijar `FD_SOURCE_URL`.
 */
export const UPSTREAM_SOURCE_URL = 'https://github.com/MarcosAlcaraz/fers-drive';
