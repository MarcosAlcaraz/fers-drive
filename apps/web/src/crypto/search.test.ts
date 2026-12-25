// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { PortLike } from './protocol';
import { CryptoClient, serveCrypto } from './rpc';
import { CryptoService } from './service';

const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ROOT = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const A = '0190a1b2-c3d4-4e5f-8a9b-00000000000a';
const B = '0190a1b2-c3d4-4e5f-8a9b-00000000000b';
const C = '0190a1b2-c3d4-4e5f-8a9b-00000000000c';

function connect() {
  const channel = new MessageChannel();
  serveCrypto(channel.port1 as unknown as PortLike, new CryptoService());
  const client = new CryptoClient(channel.port2 as unknown as PortLike);
  return { client, close: () => (channel.port1.close(), channel.port2.close()) };
}

async function account(client: CryptoClient) {
  const pw = await client.call('newPasswordKeys', { password: 'una frase larga de prueba' });
  const { rk } = await client.call('newRecoveryKey', {});
  const rec = await client.call('recoveryKeysFromHandle', { rk });
  const m = await client.call('createAccount', {
    kekPw: pw.kek,
    kekRec: rec.kek,
    userId: USER,
    keyVersion: 1,
    rootNodeId: ROOT,
    rootName: 'Mi unidad',
  });
  return (await client.call('openRootKey', { nodeId: ROOT, wrappedKey: m.rootWrappedKey })).nk;
}

describe('worker: índice de búsqueda (change 12)', () => {
  it('descifra los nombres de varios hijos en una llamada sin crear handles', async () => {
    const { client, close } = connect();
    try {
      const root = await account(client);
      const a = await client.call('createChildNode', {
        parent: root,
        parentId: ROOT,
        childId: A,
        epoch: 0,
        name: 'Canción.mp3',
        scope: 'own',
      });
      const b = await client.call('createChildNode', {
        parent: root,
        parentId: ROOT,
        childId: B,
        epoch: 0,
        name: 'Fotos',
        scope: 'own',
      });
      await client.call('releaseKey', { handle: a.nk });
      await client.call('releaseKey', { handle: b.nk });
      const before = (await client.call('stats', {})).keys;
      const { names } = await client.call('decryptChildNames', {
        parent: root,
        parentId: ROOT,
        children: [
          { childId: A, epoch: 0, wrapped: a.wrappedKey, encMeta: a.encMeta },
          // enc_meta de otro nodo: falla solo este.
          { childId: C, epoch: 0, wrapped: b.wrappedKey, encMeta: b.encMeta },
          { childId: B, epoch: 0, wrapped: b.wrappedKey, encMeta: b.encMeta },
          // Epoch equivocada (rotación): falla.
          { childId: B, epoch: 1, wrapped: b.wrappedKey, encMeta: b.encMeta },
        ],
      });
      expect(names).toEqual([{ name: 'Canción.mp3' }, null, { name: 'Fotos' }, null]);
      expect((await client.call('stats', {})).keys).toBe(before);
    } finally {
      close();
    }
  });

  it('datos locales: cifrados con K_local y ligados al uso', async () => {
    const { client, close } = connect();
    try {
      await account(client);
      const value = { v: 1, entries: [[A, 'fp', 'Presupuesto año.xlsx']] };
      const { envelope } = await client.call('encryptLocal', { purpose: 'search-index', value });
      expect(new TextDecoder().decode(envelope)).not.toContain('Presupuesto');
      expect(
        (await client.call('decryptLocal', { purpose: 'search-index', envelope })).value,
      ).toEqual(value);
      await expect(
        client.call('decryptLocal', { purpose: 'recent', envelope }),
      ).rejects.toBeTruthy();
    } finally {
      close();
    }
  });

  it('sin cuenta desbloqueada no cifra ni descifra datos locales', async () => {
    const { client, close } = connect();
    try {
      await expect(
        client.call('encryptLocal', { purpose: 'recent', value: {} }),
      ).rejects.toMatchObject({ code: 'locked' });
    } finally {
      close();
    }
  });
});
