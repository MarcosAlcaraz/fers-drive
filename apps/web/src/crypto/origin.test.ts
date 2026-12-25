// @vitest-environment node
/**
 * Origen de las NK en el worker (D-032, defensa en profundidad de HIGH-1): una NK abierta de un
 * sobre sellado nunca cifra nada nuevo, una de un grant recibido no sirve para lo que solo hace el
 * dueño, y con `scope` el origen debe ser exactamente el esperado.
 */
import { describe, expect, it } from 'vitest';
import { fromHex, generateKey, sealImportNode, wrapImportVersion } from '@fers-drive/crypto';
import { CryptoClient, serveCrypto } from './rpc';
import { CryptoService } from './service';
import type { KeyHandle, PortLike } from './protocol';

const OWNER = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const GRANTEE = '0190a1b2-c3d4-7e5f-8a9b-0000000000b2';
const ROOT_A = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const ROOT_B = '0190a1b2-c3d4-7e5f-8a9b-0000000000c2';
const FOLDER = '0190a1b2-c3d4-7e5f-8a9b-0000000000c3';
const REQ = '0190a1b2-c3d4-7e5f-8a9b-0000000000e2';
const FILE = '0190a1b2-c3d4-7e5f-8a9b-0000000000e3';
const CHILD = '0190a1b2-c3d4-7e5f-8a9b-0000000000e4';
const GRANT = '0190a1b2-c3d4-7e5f-8a9b-0000000000d1';
const IMPORT = '0190a1b2-c3d4-7e5f-8a9b-0000000000f1';
const KDF = { memKiB: 65536, iterations: 3, salt: fromHex('000102030405060708090a0b0c0d0e0f') };

function connect() {
  const channel = new MessageChannel();
  serveCrypto(channel.port1 as unknown as PortLike, new CryptoService());
  return {
    client: new CryptoClient(channel.port2 as unknown as PortLike),
    close: () => {
      channel.port1.close();
      channel.port2.close();
    },
  };
}

async function account(client: CryptoClient, userId: string, rootNodeId: string) {
  await client.call('init', {});
  const { kek: kekPw } = await client.call('derivePasswordKeys', { password: 'pw', kdf: KDF });
  const { kek: kekRec } = await client.call('derivePasswordKeys', { password: 'rk', kdf: KDF });
  const acc = await client.call('createAccount', {
    kekPw,
    kekRec,
    userId,
    keyVersion: 1,
    rootNodeId,
    rootName: 'Mi unidad',
  });
  const { nk: root } = await client.call('openRootKey', {
    nodeId: rootNodeId,
    wrappedKey: acc.rootWrappedKey,
  });
  return { acc, root };
}

const refused = { code: 'key_origin' };

/** Todas las operaciones que cifran algo nuevo con `nk`. */
function writes(client: CryptoClient, nk: KeyHandle, other: KeyHandle) {
  return {
    encryptNodeName: () =>
      client.call('encryptNodeName', { nk, nodeId: FILE, name: 'x', scope: 'own' }),
    createChildNode: () =>
      client.call('createChildNode', {
        parent: nk,
        parentId: FILE,
        childId: CHILD,
        epoch: 0,
        name: 'x',
        scope: 'own',
      }),
    prepareVersion: () =>
      client.call('prepareVersion', {
        nk,
        nodeId: FILE,
        versionId: CHILD,
        blobId: CHILD,
        epoch: 0,
        meta: { size: 1 },
        scope: 'own',
      }),
    createContentKey: () =>
      client.call('createContentKey', {
        nk,
        versionId: CHILD,
        nodeId: FILE,
        epoch: 0,
        scope: 'own',
      }),
    rewrapNodeKey: () =>
      client.call('rewrapNodeKey', {
        nk,
        newParent: other,
        childId: FILE,
        newParentId: FOLDER,
        epoch: 0,
        scope: 'own',
        parentScope: 'own',
      }),
  };
}

