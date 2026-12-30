// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { cipherSize, fromHex, randomBytes, toHex } from '@fers-drive/crypto';
import { CryptoClient, CryptoWorkerError, serveCrypto } from './rpc';
import { CryptoService } from './service';
import type { PortLike } from './protocol';

const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const NODE = '0190a1b2-c3d4-7e5f-8a9b-000000000003';
const VERSION = '0190a1b2-c3d4-7e5f-8a9b-000000000004';
const BLOB = '0190a1b2-c3d4-4e5f-8a9b-0000000000b1';
const KDF = { memKiB: 65536, iterations: 3, salt: fromHex('000102030405060708090a0b0c0d0e0f') };

/** Cliente y servicio conectados por un MessageChannel real (clonado estructurado incluido). */
function connect() {
  const channel = new MessageChannel();
  const service = new CryptoService();
  serveCrypto(channel.port1 as unknown as PortLike, service);
  const client = new CryptoClient(channel.port2 as unknown as PortLike);
  return {
    client,
    close: () => {
      channel.port1.close();
      channel.port2.close();
    },
  };
}

const bytesOf = async (b: Blob) => new Uint8Array(await b.arrayBuffer());

describe('worker de cripto (servicio + RPC por MessageChannel)', () => {
  it('deriva claves sin devolver KEK_pw ni MK', async () => {
    const { client, close } = connect();
    try {
      await client.call('init', {});
      const { authKey, kek } = await client.call('derivePasswordKeys', {
        password: 'correct horse battery staple',
        kdf: KDF,
      });
      expect(authKey.byteLength).toBe(32);
      expect(kek).toMatch(/^kek_[0-9a-f]{24}$/);
      const created = await client.call('createMasterKey', { kek, userId: USER });
      expect(Object.keys(created).sort()).toEqual(['mk', 'wrappedMk']);
      expect(created.wrappedMk.byteLength).toBe(2 + 24 + 32 + 16);
      // La KEK se libera sola tras crear la MK.
      await expect(
        client.call('unwrapMasterKey', { kek, userId: USER, wrappedMk: created.wrappedMk }),
      ).rejects.toMatchObject({ code: 'unknown_key' });
      const { kek: kek2 } = await client.call('derivePasswordKeys', {
        password: 'correct horse battery staple',
        kdf: KDF,
      });
      const again = await client.call('unwrapMasterKey', {
        kek: kek2,
        userId: USER,
        wrappedMk: created.wrappedMk,
      });
      expect(again.mk).not.toBe(created.mk);
      // Y tras desenvolver, también si falla.
      const { kek: kek3 } = await client.call('derivePasswordKeys', {
        password: 'correct horse battery staple',
        kdf: KDF,
      });
      await expect(
        client.call('unwrapMasterKey', { kek: kek3, userId: NODE, wrappedMk: created.wrappedMk }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
      // Solo quedan las dos MK: ninguna KEK.
      expect((await client.call('stats', {})).keys).toBe(2);
    } finally {
      close();
    }
  }, 30_000);

  it('cifra y descifra un Blob por trozos', async () => {
    const { client, close } = connect();
    try {
      const { nk } = await client.call('createNodeKey', {});
      const { cvk, wrappedCvk } = await client.call('createContentKey', {
        nk,
        versionId: VERSION,
        nodeId: NODE,
        epoch: 0,
        scope: 'own',
      });
      expect(wrappedCvk.byteLength).toBe(74);
      const plain = randomBytes(3 * 4096 + 123);
      const enc = await client.call('encryptBlob', {
        cvk,
        blobId: BLOB,
        blob: new Blob([plain]),
        chunkLog2: 12,
      });
      expect(enc.cipherSize).toBe(cipherSize(plain.byteLength, 12));
      expect(enc.blob.size).toBe(enc.cipherSize);
      const dec = await client.call('decryptBlob', {
        cvk,
        blobId: BLOB,
        blob: enc.blob,
        plainSize: plain.byteLength,
        chunkLog2: 12,
      });
      expect(toHex(await bytesOf(dec.blob))).toBe(toHex(plain));
      // Re-desenvolver la CVK da el mismo resultado.
      const { cvk: cvk2 } = await client.call('unwrapContentKey', {
        nk,
        versionId: VERSION,
        nodeId: NODE,
        epoch: 0,
        wrapped: wrappedCvk,
      });
      const dec2 = await client.call('decryptBlob', {
        cvk: cvk2,
        blobId: BLOB,
        blob: enc.blob,
        plainSize: plain.byteLength,
        chunkLog2: 12,
      });
      expect(dec2.blob.size).toBe(plain.byteLength);
      // Blob manipulado.
      const tampered = await bytesOf(enc.blob);
      tampered[100]! ^= 1;
      await expect(
        client.call('decryptBlob', {
          cvk,
          blobId: BLOB,
          blob: new Blob([tampered]),
          plainSize: plain.byteLength,
          chunkLog2: 12,
        }),
      ).rejects.toMatchObject({ code: 'chunk_failed' });
      // Tamaño obligatorio y coherente.
      await expect(
        client.call('decryptBlob', {
          cvk,
          blobId: BLOB,
          blob: enc.blob,
          plainSize: plain.byteLength + 1,
          chunkLog2: 12,
        }),
      ).rejects.toMatchObject({ code: 'size_mismatch' });
      await expect(
        client.call('decryptBlob', {
          cvk,
          blobId: BLOB,
          blob: enc.blob,
          chunkLog2: 12,
        } as never),
      ).rejects.toMatchObject({ code: 'invalid_argument' });
    } finally {
      close();
    }
  });

  it('rechaza identificadores de otro tipo, liberados u operaciones desconocidas', async () => {
    const { client, close } = connect();
    try {
      const { nk } = await client.call('createNodeKey', {});
      await expect(
        client.call('encryptBlob', { cvk: nk as never, blobId: BLOB, blob: new Blob([]) }),
      ).rejects.toMatchObject({ code: 'unknown_key' });
      expect((await client.call('releaseKey', { handle: nk })).released).toBe(true);
      await expect(
        client.call('createContentKey', {
          nk,
          versionId: VERSION,
          nodeId: NODE,
          epoch: 0,
          scope: 'own',
        }),
      ).rejects.toBeInstanceOf(CryptoWorkerError);
      await expect(client.call('nope' as 'stats', {})).rejects.toMatchObject({
        code: 'unknown_op',
      });
      await client.call('createNodeKey', {});
      expect((await client.call('wipe', {})).wiped).toBe(1);
      expect((await client.call('stats', {})).keys).toBe(0);
      await expect(
        client.call('derivePasswordKeys', { password: 'x', kdf: { ...KDF, memKiB: 1024 } }),
      ).rejects.toMatchObject({ code: 'kdf_below_floor' });
    } finally {
      close();
    }
  });

  it('comparte: sella y firma un grant, el destinatario lo abre y se rechaza si se manipula', async () => {
    const a = connect();
    const b = connect();
    const OWNER = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
    const GRANTEE = '0190a1b2-c3d4-7e5f-8a9b-0000000000b2';
    const ROOT_A = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
    const ROOT_B = '0190a1b2-c3d4-7e5f-8a9b-0000000000c2';
    const GRANT = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
    const account = async (client: CryptoClient, userId: string, rootNodeId: string) => {
      await client.call('init', {});
      const { kek: kekPw } = await client.call('derivePasswordKeys', { password: 'pw', kdf: KDF });
      const { kek: kekRec } = await client.call('derivePasswordKeys', { password: 'rk', kdf: KDF });
      return client.call('createAccount', {
        kekPw,
        kekRec,
        userId,
        keyVersion: 1,
        rootNodeId,
        rootName: 'Mi unidad',
      });
    };
    try {
      const alicia = await account(a.client, OWNER, ROOT_A);
      const beto = await account(b.client, GRANTEE, ROOT_B);
      // Huella del contacto (y firma de pk_enc comprobada).
      const { fingerprint } = await a.client.call('verifyContact', {
        userId: GRANTEE,
        pkEnc: beto.pkEnc,
        pkSign: beto.pkSign,
        pkSig: beto.pkSig,
      });
      expect(fingerprint.length).toBeGreaterThan(20);
      await expect(
        a.client.call('verifyContact', {
          userId: OWNER,
          pkEnc: beto.pkEnc,
          pkSign: beto.pkSign,
          pkSig: beto.pkSig,
        }),
      ).rejects.toMatchObject({ code: 'invalid_signature' });

      const { nk } = await a.client.call('openRootKey', {
        nodeId: ROOT_A,
        wrappedKey: alicia.rootWrappedKey,
      });
      const grant = { grantId: GRANT, nodeId: ROOT_A, role: 'reader' as const, epoch: 0 };
      const { sealed, signature } = await a.client.call('sealGrant', {
        ...grant,
        nk,
        granteeId: GRANTEE,
        granteeKeyVersion: 1,
        recipientPkEnc: beto.pkEnc,
      });
      expect(sealed.byteLength).toBe(118);
      const opened = await b.client.call('openGrant', {
        ...grant,
        sealed,
        signature,
        ownerPkSign: alicia.pkSign,
      });
      // Con la NK abierta se descifra el nombre que puso la propietaria.
      const { name } = await b.client.call('decryptNodeName', {
        nk: opened.nk,
        nodeId: ROOT_A,
        encMeta: alicia.rootEncMeta,
      });
      expect(name).toBe('Mi unidad');
      // Rol cambiado por el servidor, epoch distinta o firma de otra persona: rechazado.
      for (const bad of [
        { ...grant, role: 'editor' as const, sealed, signature, ownerPkSign: alicia.pkSign },
        { ...grant, epoch: 1, sealed, signature, ownerPkSign: alicia.pkSign },
        { ...grant, sealed, signature, ownerPkSign: beto.pkSign },
      ]) {
        await expect(b.client.call('openGrant', bad)).rejects.toBeInstanceOf(CryptoWorkerError);
      }
      // Cambio de rol: solo se firma un sobre que ya lleva la firma propia con ese rol y epoch.
      const change = {
        ...grant,
        newRole: 'editor' as const,
        granteeId: GRANTEE,
        granteeKeyVersion: 1,
        recipientPkEnc: beto.pkEnc,
        sealed,
        signature,
      };
      const promoted = await a.client.call('resignGrant', change);
      await b.client.call('openGrant', {
        ...grant,
        role: 'editor',
        sealed,
        signature: promoted.signature,
        ownerPkSign: alicia.pkSign,
      });
      const forged = sealed.slice();
      forged[forged.length - 1]! ^= 1;
      for (const bad of [
        { sealed: forged },
        { role: 'editor' as const },
        { epoch: 1 },
        { signature: new Uint8Array(64) },
      ]) {
        await expect(a.client.call('resignGrant', { ...change, ...bad })).rejects.toMatchObject({
          code: 'invalid_signature',
        });
      }
      // Llavero cifrado con K_prefs.
      const { encPrefs } = await a.client.call('encryptPrefs', {
        prefs: { v: 1, contacts: {} },
        counter: 3,
      });
      expect(await a.client.call('decryptPrefs', { encPrefs })).toEqual({
        counter: 3,
        prefs: { v: 1, contacts: {} },
      });
      await expect(b.client.call('decryptPrefs', { encPrefs })).rejects.toBeInstanceOf(
        CryptoWorkerError,
      );
    } finally {
      a.close();
      b.close();
    }
  }, 60_000);
});
