/**
 * Construcción determinista de los vectores propios (`test-vectors/*.json`). Las mismas funciones
 * generan los JSON (`pnpm --filter @fers-drive/crypto vectors:generate`) y los reproducen byte a
 * byte en Node y en el navegador. Todo se ejecuta en secuencia para que el orden de consumo del RNG
 * determinista no dependa de la planificación asíncrona.
 */
import { fromHex, toHex } from '../src/bytes.js';
import { cipherSize, createEncryptStream, deriveContentKeys } from '../src/file.js';
import {
  AAD,
  deriveDerivativeKey,
  generateKey,
  wrapContentKey,
  wrapLinkSecret,
  wrapMasterKey,
  wrapNodeKey,
  wrapRequestSecretKey,
  wrapRootNodeKey,
  wrapSecretKey,
} from '../src/keys.js';
import { type KdfParams, KDF_V1, argon2id, derivePasswordKeys } from '../src/kdf.js';
import { deriveRecoveryKeys, formatRecoveryKey, generateRecoveryKey } from '../src/recovery.js';
import {
  generateBoxKeyPair,
  generateIdentity,
  identityFingerprint,
  signEncryptionKey,
  signGrant,
} from '../src/identity.js';
import {
  encryptLocal,
  encryptNodeMeta,
  encryptPrefs,
  encryptVersionMeta,
  padme,
} from '../src/metadata.js';
import { deriveLinkKeys, wrapLinkNodeKey, wrapLinkOwnerCopy } from '../src/link.js';
import {
  encodeRequestFragment,
  encryptRequestTitle,
  requestAuth,
  requestFragmentSecret,
  wrapRequestOwnerKey,
} from '../src/request.js';
import { randomBytes } from '../src/rng.js';
import { withDeterministicRandom } from '../src/testing.js';
import { IDS, collect, pattern, sha256Hex, streamOf } from './helpers.js';

export interface KdfVector {
  name: string;
  password: string;
  saltHex: string;
  memKiB: number;
  iterations: number;
  prkHex: string;
  authKeyHex: string;
  kekPwHex: string;
}

export async function buildKdfVectors(): Promise<{ cases: KdfVector[] }> {
  const inputs = [
    {
      name: 'ascii',
      password: 'correct horse battery staple',
      salt: '000102030405060708090a0b0c0d0e0f',
    },
    // «contraseña» en NFD: debe dar lo mismo que en NFC.
    {
      name: 'nfd',
      password: 'contrasen\u0303a segura 2026',
      salt: 'f0e0d0c0b0a090807060504030201000',
    },
    { name: 'nfc', password: 'contraseña segura 2026', salt: 'f0e0d0c0b0a090807060504030201000' },
  ];
  const cases: KdfVector[] = [];
  for (const i of inputs) {
    const params: KdfParams = { ...KDF_V1, salt: fromHex(i.salt) };
    const prk = await argon2id(i.password, params);
    const keys = await derivePasswordKeys(i.password, params);
    cases.push({
      name: i.name,
      password: i.password,
      saltHex: i.salt,
      memKiB: params.memKiB,
      iterations: params.iterations,
      prkHex: toHex(prk),
      authKeyHex: toHex(keys.authKey),
      kekPwHex: toHex(keys.kekPw),
    });
  }
  return { cases };
}

export async function buildRecoveryVectors() {
  return withDeterministicRandom('fd-vectors/recovery', async () => {
    const cases = [];
    for (let n = 0; n < 3; n++) {
      const rk = generateRecoveryKey();
      const keys = await deriveRecoveryKeys(rk);
      cases.push({
        rkHex: toHex(rk),
        formatted: await formatRecoveryKey(rk),
        recAuthHex: toHex(keys.recAuth),
        kekRecHex: toHex(keys.kekRec),
      });
    }
    return { cases };
  });
}

export interface EnvelopeVector {
  name: string;
  keyHex: string;
  plaintextHex: string;
  aadHex: string;
  envelopeHex: string;
}

/** Sobres de cada tipo de envoltura con sus AAD exactos. `keyHex` es la clave del sobre (ya derivada). */
/** Contraseña y salt de la cadena completa (contraseña → MK → NK → CVK → archivo). */
export const CHAIN_PASSWORD = 'correct horse battery staple';
export const CHAIN_SALT_HEX = '000102030405060708090a0b0c0d0e0f';