describe('worker: origen de las NK (D-032)', () => {
  it('una NK sellada (solicitud) se lee pero nunca cifra nada nuevo', async () => {
    const a = connect();
    const r = connect();
    try {
      const { root } = await account(a.client, OWNER, ROOT_A);
      const folder = await a.client.call('createChildNode', {
        parent: root,
        parentId: ROOT_A,
        childId: FOLDER,
        epoch: 0,
        name: 'Fotos',
        scope: 'own',
      });
      const req = await a.client.call('createRequest', {
        requestId: REQ,
        folderId: FOLDER,
        epoch: 0,
        title: 't',
      });
      await r.client.call('init', {});
      const { pkReq } = await r.client.call('openRequestFragment', {
        fragment: req.fragment,
        requestId: REQ,
        encTitle: req.encTitle,
      });
      const prepared = await r.client.call('prepareRequestFile', {
        pkReq,
        requestId: REQ,
        nodeId: FILE,
        name: 'factura.pdf',
      });
      // El remitente sí cifra su versión con la NK que acaba de generar.
      const sentVersion = await r.client.call('prepareVersion', {
        nk: prepared.nk,
        nodeId: FILE,
        versionId: CHILD,
        blobId: CHILD,
        epoch: 0,
        meta: { size: 1 },
        scope: 'own',
      });
      const own = await a.client.call('openRequestOwner', {
        requestId: REQ,
        folderId: FOLDER,
        epoch: 0,
        pkReq: req.pkReq,
        ownerKey: req.ownerKey,
        encTitle: req.encTitle,
      });
      const { nk: sealed } = await a.client.call('openSealedRequestNode', {
        req: own.req,
        nodeId: FILE,
        requestId: REQ,
        sealed: prepared.wrappedKey,
      });
      expect(
        (
          await a.client.call('decryptNodeName', {
            nk: sealed,
            nodeId: FILE,
            encMeta: prepared.encMeta,
          })
        ).name,
      ).toBe('factura.pdf');
      for (const [op, run] of Object.entries(writes(a.client, sealed, folder.nk))) {
        await expect(run(), op).rejects.toMatchObject(refused);
      }
      // Su CVK (la eligió el remitente, quizá el servidor) se lee, pero no cifra trozos ni se
      // re-envuelve bajo una NK propia (revisión del PR #20).
      const { cvk: sealedCvk } = await a.client.call('unwrapContentKey', {
        nk: sealed,
        versionId: CHILD,
        nodeId: FILE,
        epoch: 0,
        wrapped: sentVersion.wrappedCvk,
      });
      await expect(
        a.client.call('encryptFileChunks', {
          cvk: sealedCvk,
          blobId: CHILD,
          file: new Blob(['x']),
          from: 0,
          count: 1,
          totalChunks: 1,
        }),
      ).rejects.toMatchObject(refused);
      await expect(
        a.client.call('rewrapContentKey', {
          cvk: sealedCvk,
          nk: folder.nk,
          versionId: CHILD,
          nodeId: FOLDER,
          epoch: 0,
          scope: 'own',
        }),
      ).rejects.toMatchObject(refused);
      // Ni como destino de un movimiento, ni para lo que hace el dueño.
      await expect(
        a.client.call('rewrapNodeKey', {
          nk: folder.nk,
          newParent: sealed,
          childId: FOLDER,
          newParentId: FILE,
          epoch: 0,
          scope: 'own',
          parentScope: 'own',
        }),
      ).rejects.toMatchObject(refused);
      await expect(
        a.client.call('createLink', { nk: sealed, linkId: CHILD, nodeId: FILE, epoch: 0 }),
      ).rejects.toMatchObject(refused);
      await expect(
        a.client.call('sealGrant', {
          nk: sealed,
          grantId: GRANT,
          nodeId: FILE,
          granteeId: GRANTEE,
          role: 'reader',
          epoch: 0,
          granteeKeyVersion: 1,
          recipientPkEnc: new Uint8Array(32),
        }),
      ).rejects.toMatchObject(refused);
      // Lo que se abra con ella hereda el origen (un servidor que le cuelga hijos).
      const child = await r.client.call('createChildNode', {
        parent: prepared.nk,
        parentId: FILE,
        childId: CHILD,
        epoch: 0,
        name: 'hijo',
        scope: 'own',
      });
      const { nk: inherited } = await a.client.call('unwrapNodeKey', {
        parent: sealed,
        childId: CHILD,
        parentId: FILE,
        epoch: 0,
        wrapped: child.wrappedKey,
      });
      await expect(
        a.client.call('encryptNodeName', { nk: inherited, nodeId: CHILD, name: 'x', scope: 'own' }),
      ).rejects.toMatchObject(refused);
      // Una propia con el `scope` de otro árbol tampoco.
      await expect(
        a.client.call('encryptNodeName', {
          nk: folder.nk,
          nodeId: FOLDER,
          name: 'x',
          scope: `grant:${GRANT}`,
        }),
      ).rejects.toMatchObject(refused);
      await a.client.call('encryptNodeName', {
        nk: folder.nk,
        nodeId: FOLDER,
        name: 'x',
        scope: 'own',
      });
    } finally {
      a.close();
      r.close();
    }
  }, 60_000);

  it('una NK sellada de una importación (change 17) solo se lee; aceptar exige un padre propio', async () => {
    const a = connect();
    try {
      const { acc, root } = await account(a.client, OWNER, ROOT_A);
      const folder = await a.client.call('createChildNode', {
        parent: root,
        parentId: ROOT_A,
        childId: FOLDER,
        epoch: 0,
        name: 'Destino',
        scope: 'own',
      });
      // Lo que haría el servidor durante la importación: NK y CVK elegidas por él.
      const nkBytes = generateKey();
      const material = await sealImportNode(acc.pkEnc, {
        nodeId: FILE,
        importId: IMPORT,
        nk: nkBytes,
        meta: { name: 'foto.jpg' },
      });
      const v = await wrapImportVersion({
        nk: nkBytes,
        cvk: generateKey(),
        nodeId: FILE,
        versionId: CHILD,
        blobId: CHILD,
        meta: { size: 1 },
      });
      const { nk: sealed } = await a.client.call('openSealedImportNode', {
        nodeId: FILE,
        importId: IMPORT,
        sealed: material.wrappedKey,
      });
      expect(
        (
          await a.client.call('decryptNodeName', {
            nk: sealed,
            nodeId: FILE,
            encMeta: material.encMeta,
          })
        ).name,
      ).toBe('foto.jpg');
      for (const [op, run] of Object.entries(writes(a.client, sealed, folder.nk))) {
        await expect(run(), op).rejects.toMatchObject(refused);
      }
      const { cvk } = await a.client.call('unwrapContentKey', {
        nk: sealed,
        versionId: CHILD,
        nodeId: FILE,
        epoch: 0,
        wrapped: v.wrappedCvk,
      });
      await expect(
        a.client.call('encryptBlob', { cvk, blobId: CHILD, blob: new Blob(['x']) }),
      ).rejects.toMatchObject(refused);
      await expect(
        a.client.call('rewrapContentKey', {
          cvk,
          nk: folder.nk,
          versionId: CHILD,
          nodeId: FOLDER,
          epoch: 0,
          scope: 'own',
        }),
      ).rejects.toMatchObject(refused);
      const rekey = (parent: KeyHandle) =>
        a.client.call('rekeySealedImport', {
          importId: IMPORT,
          nodeId: FILE,
          parentId: FOLDER,
          keyEpoch: 0,
          wrappedKey: material.wrappedKey,
          encMeta: material.encMeta,
          parent,
          versions: [{ id: CHILD, wrappedCvk: v.wrappedCvk }],
        });
      // Colgarlo de otra NK sellada (un padre que el servidor también conoce): no.
      await expect(rekey(sealed)).rejects.toMatchObject(refused);
      // De una carpeta propia: sí, con epoch + 1.
      expect((await rekey(folder.nk)).keyEpoch).toBe(1);
    } finally {
      a.close();
    }
  }, 60_000);

  it('una NK de un grant recibido escribe en su árbol, pero no hace lo del dueño ni se mezcla', async () => {
    const a = connect();
    const b = connect();
    try {
      const alicia = await account(a.client, OWNER, ROOT_A);
      const beto = await account(b.client, GRANTEE, ROOT_B);
      const folder = await a.client.call('createChildNode', {
        parent: alicia.root,
        parentId: ROOT_A,
        childId: FOLDER,
        epoch: 0,
        name: 'Compartida',
        scope: 'own',
      });
      const grant = { grantId: GRANT, nodeId: FOLDER, role: 'editor' as const, epoch: 0 };
      const { sealed, signature } = await a.client.call('sealGrant', {
        ...grant,
        nk: folder.nk,
        granteeId: GRANTEE,
        granteeKeyVersion: 1,
        recipientPkEnc: beto.acc.pkEnc,
      });
      const { nk: shared } = await b.client.call('openGrant', {
        ...grant,
        sealed,
        signature,
        ownerPkSign: alicia.acc.pkSign,
      });
      const scope = `grant:${GRANT}` as const;
      // El editor crea y renombra dentro, con el origen del grant.
      const child = await b.client.call('createChildNode', {
        parent: shared,
        parentId: FOLDER,
        childId: CHILD,
        epoch: 0,
        name: 'nuevo',
        scope,
      });
      await b.client.call('encryptNodeName', { nk: child.nk, nodeId: CHILD, name: 'otro', scope });
      // Pero no si el hilo principal espera una propia (nodo que el servidor hace pasar por mío).
      await expect(
        b.client.call('createChildNode', {
          parent: shared,
          parentId: FOLDER,
          childId: FILE,
          epoch: 0,
          name: 'x',
          scope: 'own',
        }),
      ).rejects.toMatchObject(refused);
      // Ni se cuelga de lo propio (ni al revés).
      await expect(
        b.client.call('rewrapNodeKey', {
          nk: child.nk,
          newParent: beto.root,
          childId: CHILD,
          newParentId: ROOT_B,
          epoch: 0,
          scope: 'own',
          parentScope: 'own',
        }),
      ).rejects.toMatchObject(refused);
      // Lo del dueño exige una NK propia.
      await expect(
        b.client.call('createLink', { nk: shared, linkId: FILE, nodeId: FOLDER, epoch: 0 }),
      ).rejects.toMatchObject(refused);
      await expect(
        b.client.call('sealGrant', {
          ...grant,
          grantId: FILE,
          nk: shared,
          granteeId: OWNER,
          granteeKeyVersion: 1,
          recipientPkEnc: alicia.acc.pkEnc,
        }),
      ).rejects.toMatchObject(refused);
    } finally {
      a.close();
      b.close();
    }
  }, 60_000);
});
