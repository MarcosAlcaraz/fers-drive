/**
 * Vectores propios: reproduce byte a byte `test-vectors/*.json` (Node y navegador) y comprueba
 * que se descifran. Con FD_WRITE_VECTORS=1 (solo Node) los regenera.
 */
import { describe, expect, it } from 'vitest';
import { fromHex, toHex } from '../src/bytes.js';
import { createDecryptStream, deriveContentKeys, verifyHeader } from '../src/file.js';
import { openAppHandoff, sealAppHandoff } from '../src/handoff.js';
import {
  generateBoxKeyPair,
  openGrant,
  openSealedNodeKeyForImport,
  openSealedNodeKeyForRequest,
  openSealedNodeKeyForUserUnverified,
  sealNodeKeyForImport,
  sealNodeKeyForRequest,
  sealNodeKeyForUser,
  verifyEncryptionKey,
  verifyGrant,
} from '../src/identity.js';
import { KDF_V1 } from '../src/kdf.js';
import {
  unwrapContentKey,
  unwrapMasterKey,
  unwrapNodeKey,
  unwrapRootNodeKey,
  unwrapSecretKey,
} from '../src/keys.js';
import {
  decodeFragment,
  deriveLinkKeys,
  unwrapLinkNodeKey,
  unwrapLinkOwnerCopy,
} from '../src/link.js';
import {
  decodeRequestFragment,
  decryptRequestTitle,
  requestAuth,
  unwrapRequestOwnerKey,
} from '../src/request.js';
import { decryptNodeMeta, decryptPrefs, decryptVersionMeta } from '../src/metadata.js';
import { parseRecoveryKey } from '../src/recovery.js';
import { VECTOR_BUILDERS } from './vector-builders.js';
import {
  type RotationVectorInput,
  buildRotationInput,
  buildRotationOutput,
} from './rotation-vectors.js';
import { IDS, collect, pattern, sha256Hex, streamOf } from './helpers.js';
import kdfJson from '../test-vectors/kdf.json' with { type: 'json' };
import recoveryJson from '../test-vectors/recovery.json' with { type: 'json' };
import envelopesJson from '../test-vectors/envelopes.json' with { type: 'json' };
import identityJson from '../test-vectors/identity.json' with { type: 'json' };
import fileJson from '../test-vectors/file.json' with { type: 'json' };
import linkJson from '../test-vectors/link.json' with { type: 'json' };
import accountJson from '../test-vectors/account.json' with { type: 'json' };
import treeJson from '../test-vectors/tree.json' with { type: 'json' };
import handoffJson from '../test-vectors/handoff.json' with { type: 'json' };
import androidJson from '../test-vectors/android-write.json' with { type: 'json' };
import androidShareJson from '../test-vectors/android-share.json' with { type: 'json' };
import rotationJson from '../test-vectors/rotation.json' with { type: 'json' };
import sealedJson from '../test-vectors/sealed.json' with { type: 'json' };

const env = (globalThis as { process?: { env: Record<string, string | undefined> } }).process?.env;
const WRITE = env?.FD_WRITE_VECTORS === '1';

const stored: Record<keyof typeof VECTOR_BUILDERS, unknown> = {
  kdf: kdfJson,
  recovery: recoveryJson,
  envelopes: envelopesJson,
  identity: identityJson,
  file: fileJson,
  link: linkJson,
  account: accountJson,
  tree: treeJson,
};

async function writeJson(name: string, value: unknown) {
  const fsName = 'node:fs/promises';
  const fs = (await import(/* @vite-ignore */ fsName)) as {
    writeFile(path: URL, data: string): Promise<void>;
  };
  await fs.writeFile(
    new URL(`../test-vectors/${name}.json`, import.meta.url),
    JSON.stringify(value, null, 2) + '\n',
  );
}