export async function buildEnvelopeVectors() {
  // KEK_pw sale de la contraseña (no consume el RNG determinista).
  const { kekPw } = await derivePasswordKeys(CHAIN_PASSWORD, {
    ...KDF_V1,
    salt: fromHex(CHAIN_SALT_HEX),
  });
  return withDeterministicRandom('fd-vectors/envelopes', async () => {
    const kekRec = generateKey();
    const mk = generateKey();
    const id = await generateIdentity();
    const nkRoot = generateKey();
    const nkFolder = generateKey();
    const nkFile = generateKey();
    const cvk = generateKey();
    const req = await generateBoxKeyPair();
    const linkSecret = generateKey();

    const wrapped = {
      mkPw: await wrapMasterKey(kekPw, mk, { userId: IDS.user, kind: 'pw' }),
      mkRec: await wrapMasterKey(kekRec, mk, { userId: IDS.user, kind: 'rec' }),
      skEnc: await wrapSecretKey(mk, id.encSecretKey, {
        userId: IDS.user,
        keyVersion: 1,
        type: 'enc',
      }),
      skSign: await wrapSecretKey(mk, id.signSeed, {
        userId: IDS.user,
        keyVersion: 1,
        type: 'sign',
      }),
      nkRoot: await wrapRootNodeKey(mk, nkRoot, { userId: IDS.user, nodeId: IDS.root }),
      nkFolder: await wrapNodeKey(nkRoot, nkFolder, {
        childId: IDS.folder,
        parentId: IDS.root,
        epoch: 0,
      }),
      nkFile: await wrapNodeKey(nkFolder, nkFile, {
        childId: IDS.file,
        parentId: IDS.folder,
        epoch: 3,
      }),
      cvk: await wrapContentKey(nkFile, cvk, {
        versionId: IDS.version,
        nodeId: IDS.file,
        epoch: 3,
      }),
      skReq: await wrapRequestSecretKey(nkFolder, req.secretKey, {
        requestId: IDS.request,
        folderId: IDS.folder,
      }),
      linkSecret: await wrapLinkSecret(nkFile, linkSecret, { linkId: IDS.link, nodeId: IDS.file }),
      metaFolder: await encryptNodeMeta(nkFolder, IDS.folder, {
        name: 'Documentos',
        type: 'folder',
      }),
      metaFile: await encryptNodeMeta(nkFile, IDS.file, {
        name: 'informe final ñ.pdf',
        type: 'file',
        mime: 'application/pdf',
      }),
      vmeta: await encryptVersionMeta(cvk, IDS.blob, {
        size: 2621440,
        mtime: 1766534400000,
        mime: 'application/pdf',
      }),
    };
    return {
      ids: IDS,
      chain: {
        password: CHAIN_PASSWORD,
        saltHex: CHAIN_SALT_HEX,
        memKiB: KDF_V1.memKiB,
        iterations: KDF_V1.iterations,
      },
      keys: {
        kekPwHex: toHex(kekPw),
        kekRecHex: toHex(kekRec),
        mkHex: toHex(mk),
        encSecretKeyHex: toHex(id.encSecretKey),
        encPublicKeyHex: toHex(id.encPublicKey),
        signSeedHex: toHex(id.signSeed),
        signPublicKeyHex: toHex(id.signPublicKey),
        nkRootHex: toHex(nkRoot),
        nkFolderHex: toHex(nkFolder),
        nkFileHex: toHex(nkFile),
        cvkHex: toHex(cvk),
        skReqHex: toHex(req.secretKey),
        pkReqHex: toHex(req.publicKey),
        linkSecretHex: toHex(linkSecret),
      },
      aad: {
        mkPw: toHex(AAD.mk(IDS.user, 'pw')),
        mkRec: toHex(AAD.mk(IDS.user, 'rec')),
        skEnc: toHex(AAD.sk(IDS.user, 1, 'enc')),
        skSign: toHex(AAD.sk(IDS.user, 1, 'sign')),
        nkRoot: toHex(AAD.nkRoot(IDS.user, IDS.root)),
        nkFolder: toHex(AAD.nk(IDS.folder, IDS.root, 0)),
        nkFile: toHex(AAD.nk(IDS.file, IDS.folder, 3)),
        cvk: toHex(AAD.cvk(IDS.version, IDS.file, 3)),
        skReq: toHex(AAD.req(IDS.request, IDS.folder)),
        linkSecret: toHex(AAD.link(IDS.link, IDS.file)),
        metaFolder: toHex(AAD.meta(IDS.folder)),
        metaFile: toHex(AAD.meta(IDS.file)),
        vmeta: toHex(AAD.vmeta(IDS.blob)),
      },
      envelopes: Object.fromEntries(Object.entries(wrapped).map(([k, v]) => [k, toHex(v)])),
    };
  });
}

