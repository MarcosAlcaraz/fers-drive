import type { Bytes } from './bytes.js';

/** Fuente de aleatoriedad: devuelve `length` bytes. */
export type RandomSource = (length: number) => Bytes;

const MAX_GET_RANDOM = 65536;

const systemRandom: RandomSource = (length) => {
  const out = new Uint8Array(length);
  for (let offset = 0; offset < length; offset += MAX_GET_RANDOM) {
    globalThis.crypto.getRandomValues(
      out.subarray(offset, Math.min(length, offset + MAX_GET_RANDOM)),
    );
  }
  return out;
};

let source: RandomSource = systemRandom;

/** Bytes aleatorios del CSPRNG del sistema (`crypto.getRandomValues`). */
export function randomBytes(length: number): Bytes {
  if (!Number.isInteger(length) || length < 0) throw new RangeError('longitud inválida');
  const out = source(length);
  if (out.byteLength !== length) throw new Error('fuente aleatoria inválida');
  return out;
}

type EnvLike = Record<string, unknown> | undefined;

/** @internal Decide si un entorno es de pruebas (función pura, para poder probarla). */
export function isTestEnvironmentFrom(processEnv: EnvLike, metaEnv: EnvLike): boolean {
  if (processEnv && (processEnv.VITEST || processEnv.NODE_ENV === 'test')) return true;
  // En Vitest browser mode no hay `process`; Vite fija `import.meta.env.MODE = 'test'`
  // (y 'production' en los builds).
  return Boolean(metaEnv && (metaEnv.VITEST || metaEnv.MODE === 'test'));
}

/** Entorno de pruebas: Vitest (Node o navegador) o NODE_ENV=test. */
export function isTestEnvironment(): boolean {
  const processEnv = (globalThis as { process?: { env?: Record<string, unknown> } }).process?.env;
  const metaEnv = (import.meta as { env?: Record<string, unknown> }).env;
  return isTestEnvironmentFrom(processEnv, metaEnv);
}

/**
 * SOLO PRUEBAS. Sustituye la fuente aleatoria para generar vectores deterministas.
 * No se exporta desde `@fers-drive/crypto`; vive en `@fers-drive/crypto/testing` (que no se
 * compila para producción) y lanza fuera de un entorno de pruebas.
 * Devuelve una función que restaura la fuente del sistema.
 */
export function __setRandomSourceForTests(next: RandomSource | null): () => void {
  if (next && !isTestEnvironment()) {
    throw new Error('el RNG solo se puede sustituir en un entorno de pruebas');
  }
  source = next ?? systemRandom;
  return () => {
    source = systemRandom;
  };
}
