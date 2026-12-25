import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { toHex } from '../src/bytes.js';
import { CryptoError } from '../src/errors.js';
import {
  KDF_FLOOR,
  KDF_V1,
  type KdfParams,
  argon2id,
  assertKdfParams,
  derivePasswordKeys,
  kdfNeedsUpgrade,
  newKdfParams,
} from '../src/kdf.js';
import {
  deriveRecoveryKeys,
  formatRecoveryKey,
  generateRecoveryKey,
  normalizeRecoveryKey,
  parseRecoveryKey,
} from '../src/recovery.js';

const salt = new Uint8Array(16).fill(7);
const code = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as CryptoError).code;
  }
  return 'ok';
};

describe('KDF de contraseña', () => {
  it('parámetros v1 por defecto con salt aleatorio de 16 B', () => {
    const p = newKdfParams();
    expect(p).toMatchObject({ alg: 'argon2id13', memKiB: 65536, iterations: 3, parallelism: 1 });
    expect(p.salt.byteLength).toBe(16);
    expect(toHex(newKdfParams().salt)).not.toBe(toHex(p.salt));
  });

  it('rechaza parámetros bajo el suelo, por encima del techo o no soportados', () => {
    const ok: KdfParams = { ...KDF_V1, salt };
    expect(code(() => assertKdfParams(ok))).toBe('ok');
    expect(code(() => assertKdfParams({ ...ok, memKiB: KDF_FLOOR.memKiB - 1 }))).toBe(
      'kdf_below_floor',
    );
    expect(code(() => assertKdfParams({ ...ok, iterations: 2 }))).toBe('kdf_below_floor');
    expect(code(() => assertKdfParams({ ...ok, salt: new Uint8Array(8) }))).toBe('kdf_below_floor');
    expect(code(() => assertKdfParams({ ...ok, memKiB: 4 * 1024 * 1024 }))).toBe('kdf_above_limit');
    expect(code(() => assertKdfParams({ ...ok, iterations: 100 }))).toBe('kdf_above_limit');
    expect(code(() => assertKdfParams({ ...ok, parallelism: 4 as 1 }))).toBe('kdf_unsupported');
    expect(code(() => assertKdfParams({ ...ok, alg: 'scrypt' as 'argon2id13' }))).toBe(
      'kdf_unsupported',
    );
    expect(code(() => assertKdfParams({ ...ok, memKiB: 65536.5 }))).toBe('kdf_unsupported');
  });

  it('no deriva con parámetros rebajados (servidor malicioso)', async () => {
    await expect(derivePasswordKeys('x', { ...KDF_V1, memKiB: 1024, salt })).rejects.toMatchObject({
      code: 'kdf_below_floor',
    });
    await expect(argon2id('x', { ...KDF_V1, iterations: 1, salt })).rejects.toBeInstanceOf(
      CryptoError,
    );
  });

  it('authKey y KEK_pw son distintas, deterministas y dependen de salt y contraseña', async () => {
    const p: KdfParams = { ...KDF_V1, salt };
    const a = await derivePasswordKeys('contraseña larga 1', p);
    const b = await derivePasswordKeys('contraseña larga 1', p);
    const c = await derivePasswordKeys('contraseña larga 2', p);
    const d = await derivePasswordKeys('contraseña larga 1', {
      ...p,
      salt: new Uint8Array(16).fill(8),
    });
    expect(toHex(a.authKey)).toBe(toHex(b.authKey));
    expect(toHex(a.authKey)).not.toBe(toHex(a.kekPw));
    expect(toHex(a.authKey)).not.toBe(toHex(c.authKey));
    expect(toHex(a.kekPw)).not.toBe(toHex(d.kekPw));
  }, 30_000);

  it('marca para re-derivar parámetros antiguos', () => {
    expect(kdfNeedsUpgrade({ ...KDF_V1, salt })).toBe(false);
    expect(kdfNeedsUpgrade({ ...KDF_V1, memKiB: 32768, salt })).toBe(true);
  });
});