export async function buildIdentityVectors() {
  return withDeterministicRandom('fd-vectors/identity', async () => {
    const id = await generateIdentity();
    const pkSig = await signEncryptionKey(id.signSeed, IDS.user, id.encPublicKey);
    // El sobre sellado no es determinista (libsodium genera la clave efímera); se firma uno fijo.
    const sealed = fromHex('0102' + toHex(randomBytes(32 + 52 + 16)));
    const grantSig = await signGrant(id.signSeed, {
      grantId: IDS.grant,
      nodeId: IDS.folder,
      granteeId: IDS.user2,
      role: 'editor',
      epoch: 7,
      granteeKeyVersion: 2,
      granteePkEnc: id.encPublicKey,
      sealed,
    });
    return {
      ids: IDS,
      encSecretKeyHex: toHex(id.encSecretKey),
      encPublicKeyHex: toHex(id.encPublicKey),
      signSeedHex: toHex(id.signSeed),
      signPublicKeyHex: toHex(id.signPublicKey),
      pkSigHex: toHex(pkSig),
      grant: {
        role: 'editor',
        epoch: 7,
        granteeKeyVersion: 2,
        sealedHex: toHex(sealed),
        sigHex: toHex(grantSig),
      },
    };
  });
}

export interface FileVector {
  name: string;
  chunkLog2: number;
  plainSize: number;
  patternSalt: number;
  padding: boolean;
  cipherSize: number;
  headerHex: string;
  /** Blob completo si es pequeño; si no, solo su SHA-256. */
  blobHex?: string;
  blobSha256: string;
}

export async function buildFileVectors() {
  // Misma CVK que la cadena de envolturas: permite descifrar desde la contraseña.
  const cvk = fromHex((await buildEnvelopeVectors()).keys.cvkHex);
  return withDeterministicRandom('fd-vectors/file', async () => {
    const specs: {
      name: string;
      chunkLog2: number;
      size: number;
      padding?: boolean;
      full: boolean;
    }[] = [
      { name: 'empty-4k', chunkLog2: 12, size: 0, full: true },
      { name: 'one-byte-4k', chunkLog2: 12, size: 1, full: true },
      { name: 'c-minus-1-4k', chunkLog2: 12, size: 4095, full: true },
      { name: 'exact-c-4k', chunkLog2: 12, size: 4096, full: true },
      { name: 'c-plus-1-4k', chunkLog2: 12, size: 4097, full: true },
      { name: 'three-chunks-4k', chunkLog2: 12, size: 10000, full: true },
      { name: 'padded-4k', chunkLog2: 12, size: 5000, padding: true, full: true },
      { name: 'empty-1m', chunkLog2: 20, size: 0, full: true },
      { name: 'small-1m', chunkLog2: 20, size: 37, full: true },
      { name: 'large-1m', chunkLog2: 20, size: 2 * 1048576 + 524288, full: false },
    ];
    const cases: FileVector[] = [];
    for (const [i, s] of specs.entries()) {
      const keys = await deriveContentKeys(cvk, IDS.blob, { chunkLog2: s.chunkLog2 });
      const plain = pattern(s.size, i);
      const blob = await collect(
        streamOf(plain, 3000).pipeThrough(
          createEncryptStream(keys, { padding: s.padding ?? false }),
        ),
      );
      cases.push({
        name: s.name,
        chunkLog2: s.chunkLog2,
        plainSize: s.size,
        patternSalt: i,
        padding: s.padding ?? false,
        cipherSize: blob.byteLength,
        headerHex: toHex(blob.subarray(0, 64)),
        ...(s.full ? { blobHex: toHex(blob) } : {}),
        blobSha256: await sha256Hex(blob),
      });
    }
    return { cvkHex: toHex(cvk), blobId: IDS.blob, cases };
  });
}

