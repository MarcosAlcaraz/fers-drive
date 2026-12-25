import { describe, expect, it } from 'vitest';
import { toHex } from '../src/bytes.js';
import { CryptoError } from '../src/errors.js';
import {
  generateIdentity,
  openSealedNodeKeyForRequest,
  sealNodeKeyForRequest,
} from '../src/identity.js';
import { randomId } from '../src/ids.js';
import { KDF_V1 } from '../src/kdf.js';
import {
  generateKey,
  unwrapContentKey,
  unwrapNodeKey,
  wrapContentKey,
  wrapNodeKey,
} from '../src/keys.js';
import {
  decodeFragment,
  deriveLinkKeys,
  encodeFragment,
  unwrapLinkNodeKey,
  unwrapLinkOwnerCopy,
  wrapLinkNodeKey,
  wrapLinkOwnerCopy,
} from '../src/link.js';
import { decryptNodeMeta, encryptNodeMeta } from '../src/metadata.js';
import {
  decodeRequestFragment,
  decryptRequestTitle,
  encodeRequestFragment,
  encryptRequestTitle,
  generateRequestKeyPair,
  rekeySealedFile,
  requestAuth,
  requestFragmentSecret,
  unwrapRequestOwnerKey,
  wrapRequestOwnerKey,
} from '../src/request.js';
import { rotateSubtree } from '../src/rotation.js';
import { randomBytes } from '../src/rng.js';

const salt = () => randomBytes(16);

describe('enlaces públicos (change 11)', () => {
  it('deriva K_link y linkAuth del secreto, con y sin contraseña, separados', async () => {
    const secret = generateKey();
    const a = await deriveLinkKeys(secret);
    const a2 = await deriveLinkKeys(secret);
    expect(toHex(a.kLink)).toBe(toHex(a2.kLink));
    // Sin contraseña también hay prueba de posesión del secreto (el servidor guarda su hash).
    expect(a.linkAuth.byteLength).toBe(32);
    expect(toHex(a.linkAuth)).not.toBe(toHex(a.kLink));
    const params = { ...KDF_V1, salt: salt() };
    const b = await deriveLinkKeys(secret, { password: 'una contraseña', params });
    expect(toHex(b.kLink)).not.toBe(toHex(a.kLink));
    expect(toHex(b.linkAuth)).not.toBe(toHex(a.linkAuth));
    const wrong = await deriveLinkKeys(secret, { password: 'otra', params });
    expect(toHex(wrong.linkAuth)).not.toBe(toHex(b.linkAuth));
    // La contraseña se normaliza (NFC): la misma en cualquier sistema.
    const nfd = await deriveLinkKeys(secret, { password: 'cafe\u0301', params });
    const nfc = await deriveLinkKeys(secret, { password: 'caf\u00e9', params });
    expect(toHex(nfd.kLink)).toBe(toHex(nfc.kLink));
  });

  it('la NK solo abre con el secreto (y la contraseña) y con el contexto correcto', async () => {
    const secret = generateKey();
    const nk = generateKey();
    const ctx = { linkId: randomId(), nodeId: randomId() };
    const params = { ...KDF_V1, salt: salt() };
    const k = await deriveLinkKeys(secret, { password: 'pw-del-enlace', params });
    const wrapped = await wrapLinkNodeKey(k.kLink, nk, ctx);
    expect(toHex(await unwrapLinkNodeKey(k.kLink, wrapped, ctx))).toBe(toHex(nk));
    const noPw = await deriveLinkKeys(secret);
    await expect(unwrapLinkNodeKey(noPw.kLink, wrapped, ctx)).rejects.toBeInstanceOf(CryptoError);
    await expect(
      unwrapLinkNodeKey(k.kLink, wrapped, { ...ctx, nodeId: randomId() }),
    ).rejects.toBeInstanceOf(CryptoError);
  });

  it('el fragmento no admite longitudes ni caracteres inválidos', () => {
    const secret = generateKey();
    expect(toHex(decodeFragment(encodeFragment(secret)))).toBe(toHex(secret));
    expect(() => decodeFragment('abc')).toThrow(CryptoError);
    expect(() => decodeFragment('***')).toThrow(CryptoError);
  });

  it('copia del dueño: solo con su MK, su contexto y su epoch', async () => {
    const mk = generateKey();
    const copy = { linkSecret: generateKey(), kLink: generateKey() };
    const ctx = { linkId: randomId(), nodeId: randomId(), epoch: 3 };
    const wrapped = await wrapLinkOwnerCopy(mk, copy, ctx);
    const opened = await unwrapLinkOwnerCopy(mk, wrapped, ctx);
    expect(toHex(opened.linkSecret)).toBe(toHex(copy.linkSecret));
    expect(toHex(opened.kLink)).toBe(toHex(copy.kLink));
    // Otra MK (un editor que conoce la NK, o el servidor), otra epoch u otro nodo: no abre.
    await expect(unwrapLinkOwnerCopy(generateKey(), wrapped, ctx)).rejects.toBeInstanceOf(
      CryptoError,
    );
    await expect(unwrapLinkOwnerCopy(mk, wrapped, { ...ctx, epoch: 4 })).rejects.toBeInstanceOf(
      CryptoError,
    );
    await expect(
      unwrapLinkOwnerCopy(mk, wrapped, { ...ctx, nodeId: randomId() }),
    ).rejects.toBeInstanceOf(CryptoError);
  });
});

