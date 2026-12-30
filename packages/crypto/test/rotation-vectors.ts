/**
 * Vector compartido de rotación y de aceptación de un archivo recibido (`rotation.json`). La entrada
 * lleva sobres sellados, que no son deterministas: se genera una vez. La salida, a partir de esa
 * entrada y del RNG determinista, la reproducen byte a byte la web y la app Android. De los permisos
 * solo se guardan los ids: se comprueba que se abren.
 */
import { fromHex, toHex } from '../src/bytes.js';
import { generateBoxKeyPair, generateIdentity, sealNodeKeyForRequest } from '../src/identity.js';
import { type GrantRole, sealNodeKeyForUser, signGrant } from '../src/identity.js';
import { generateKey, wrapContentKey, wrapNodeKey } from '../src/keys.js';
import { deriveLinkKeys, wrapLinkOwnerCopy } from '../src/link.js';
import { encryptNodeMeta } from '../src/metadata.js';
import { rekeySealedFile, wrapRequestOwnerKey } from '../src/request.js';
import { type RotationInput, rotateSubtree } from '../src/rotation.js';
import { withDeterministicRandom } from '../src/testing.js';

const id = (n: number) => `0190a1b2-c3d4-7e5f-8a9b-0000000002${n.toString(16).padStart(2, '0')}`;

/** Los `Uint8Array` viajan como `…Hex`. */
function encode(value: object): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      if (v instanceof Uint8Array) return [`${k}Hex`, toHex(v)];
      if (Array.isArray(v))
        return [k, v.map((x: unknown) => (x && typeof x === 'object' ? encode(x) : x))];
      return [k, v];
    }),
  );
}

function decode(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(value).map(([k, v]) => {
      if (k.endsWith('Hex')) return [k.slice(0, -3), fromHex(v as string)];
      if (Array.isArray(v)) {
        return [
          k,
          v.map((x: unknown) =>
            x && typeof x === 'object' ? decode(x as Record<string, unknown>) : x,
          ),
        ];
      }
      return [k, v];
    }),
  );
}