export async function buildLinkVectors() {
  return withDeterministicRandom('fd-vectors/link', async () => {
    const linkSecret = generateKey();
    const nk = generateKey();
    const salt = randomBytes(16);
    const plain = await deriveLinkKeys(linkSecret);
    const withPw = await deriveLinkKeys(linkSecret, {
      password: 'enlace-secreto',
      params: { ...KDF_V1, salt },
    });
    return {
      ids: IDS,
      linkSecretHex: toHex(linkSecret),
      nkHex: toHex(nk),
      noPassword: {
        kLinkHex: toHex(plain.kLink),
        wrappedNkHex: toHex(
          await wrapLinkNodeKey(plain.kLink, nk, { linkId: IDS.link, nodeId: IDS.file }),
        ),
      },
      withPassword: {
        password: 'enlace-secreto',
        saltHex: toHex(salt),
        kLinkHex: toHex(withPw.kLink),
        linkAuthHex: toHex(withPw.linkAuth!),
        wrappedNkHex: toHex(
          await wrapLinkNodeKey(withPw.kLink, nk, { linkId: IDS.link, nodeId: IDS.file }),
        ),
      },
    };
  });
}

/** Datos de la cuenta y copias del dueño: preferencias, datos locales, enlaces y solicitudes. */
export async function buildAccountVectors() {
  return withDeterministicRandom('fd-vectors/account', async () => {
    const mk = generateKey();
    const id = await generateIdentity();
    const req = await generateBoxKeyPair();
    const linkSecret = generateKey();
    const kLink = generateKey();
    const cvk = generateKey();
    // Orden de claves, escapes, Unicode y números tal como los escribe JSON.stringify.
    const prefs = {
      z: 'a/b </c> "ñ" 😀 \\ \u0001\u2028',
      a: [1, -2.5, 1e21, 1.5e-7, true, null, {}],
      contacts: { '10': 'x' },
    };
    const recent = [{ id: IDS.file, at: 1766534400000 }];
    const index = 'índice';
    const title = 'Facturas de «diciembre»';
    const prefsHex = toHex(await encryptPrefs(mk, IDS.user, prefs, 5));
    const recentHex = toHex(await encryptLocal(mk, IDS.user, 'recent', recent));
    const searchIndexHex = toHex(await encryptLocal(mk, IDS.user, 'search-index', index));
    const linkOwnerHex = toHex(
      await wrapLinkOwnerCopy(
        mk,
        { linkSecret, kLink },
        { linkId: IDS.link, nodeId: IDS.file, epoch: 3 },
      ),
    );
    const reqOwnerHex = toHex(
      await wrapRequestOwnerKey(mk, req.secretKey, {
        requestId: IDS.request,
        folderId: IDS.folder,
        epoch: 2,
      }),
    );
    const reqSecret = await requestFragmentSecret(req.secretKey);
    const reqTitleHex = toHex(await encryptRequestTitle(reqSecret, IDS.request, title));
    return {
      ids: IDS,
      mkHex: toHex(mk),
      fingerprint: await identityFingerprint(id.signPublicKey, id.encPublicKey),
      signPublicKeyHex: toHex(id.signPublicKey),
      encPublicKeyHex: toHex(id.encPublicKey),
      prefs: { counter: 5, json: JSON.stringify(prefs), encHex: prefsHex },
      local: {
        recent: { json: JSON.stringify(recent), encHex: recentHex },
        searchIndex: { json: JSON.stringify(index), encHex: searchIndexHex },
      },
      link: {
        epoch: 3,
        linkSecretHex: toHex(linkSecret),
        kLinkHex: toHex(kLink),
        ownerCopyHex: linkOwnerHex,
      },
      request: {
        epoch: 2,
        skReqHex: toHex(req.secretKey),
        pkReqHex: toHex(req.publicKey),
        ownerKeyHex: reqOwnerHex,
        fragment: encodeRequestFragment(req.publicKey, reqSecret),
        authHex: toHex(await requestAuth(reqSecret)),
        title,
        encTitleHex: reqTitleHex,
      },
      derivatives: {
        cvkHex: toHex(cvk),
        thumbHex: toHex(await deriveDerivativeKey(cvk, 'thumb')),
        previewHex: toHex(await deriveDerivativeKey(cvk, 'preview')),
      },
      padme: [0, 1, 2, 9, 1000, 5000, 2621440, 2 ** 31 + 1, 2 ** 40 + 1, 2 ** 53 - 1].map((n) => [
        n,
        padme(n),
      ]),
    };
  });
}

