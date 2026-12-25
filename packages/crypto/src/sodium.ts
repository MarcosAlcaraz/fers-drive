/**
 * Carga perezosa y única de libsodium (variante sumo: Argon2id, XChaCha20-Poly1305, sealed box,
 * Ed25519, BLAKE2b). Solo se descarga/compila cuando alguna operación lo necesita.
 */
import type sodiumDefault from 'libsodium-wrappers-sumo';

export type Sodium = typeof sodiumDefault;

let loading: Promise<Sodium> | null = null;
let loaded: Sodium | null = null;

export function getSodium(): Promise<Sodium> {
  if (loaded) return Promise.resolve(loaded);
  loading ??= import('libsodium-wrappers-sumo').then(async (mod) => {
    const sodium = (mod.default ?? mod) as Sodium;
    await sodium.ready;
    loaded = sodium;
    return sodium;
  });
  return loading;
}

/** Inicializa libsodium por adelantado (p. ej. al arrancar el worker). */
export async function initCrypto(): Promise<void> {
  await getSodium();
}
