import { describe, expect, it } from 'vitest';
import { toHex } from '../src/bytes.js';
import { CryptoError } from '../src/errors.js';
import { generateIdentity, openGrant, signGrant, sealNodeKeyForUser } from '../src/identity.js';
import { type Id, randomId } from '../src/ids.js';
import {
  generateKey,
  unwrapContentKey,
  unwrapNodeKey,
  wrapContentKey,
  wrapNodeKey,
} from '../src/keys.js';
import { utf8 } from '../src/bytes.js';
import { sealEnvelope } from '../src/envelope.js';
import { LABELS, deriveSubkey } from '../src/hkdf.js';
import { AAD } from '../src/keys.js';
import {
  decryptNodeMeta,
  decryptPrefs,
  encryptNodeMeta,
  encryptPrefs,
  pad,
} from '../src/metadata.js';
import { rotateSubtree } from '../src/rotation.js';

/** Árbol: padre P (no rota) → R (carpeta) → { F (archivo, 3 versiones), S (carpeta) → G (archivo) }. */
async function fixture() {
  const ids = { P: randomId(), R: randomId(), F: randomId(), S: randomId(), G: randomId() };
  const nk = {
    P: generateKey(),
    R: generateKey(),
    F: generateKey(),
    S: generateKey(),
    G: generateKey(),
  };
  const epochs = { R: 0, F: 2, S: 1, G: 0 };
  const node = async (id: 'R' | 'F' | 'S' | 'G', parent: 'P' | 'R' | 'S') => ({
    id: ids[id],
    parentId: ids[parent],
    keyEpoch: epochs[id],
    wrappedKey: await wrapNodeKey(nk[parent], nk[id], {
      childId: ids[id],
      parentId: ids[parent],
      epoch: epochs[id],
    }),
    encMeta: await encryptNodeMeta(nk[id], ids[id], { name: `nombre-${id}` }),
  });
  const nodes = [
    await node('R', 'P'),
    await node('F', 'R'),
    await node('S', 'R'),
    await node('G', 'S'),
  ];
  const cvks = new Map<Id, Uint8Array>();
  const version = async (nodeKey: 'F' | 'G') => {
    const id = randomId();
    const cvk = generateKey();
    cvks.set(id, cvk);
    return {
      id,
      nodeId: ids[nodeKey],
      wrappedCvk: await wrapContentKey(nk[nodeKey], cvk, {
        versionId: id,
        nodeId: ids[nodeKey],
        epoch: epochs[nodeKey],
      }),
    };
  };
  // Vigente, antigua y otra antigua de F (todas deben re-envolverse) y una de G.
  const versions = [await version('F'), await version('F'), await version('F'), await version('G')];
  return { ids, nk, epochs, nodes, versions, cvks };
}

/** `enc_meta` que abre pero sin un nombre válido. */
async function withoutName(nk: Uint8Array, id: Id) {
  const key = await deriveSubkey(nk, LABELS.meta);
  return sealEnvelope(key, pad(utf8(JSON.stringify({ name: 7, sender: 'Ana' }))), AAD.meta(id));
}

type Ident = Awaited<ReturnType<typeof generateIdentity>>;

/** Grant tal como lo firma el dueño al compartir (sobre + firma vigentes). */
async function signedShare(
  owner: Ident,
  grantee: Ident,
  g: {
    id: Id;
    nodeId: Id;
    granteeId: Id;
    role: 'reader' | 'editor';
    keyEpoch: number;
    nk: Uint8Array;
  },
) {
  const sealed = await sealNodeKeyForUser(grantee.encPublicKey, {
    nodeId: g.nodeId,
    epoch: g.keyEpoch,
    nk: g.nk,
  });
  const signature = await signGrant(owner.signSeed, {
    grantId: g.id,
    nodeId: g.nodeId,
    granteeId: g.granteeId,
    role: g.role,
    epoch: g.keyEpoch,
    granteeKeyVersion: 1,
    granteePkEnc: grantee.encPublicKey,
    sealed,
  });
  return {
    id: g.id,
    nodeId: g.nodeId,
    granteeId: g.granteeId,
    role: g.role,
    keyEpoch: g.keyEpoch,
    granteeKeyVersion: 1,
    recipientEncPk: grantee.encPublicKey,
    sealed,
    signature,
  };
}

