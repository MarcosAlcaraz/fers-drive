import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPublicKey,
  randomBytes,
  timingSafeEqual,
  verify as cryptoVerify,
} from 'node:crypto';
import { hash as argon2Hash, verify as argon2Verify } from '@node-rs/argon2';
import { toBase64Url } from '@fers-drive/shared';
import { HttpError } from '../http.js';

/**
 * Primitivas del servidor (solo Node `crypto` y @node-rs/argon2, librerías auditadas). El servidor
 * nunca ve contraseñas ni claves de usuario: solo `authKey` (derivada en el cliente) y `recAuth`.
 */

/** Hash de authKey (§4): argon2id m = 19 MiB, t = 2, p = 1. */
export const AUTH_HASH_OPTIONS = { memoryCost: 19 * 1024, timeCost: 2, parallelism: 1 } as const;

/**
 * Entrada del hash: authKey en base64url (ASCII). `verify` de @node-rs/argon2 2.x convierte la
 * contraseña a texto UTF-8 y falla con bytes arbitrarios («invalid utf-8 sequence»), así que se
 * hashea la codificación textual de los 32 bytes; la entropía y el coste son los mismos.
 */
function authKeyInput(authKey: Uint8Array): string {
  return toBase64Url(authKey);
}

/**
 * Turno de Argon2 (D-033): cada hash o verificación ocupa un hilo del pool de libuv (compartido con
 * el sistema de archivos, DNS y zlib) y 19 MiB durante ~50-100 ms. Como mucho `max` a la vez; las
 * siguientes esperan en una cola corta y, si se llena o la espera pasa de `waitMs`, reciben 503
 * `server_busy` con `retryAfter`, sin tocar el disco ni la memoria.
 */
export class Argon2Gate {
  private active = 0;
  private readonly queue: Array<{ resolve: () => void; timer: ReturnType<typeof setTimeout> }> = [];

  constructor(
    private opts: { max: number; queue: number; waitMs: number } = {
      max: 2,
      queue: 32,
      waitMs: 5_000,
    },
  ) {}

  configure(opts: Partial<{ max: number; queue: number; waitMs: number }>): void {
    this.opts = { ...this.opts, ...opts };
  }

  get inUse(): number {
    return this.active;
  }

  get waiting(): number {
    return this.queue.length;
  }

  private busy(): never {
    throw new HttpError(503, 'server_busy', {
      retryAfter: Math.max(1, Math.ceil(this.opts.waitMs / 1000)),
    });
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.opts.max) {
      if (this.queue.length >= this.opts.queue) this.busy();
      await new Promise<void>((resolve, rejectWait) => {
        const entry = {
          resolve,
          timer: setTimeout(() => {
            const i = this.queue.indexOf(entry);
            if (i >= 0) this.queue.splice(i, 1);
            try {
              this.busy();
            } catch (error) {
              rejectWait(error as Error);
            }
          }, this.opts.waitMs),
        };
        this.queue.push(entry);
      });
    } else {
      this.active++;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) {
        // El turno pasa directamente al siguiente (sin bajar `active`).
        clearTimeout(next.timer);
        next.resolve();
      } else {
        this.active--;
      }
    }
  }
}

/** Turno global del proceso (se configura al arrancar con `FD_ARGON2_CONCURRENCY`). */
export const argon2Gate = new Argon2Gate();

export function hashAuthKey(authKey: Uint8Array): Promise<string> {
  return argon2Gate.run(() => argon2Hash(authKeyInput(authKey), AUTH_HASH_OPTIONS));
}

let dummyHash: Promise<string> | undefined;

/**
 * Verifica authKey contra el hash guardado. Sin hash (usuario inexistente o `pending_setup`) se
 * verifica contra un hash ficticio para que el tiempo de respuesta no revele si la cuenta existe.
 */
export async function verifyAuthKey(stored: string | null, authKey: Uint8Array): Promise<boolean> {
  if (!stored) {
    dummyHash ??= argon2Hash(authKeyInput(randomBytes(32)), AUTH_HASH_OPTIONS);
    const dummy = await dummyHash;
    await argon2Gate.run(() => argon2Verify(dummy, authKeyInput(authKey)).catch(() => false));
    return false;
  }
  return argon2Gate.run(async () => {
    try {
      return await argon2Verify(stored, authKeyInput(authKey));
    } catch {
      return false;
    }
  });
}

export function sha256(data: Uint8Array | string): Buffer {
  return createHash('sha256').update(data).digest();
}

export function hmacSha256(key: string | Uint8Array, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

export function safeEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Token aleatorio de 256 bits en base64url (43 caracteres). */
export function randomToken(): { token: string; hash: Buffer } {
  const raw = randomBytes(32);
  const token = toBase64Url(raw);
  return { token, hash: sha256(token) };
}

export function tokenHash(token: string): Buffer {
  return sha256(token);
}

/** AES-256-GCM con `FD_TOTP_ENC_KEY`: `[iv 12][ct][tag 16]`, AAD = etiqueta de contexto. */
export function encryptAtRest(key: Buffer, plaintext: string, context: string): Buffer {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(context, 'utf8'));
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, ct, cipher.getAuthTag()]);
}

export function decryptAtRest(key: Buffer, data: Buffer, context: string): string {
  if (data.length < 28) throw new Error('ciphertext too short');
  const decipher = createDecipheriv('aes-256-gcm', key, data.subarray(0, 12));
  decipher.setAAD(Buffer.from(context, 'utf8'));
  decipher.setAuthTag(data.subarray(data.length - 16));
  return Buffer.concat([
    decipher.update(data.subarray(12, data.length - 16)),
    decipher.final(),
  ]).toString('utf8');
}

/** UUID (16 B) desde su forma textual. */
export function uuidBytes(id: string): Buffer {
  return Buffer.from(id.replace(/-/g, ''), 'hex');
}

/**
 * Comprobación de coherencia en el registro: `pk_sig = Ed25519(pk_sign, "fd/v1/pk" ‖ 0 ‖ userId ‖
 * pk_enc)` (D-017). Los clientes verifican la firma de todos modos antes de usar una clave pública.
 */
export function verifyIdentitySignature(
  userId: string,
  pkEnc: Uint8Array,
  pkSign: Uint8Array,
  sig: Uint8Array,
): boolean {
  try {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: toBase64Url(pkSign) },
      format: 'jwk',
    });
    const message = Buffer.concat([
      Buffer.from('fd/v1/pk\u0000', 'utf8'),
      uuidBytes(userId),
      pkEnc,
    ]);
    return cryptoVerify(null, message, key, sig);
  } catch {
    return false;
  }
}
