import { type Bytes, memzero, utf8 } from './bytes.js';
import { CryptoError } from './errors.js';
import { LABELS, deriveSubkey } from './hkdf.js';
import { randomBytes } from './rng.js';
import { getSodium } from './sodium.js';

/** Parámetros de Argon2id guardados por usuario (`kdf_*` en BD). */
export interface KdfParams {
  alg: 'argon2id13';
  /** Memoria en KiB. */
  memKiB: number;
  iterations: number;
  parallelism: 1;
  salt: Uint8Array;
}

/** Parámetros v1 (§4): 64 MiB, t = 3, p = 1, salt 16 B. */
export const KDF_V1 = {
  alg: 'argon2id13',
  memKiB: 64 * 1024,
  iterations: 3,
  parallelism: 1,
} as const;

/** Suelo codificado en el cliente: rechaza rebajas servidas por un servidor malicioso. */
export const KDF_FLOOR = { memKiB: 64 * 1024, iterations: 3, saltBytes: 16 } as const;

/** Techo para que un servidor malicioso no bloquee el navegador con parámetros absurdos. */
export const KDF_LIMIT = { memKiB: 1024 * 1024, iterations: 16 } as const;

export function newKdfParams(): KdfParams {
  return { ...KDF_V1, salt: randomBytes(KDF_FLOOR.saltBytes) };
}

/** Lanza `CryptoError('kdf_below_floor'|...)` si los parámetros no son aceptables. */
export function assertKdfParams(params: KdfParams): void {
  if (params.alg !== 'argon2id13' || params.parallelism !== 1) {
    throw new CryptoError('kdf_unsupported', 'KDF no soportado');
  }
  if (!(params.salt instanceof Uint8Array) || params.salt.byteLength !== KDF_FLOOR.saltBytes) {
    throw new CryptoError('kdf_below_floor', 'salt de longitud inválida');
  }
  if (!Number.isInteger(params.memKiB) || !Number.isInteger(params.iterations)) {
    throw new CryptoError('kdf_unsupported', 'parámetros no enteros');
  }
  if (params.memKiB < KDF_FLOOR.memKiB || params.iterations < KDF_FLOOR.iterations) {
    throw new CryptoError('kdf_below_floor', 'parámetros por debajo del suelo');
  }
  if (params.memKiB > KDF_LIMIT.memKiB || params.iterations > KDF_LIMIT.iterations) {
    throw new CryptoError('kdf_above_limit', 'parámetros por encima del límite');
  }
}

/** Indica si conviene re-derivar (parámetros guardados inferiores a los actuales, §2.2.5). */
export function kdfNeedsUpgrade(params: KdfParams): boolean {
  return params.memKiB < KDF_V1.memKiB || params.iterations < KDF_V1.iterations;
}

/** Normalización de contraseñas: Unicode NFC y UTF-8 (misma contraseña en cualquier sistema). */
export function passwordBytes(password: string): Bytes {
  return utf8(password.normalize('NFC'));
}

/** Argon2id (libsodium `crypto_pwhash`, ALG_ARGON2ID13) → 32 bytes. Aplica suelo y techo. */
export async function argon2id(password: string | Uint8Array, params: KdfParams): Promise<Bytes> {
  assertKdfParams(params);
  const sodium = await getSodium();
  const pw = typeof password === 'string' ? passwordBytes(password) : password;
  try {
    return sodium.crypto_pwhash(
      32,
      pw,
      params.salt,
      params.iterations,
      params.memKiB * 1024,
      sodium.crypto_pwhash_ALG_ARGON2ID13,
    ) as Bytes;
  } finally {
    if (typeof password === 'string') memzero(pw);
  }
}

export interface PasswordKeys {
  /** Se envía al servidor en el login (el servidor guarda argon2id(authKey)). */
  authKey: Bytes;
  /** Nunca sale del worker; envuelve la MK. */
  kekPw: Bytes;
}

/** contraseña → Argon2id → PRK_pw → HKDF `fd/v1/auth` y `fd/v1/pw-kek`. PRK_pw se borra. */
export async function derivePasswordKeys(
  password: string,
  params: KdfParams,
): Promise<PasswordKeys> {
  const prk = await argon2id(password, params);
  try {
    const [authKey, kekPw] = await Promise.all([
      deriveSubkey(prk, LABELS.auth),
      deriveSubkey(prk, LABELS.pwKek),
    ]);
    return { authKey, kekPw };
  } finally {
    memzero(prk);
  }
}
