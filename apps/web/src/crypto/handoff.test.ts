// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { randomBytes, sealAppHandoff } from '@fers-drive/crypto';
import { memoryDeviceStore } from './device-store';
import { CryptoService } from './service';

const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const OTHER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c';
const ORIGIN = 'https://drive.example.com';

/** Cuenta recién creada: material del servidor y la MK (que solo se conoce abriéndola aquí). */
async function account() {
  const maker = new CryptoService(memoryDeviceStore());
  const pw = await maker.ops.newPasswordKeys({ password: 'una frase larga de prueba' });
  const { rk } = await maker.ops.newRecoveryKey({});
  const rec = await maker.ops.recoveryKeysFromHandle({ rk });
  const m = await maker.ops.createAccount({
    kekPw: pw.kek,
    kekRec: rec.kek,
    userId: USER,
    keyVersion: 1,
    rootNodeId: OTHER,
    rootName: 'Mi unidad',
  });
  const mk = (maker as unknown as { account: { mk: Uint8Array } }).account.mk.slice();
  return { mk, identity: { ...m, keyVersion: 1 } };
}

describe('entrega de claves de la app al worker', () => {
  it('abre la cuenta una sola vez y rechaza lo que no es de esta sesión', async () => {
    const { mk, identity } = await account();
    let now = 0;
    const s = new CryptoService(memoryDeviceStore(), { origin: ORIGIN, now: () => now });
    const nonce = randomBytes(32);
    const seal = (pk: Uint8Array, over = {}, key = mk) =>
      sealAppHandoff(pk, { nonce, origin: ORIGIN, userId: USER, ...over }, key);
    const accept = (sealed: Uint8Array) =>
      s.ops.acceptHandoff({ sealed, nonce, userId: USER, identity });
    const locked = async () =>
      expect(await s.ops.accountStatus({})).toEqual({ userId: null, identity: false });

    // Sin haberla pedido.
    await expect(accept(new Uint8Array(212))).rejects.toMatchObject({ code: 'no_handoff' });

    const { pk } = await s.ops.beginHandoff({});
    const sealed = await seal(pk);
    expect(await accept(sealed)).toEqual({ userId: USER });
    expect(await s.ops.accountStatus({})).toEqual({ userId: USER, identity: true });
    await expect(accept(sealed)).rejects.toMatchObject({ code: 'no_handoff' });

    // Otro origen, otro nonce, otro usuario u otra MK: nada queda abierto y la clave se gasta.
    for (const [over, key, code] of [
      [{ origin: 'https://otro.example.com' }, mk, 'context_mismatch'],
      [{ nonce: randomBytes(32) }, mk, 'context_mismatch'],
      [{ userId: OTHER }, mk, 'context_mismatch'],
      [{}, randomBytes(32), 'decrypt_failed'],
    ] as const) {
      const begin = await s.ops.beginHandoff({});
      await expect(accept(await seal(begin.pk, over, key))).rejects.toMatchObject({ code });
      await locked();
      await expect(accept(await seal(begin.pk))).rejects.toMatchObject({ code: 'no_handoff' });
    }

    // Una clave efímera anterior, caducada o borrada con `wipe`.
    const old = await s.ops.beginHandoff({});
    await s.ops.beginHandoff({});
    await expect(accept(await seal(old.pk))).rejects.toMatchObject({ code: 'decrypt_failed' });
    const late = await s.ops.beginHandoff({});
    now += 60_001;
    await expect(accept(await seal(late.pk))).rejects.toMatchObject({ code: 'no_handoff' });
    const wiped = await s.ops.beginHandoff({});
    await s.ops.wipe({});
    await expect(accept(await seal(wiped.pk))).rejects.toMatchObject({ code: 'no_handoff' });
  });
});