describe('solicitudes de archivos (change 11)', () => {
  it('el remitente sella con la pk del fragmento y solo sk_req abre', async () => {
    const req = await generateRequestKeyPair();
    const reqSecret = await requestFragmentSecret(req.secretKey);
    const frag = encodeRequestFragment(req.publicKey, reqSecret);
    const parsed = decodeRequestFragment(frag);
    expect(toHex(parsed.pkReq)).toBe(toHex(req.publicKey));
    expect(toHex(parsed.reqSecret)).toBe(toHex(reqSecret));
    // El secreto del fragmento no es la clave privada.
    expect(toHex(reqSecret)).not.toBe(toHex(req.secretKey));
    const ids = { nodeId: randomId(), requestId: randomId() };
    const nk = generateKey();
    const sealed = await sealNodeKeyForRequest(parsed.pkReq, { ...ids, nk });
    expect(toHex(await openSealedNodeKeyForRequest(req, sealed, ids))).toBe(toHex(nk));
    // Otra solicitud u otro nodo: no se acepta (separación de contexto).
    await expect(
      openSealedNodeKeyForRequest(req, sealed, { ...ids, requestId: randomId() }),
    ).rejects.toBeInstanceOf(CryptoError);
    const other = await generateRequestKeyPair();
    await expect(openSealedNodeKeyForRequest(other, sealed, ids)).rejects.toBeInstanceOf(
      CryptoError,
    );
  });

  it('título legible con el secreto del fragmento, no con otro ni para otra solicitud', async () => {
    const req = await generateRequestKeyPair();
    const secret = await requestFragmentSecret(req.secretKey);
    const requestId = randomId();
    const enc = await encryptRequestTitle(secret, requestId, 'Facturas de diciembre');
    expect(await decryptRequestTitle(secret, requestId, enc)).toBe('Facturas de diciembre');
    await expect(decryptRequestTitle(generateKey(), requestId, enc)).rejects.toBeInstanceOf(
      CryptoError,
    );
    await expect(decryptRequestTitle(secret, randomId(), enc)).rejects.toBeInstanceOf(CryptoError);
    await expect(encryptRequestTitle(secret, requestId, 'x'.repeat(201))).rejects.toThrow();
  });

  it('sk_req del dueño: solo con su MK y emparejada con su pk_req', async () => {
    const mk = generateKey();
    const req = await generateRequestKeyPair();
    const ctx = { requestId: randomId(), folderId: randomId(), epoch: 0 };
    const wrapped = await wrapRequestOwnerKey(mk, req.secretKey, ctx);
    const sk = await unwrapRequestOwnerKey(mk, wrapped, { ...ctx, pkReq: req.publicKey });
    expect(toHex(sk)).toBe(toHex(req.secretKey));
    const other = await generateRequestKeyPair();
    await expect(
      unwrapRequestOwnerKey(mk, wrapped, { ...ctx, pkReq: other.publicKey }),
    ).rejects.toBeInstanceOf(CryptoError);
    await expect(
      unwrapRequestOwnerKey(generateKey(), wrapped, { ...ctx, pkReq: req.publicKey }),
    ).rejects.toBeInstanceOf(CryptoError);
    await expect(
      unwrapRequestOwnerKey(mk, wrapped, { ...ctx, epoch: 1, pkReq: req.publicKey }),
    ).rejects.toBeInstanceOf(CryptoError);
  });
});

