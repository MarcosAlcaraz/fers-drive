// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { fromHex } from '@fers-drive/crypto';
import { CryptoClient, serveCrypto } from './rpc';
import { CryptoService } from './service';
import type { PortLike } from './protocol';

const OWNER = '0190a1b2-c3d4-7e5f-8a9b-0000000000a1';
const ROOT = '0190a1b2-c3d4-7e5f-8a9b-0000000000c1';
const FOLDER = '0190a1b2-c3d4-7e5f-8a9b-0000000000c2';
const LINK = '0190a1b2-c3d4-7e5f-8a9b-0000000000e1';
const REQ = '0190a1b2-c3d4-7e5f-8a9b-0000000000e2';
const FILE = '0190a1b2-c3d4-7e5f-8a9b-0000000000e3';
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

async function owner(client: CryptoClient) {
  await client.call('init', {});
  const { kek: kekPw } = await client.call('derivePasswordKeys', { password: 'pw', kdf: KDF });
  const { kek: kekRec } = await client.call('derivePasswordKeys', { password: 'rk', kdf: KDF });
  const acc = await client.call('createAccount', {
    kekPw,
    kekRec,
    userId: OWNER,
    keyVersion: 1,
    rootNodeId: ROOT,
    rootName: 'Mi unidad',
  });
  const { nk: rootNk } = await client.call('openRootKey', {
    nodeId: ROOT,
    wrappedKey: acc.rootWrappedKey,
  });
  return client.call('createChildNode', {
    parent: rootNk,
    parentId: ROOT,
    childId: FOLDER,
    epoch: 0,
    name: 'Fotos',
    scope: 'own',
  });
}