describe('rotación con un servidor malicioso', () => {
  it('no re-sella grants inventados, repetidos, con otro rol, otra clave o revocados', async () => {
    const f = await fixture();
    const owner = await generateIdentity();
    const carol = await generateIdentity();
    const mallory = await generateIdentity();
    const carolId = randomId();
    const legit = await signedShare(owner, carol, {
      id: randomId(),
      nodeId: f.ids.R,
      granteeId: carolId,
      role: 'reader',
      keyEpoch: 0,
      nk: f.nk.R,
    });
    // 1) Grant hacia una cuenta del servidor, firmado por él (no por el dueño).
    const forged = await signedShare(mallory, mallory, {
      id: randomId(),
      nodeId: f.ids.R,
      granteeId: randomId(),
      role: 'editor',
      keyEpoch: 0,
      nk: generateKey(),
    });
    // 2) El grant legítimo de carol, pero con la pk_enc cambiada por la del servidor.
    const swapped = { ...legit, id: legit.id, recipientEncPk: mallory.encPublicKey };
    // 3) Con el rol subido a editor.
    const promoted = { ...legit, role: 'editor' as const };
    // 4) Un grant revocado de una epoch anterior (repetición tras una rotación).
    const replay = await signedShare(owner, carol, {
      id: randomId(),
      nodeId: f.ids.S,
      granteeId: carolId,
      role: 'reader',
      keyEpoch: 0,
      nk: f.nk.S,
    });
    // 5) Uno revocado en este dispositivo (aún con la epoch vigente).
    const revoked = await signedShare(owner, carol, {
      id: randomId(),
      nodeId: f.ids.F,
      granteeId: randomId(),
      role: 'reader',
      keyEpoch: 2,
      nk: f.nk.F,
    });
    const base = {
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      nodes: f.nodes,
      versions: f.versions,
      signSeed: owner.signSeed,
      excludeShareIds: [revoked.id],
    };
    for (const [bad, reason] of [
      [forged, 'signature'],
      [swapped, 'signature'],
      [promoted, 'signature'],
      [replay, 'epoch'],
      [revoked, 'revoked'],
    ] as const) {
      const out = await rotateSubtree({ ...base, shares: [bad] });
      expect(out.shares).toEqual([]);
      expect(out.dropped).toEqual([{ id: bad.id, reason }]);
    }
    // El legítimo sí se re-sella.
    const ok = await rotateSubtree({ ...base, shares: [legit] });
    expect(ok.shares.map((s) => s.id)).toEqual([legit.id]);
  });

  it('elementos indescifrables no bloquean: se informan para purgarlos', async () => {
    const f = await fixture();
    const owner = await generateIdentity();
    const base = {
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      shares: [],
      signSeed: owner.signSeed,
    };
    // CVK basura en una versión (subida por un editor malicioso).
    const v = randomId();
    const garbage = await wrapContentKey(generateKey(), generateKey(), {
      versionId: v,
      nodeId: f.ids.F,
      epoch: 2,
    });
    const a = await rotateSubtree({
      ...base,
      nodes: f.nodes,
      versions: [...f.versions, { id: v, nodeId: f.ids.F, wrappedCvk: garbage }],
    });
    expect(a.undecryptable.versions).toEqual([v]);
    expect(a.versions).toHaveLength(4);
    // Nombre basura: se rota con un nombre provisional.
    const badMeta = f.nodes.map((n) =>
      n.id === f.ids.F ? { ...n, encMeta: f.nodes[0]!.encMeta } : n,
    );
    const b = await rotateSubtree({ ...base, nodes: badMeta, versions: f.versions });
    expect(b.undecryptable.names).toEqual([
      { id: f.ids.F, name: `recuperado-${f.ids.F.slice(0, 8)}` },
    ]);
    expect(b.nodes).toHaveLength(4);
    // Si el sobre abre pero no trae un nombre válido, lo demás se conserva.
    const raw = await rotateSubtree({
      ...base,
      nodes: await Promise.all(
        f.nodes.map(async (n) =>
          n.id === f.ids.R ? { ...n, encMeta: await withoutName(f.nk.R, n.id) } : n,
        ),
      ),
      versions: f.versions,
    });
    expect(raw.undecryptable.names.map((n) => n.id)).toEqual([f.ids.R]);
    const root = raw.nodes.find((n) => n.id === f.ids.R)!;
    const newNk = await unwrapNodeKey(f.nk.P, root.wrappedKey, {
      childId: f.ids.R,
      parentId: f.ids.P,
      epoch: root.keyEpoch + 1,
    });
    expect(await decryptNodeMeta(newNk, f.ids.R, root.encMeta)).toEqual({
      name: `recuperado-${f.ids.R.slice(0, 8)}`,
      sender: 'Ana',
    });
    // NK basura en S: S y G (con su versión) se informan y no se rotan.
    const badKey = f.nodes.map((n) =>
      n.id === f.ids.S ? { ...n, wrappedKey: f.nodes[1]!.wrappedKey } : n,
    );
    const c = await rotateSubtree({ ...base, nodes: badKey, versions: f.versions });
    expect(c.undecryptable.nodes).toEqual([f.ids.S]);
    expect(c.nodes.map((n) => n.id).sort()).toEqual([f.ids.R, f.ids.F].sort());
    expect(c.versions).toHaveLength(3);
  });
});

