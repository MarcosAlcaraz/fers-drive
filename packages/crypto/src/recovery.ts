import { base32crockford } from '@scure/base';
import { type Bytes, concatBytes, constantTimeEqual, memzero, utf8 } from './bytes.js';
import { CryptoError } from './errors.js';
import { LABELS, deriveSubkey } from './hkdf.js';
import { randomBytes } from './rng.js';
import { getSodium } from './sodium.js';

/**
 * Clave de recuperación (RK): 128 bits aleatorios + checksum de 32 bits
 * (primeros 4 bytes de BLAKE2b-128("fd/v1/rk-check" ‖ 0x00 ‖ RK)). Los 20 bytes se codifican en Crockford base32
 * (exactamente 32 caracteres) en 8 grupos de 4: `FDRK-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`.
 */
export const RECOVERY_KEY_BYTES = 16;
const CHECKSUM_BYTES = 4;
const PREFIX = 'FDRK';
const CHECK_LABEL = utf8('fd/v1/rk-check\u0000');

async function checksum(rk: Uint8Array): Promise<Bytes> {
  const sodium = await getSodium();
  const h = sodium.crypto_generichash(16, concatBytes(CHECK_LABEL, rk), null);
  return h.slice(0, CHECKSUM_BYTES) as Bytes;
}

export function generateRecoveryKey(): Bytes {
  return randomBytes(RECOVERY_KEY_BYTES);
}

export async function formatRecoveryKey(rk: Uint8Array): Promise<string> {
  if (rk.byteLength !== RECOVERY_KEY_BYTES) throw new CryptoError('invalid_recovery_key');
  const body = base32crockford.encode(concatBytes(rk, await checksum(rk)));
  const groups = body.match(/.{4}/g) ?? [];
  return [PREFIX, ...groups].join('-');
}

/**
 * Normaliza lo que teclea el usuario: mayúsculas, sin espacios ni guiones, prefijo `FDRK`
 * opcional y sustituciones de Crockford (O→0, I/L→1). Devuelve los 32 caracteres o lanza.
 */
export function normalizeRecoveryKey(input: string): string {
  let s = input.toUpperCase().replace(/[\s\-_.]/g, '');
  if (s.startsWith(PREFIX) && s.length === PREFIX.length + 32) s = s.slice(PREFIX.length);
  s = s.replace(/O/g, '0').replace(/[IL]/g, '1');
  if (!/^[0-9ABCDEFGHJKMNPQRSTVWXYZ]{32}$/.test(s)) {
    throw new CryptoError('invalid_recovery_key', 'formato de clave de recuperación inválido');
  }
  return s;
}

/** Normaliza, decodifica y valida el checksum. Devuelve los 16 bytes de la RK. */
export async function parseRecoveryKey(input: string): Promise<Bytes> {
  const decoded = base32crockford.decode(normalizeRecoveryKey(input));
  const rk = decoded.slice(0, RECOVERY_KEY_BYTES) as Bytes;
  const ok = constantTimeEqual(decoded.subarray(RECOVERY_KEY_BYTES), await checksum(rk));
  memzero(decoded);
  if (!ok) {
    memzero(rk);
    throw new CryptoError('recovery_checksum', 'checksum de la clave de recuperación incorrecto');
  }
  return rk;
}

export interface RecoveryKeys {
  /** El servidor guarda sha256(recAuth). */
  recAuth: Bytes;
  /** Envuelve la MK (`wrapped_mk_rec`). */
  kekRec: Bytes;
}

export async function deriveRecoveryKeys(rk: Uint8Array): Promise<RecoveryKeys> {
  if (rk.byteLength !== RECOVERY_KEY_BYTES) throw new CryptoError('invalid_recovery_key');
  const [recAuth, kekRec] = await Promise.all([
    deriveSubkey(rk, LABELS.recAuth),
    deriveSubkey(rk, LABELS.recKek),
  ]);
  return { recAuth, kekRec };
}