/** P (no rota) → R (carpeta con enlace y solicitud) → { F (archivo), U (subido por solicitud) }. */
async function fixture() {
  const mk = generateKey();
  const owner = await generateIdentity();
  const ids = { P: randomId(), R: randomId(), F: randomId(), U: randomId() };
  const nk = { P: generateKey(), R: generateKey(), F: generateKey(), U: generateKey() };
  const node = async (id: 'R' | 'F', parent: 'P' | 'R') => ({
    id: ids[id],
    parentId: ids[parent],
    keyEpoch: 0,
    wrappedKey: await wrapNodeKey(nk[parent], nk[id], {
      childId: ids[id],
      parentId: ids[parent],
      epoch: 0,
    }),
    encMeta: await encryptNodeMeta(nk[id], ids[id], { name: id }),
    wrapKind: 'parent' as const,
  });
  const req = await generateRequestKeyPair();
  const requestId = randomId();
  const sealedU = {
    id: ids.U,
    parentId: ids.R,
    keyEpoch: 0,
    wrappedKey: await sealNodeKeyForRequest(req.publicKey, {
      nodeId: ids.U,
      requestId,
      nk: nk.U,
    }),
    encMeta: await encryptNodeMeta(nk.U, ids.U, { name: 'subido.pdf' }),
    wrapKind: 'sealed_request' as const,
    wrapRef: requestId,
  };
  const linkSecret = generateKey();
  const params = { ...KDF_V1, salt: salt() };
  const lk = await deriveLinkKeys(linkSecret, { password: 'clave', params });
  const linkId = randomId();
  const link = {
    id: linkId,
    nodeId: ids.R,
    keyEpoch: 0,
    ownerCopy: await wrapLinkOwnerCopy(
      mk,
      { linkSecret, kLink: lk.kLink },
      { linkId, nodeId: ids.R, epoch: 0 },
    ),
  };
  const request = {
    id: requestId,
    folderId: ids.R,
    keyEpoch: 0,
    pkReq: req.publicKey,
    ownerKey: await wrapRequestOwnerKey(mk, req.secretKey, {
      requestId,
      folderId: ids.R,
      epoch: 0,
    }),
  };
  return {
    mk,
    owner,
    ids,
    nk,
    nodes: [await node('R', 'P'), await node('F', 'R'), sealedU],
    link,
    lk,
    request,
    req,
    params,
    linkSecret,
  };
}

describe('aceptar un archivo de solicitud (A1)', () => {
  it('NK nueva: la que eligió el remitente (o el servidor) no abre nada de lo aceptado', async () => {
    const f = await fixture();
    // El remitente (o un servidor que sella hacia pk_req) conoce nk.U y la CVK de su versión.
    const versionId = randomId();
    const cvk = generateKey();
    const wrappedCvk = await wrapContentKey(f.nk.U, cvk, { versionId, nodeId: f.ids.U, epoch: 0 });
    const out = await rekeySealedFile({
      req: f.req,
      requestId: f.request.id,
      node: { ...f.nodes[2]!, parentId: f.ids.R },
      parentNk: f.nk.R,
      versions: [{ id: versionId, wrappedCvk }],
    });
    expect(out.keyEpoch).toBe(1);
    const nkNew = await unwrapNodeKey(f.nk.R, out.wrappedKey, {
      childId: f.ids.U,
      parentId: f.ids.R,
      epoch: 1,
    });
    expect(toHex(nkNew)).toBe(toHex(out.nk));
    expect(toHex(nkNew)).not.toBe(toHex(f.nk.U));
    // Nombre conservado, cifrado con la NK nueva.
    expect((await decryptNodeMeta(nkNew, f.ids.U, out.encMeta)).name).toBe('subido.pdf');
    await expect(decryptNodeMeta(f.nk.U, f.ids.U, out.encMeta)).rejects.toThrow();
    // La CVK re-envuelta abre con la NK nueva y nunca con la del remitente.
    const ctx = { versionId, nodeId: f.ids.U, epoch: 1 };
    expect(toHex(await unwrapContentKey(nkNew, out.versions[0]!.wrappedCvk, ctx))).toBe(toHex(cvk));
    await expect(unwrapContentKey(f.nk.U, out.versions[0]!.wrappedCvk, ctx)).rejects.toThrow();
    // Lo que el dueño escriba después (otra CVK bajo la NK nueva) tampoco.
    const later = await wrapContentKey(nkNew, generateKey(), ctx);
    await expect(unwrapContentKey(f.nk.U, later, ctx)).rejects.toThrow();
  });

  it('falla si una versión no abre con la NK sellada o el sello es de otra solicitud', async () => {
    const f = await fixture();
    const versionId = randomId();
    const foreign = await wrapContentKey(generateKey(), generateKey(), {
      versionId,
      nodeId: f.ids.U,
      epoch: 0,
    });
    await expect(
      rekeySealedFile({
        req: f.req,
        requestId: f.request.id,
        node: f.nodes[2]!,
        parentNk: f.nk.R,
        versions: [{ id: versionId, wrappedCvk: foreign }],
      }),
    ).rejects.toThrow();
    await expect(
      rekeySealedFile({
        req: f.req,
        requestId: randomId(),
        node: f.nodes[2]!,
        parentNk: f.nk.R,
        versions: [],
      }),
    ).rejects.toThrow();
  });

  it('reqAuth: derivado del secreto del fragmento, distinto de él y del de otra solicitud', async () => {
    const a = await requestFragmentSecret((await generateRequestKeyPair()).secretKey);
    const b = await requestFragmentSecret((await generateRequestKeyPair()).secretKey);
    const authA = await requestAuth(a);
    expect(authA).toHaveLength(32);
    expect(toHex(authA)).toBe(toHex(await requestAuth(a)));
    expect(toHex(authA)).not.toBe(toHex(a));
    expect(toHex(authA)).not.toBe(toHex(await requestAuth(b)));
  });
});