describe('rotación de claves de un subárbol', () => {
  it('genera NK nuevas, epoch + 1 y re-envuelve la CVK de todas las versiones', async () => {
    const f = await fixture();
    const owner = await generateIdentity();
    const carol = await generateIdentity();
    const carolId = randomId();
    const shareId = randomId();
    const share = await signedShare(owner, carol, {
      id: shareId,
      nodeId: f.ids.S,
      granteeId: carolId,
      role: 'editor',
      keyEpoch: 1,
      nk: f.nk.S,
    });
    const out = await rotateSubtree({
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      nodes: f.nodes,
      versions: f.versions,
      shares: [share],
      signSeed: owner.signSeed,
    });
    expect(out.nodes).toHaveLength(4);
    expect(out.versions).toHaveLength(4);
    expect(out.dropped).toEqual([]);
    expect(out.undecryptable).toEqual({ nodes: [], versions: [], names: [] });

    // Abrir el árbol nuevo desde P, como haría cualquiera con acceso al padre.
    const byId = new Map(out.nodes.map((n) => [n.id, n]));
    const open = async (id: string, parentNk: Uint8Array, oldEpoch: number) => {
      const n = byId.get(id)!;
      expect(n.keyEpoch).toBe(oldEpoch);
      return unwrapNodeKey(parentNk, n.wrappedKey, {
        childId: id,
        parentId: f.nodes.find((x) => x.id === id)!.parentId,
        epoch: oldEpoch + 1,
      });
    };
    const R = await open(f.ids.R, f.nk.P, 0);
    const F = await open(f.ids.F, R, 2);
    const S = await open(f.ids.S, R, 1);
    const G = await open(f.ids.G, S, 0);
    for (const [k, fresh] of [
      ['R', R],
      ['F', F],
      ['S', S],
      ['G', G],
    ] as const) {
      expect(toHex(fresh) === toHex(f.nk[k])).toBe(false);
      expect(await decryptNodeMeta(fresh, f.ids[k], byId.get(f.ids[k])!.encMeta)).toEqual({
        name: `nombre-${k}`,
      });
    }
    // Todas las versiones (no solo la vigente) se abren con la NK nueva y el epoch nuevo, y la CVK
    // es la misma (el contenido no se re-cifra).
    for (const v of out.versions) {
      const orig = f.versions.find((x) => x.id === v.id)!;
      const nodeNk = orig.nodeId === f.ids.F ? F : G;
      const epoch = orig.nodeId === f.ids.F ? 3 : 1;
      const cvk = await unwrapContentKey(nodeNk, v.wrappedCvk, {
        versionId: v.id,
        nodeId: orig.nodeId,
        epoch,
      });
      expect(toHex(cvk) === toHex(f.cvks.get(v.id)!)).toBe(true);
      // Con la NK antigua (la que conserva el revocado) ya no se abre.
      const oldNk = orig.nodeId === f.ids.F ? f.nk.F : f.nk.G;
      await expect(
        unwrapContentKey(oldNk, v.wrappedCvk, { versionId: v.id, nodeId: orig.nodeId, epoch }),
      ).rejects.toBeInstanceOf(CryptoError);
    }
    // Las NK antiguas no abren los sobres nuevos.
    await expect(
      unwrapNodeKey(f.nk.R, byId.get(f.ids.F)!.wrappedKey, {
        childId: f.ids.F,
        parentId: f.ids.R,
        epoch: 3,
      }),
    ).rejects.toBeInstanceOf(CryptoError);

    // El grant que sigue vigente se re-sella con la NK nueva y el epoch nuevo, firmado.
    const s = out.shares[0]!;
    const opened = await openGrant(
      { publicKey: carol.encPublicKey, secretKey: carol.encSecretKey },
      {
        grantId: shareId,
        nodeId: f.ids.S,
        granteeId: carolId,
        role: 'editor',
        epoch: 2,
        granteeKeyVersion: 1,
        sealed: s.sealedKey,
      },
      s.signature,
      owner.signPublicKey,
    );
    expect(toHex(opened) === toHex(S)).toBe(true);
  });

  it('rechaza nodos sueltos, versiones ajenas y raíces que no cuadran', async () => {
    const f = await fixture();
    const owner = await generateIdentity();
    const base = {
      rootId: f.ids.R,
      parentId: f.ids.P,
      parentNk: f.nk.P,
      nodes: f.nodes,
      versions: f.versions,
      shares: [],
      signSeed: owner.signSeed,
    };
    await expect(rotateSubtree({ ...base, parentId: randomId() })).rejects.toThrow(CryptoError);
    await expect(
      rotateSubtree({
        ...base,
        nodes: [...f.nodes, { ...f.nodes[1]!, id: randomId(), parentId: randomId() }],
      }),
    ).rejects.toThrow(CryptoError);
    await expect(
      rotateSubtree({ ...base, versions: [{ ...f.versions[0]!, nodeId: randomId() }] }),
    ).rejects.toThrow(CryptoError);
    // Una NK de padre equivocada no abre la raíz.
    await expect(rotateSubtree({ ...base, parentNk: generateKey() })).rejects.toThrow(CryptoError);
  });
});