describe.runIf(WRITE)('generación de vectores', () => {
  it('escribe test-vectors/*.json', async () => {
    for (const [name, build] of Object.entries(VECTOR_BUILDERS))
      await writeJson(name, await build());
    const id = await VECTOR_BUILDERS.identity();
    const pk = fromHex(id.encPublicKeyHex);
    const nk = fromHex(envelopesJson.keys.nkFolderHex);
    await writeJson('sealed', {
      note: 'Sobres sellados (no deterministas): se generan una vez y se comprueba que se abren.',
      recipientPublicKeyHex: id.encPublicKeyHex,
      recipientSecretKeyHex: id.encSecretKeyHex,
      nkHex: toHex(nk),
      user: {
        nodeId: IDS.folder,
        epoch: 7,
        sealedHex: toHex(await sealNodeKeyForUser(pk, { nodeId: IDS.folder, epoch: 7, nk })),
      },
      request: {
        nodeId: IDS.file,
        requestId: IDS.request,
        sealedHex: toHex(
          await sealNodeKeyForRequest(pk, { nodeId: IDS.file, requestId: IDS.request, nk }),
        ),
      },
      import: {
        nodeId: IDS.root,
        importId: IDS.import,
        sealedHex: toHex(
          await sealNodeKeyForImport(pk, { nodeId: IDS.root, importId: IDS.import, nk }),
        ),
      },
    });
    const input = await buildRotationInput();
    await writeJson('rotation', {
      note: 'La entrada se genera una vez (lleva sobres sellados); la salida se reproduce byte a byte.',
      input,
      output: await buildRotationOutput(input),
    });
    const ctx = { nonce: pattern(32, 21), origin: 'https://drive.example.com', userId: IDS.user };
    const mk = pattern(32, 22);
    await writeJson('handoff', {
      note: 'Entrega de la app a la web (no determinista): se genera una vez y se comprueba que se abre.',
      recipientPublicKeyHex: id.encPublicKeyHex,
      recipientSecretKeyHex: id.encSecretKeyHex,
      nonceHex: toHex(ctx.nonce),
      origin: ctx.origin,
      userId: ctx.userId,
      mkHex: toHex(mk),
      sealedHex: toHex(await sealAppHandoff(pk, ctx, mk)),
    });
  }, 120_000);
});

describe.skipIf(WRITE)('vectores propios (reproducción byte a byte)', () => {
  for (const name of Object.keys(VECTOR_BUILDERS) as (keyof typeof VECTOR_BUILDERS)[]) {
    it(`reproduce ${name}.json`, async () => {
      expect(await VECTOR_BUILDERS[name]()).toEqual(stored[name]);
    }, 60_000);
  }

  it('reproduce rotation.json', async () => {
    const input = rotationJson.input as unknown as RotationVectorInput;
    expect(JSON.parse(JSON.stringify(await buildRotationOutput(input)))).toEqual(
      rotationJson.output,
    );
  });
});

