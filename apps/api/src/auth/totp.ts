import { Secret, TOTP } from 'otpauth';
import { decryptAtRest, encryptAtRest } from './primitives.js';

/**
 * TOTP (RFC 6238: SHA-1, 6 dígitos, 30 s, ventana ±1). El secreto es una credencial del servidor
 * (no forma parte del E2E, §2.2) y se guarda cifrado con `FD_TOTP_ENC_KEY`. Cada código solo se
 * acepta una vez: se recuerda el último paso usado y se rechazan pasos iguales o anteriores.
 */
const PERIOD = 30;
const CONTEXT = 'fd/totp-secret/v1';

export function newTotpSecret(): string {
  return new Secret({ size: 20 }).base32;
}

export function totpUri(secret: string, issuer: string, username: string): string {
  return new TOTP({
    issuer,
    label: username,
    secret: Secret.fromBase32(secret),
    algorithm: 'SHA1',
    digits: 6,
    period: PERIOD,
  }).toString();
}

export function encryptTotpSecret(key: Buffer, secret: string): Buffer {
  return encryptAtRest(key, secret, CONTEXT);
}

export function decryptTotpSecret(key: Buffer, data: Buffer): string {
  return decryptAtRest(key, data, CONTEXT);
}

/**
 * Devuelve el paso aceptado o `null`. `lastStep` es el último paso ya usado: un código de ese paso
 * o anterior se rechaza aunque sea correcto.
 */
export function verifyTotp(
  secret: string,
  code: string,
  lastStep: number | null,
  now = Date.now(),
): number | null {
  if (!/^\d{6}$/.test(code)) return null;
  const counter = TOTP.counter({ period: PERIOD, timestamp: now });
  const delta = TOTP.validate({
    token: code,
    secret: Secret.fromBase32(secret),
    algorithm: 'SHA1',
    digits: 6,
    period: PERIOD,
    timestamp: now,
    window: 1,
    afterCounter: lastStep ?? undefined,
  });
  return delta === null ? null : counter + delta;
}

/** Solo para pruebas y la CLI de diagnóstico: genera el código de un paso. */
export function generateTotp(secret: string, timestamp = Date.now()): string {
  return TOTP.generate({ secret: Secret.fromBase32(secret), period: PERIOD, timestamp });
}