describe('Clave de recuperación', () => {
  it('formato FDRK con 8 grupos de 4 y vuelta atrás', async () => {
    const rk = generateRecoveryKey();
    const text = await formatRecoveryKey(rk);
    expect(text).toMatch(/^FDRK(-[0-9A-HJKMNP-TV-Z]{4}){8}$/);
    expect(toHex(await parseRecoveryKey(text))).toBe(toHex(rk));
  });

  it('tolera minúsculas, espacios, sin prefijo y confusiones O/0, I/L/1', async () => {
    const rk = generateRecoveryKey();
    const text = await formatRecoveryKey(rk);
    const body = text.slice(5).replace(/-/g, '');
    const variants = [
      text.toLowerCase(),
      body,
      body.match(/.{4}/g)!.join(' '),
      text.replace(/0/g, 'O').replace(/1/g, 'l'),
      text.replace(/1/g, 'I'),
    ];
    for (const v of variants) expect(toHex(await parseRecoveryKey(v))).toBe(toHex(rk));
  });

  it('rechaza checksum erróneo, longitud incorrecta y caracteres inválidos', async () => {
    const text = await formatRecoveryKey(generateRecoveryKey());
    const chars = text.split('');
    const i = chars.length - 1;
    chars[i] = chars[i] === 'A' ? 'B' : 'A';
    await expect(parseRecoveryKey(chars.join(''))).rejects.toMatchObject({
      code: 'recovery_checksum',
    });
    await expect(parseRecoveryKey(text.slice(0, -1))).rejects.toMatchObject({
      code: 'invalid_recovery_key',
    });
    expect(() => normalizeRecoveryKey(text.replace(/.$/, 'U'))).toThrow(CryptoError);
  });

  it('cualquier sustitución de un carácter se detecta (fast-check)', async () => {
    const rk = generateRecoveryKey();
    const body = (await formatRecoveryKey(rk)).slice(5).replace(/-/g, '');
    const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 31 }),
        fc.integer({ min: 1, max: 31 }),
        async (pos, shift) => {
          const ch = alphabet[(alphabet.indexOf(body[pos]!) + shift) % 32]!;
          const mutated = body.slice(0, pos) + ch + body.slice(pos + 1);
          await expect(parseRecoveryKey(mutated)).rejects.toBeInstanceOf(CryptoError);
        },
      ),
      { numRuns: 200 },
    );
  });

  it('el parser nunca lanza errores que no sean CryptoError (fuzzing)', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 60 }), async (s) => {
        try {
          await parseRecoveryKey(s);
        } catch (e) {
          expect(e).toBeInstanceOf(CryptoError);
        }
      }),
      { numRuns: 300 },
    );
  });

  it('recAuth y KEK_rec distintas', async () => {
    const k = await deriveRecoveryKeys(generateRecoveryKey());
    expect(toHex(k.recAuth)).not.toBe(toHex(k.kekRec));
    await expect(deriveRecoveryKeys(new Uint8Array(15))).rejects.toBeInstanceOf(CryptoError);
  });
});

describe('medición', () => {
  it('Argon2id v1 (64 MiB, t = 3): tiempo en este entorno', async () => {
    const p: KdfParams = { ...KDF_V1, salt };
    await argon2id('calentamiento', p);
    const runs: number[] = [];
    for (let i = 0; i < 3; i++) {
      const t = performance.now();
      await argon2id(`medición ${i}`, p);
      runs.push(performance.now() - t);
    }
    const where =
      typeof (globalThis as { window?: unknown }).window === 'undefined'
        ? 'node'
        : globalThis.navigator.userAgent;
    console.info(
      `[argon2id] 64 MiB t=3 p=1: ${runs.map((r) => r.toFixed(0)).join(' / ')} ms (${where})`,
    );
    expect(runs.length).toBe(3);
  }, 60_000);
});