describe.skipIf(WRITE)('vectores propios (apertura)', () => {
  const k = envelopesJson.keys;
  const e = envelopesJson.envelopes;
  const h = fromHex;

  it('entrega de la app: se abre solo con su contexto', async () => {
    const v = handoffJson;
    const keys = { publicKey: h(v.recipientPublicKeyHex), secretKey: h(v.recipientSecretKeyHex) };
    const ctx = { nonce: h(v.nonceHex), origin: v.origin, userId: v.userId };
    expect(toHex(await openAppHandoff(keys, h(v.sealedHex), ctx))).toBe(v.mkHex);
    for (const bad of [
      { nonce: pattern(32, 23) },
      { origin: 'https://drive.example.com:8443' },
      { userId: IDS.root },
    ]) {
      await expect(openAppHandoff(keys, h(v.sealedHex), { ...ctx, ...bad })).rejects.toMatchObject({
        code: 'context_mismatch',
      });
    }
    const other = await generateBoxKeyPair();
    await expect(openAppHandoff(other, h(v.sealedHex), ctx)).rejects.toMatchObject({
      code: 'decrypt_failed',
    });
  });

  it('KDF: NFC y NFD dan las mismas claves', () => {
    const [, nfd, nfc] = kdfJson.cases;
    expect(nfd!.authKeyHex).toBe(nfc!.authKeyHex);
    expect(kdfJson.cases[0]!.memKiB).toBe(KDF_V1.memKiB);
    // La cadena de envolturas parte de la KEK_pw de la contraseña del caso «ascii».
    expect(envelopesJson.keys.kekPwHex).toBe(kdfJson.cases[0]!.kekPwHex);
  });

  it('RK: el texto formateado se vuelve a leer', async () => {
    for (const c of recoveryJson.cases)
      expect(toHex(await parseRecoveryKey(c.formatted))).toBe(c.rkHex);
  });

  it('abre todas las envolturas con su contexto', async () => {
    const mk = await unwrapMasterKey(h(k.kekPwHex), h(e.mkPw!), { userId: IDS.user, kind: 'pw' });
    expect(toHex(mk)).toBe(k.mkHex);
    expect(
      toHex(await unwrapMasterKey(h(k.kekRecHex), h(e.mkRec!), { userId: IDS.user, kind: 'rec' })),
    ).toBe(k.mkHex);
    expect(
      toHex(
        await unwrapSecretKey(mk, h(e.skEnc!), { userId: IDS.user, keyVersion: 1, type: 'enc' }),
      ),
    ).toBe(k.encSecretKeyHex);
    expect(
      toHex(
        await unwrapSecretKey(mk, h(e.skSign!), { userId: IDS.user, keyVersion: 1, type: 'sign' }),
      ),
    ).toBe(k.signSeedHex);
    const root = await unwrapRootNodeKey(mk, h(e.nkRoot!), { userId: IDS.user, nodeId: IDS.root });
    const folder = await unwrapNodeKey(root, h(e.nkFolder!), {
      childId: IDS.folder,
      parentId: IDS.root,
      epoch: 0,
    });
    const file = await unwrapNodeKey(folder, h(e.nkFile!), {
      childId: IDS.file,
      parentId: IDS.folder,
      epoch: 3,
    });
    expect(toHex(file)).toBe(k.nkFileHex);
    const cvk = await unwrapContentKey(file, h(e.cvk!), {
      versionId: IDS.version,
      nodeId: IDS.file,
      epoch: 3,
    });
    expect(toHex(cvk)).toBe(k.cvkHex);
    expect((await decryptNodeMeta(file, IDS.file, h(e.metaFile!))).name).toBe(
      'informe final ñ.pdf',
    );
    expect((await decryptVersionMeta(cvk, IDS.blob, h(e.vmeta!))).size).toBe(2621440);
  });

  it('firmas de identidad y grant', async () => {
    const id = identityJson;
    expect(
      await verifyEncryptionKey(
        h(id.signPublicKeyHex),
        IDS.user,
        h(id.encPublicKeyHex),
        h(id.pkSigHex),
      ),
    ).toBe(true);
    const grant = {
      grantId: IDS.grant,
      nodeId: IDS.folder,
      granteeId: IDS.user2,
      role: 'editor' as const,
      epoch: 7,
      granteeKeyVersion: 2,
      granteePkEnc: h(id.encPublicKeyHex),
      sealed: h(id.grant.sealedHex),
    };
    expect(await verifyGrant(h(id.signPublicKeyHex), grant, h(id.grant.sigHex))).toBe(true);
  });

  it('abre los sobres sellados generados en Node', async () => {
    const s = sealedJson;
    const keys = { publicKey: h(s.recipientPublicKeyHex), secretKey: h(s.recipientSecretKeyHex) };
    expect(toHex(await openSealedNodeKeyForUserUnverified(keys, h(s.user.sealedHex), s.user))).toBe(
      s.nkHex,
    );
    expect(toHex(await openSealedNodeKeyForRequest(keys, h(s.request.sealedHex), s.request))).toBe(
      s.nkHex,
    );
    expect(toHex(await openSealedNodeKeyForImport(keys, h(s.import.sealedHex), s.import))).toBe(
      s.nkHex,
    );
  });

  it('enlace: desenvuelve la NK con y sin contraseña', async () => {
    const l = linkJson;
    const ls = h(l.linkSecretHex);
    const a = await deriveLinkKeys(ls);
    expect(
      toHex(
        await unwrapLinkNodeKey(a.kLink, h(l.noPassword.wrappedNkHex), {
          linkId: IDS.link,
          nodeId: IDS.file,
        }),
      ),
    ).toBe(l.nkHex);
    const b = await deriveLinkKeys(ls, {
      password: l.withPassword.password,
      params: { ...KDF_V1, salt: h(l.withPassword.saltHex) },
    });
    expect(toHex(b.linkAuth!)).toBe(l.withPassword.linkAuthHex);
  });

  it('árbol: abre la cadena de NK, los nombres, la versión y el llavero', async () => {
    const t = treeJson;
    const b = (s: string) =>
      Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
    const [root, folder, file] = t.sync.nodes as [
      (typeof t.sync.nodes)[0],
      (typeof t.sync.nodes)[0],
      (typeof t.sync.nodes)[0],
    ];
    const mk = h(t.mkHex);
    let nk = await unwrapRootNodeKey(mk, b(root.wrappedKey), { userId: t.userId, nodeId: root.id });
    for (const n of [folder, file]) {
      nk = await unwrapNodeKey(nk, b(n.wrappedKey), {
        childId: n.id,
        parentId: n.parentId!,
        epoch: n.keyEpoch,
      });
      const { name } = await decryptNodeMeta(nk, n.id, b(n.encMeta));
      expect(name).toBe((t.names as Record<string, string>)[n.id]);
    }
    const v = t.version;
    const cvk = await unwrapContentKey(nk, b(v.wrappedCvk), {
      versionId: v.id,
      nodeId: file.id,
      epoch: file.keyEpoch,
    });
    expect(toHex(cvk)).toBe(t.cvkHex);
    expect(await decryptVersionMeta(cvk, v.blobId, b(v.encVmeta))).toEqual(t.vmeta);
    const prefs = await decryptPrefs(mk, t.userId, b(t.prefs.enc));
    expect(prefs).toEqual({ counter: 1, prefs: { v: 3, epochs: t.prefs.epochs } });
  });

  it('app Android: abre lo que escribe sobre ese mismo árbol', async () => {
    const t = treeJson;
    const a = androidJson;
    const b = (s: string) =>
      Uint8Array.from(atob(s.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
    const [root, folder, file] = t.sync.nodes as [
      (typeof t.sync.nodes)[0],
      (typeof t.sync.nodes)[0],
      (typeof t.sync.nodes)[0],
    ];
    const rootNk = await unwrapRootNodeKey(h(t.mkHex), b(root.wrappedKey), {
      userId: t.userId,
      nodeId: root.id,
    });
    const open = (
      parent: Uint8Array,
      wrapped: string,
      child: string,
      parentId: string,
      epoch = 0,
    ) => unwrapNodeKey(parent, b(wrapped), { childId: child, parentId, epoch });
    const folderNk = await open(rootNk, folder.wrappedKey, folder.id, root.id, folder.keyEpoch);
    const fileNk = await open(folderNk, file.wrappedKey, file.id, folder.id, file.keyEpoch);
    const nks: Record<string, [Uint8Array, number]> = { [file.id]: [fileNk, file.keyEpoch] };

    for (const [n, parent, parentNode] of [
      [a.folder, rootNk, root],
      [a.file, folderNk, folder],
      [a.copy, rootNk, root],
    ] as const) {
      expect([n.parentId, n.parentKeyEpoch]).toEqual([parentNode.id, parentNode.keyEpoch]);
      const nk = await open(parent, n.wrappedKey, n.id, n.parentId);
      expect((await decryptNodeMeta(nk, n.id, b(n.encMeta))).name).toBe(n.name);
      nks[n.id] = [nk, 0];
    }
    expect(a.rename.keyEpoch).toBe(file.keyEpoch);
    expect((await decryptNodeMeta(fileNk, file.id, b(a.rename.encMeta))).name).toBe(a.rename.name);
    expect(a.move).toMatchObject({ expectedParentId: folder.id, parentId: root.id });
    expect(toHex(await open(rootNk, a.move.wrappedKey, file.id, root.id, a.move.keyEpoch))).toBe(
      toHex(fileNk),
    );
    const copied = await unwrapContentKey(nks[a.copy.id]![0], b(a.copy.wrappedCvk), {
      versionId: a.copy.versionId,
      nodeId: a.copy.id,
      epoch: 0,
    });
    expect(toHex(copied)).toBe(t.cvkHex);

    for (const v of a.versions) {
      const [nk, epoch] = nks[v.nodeId]!;
      expect(v.keyEpoch).toBe(epoch);
      const ctx = { versionId: v.id, nodeId: v.nodeId, epoch };
      const cvk = await unwrapContentKey(nk, b(v.wrappedCvk), ctx);
      expect(await decryptVersionMeta(cvk, v.blobId, b(v.encVmeta))).toEqual(v.vmeta);
      const blob = h(v.blobHex);
      expect(blob.length).toBe(v.cipherSize);
      const keys = await deriveContentKeys(cvk, v.blobId);
      const plain = await collect(
        streamOf(blob, 77).pipeThrough(createDecryptStream(keys, { realSize: v.vmeta.size })),
      );
      expect(toHex(plain)).toBe(v.plainHex);
    }
  });

  it('app Android: abre lo que comparte (permiso, enlaces, solicitud y llavero)', async () => {
    const a = androidShareJson;
    const [mk, epoch] = [h(a.mkHex), a.epoch];
    const keys = {
      publicKey: h(a.granteePublicKeyHex),
      secretKey: h(a.granteeSecretKeyHex),
    };
    const grant = {
      grantId: IDS.grant,
      nodeId: IDS.folder,
      granteeId: IDS.user2,
      role: a.grant.role as 'editor',
      epoch,
      granteeKeyVersion: a.grant.granteeKeyVersion,
      sealed: h(a.grant.sealedHex),
    };
    const signature = h(a.grant.signatureHex);
    const nk = await openGrant(keys, grant, signature, h(a.signPublicKeyHex));
    expect(toHex(nk)).toBe(a.nkHex);

    for (const l of a.links) {
      const secret = decodeFragment(l.fragment);
      const derived = await deriveLinkKeys(
        secret,
        l.password === null
          ? undefined
          : { password: l.password, params: { ...KDF_V1, salt: h(l.saltHex!) } },
      );
      expect(toHex(derived.linkAuth)).toBe(l.linkAuthHex);
      const ctx = { linkId: IDS.link, nodeId: IDS.folder };
      expect(toHex(await unwrapLinkNodeKey(derived.kLink, h(l.wrappedNkHex), ctx))).toBe(a.nkHex);
      const copy = await unwrapLinkOwnerCopy(mk, h(l.ownerCopyHex), { ...ctx, epoch });
      expect([toHex(copy.linkSecret), toHex(copy.kLink)]).toEqual([
        toHex(secret),
        toHex(derived.kLink),
      ]);
    }

    const r = a.request;
    const { pkReq, reqSecret } = decodeRequestFragment(r.fragment);
    expect(await decryptRequestTitle(reqSecret, IDS.request, h(r.encTitleHex))).toBe(r.title);
    expect(toHex(await requestAuth(reqSecret))).toBe(r.reqAuthHex);
    // Rechaza la clave si no es la pareja de pk_req.
    await unwrapRequestOwnerKey(mk, h(r.ownerKeyHex), {
      requestId: IDS.request,
      folderId: IDS.folder,
      epoch,
      pkReq,
    });

    const { counter, prefs } = await decryptPrefs(mk, IDS.user, h(a.keyring.encHex));
    expect({ counter, prefs }).toEqual({ counter: a.keyring.counter, prefs: a.keyring.prefs });
  });

  it('descifra los blobs de archivo y recupera el claro', async () => {
    for (const c of fileJson.cases) {
      const keys = await deriveContentKeys(h(fileJson.cvkHex), fileJson.blobId, {
        chunkLog2: c.chunkLog2,
      });
      expect((await verifyHeader(keys, h(c.headerHex))).padded).toBe(c.padding);
      if (!c.blobHex) continue;
      const blob = h(c.blobHex);
      expect(await sha256Hex(blob)).toBe(c.blobSha256);
      const plain = await collect(
        streamOf(blob, 777).pipeThrough(createDecryptStream(keys, { realSize: c.plainSize })),
      );
      expect(toHex(plain)).toBe(toHex(pattern(c.plainSize, c.patternSalt)));
    }
  });
});