export async function buildRotationInput() {
  const mk = generateKey();
  const owner = await generateIdentity();
  const grantee = await generateIdentity();
  const parentNk = generateKey();
  const [folder, file, sub, lost, lostChild, received, broken] = [1, 2, 3, 4, 5, 6, 7].map(id) as [
    string,
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  const parentId = id(0);
  const nk = new Map([folder, file, sub, received, broken].map((n) => [n, generateKey()]));
  const key = (n: string) => nk.get(n)!;
  const node = async (n: string, parent: string, pk: Uint8Array, epoch: number, name: string) => ({
    id: n,
    parentId: parent,
    keyEpoch: epoch,
    wrappedKey: await wrapNodeKey(pk, key(n), { childId: n, parentId: parent, epoch }),
    encMeta: await encryptNodeMeta(key(n), n, { name, futuro: { a: [1, null, 'ñ'] } }),
    wrapKind: 'parent' as const,
    wrapRef: null,
  });
  const req = await generateBoxKeyPair();
  const request = async (rid: string, master: Uint8Array) => ({
    id: rid,
    folderId: folder,
    keyEpoch: 2,
    pkReq: req.publicKey,
    ownerKey: await wrapRequestOwnerKey(master, req.secretKey, {
      requestId: rid,
      folderId: folder,
      epoch: 2,
    }),
  });
  const sealedFile = async (n: string, parent: string) => ({
    id: n,
    parentId: parent,
    keyEpoch: 0,
    wrappedKey: await sealNodeKeyForRequest(req.publicKey, {
      nodeId: n,
      requestId: id(0x30),
      nk: key(n),
    }),
    encMeta: await encryptNodeMeta(key(n), n, { name: 'recibido.txt', from: 'Ana' }),
    wrapKind: 'sealed_request' as const,
    wrapRef: id(0x30),
  });
  const nodes = [
    await node(folder, parentId, parentNk, 2, 'Año 2026'),
    await node(file, folder, key(folder), 1, 'informe 😀.pdf'),
    // Nombre que no abre: se rota con uno provisional.
    { ...(await node(sub, folder, key(folder), 0, 'x')), encMeta: new Uint8Array(90).fill(7) },
    // NK que no abre: se aparta con lo que cuelga de ella.
    {
      ...(await node(file, folder, generateKey(), 3, 'x')),
      id: lost,
      encMeta: new Uint8Array(90).fill(8),
    },
    { ...(await node(file, folder, generateKey(), 0, 'x')), id: lostChild, parentId: lost },
    await sealedFile(received, folder),
    await node(broken, sub, key(sub), 4, 'dañado.bin'),
  ];
  const version = async (v: string, n: string, epoch: number, k = key(n)) => ({
    id: v,
    nodeId: n,
    wrappedCvk: await wrapContentKey(k, generateKey(), { versionId: v, nodeId: n, epoch }),
  });
  const versions = [
    await version(id(0x10), file, 1),
    await version(id(0x11), file, 1),
    await version(id(0x12), lostChild, 0, generateKey()),
    await version(id(0x13), received, 0),
    await version(id(0x14), broken, 4, generateKey()),
  ];
  const share = async (
    s: string,
    n: string,
    role: GrantRole,
    epoch: number,
    seed = owner.signSeed,
  ) => {
    const sealed = await sealNodeKeyForUser(grantee.encPublicKey, {
      nodeId: n,
      epoch,
      nk: nk.get(n) ?? generateKey(),
    });
    const g = {
      grantId: s,
      nodeId: n,
      granteeId: id(0xf0),
      role,
      epoch,
      granteeKeyVersion: 3,
      granteePkEnc: grantee.encPublicKey,
      sealed,
    };
    return {
      id: s,
      nodeId: n,
      granteeId: g.granteeId,
      role,
      keyEpoch: epoch,
      granteeKeyVersion: 3,
      recipientEncPk: g.granteePkEnc,
      sealed,
      signature: await signGrant(seed, g),
    };
  };
  const shares = [
    await share(id(0x20), folder, 'reader', 2),
    await share(id(0x21), file, 'editor', 1),
    await share(id(0x22), folder, 'editor', 2), // revocado
    await share(id(0x23), folder, 'reader', 1), // de otra epoch
    await share(id(0x24), folder, 'editor', 2, generateKey()), // sin la firma del dueño
    { ...(await share(id(0x25), folder, 'reader', 2)), role: 'editor' as const }, // con otro rol
    await share(id(0x26), lost, 'reader', 3),
  ];
  const link = async (l: string, n: string, epoch: number, master = mk) => {
    const linkSecret = generateKey();
    const { kLink } = await deriveLinkKeys(linkSecret);
    return {
      id: l,
      nodeId: n,
      keyEpoch: epoch,
      ownerCopy: await wrapLinkOwnerCopy(
        master,
        { linkSecret, kLink },
        { linkId: l, nodeId: n, epoch },
      ),
    };
  };
  const links = [
    await link(id(0x40), folder, 2),
    await link(id(0x41), file, 1),
    await link(id(0x42), folder, 2), // revocado
    await link(id(0x43), folder, 1), // de otra epoch
    await link(id(0x44), folder, 2, generateKey()), // de otra cuenta
  ];
  const requests = [
    await request(id(0x30), mk),
    await request(id(0x31), generateKey()), // de otra cuenta
  ];
  return {
    rotation: encode({
      rootId: folder,
      parentId,
      parentNk,
      nodes,
      versions,
      shares,
      links,
      requests,
      excluded: [id(0x22), id(0x42)],
      signSeed: owner.signSeed,
      masterKey: mk,
      granteeSignPublicKey: grantee.signPublicKey,
      granteeSecretKey: grantee.encSecretKey,
    }),
    adopt: encode({
      requestId: id(0x30),
      reqPublicKey: req.publicKey,
      reqSecretKey: req.secretKey,
      parentNk: key(folder),
      nodes: [nodes[5]!],
      versions: [versions[3]!],
    }),
  };
}

export type RotationVectorInput = Awaited<ReturnType<typeof buildRotationInput>>;

/** Rota la entrada con el RNG determinista. */
export async function rotateVector(input: Record<string, unknown>) {
  const { excluded, ...rest } = decode(input) as unknown as RotationInput & { excluded: string[] };
  return withDeterministicRandom('fd-vectors/rotation', () =>
    rotateSubtree({
      ...rest,
      excludeShareIds: excluded,
      excludeLinkIds: excluded,
      excludeRequestIds: excluded,
    }),
  );
}

export async function buildRotationOutput(input: RotationVectorInput) {
  const out = await rotateVector(input.rotation);
  const a = decode(input.adopt) as Record<string, never>;
  const adopted = await withDeterministicRandom('fd-vectors/adopt', () =>
    rekeySealedFile({
      requestId: a.requestId!,
      req: { publicKey: a.reqPublicKey!, secretKey: a.reqSecretKey! },
      parentNk: a.parentNk!,
      node: (a.nodes as unknown as never[])[0]!,
      versions: a.versions!,
    }),
  );
  return {
    rotation: {
      ...encode({ ...out, shares: [], undecryptable: undefined }),
      shares: out.shares.map((s) => s.id),
      // El vector (compartido con la app Android) solo fija los ids; el nombre provisional ya va en encMeta.
      undecryptable: {
        ...out.undecryptable,
        names: out.undecryptable.names.map((n) => n.id),
      },
    },
    adopt: encode({
      keyEpoch: adopted.keyEpoch,
      wrappedKey: adopted.wrappedKey,
      encMeta: adopted.encMeta,
      versions: adopted.versions,
    }),
  };
}