describe('worker: enlaces y solicitudes (change 11)', () => {
  it('enlace con contraseña: el visitante abre la NK solo con secreto y contraseña', async () => {
    const a = connect();
    const v = connect();
    try {
      const folder = await owner(a.client);
      const created = await a.client.call('createLink', {
        nk: folder.nk,
        linkId: LINK,
        nodeId: FOLDER,
        epoch: 0,
        password: 'secreta',
      });
      expect(created.fragment).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(created.password?.memKiB).toBeGreaterThanOrEqual(65536);
      expect(created.ownerCopy.byteLength).toBe(106);
      // La copia del dueño devuelve el mismo fragmento.
      const again = await a.client.call('openLinkOwnerCopy', {
        linkId: LINK,
        nodeId: FOLDER,
        epoch: 0,
        ownerCopy: created.ownerCopy,
      });
      expect(again.fragment).toBe(created.fragment);
      await v.client.call('init', {});
      const access = await v.client.call('deriveLinkAccess', {
        fragment: created.fragment,
        password: 'secreta',
        kdf: created.password!,
      });
      expect(access.linkAuth).toEqual(created.linkAuth);
      const { nk } = await v.client.call('unwrapLinkNodeKey', {
        kLink: access.kLink,
        linkId: LINK,
        nodeId: FOLDER,
        wrapped: created.wrappedNk,
      });
      const { name } = await v.client.call('decryptNodeName', {
        nk,
        nodeId: FOLDER,
        encMeta: folder.encMeta,
      });
      expect(name).toBe('Fotos');
      // Sin contraseña (o con otra), otra prueba y K_link que no abre.
      const wrong = await v.client.call('deriveLinkAccess', { fragment: created.fragment });
      expect(wrong.linkAuth).not.toEqual(created.linkAuth);
      await expect(
        v.client.call('unwrapLinkNodeKey', {
          kLink: wrong.kLink,
          linkId: LINK,
          nodeId: FOLDER,
          wrapped: created.wrappedNk,
        }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
      // Parámetros absurdos de un servidor malicioso: rechazados antes de derivar.
      await expect(
        v.client.call('deriveLinkAccess', {
          fragment: created.fragment,
          password: 'x',
          kdf: { ...created.password!, memKiB: 4 * 1024 * 1024 },
        }),
      ).rejects.toMatchObject({ code: 'kdf_above_limit' });
      // Cambiar la contraseña conserva el secreto (misma URL).
      const relinked = await a.client.call('relinkCredentials', {
        nk: folder.nk,
        linkId: LINK,
        nodeId: FOLDER,
        epoch: 0,
        ownerCopy: created.ownerCopy,
      });
      expect(relinked.password).toBeNull();
      expect(relinked.linkAuth).toEqual(wrong.linkAuth);
      // M1: una copia del dueño de otra epoch (enlace revocado que el servidor resucita tras la
      // rotación) no abre: su secreto nunca recibe la NK vigente.
      await expect(
        a.client.call('relinkCredentials', {
          nk: folder.nk,
          linkId: LINK,
          nodeId: FOLDER,
          epoch: 1,
          ownerCopy: created.ownerCopy,
        }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
      await expect(
        a.client.call('openLinkOwnerCopy', {
          linkId: LINK,
          nodeId: FOLDER,
          epoch: 1,
          ownerCopy: created.ownerCopy,
        }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
    } finally {
      a.close();
      v.close();
    }
  });

  it('solicitud: el remitente sella para pk_req; solo el dueño abre la NK', async () => {
    const a = connect();
    const r = connect();
    try {
      const folder = await owner(a.client);
      const req = await a.client.call('createRequest', {
        requestId: REQ,
        folderId: FOLDER,
        epoch: 0,
        title: 'Facturas 2026',
      });
      expect(req.fragment).toMatch(/^[A-Za-z0-9_-]{86}$/);
      await r.client.call('init', {});
      const opened = await r.client.call('openRequestFragment', {
        fragment: req.fragment,
        requestId: REQ,
        encTitle: req.encTitle,
      });
      expect(opened.title).toBe('Facturas 2026');
      // El título de otra solicitud (o manipulado) no abre.
      await expect(
        r.client.call('openRequestFragment', {
          fragment: req.fragment,
          requestId: FILE,
          encTitle: req.encTitle,
        }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
      const prepared = await r.client.call('prepareRequestFile', {
        pkReq: opened.pkReq,
        requestId: REQ,
        nodeId: FILE,
        name: 'factura.pdf',
        sender: 'Ana',
      });
      const own = await a.client.call('openRequestOwner', {
        requestId: REQ,
        folderId: FOLDER,
        epoch: 0,
        pkReq: req.pkReq,
        ownerKey: req.ownerKey,
        encTitle: req.encTitle,
      });
      expect(own.fragment).toBe(req.fragment);
      expect(own.title).toBe('Facturas 2026');
      const { nk } = await a.client.call('openSealedRequestNode', {
        req: own.req,
        nodeId: FILE,
        requestId: REQ,
        sealed: prepared.wrappedKey,
      });
      const meta = await a.client.call('decryptNodeName', {
        nk,
        nodeId: FILE,
        encMeta: prepared.encMeta,
      });
      expect(meta).toEqual({ name: 'factura.pdf', sender: 'Ana' });
      // reqAuth: dueño y remitente derivan la misma prueba del fragmento.
      expect((await r.client.call('requestAuth', { fragment: req.fragment })).reqAuth).toEqual(
        req.reqAuth,
      );
      // Aceptar: NK nueva envuelta por la carpeta a la epoch siguiente, nombre conservado.
      const rekeyed = await a.client.call('rekeySealedFile', {
        req: own.req,
        requestId: REQ,
        nodeId: FILE,
        parentId: FOLDER,
        keyEpoch: 0,
        wrappedKey: prepared.wrappedKey,
        encMeta: prepared.encMeta,
        parent: folder.nk,
        versions: [],
      });
      expect(rekeyed.keyEpoch).toBe(1);
      const { nk: adopted } = await a.client.call('unwrapNodeKey', {
        parent: folder.nk,
        childId: FILE,
        parentId: FOLDER,
        epoch: 1,
        wrapped: rekeyed.wrappedKey,
      });
      expect(
        await a.client.call('decryptNodeName', {
          nk: adopted,
          nodeId: FILE,
          encMeta: rekeyed.encMeta,
        }),
      ).toEqual({ name: 'factura.pdf', sender: 'Ana' });
      // La NK del remitente no abre el enc_meta nuevo.
      await expect(
        r.client.call('decryptNodeName', {
          nk: prepared.nk,
          nodeId: FILE,
          encMeta: rekeyed.encMeta,
        }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
      // Una pk_req que no corresponde a la sk_req (servidor que cambia la clave): rechazada.
      await expect(
        a.client.call('openRequestOwner', {
          requestId: REQ,
          folderId: FOLDER,
          epoch: 0,
          pkReq: opened.pkReq.map((x) => x ^ 1),
          ownerKey: req.ownerKey,
          encTitle: req.encTitle,
        }),
      ).rejects.toMatchObject({ code: 'context_mismatch' });
      // Y la copia del dueño no vale para otra epoch (repetición tras rotar).
      await expect(
        a.client.call('openRequestOwner', {
          requestId: REQ,
          folderId: FOLDER,
          epoch: 1,
          pkReq: req.pkReq,
          ownerKey: req.ownerKey,
          encTitle: req.encTitle,
        }),
      ).rejects.toMatchObject({ code: 'decrypt_failed' });
    } finally {
      a.close();
      r.close();
    }
  });
});
