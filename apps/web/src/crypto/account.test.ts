// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { randomBytes } from '@fers-drive/crypto';
import { memoryDeviceStore } from './device-store';
import type { PortLike } from './protocol';
import { CryptoClient, serveCrypto } from './rpc';
import { CryptoService } from './service';

const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ROOT = '0190a1b2-c3d4-7e5f-8a9b-000000000001';

function connect(device = memoryDeviceStore()) {
  const channel = new MessageChannel();
  serveCrypto(channel.port1 as unknown as PortLike, new CryptoService(device));
  const client = new CryptoClient(channel.port2 as unknown as PortLike);
  return { client, device, close: () => (channel.port1.close(), channel.port2.close()) };
}

describe('cuenta en el worker', () => {
  it('registro, login, recarga con deviceKey + sessionSecret y recuperación', async () => {
    const { client, device, close } = connect();
    try {
      // Registro: Argon2id + RK + cuenta; solo salen material envuelto/público y la RK formateada.
      const pw = await client.call('newPasswordKeys', { password: 'una frase larga de prueba' });
      expect(pw.kdf.memKiB).toBe(65536);
      const { rk, display } = await client.call('newRecoveryKey', {});
      expect(display).toMatch(/^FDRK(-[0-9A-Z]{4}){8}$/);
      const rec = await client.call('recoveryKeysFromHandle', { rk });
      const m = await client.call('createAccount', {
        kekPw: pw.kek,
        kekRec: rec.kek,
        userId: USER,
        keyVersion: 1,
        rootNodeId: ROOT,
        rootName: 'Mi unidad',
      });
      expect((await client.call('stats', {})).keys).toBe(0); // KEK y RK liberadas
      expect(
        (
          await client.call('openRoot', {
            nodeId: ROOT,
            wrappedKey: m.rootWrappedKey,
            encMeta: m.rootEncMeta,
          })
        ).name,
      ).toBe('Mi unidad');

      // Sesión guardada en el dispositivo con doble envoltura.
      const secret = randomBytes(32);
      await client.call('persistSession', { sessionSecret: secret });
      expect(device.record?.userId).toBe(USER);
      await client.call('wipe', {});
      expect((await client.call('accountStatus', {})).userId).toBeNull();
      await expect(
        client.call('restoreSession', { sessionSecret: randomBytes(32), userId: USER }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
      await client.call('restoreSession', { sessionSecret: secret, userId: USER });
      expect(await client.call('accountStatus', {})).toEqual({ userId: USER, identity: true });

      // Login: KEK_pw de la misma contraseña abre la MK y la identidad cuadra.
      await client.call('wipe', {});
      const login = await client.call('derivePasswordKeys', {
        password: 'una frase larga de prueba',
        kdf: pw.kdf,
      });
      expect(login.authKey).toEqual(pw.authKey);
      await client.call('openAccount', {
        kek: login.kek,
        kind: 'pw',
        userId: USER,
        wrappedMk: m.wrappedMkPw,
      });
      const identity = {
        keyVersion: 1,
        wrappedSkEnc: m.wrappedSkEnc,
        wrappedSkSign: m.wrappedSkSign,
        pkEnc: m.pkEnc,
        pkSign: m.pkSign,
        pkSig: m.pkSig,
      };
      const { fingerprint } = await client.call('loadIdentity', identity);
      expect(fingerprint).toMatch(/^[0-9A-F]{4}( [0-9A-F]{4}){11}$/);
      // Un servidor que cambia la clave pública es detectado.
      const evil = new Uint8Array(m.pkEnc);
      evil[0]! ^= 1;
      await expect(client.call('loadIdentity', { ...identity, pkEnc: evil })).rejects.toMatchObject(
        { code: 'identity_mismatch' },
      );

      // Recuperación: la RK tecleada (con minúsculas y espacios) abre la misma MK.
      await client.call('wipe', {});
      const typed = display.toLowerCase().replace(/-/g, ' ');
      const r = await client.call('deriveRecoveryKeys', { recoveryKey: typed });
      expect(r.recAuth).toEqual(rec.recAuth);
      await client.call('openAccount', {
        kek: r.kek,
        kind: 'rec',
        userId: USER,
        wrappedMk: m.wrappedMkRec,
      });
      const pw2 = await client.call('newPasswordKeys', { password: 'otra frase larga distinta' });
      const { wrappedMk } = await client.call('rewrapMasterKey', { kek: pw2.kek, kind: 'pw' });
      await client.call('wipe', {});
      const l2 = await client.call('derivePasswordKeys', {
        password: 'otra frase larga distinta',
        kdf: pw2.kdf,
      });
      await client.call('openAccount', { kek: l2.kek, kind: 'pw', userId: USER, wrappedMk });
      await client.call('loadIdentity', identity);

      // Un error de tecleo se detecta antes de contactar con el servidor.
      const broken = display.slice(0, -1) + (display.endsWith('0') ? '1' : '0');
      await expect(
        client.call('deriveRecoveryKeys', { recoveryKey: broken }),
      ).rejects.toMatchObject({ code: 'recovery_checksum' });

      await client.call('forgetDevice', {});
      expect(device.record).toBeNull();
    } finally {
      close();
    }
  }, 60_000);

  it('rechaza parámetros de KDF rebajados por el servidor', async () => {
    const { client, close } = connect();
    try {
      await expect(
        client.call('derivePasswordKeys', {
          password: 'x',
          kdf: { memKiB: 1024, iterations: 1, salt: randomBytes(16) },
        }),
      ).rejects.toMatchObject({ code: 'kdf_below_floor' });
      await expect(
        client.call('rewrapMasterKey', { kek: 'kek_x' as never, kind: 'pw' }),
      ).rejects.toMatchObject({ code: 'unknown_key' });
    } finally {
      close();
    }
  });
});