describe('rotación con enlaces y solicitudes', () => {
  it('re-envuelve la NK nueva para el enlace y conserva la solicitud', async () => {
    const f = await fixture();
    const out = await rotateSubtree({
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      nodes: f.nodes,
      versions: [],
      shares: [],
      links: [f.link],
      requests: [f.request],
      signSeed: f.owner.signSeed,
      masterKey: f.mk,
    });
    expect(out.droppedLinks).toEqual([]);
    expect(out.droppedRequests).toEqual([]);
    expect(out.undecryptable.nodes).toEqual([]);
    const newR = out.nodes.find((n) => n.id === f.ids.R)!;
    const nkR = await unwrapNodeKey(f.nk.P, newR.wrappedKey, {
      childId: f.ids.R,
      parentId: f.ids.P,
      epoch: 1,
    });
    // El visitante del enlace (secreto + contraseña) abre la NK nueva: la URL sigue valiendo.
    const l = out.links[0]!;
    const visitor = await deriveLinkKeys(f.linkSecret, { password: 'clave', params: f.params });
    expect(
      toHex(
        await unwrapLinkNodeKey(visitor.kLink, l.wrappedNk, { linkId: f.link.id, nodeId: f.ids.R }),
      ),
    ).toBe(toHex(nkR));
    // La copia del dueño pasa a la epoch nueva (la vieja ya no vale para repetirla).
    await unwrapLinkOwnerCopy(f.mk, l.ownerCopy, { linkId: f.link.id, nodeId: f.ids.R, epoch: 1 });
    const r = out.requests[0]!;
    const sk = await unwrapRequestOwnerKey(f.mk, r.ownerKey, {
      requestId: f.request.id,
      folderId: f.ids.R,
      epoch: 1,
      pkReq: f.req.publicKey,
    });
    expect(toHex(sk)).toBe(toHex(f.req.secretKey));
    // El archivo sellado hacia la solicitud queda envuelto con la NK nueva de su carpeta.
    const newU = out.nodes.find((n) => n.id === f.ids.U)!;
    const nkU = await unwrapNodeKey(nkR, newU.wrappedKey, {
      childId: f.ids.U,
      parentId: f.ids.R,
      epoch: 1,
    });
    expect(nkU.byteLength).toBe(32);
    expect(toHex(nkU)).not.toBe(toHex(f.nk.U));
  });

  it('descarta enlaces y solicitudes que no son del dueño, repetidos o revocados', async () => {
    const f = await fixture();
    // El servidor (o alguien que conoce la NK pero no la MK) inventa un enlace y una solicitud.
    const forgedLink = {
      ...f.link,
      id: randomId(),
      ownerCopy: await wrapLinkOwnerCopy(
        generateKey(),
        { linkSecret: generateKey(), kLink: generateKey() },
        { linkId: randomId(), nodeId: f.ids.R, epoch: 0 },
      ),
    };
    const evil = await generateRequestKeyPair();
    const forgedReqId = randomId();
    const forgedReq = {
      id: forgedReqId,
      folderId: f.ids.R,
      keyEpoch: 0,
      pkReq: evil.publicKey,
      ownerKey: await wrapRequestOwnerKey(generateKey(), evil.secretKey, {
        requestId: forgedReqId,
        folderId: f.ids.R,
        epoch: 0,
      }),
    };
    // Un enlace revocado que el servidor repite con su copia antigua (epoch anterior).
    const replayed = { ...f.link, id: randomId(), keyEpoch: 0 };
    replayed.ownerCopy = await wrapLinkOwnerCopy(
      f.mk,
      { linkSecret: generateKey(), kLink: generateKey() },
      { linkId: replayed.id, nodeId: f.ids.F, epoch: 0 },
    );
    const nodes = f.nodes.map((n) => (n.id === f.ids.F ? { ...n, keyEpoch: 0 } : n));
    const staleLink = { ...replayed, nodeId: f.ids.F, keyEpoch: 0 };
    const nodesWithEpoch = nodes.map((n) => n);
    // F pasa a epoch 1: su enlace (de epoch 0) es una repetición.
    const fNode = nodesWithEpoch.find((n) => n.id === f.ids.F)!;
    fNode.keyEpoch = 1;
    fNode.wrappedKey = await wrapNodeKey(f.nk.R, f.nk.F, {
      childId: f.ids.F,
      parentId: f.ids.R,
      epoch: 1,
    });
    const out = await rotateSubtree({
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      nodes: nodesWithEpoch,
      versions: [],
      shares: [],
      links: [f.link, forgedLink, staleLink],
      requests: [f.request, forgedReq],
      excludeLinkIds: [f.link.id],
      signSeed: f.owner.signSeed,
      masterKey: f.mk,
    });
    const reasons = Object.fromEntries(out.droppedLinks.map((d) => [d.id, d.reason]));
    expect(reasons[f.link.id]).toBe('revoked');
    expect(reasons[forgedLink.id]).toBe('signature');
    expect(reasons[staleLink.id]).toBe('epoch');
    expect(out.links).toEqual([]);
    expect(out.droppedRequests).toEqual([{ id: forgedReqId, reason: 'signature' }]);
    expect(out.requests.map((r) => r.id)).toEqual([f.request.id]);
  });

  it('un archivo sellado hacia una solicitud no válida queda como ilegible', async () => {
    const f = await fixture();
    const out = await rotateSubtree({
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      nodes: f.nodes,
      versions: [],
      shares: [],
      links: [],
      requests: [f.request],
      excludeRequestIds: [f.request.id],
      signSeed: f.owner.signSeed,
      masterKey: f.mk,
    });
    expect(out.droppedRequests).toEqual([{ id: f.request.id, reason: 'revoked' }]);
    expect(out.undecryptable.nodes).toEqual([f.ids.U]);
  });

  it('un «archivo» sellado con hijos o con varias versiones va a cuarentena', async () => {
    const f = await fixture();
    const childId = randomId();
    const childNk = generateKey();
    const child = {
      id: childId,
      parentId: f.ids.U,
      keyEpoch: 0,
      wrappedKey: await wrapNodeKey(f.nk.U, childNk, {
        childId,
        parentId: f.ids.U,
        epoch: 0,
      }),
      encMeta: await encryptNodeMeta(childNk, childId, { name: 'hijo' }),
      wrapKind: 'parent' as const,
    };
    const base = {
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      shares: [],
      links: [],
      requests: [f.request],
      signSeed: f.owner.signSeed,
      masterKey: f.mk,
    };
    const withChild = await rotateSubtree({ ...base, nodes: [...f.nodes, child], versions: [] });
    expect(withChild.undecryptable.nodes).toEqual([f.ids.U]);
    const v = async () => {
      const id = randomId();
      return {
        id,
        nodeId: f.ids.U,
        wrappedCvk: await wrapContentKey(f.nk.U, generateKey(), {
          versionId: id,
          nodeId: f.ids.U,
          epoch: 0,
        }),
      };
    };
    const twoVersions = await rotateSubtree({
      ...base,
      nodes: f.nodes,
      versions: [await v(), await v()],
    });
    expect(twoVersions.undecryptable.nodes).toEqual([f.ids.U]);
    const one = await rotateSubtree({ ...base, nodes: f.nodes, versions: [await v()] });
    expect(one.undecryptable.nodes).toEqual([]);
  });

  it('exige la MK si hay enlaces, solicitudes o archivos sellados', async () => {
    const f = await fixture();
    await expect(
      rotateSubtree({
        rootId: f.ids.R,
        parentId: f.ids.P,
        parentNk: f.nk.P,
        nodes: f.nodes,
        versions: [],
        shares: [],
        signSeed: f.owner.signSeed,
      }),
    ).rejects.toBeInstanceOf(CryptoError);
    await expect(
      rotateSubtree({
        rootId: f.ids.R,
        parentId: f.ids.P,
        parentNk: f.nk.P,
        nodes: f.nodes.slice(0, 2),
        versions: [],
        shares: [],
        links: [{ ...f.link, nodeId: randomId() }],
        signSeed: f.owner.signSeed,
        masterKey: f.mk,
      }),
    ).rejects.toBeInstanceOf(CryptoError);
  });
});
