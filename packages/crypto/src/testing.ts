/**
 * SOLO PRUEBAS — `@fers-drive/crypto/testing`. Nunca importar desde código de producción.
 * Permite sustituir el CSPRNG por una fuente determinista para reproducir vectores byte a byte.
 */
import { type Bytes, concatBytes, u64be, utf8 } from './bytes.js';
import { type RandomSource, __setRandomSourceForTests } from './rng.js';
import { getSodium } from './sodium.js';

export { type RandomSource, __setRandomSourceForTests };

/**
 * Fuente determinista: bloque k = randombytes_buf_deterministic(n, BLAKE2b-256(seed ‖ u64be(k))).
 * Requiere libsodium inicializado (de ahí que sea asíncrona).
 */
export async function deterministicRandom(seed: string): Promise<RandomSource> {
  const sodium = await getSodium();
  const seedBytes = utf8(seed);
  let counter = 0;
  return (length: number): Bytes => {
    const s = sodium.crypto_generichash(32, concatBytes(seedBytes, u64be(counter++)), null);
    return sodium.randombytes_buf_deterministic(length, s) as Bytes;
  };
}

/** Ejecuta `fn` con la fuente determinista `seed` y restaura el CSPRNG al terminar. */
export async function withDeterministicRandom<T>(seed: string, fn: () => Promise<T>): Promise<T> {
  const restore = __setRandomSourceForTests(await deterministicRandom(seed));
  try {
    return await fn();
  } finally {
    restore();
  }
}