describe('grants y llavero', () => {
  it('un grant firmado se abre solo con la firma, el rol y el epoch correctos', async () => {
    const owner = await generateIdentity();
    const bob = await generateIdentity();
    const nk = generateKey();
    const nodeId = randomId();
    const grant = {
      grantId: randomId(),
      nodeId,
      granteeId: randomId(),
      role: 'reader' as const,
      epoch: 4,
      granteeKeyVersion: 1,
      granteePkEnc: bob.encPublicKey,
      sealed: await sealNodeKeyForUser(bob.encPublicKey, { nodeId, epoch: 4, nk }),
    };
    const sig = await signGrant(owner.signSeed, grant);
    const keys = { publicKey: bob.encPublicKey, secretKey: bob.encSecretKey };
    expect(toHex(await openGrant(keys, grant, sig, owner.signPublicKey))).toEqual(toHex(nk));
    // El servidor no puede subir el rol a editor sin una firma nueva del propietario.
    await expect(
      openGrant(keys, { ...grant, role: 'editor' }, sig, owner.signPublicKey),
    ).rejects.toMatchObject({ code: 'invalid_signature' });
    // Ni presentar el grant como de otro epoch o de otro nodo.
    await expect(
      openGrant(keys, { ...grant, epoch: 5 }, sig, owner.signPublicKey),
    ).rejects.toMatchObject({ code: 'invalid_signature' });
    // Ni hacerlo pasar por de otro propietario.
    const mallory = await generateIdentity();
    await expect(openGrant(keys, grant, sig, mallory.signPublicKey)).rejects.toMatchObject({
      code: 'invalid_signature',
    });
    // Firmado de nuevo por el atacante con otra NK sellada: la firma del propietario no cuadra.
    const forged = {
      ...grant,
      sealed: await sealNodeKeyForUser(bob.encPublicKey, {
        nodeId: grant.nodeId,
        epoch: 4,
        nk: generateKey(),
      }),
    };
    await expect(openGrant(keys, forged, sig, owner.signPublicKey)).rejects.toMatchObject({
      code: 'invalid_signature',
    });
  });

  it('enc_prefs solo se abre con la MK y el usuario correctos, y con su contador', async () => {
    const mk = generateKey();
    const userId = randomId();
    const prefs = { contacts: { [randomId()]: { username: 'bob', verified: true } } };
    const enc = await encryptPrefs(mk, userId, prefs, 7);
    expect(await decryptPrefs(mk, userId, enc)).toEqual({ counter: 7, prefs });
    // El servidor no puede cambiar el contador en claro: va en el AAD.
    const bumped = enc.slice();
    bumped[7] = 9;
    await expect(decryptPrefs(mk, userId, bumped)).rejects.toBeInstanceOf(CryptoError);
    await expect(decryptPrefs(mk, randomId(), enc)).rejects.toBeInstanceOf(CryptoError);
    await expect(decryptPrefs(generateKey(), userId, enc)).rejects.toBeInstanceOf(CryptoError);
  });
});
