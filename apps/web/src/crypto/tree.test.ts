// @vitest-environment node
import { describe, expect, it } from 'vitest';
import type { PortLike } from './protocol';
import { CryptoClient, serveCrypto } from './rpc';
import { CryptoService } from './service';

const USER = '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b';
const ROOT = '0190a1b2-c3d4-7e5f-8a9b-000000000001';
const A = '0190a1b2-c3d4-4e5f-8a9b-00000000000a';
const B = '0190a1b2-c3d4-4e5f-8a9b-00000000000b';

function connect() {
  const channel = new MessageChannel();
  serveCrypto(channel.port1 as unknown as PortLike, new CryptoService());
  const client = new CryptoClient(channel.port2 as unknown as PortLike);
  return { client, close: () => (channel.port1.close(), channel.port2.close()) };
}

describe('operaciones de árbol en el worker', () => {
  it('crear, renombrar y mover carpetas sin sacar claves del worker', async () => {
    const { client, close } = connect();
    try {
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
      const { nk: root } = await client.call('openRootKey', {
        nodeId: ROOT,
        wrappedKey: m.rootWrappedKey,
      });
      expect(
        (await client.call('decryptNodeName', { nk: root, nodeId: ROOT, encMeta: m.rootEncMeta }))
          .name,
      ).toBe('Mi unidad');

      const a = await client.call('createChildNode', {
        parent: root,
        parentId: ROOT,
        childId: A,
        epoch: 0,
        name: 'Fotos',
        scope: 'own',
      });
      const b = await client.call('createChildNode', {
        parent: root,
        parentId: ROOT,
        childId: B,
        epoch: 0,
        name: 'Viajes',
        scope: 'own',
      });
      // Ninguna respuesta contiene la NK: solo su handle y sobres.
      expect(typeof a.nk).toBe('string');
      expect(a.wrappedKey.byteLength).toBe(74);
      // Abrir A desde la raíz con el sobre que viajaría al servidor.
      const reopened = await client.call('unwrapNodeKey', {
        parent: root,
        childId: A,
        parentId: ROOT,
        epoch: 0,
        wrapped: a.wrappedKey,
      });
      expect(
        (await client.call('decryptNodeName', { nk: reopened.nk, nodeId: A, encMeta: a.encMeta }))
          .name,
      ).toBe('Fotos');

      // Renombrar: enc_meta nuevo con nonce nuevo.
      const renamed = await client.call('encryptNodeName', {
        nk: a.nk,
        nodeId: A,
        name: 'Fotos 2026',
        scope: 'own',
      });
      expect(renamed.encMeta).not.toEqual(a.encMeta);
      expect(
        (await client.call('decryptNodeName', { nk: a.nk, nodeId: A, encMeta: renamed.encMeta }))
          .name,
      ).toBe('Fotos 2026');
      // El enc_meta de otro nodo no se acepta (AAD con nodeId).
      await expect(
        client.call('decryptNodeName', { nk: a.nk, nodeId: B, encMeta: renamed.encMeta }),
      ).rejects.toBeTruthy();

      // Mover A dentro de B: la NK se re-envuelve con la K_wrap de B (AAD con el padre nuevo).
      const moved = await client.call('rewrapNodeKey', {
        nk: a.nk,
        newParent: b.nk,
        childId: A,
        newParentId: B,
        epoch: 0,
        scope: 'own',
        parentScope: 'own',
      });
      const viaB = await client.call('unwrapNodeKey', {
        parent: b.nk,
        childId: A,
        parentId: B,
        epoch: 0,
        wrapped: moved.wrappedKey,
      });
      expect(
        (await client.call('decryptNodeName', { nk: viaB.nk, nodeId: A, encMeta: renamed.encMeta }))
          .name,
      ).toBe('Fotos 2026');
      // El sobre viejo no sirve con el padre nuevo ni el nuevo con el viejo.
      await expect(
        client.call('unwrapNodeKey', {
          parent: b.nk,
          childId: A,
          parentId: B,
          epoch: 0,
          wrapped: a.wrappedKey,
        }),
      ).rejects.toBeTruthy();
      await expect(
        client.call('unwrapNodeKey', {
          parent: root,
          childId: A,
          parentId: ROOT,
          epoch: 0,
          wrapped: moved.wrappedKey,
        }),
      ).rejects.toBeTruthy();
    } finally {
      close();
    }
  });
});