/** Como `toBase64Url` de `packages/shared`, que aquí no es una dependencia. */
const toBase64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');

/**
 * Árbol pequeño tal como lo sirve `GET /api/sync`, con su llavero y la versión de un archivo:
 * camino de claves completo (raíz → carpeta rotada → archivo) para las dos implementaciones.
 */
export async function buildTreeVectors() {
  return withDeterministicRandom('fd-vectors/tree', async () => {
    const mk = generateKey();
    const rootNk = generateKey();
    const folderNk = generateKey();
    const fileNk = generateKey();
    const cvk = generateKey();
    const base = {
      wrapRef: null,
      starred: false,
      shared: false,
      trashedAt: null,
      trashedBy: null,
      createdAt: '2026-01-02T03:04:05.678Z',
      updatedAt: '2026-01-02T03:04:05.678Z',
    };
    const nodes = [
      {
        ...base,
        id: IDS.root,
        parentId: null,
        type: 'folder',
        encMeta: toBase64Url(await encryptNodeMeta(rootNk, IDS.root, { name: 'root' })),
        wrappedKey: toBase64Url(
          await wrapRootNodeKey(mk, rootNk, { userId: IDS.user, nodeId: IDS.root }),
        ),
        wrapKind: 'master',
        keyEpoch: 0,
        currentVersionId: null,
        cipherBytes: 0,
        changeSeq: 1,
      },
      {
        ...base,
        id: IDS.folder,
        parentId: IDS.root,
        type: 'folder',
        encMeta: toBase64Url(await encryptNodeMeta(folderNk, IDS.folder, { name: 'Año 2026' })),
        wrappedKey: toBase64Url(
          await wrapNodeKey(rootNk, folderNk, {
            childId: IDS.folder,
            parentId: IDS.root,
            epoch: 2,
          }),
        ),
        wrapKind: 'parent',
        keyEpoch: 2,
        currentVersionId: null,
        cipherBytes: 0,
        changeSeq: 2,
      },
      {
        ...base,
        id: IDS.file,
        parentId: IDS.folder,
        type: 'file',
        encMeta: toBase64Url(await encryptNodeMeta(fileNk, IDS.file, { name: 'informe 😀.pdf' })),
        wrappedKey: toBase64Url(
          await wrapNodeKey(folderNk, fileNk, {
            childId: IDS.file,
            parentId: IDS.folder,
            epoch: 1,
          }),
        ),
        wrapKind: 'parent',
        keyEpoch: 1,
        currentVersionId: IDS.version,
        cipherBytes: cipherSize(1234),
        changeSeq: 3,
      },
    ];
    const vmeta = { size: 1234, mime: 'application/pdf', mtime: 1766534400000 };
    const version = {
      id: IDS.version,
      blobId: IDS.blob,
      wrappedCvk: toBase64Url(
        await wrapContentKey(fileNk, cvk, {
          versionId: IDS.version,
          nodeId: IDS.file,
          epoch: 1,
        }),
      ),
      encVmeta: toBase64Url(await encryptVersionMeta(cvk, IDS.blob, vmeta)),
      formatVersion: 1,
      chunkLog2: 20,
      cipherSize: cipherSize(1234),
      current: true,
    };
    const epochs = { [IDS.folder]: 2 };
    return {
      userId: IDS.user,
      rootId: IDS.root,
      mkHex: toHex(mk),
      sync: { nodes, tombstones: [], nextSince: 3, hasMore: false, prefsVersion: 1 },
      names: { [IDS.folder]: 'Año 2026', [IDS.file]: 'informe 😀.pdf' },
      version,
      vmeta,
      cvkHex: toHex(cvk),
      prefs: {
        counter: 1,
        epochs,
        enc: toBase64Url(await encryptPrefs(mk, IDS.user, { v: 3, epochs }, 1)),
      },
    };
  });
}

export const VECTOR_BUILDERS = {
  kdf: buildKdfVectors,
  recovery: buildRecoveryVectors,
  envelopes: buildEnvelopeVectors,
  identity: buildIdentityVectors,
  file: buildFileVectors,
  link: buildLinkVectors,
  account: buildAccountVectors,
  tree: buildTreeVectors,
} as const;
