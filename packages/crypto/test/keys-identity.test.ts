import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { toHex } from '../src/bytes.js';
import { CryptoError } from '../src/errors.js';
import { openEnvelope, openSealed, sealEnvelope } from '../src/envelope.js';
import {
  generateBoxKeyPair,
  generateIdentity,
  identityFingerprint,
  openSealedNodeKeyForImport,
  openSealedNodeKeyForRequest,
  openGrant,
  openSealedNodeKeyForUserUnverified,
  sealNodeKeyForImport,
  sealNodeKeyForRequest,
  sealNodeKeyForUser,
  signEncryptionKey,
  signGrant,
  verifyEncryptionKey,
  verifyGrant,
} from '../src/identity.js';
import { bytesToId, idToBytes } from '../src/ids.js';
import {
  deriveDerivativeKey,
  deriveMasterSubkeys,
  generateKey,
  unwrapContentKey,
  unwrapLinkSecret,
  unwrapMasterKey,
  unwrapNodeKey,
  unwrapRequestSecretKey,
  unwrapRootNodeKey,
  unwrapSecretKey,
  wrapContentKey,
  wrapLinkSecret,
  wrapMasterKey,
  wrapNodeKey,
  wrapRequestSecretKey,
  wrapRootNodeKey,
  wrapSecretKey,
} from '../src/keys.js';
import {
  decryptNodeMeta,
  decryptVersionMeta,
  encryptNodeMeta,
  encryptVersionMeta,
  pad,
  paddedLength,
  padme,
  unpad,
} from '../src/metadata.js';
import {
  decodeFragment,
  deriveLinkKeys,
  encodeFragment,
  unwrapLinkNodeKey,
  wrapLinkNodeKey,
} from '../src/link.js';
import { IDS } from './helpers.js';

const rejectsCode = (p: Promise<unknown>, code: string) =>
  expect(p).rejects.toMatchObject({ code });

describe('ids', () => {
  it('UUID ↔ 16 bytes', () => {
    expect(bytesToId(idToBytes(IDS.user))).toBe(IDS.user);
    expect(() => idToBytes('no-es-uuid')).toThrow(TypeError);
    expect(() => idToBytes(new Uint8Array(15))).toThrow(TypeError);
  });
});

describe('sobres XChaCha20-Poly1305', () => {
  const key = generateKey();
  const aad = new Uint8Array([1, 2, 3]);

  it('formato [1][1][nonce 24][ct‖tag] y nonce distinto en cada sobre', async () => {
    const a = await sealEnvelope(key, new Uint8Array(32), aad);
    const b = await sealEnvelope(key, new Uint8Array(32), aad);
    expect(a.byteLength).toBe(2 + 24 + 32 + 16);
    expect([a[0], a[1]]).toEqual([1, 1]);
    expect(toHex(a.subarray(2, 26))).not.toBe(toHex(b.subarray(2, 26)));
  });

  it('cualquier byte modificado hace fallar la apertura', async () => {
    const env = await sealEnvelope(key, new Uint8Array(32).fill(9), aad);
    for (let i = 0; i < env.byteLength; i++) {
      const bad = env.slice();
      bad[i]! ^= 0x01;
      await expect(openEnvelope(key, bad, aad)).rejects.toBeInstanceOf(CryptoError);
    }
    await rejectsCode(openEnvelope(key, env, new Uint8Array([1, 2, 4])), 'decrypt_failed');
    await rejectsCode(openEnvelope(generateKey(), env, aad), 'decrypt_failed');
    await rejectsCode(openEnvelope(key, env.subarray(0, 41), aad), 'invalid_envelope');
  });

  it('fuzzing: entradas arbitrarias solo producen CryptoError', async () => {
    await fc.assert(
      fc.asyncProperty(fc.uint8Array({ maxLength: 120 }), async (data) => {
        await expect(openEnvelope(key, data, aad)).rejects.toBeInstanceOf(CryptoError);
        const kp = await generateBoxKeyPair();
        await expect(openSealed(kp.publicKey, kp.secretKey, data)).rejects.toBeInstanceOf(
          CryptoError,
        );
      }),
      { numRuns: 150 },
    );
  });
});

describe('envolturas de la jerarquía', () => {
  it('MK por KEK_pw y KEK_rec, con userId y tipo en el AAD', async () => {
    const kek = generateKey();
    const mk = generateKey();
    const w = await wrapMasterKey(kek, mk, { userId: IDS.user, kind: 'pw' });
    expect(toHex(await unwrapMasterKey(kek, w, { userId: IDS.user, kind: 'pw' }))).toBe(toHex(mk));
    await rejectsCode(unwrapMasterKey(kek, w, { userId: IDS.user, kind: 'rec' }), 'decrypt_failed');
    await rejectsCode(unwrapMasterKey(kek, w, { userId: IDS.user2, kind: 'pw' }), 'decrypt_failed');
  });

  it('sk_enc/sk_sign ligadas a usuario, versión y tipo', async () => {
    const mk = generateKey();
    const id = await generateIdentity();
    const w = await wrapSecretKey(mk, id.encSecretKey, {
      userId: IDS.user,
      keyVersion: 1,
      type: 'enc',
    });
    expect(
      toHex(await unwrapSecretKey(mk, w, { userId: IDS.user, keyVersion: 1, type: 'enc' })),
    ).toBe(toHex(id.encSecretKey));
    await rejectsCode(
      unwrapSecretKey(mk, w, { userId: IDS.user, keyVersion: 2, type: 'enc' }),
      'decrypt_failed',
    );
    await rejectsCode(
      unwrapSecretKey(mk, w, { userId: IDS.user, keyVersion: 1, type: 'sign' }),
      'decrypt_failed',
    );
  });

  it('NK raíz y NK hijo: otro nodo, padre cambiado o epoch distinto fallan', async () => {
    const mk = generateKey();
    const root = generateKey();
    const child = generateKey();
    const wr = await wrapRootNodeKey(mk, root, { userId: IDS.user, nodeId: IDS.root });
    expect(toHex(await unwrapRootNodeKey(mk, wr, { userId: IDS.user, nodeId: IDS.root }))).toBe(
      toHex(root),
    );
    await rejectsCode(
      unwrapRootNodeKey(mk, wr, { userId: IDS.user, nodeId: IDS.folder }),
      'decrypt_failed',
    );
    const ctx = { childId: IDS.folder, parentId: IDS.root, epoch: 2 };
    const wc = await wrapNodeKey(root, child, ctx);
    expect(toHex(await unwrapNodeKey(root, wc, ctx))).toBe(toHex(child));
    await rejectsCode(unwrapNodeKey(root, wc, { ...ctx, childId: IDS.file }), 'decrypt_failed');
    await rejectsCode(unwrapNodeKey(root, wc, { ...ctx, parentId: IDS.folder }), 'decrypt_failed');
    await rejectsCode(unwrapNodeKey(root, wc, { ...ctx, epoch: 3 }), 'decrypt_failed');
    await rejectsCode(unwrapNodeKey(child, wc, ctx), 'decrypt_failed');
    // La MK no abre directamente envolturas hechas con la NK (dominios separados por HKDF).
    await rejectsCode(unwrapNodeKey(mk, wr, ctx), 'decrypt_failed');
  });

  it('CVK, sk_req y linkSecret con sus contextos', async () => {
    const nk = generateKey();
    const cvk = generateKey();
    const c = { versionId: IDS.version, nodeId: IDS.file, epoch: 0 };
    const w = await wrapContentKey(nk, cvk, c);
    expect(toHex(await unwrapContentKey(nk, w, c))).toBe(toHex(cvk));
    await rejectsCode(unwrapContentKey(nk, w, { ...c, versionId: IDS.version2 }), 'decrypt_failed');
    const req = await generateBoxKeyPair();
    const wq = await wrapRequestSecretKey(nk, req.secretKey, {
      requestId: IDS.request,
      folderId: IDS.folder,
    });
    expect(
      toHex(await unwrapRequestSecretKey(nk, wq, { requestId: IDS.request, folderId: IDS.folder })),
    ).toBe(toHex(req.secretKey));
    await rejectsCode(
      unwrapRequestSecretKey(nk, wq, { requestId: IDS.request, folderId: IDS.file }),
      'decrypt_failed',
    );
    const ls = generateKey();
    const wl = await wrapLinkSecret(nk, ls, { linkId: IDS.link, nodeId: IDS.file });
    expect(toHex(await unwrapLinkSecret(nk, wl, { linkId: IDS.link, nodeId: IDS.file }))).toBe(
      toHex(ls),
    );
    await rejectsCode(
      unwrapLinkSecret(nk, wl, { linkId: IDS.grant, nodeId: IDS.file }),
      'decrypt_failed',
    );
  });

  it('subclaves de MK y CVK de derivados distintas entre sí', async () => {
    const mk = generateKey();
    const s = await deriveMasterSubkeys(mk);
    expect(toHex(s.prefs)).not.toBe(toHex(s.local));
    const cvk = generateKey();
    expect(toHex(await deriveDerivativeKey(cvk, 'thumb'))).not.toBe(
      toHex(await deriveDerivativeKey(cvk, 'preview')),
    );
  });
});

describe('identidad, firmas y NK selladas', () => {
  it('firma de pk_enc: válida, otro usuario/clave o firma alterada fallan', async () => {
    const id = await generateIdentity();
    const sig = await signEncryptionKey(id.signSeed, IDS.user, id.encPublicKey);
    expect(await verifyEncryptionKey(id.signPublicKey, IDS.user, id.encPublicKey, sig)).toBe(true);
    expect(await verifyEncryptionKey(id.signPublicKey, IDS.user2, id.encPublicKey, sig)).toBe(
      false,
    );
    const other = await generateIdentity();
    expect(await verifyEncryptionKey(id.signPublicKey, IDS.user, other.encPublicKey, sig)).toBe(
      false,
    );
    const bad = sig.slice();
    bad[10]! ^= 1;
    expect(await verifyEncryptionKey(id.signPublicKey, IDS.user, id.encPublicKey, bad)).toBe(false);
    expect(
      await verifyEncryptionKey(id.signPublicKey, IDS.user, id.encPublicKey, sig.subarray(0, 63)),
    ).toBe(false);
    expect(await identityFingerprint(id.signPublicKey, id.encPublicKey)).toMatch(
      /^([0-9A-F]{4} ){11}[0-9A-F]{4}$/,
    );
  });

  it('grant firmado: cualquier campo cambiado invalida la firma', async () => {
    const a = await generateIdentity();
    const b = await generateIdentity();
    const nk = generateKey();
    const sealed = await sealNodeKeyForUser(b.encPublicKey, { nodeId: IDS.folder, epoch: 4, nk });
    const grant = {
      grantId: IDS.grant,
      nodeId: IDS.folder,
      granteeId: IDS.user2,
      role: 'reader' as const,
      epoch: 4,
      granteeKeyVersion: 1,
      granteePkEnc: b.encPublicKey,
      sealed,
    };
    const sig = await signGrant(a.signSeed, grant);
    expect(await verifyGrant(a.signPublicKey, grant, sig)).toBe(true);
    expect(await verifyGrant(b.signPublicKey, grant, sig)).toBe(false);
    for (const change of [
      { role: 'editor' as const },
      { epoch: 5 },
      { nodeId: IDS.file },
      { granteeId: IDS.user },
      { grantId: IDS.link },
      { granteeKeyVersion: 2 },
      { granteePkEnc: a.encPublicKey },
      { sealed: sealed.map((x, i) => (i === 5 ? x ^ 1 : x)) },
    ]) {
      expect(await verifyGrant(a.signPublicKey, { ...grant, ...change }, sig)).toBe(false);
    }
    const keys = { publicKey: b.encPublicKey, secretKey: b.encSecretKey };
    // openGrant verifica la firma del que comparte y después abre comprobando nodo y epoch.
    expect(toHex(await openGrant(keys, grant, sig, a.signPublicKey))).toBe(toHex(nk));
    await rejectsCode(openGrant(keys, grant, sig, b.signPublicKey), 'invalid_signature');
    await rejectsCode(
      openGrant(keys, { ...grant, epoch: 3 }, sig, a.signPublicKey),
      'invalid_signature',
    );
    const badSig = sig.slice();
    badSig[0]! ^= 1;
    await rejectsCode(openGrant(keys, grant, badSig, a.signPublicKey), 'invalid_signature');
    // Grant bien firmado pero cuyo sobre es de otro nodo: context_mismatch.
    const otherSealed = await sealNodeKeyForUser(b.encPublicKey, {
      nodeId: IDS.file,
      epoch: 4,
      nk,
    });
    const lie = { ...grant, sealed: otherSealed };
    await rejectsCode(
      openGrant(keys, lie, await signGrant(a.signSeed, lie), a.signPublicKey),
      'context_mismatch',
    );
    // La apertura sin verificar es interna (no se exporta en el índice) y comprueba el contexto.
    await rejectsCode(
      openSealedNodeKeyForUserUnverified(keys, sealed, { nodeId: IDS.folder, epoch: 3 }),
      'context_mismatch',
    );
    await rejectsCode(
      openGrant(
        { publicKey: a.encPublicKey, secretKey: a.encSecretKey },
        grant,
        sig,
        a.signPublicKey,
      ),
      // La firma cubre la pk_enc del destinatario: otra clave ni siquiera llega a abrir.
      'invalid_signature',
    );
  });

  it('separación de dominio: un sobre de un uso no se abre como otro con el mismo par', async () => {
    const kp = await generateBoxKeyPair();
    const nk = generateKey();
    // Mismos ids en solicitud e importación: sin etiqueta de dominio serían intercambiables.
    const req = await sealNodeKeyForRequest(kp.publicKey, {
      nodeId: IDS.file,
      requestId: IDS.request,
      nk,
    });
    const imp = await sealNodeKeyForImport(kp.publicKey, {
      nodeId: IDS.file,
      importId: IDS.request,
      nk,
    });
    await rejectsCode(
      openSealedNodeKeyForImport(kp, req, { nodeId: IDS.file, importId: IDS.request }),
      'context_mismatch',
    );
    await rejectsCode(
      openSealedNodeKeyForRequest(kp, imp, { nodeId: IDS.file, requestId: IDS.request }),
      'context_mismatch',
    );
    const share = await sealNodeKeyForUser(kp.publicKey, { nodeId: IDS.file, epoch: 0, nk });
    await rejectsCode(
      openSealedNodeKeyForRequest(kp, share, { nodeId: IDS.file, requestId: IDS.request }),
      'context_mismatch',
    );
    await rejectsCode(
      openSealedNodeKeyForUserUnverified(kp, req, { nodeId: IDS.file, epoch: 0 }),
      'context_mismatch',
    );
  });

  it('NK selladas para solicitud e importación comprueban sus ids', async () => {
    const kp = await generateBoxKeyPair();
    const nk = generateKey();
    const r = await sealNodeKeyForRequest(kp.publicKey, {
      nodeId: IDS.file,
      requestId: IDS.request,
      nk,
    });
    expect(
      toHex(await openSealedNodeKeyForRequest(kp, r, { nodeId: IDS.file, requestId: IDS.request })),
    ).toBe(toHex(nk));
    await rejectsCode(
      openSealedNodeKeyForRequest(kp, r, { nodeId: IDS.file, requestId: IDS.import }),
      'context_mismatch',
    );
    const im = await sealNodeKeyForImport(kp.publicKey, {
      nodeId: IDS.root,
      importId: IDS.import,
      nk,
    });
    expect(
      toHex(await openSealedNodeKeyForImport(kp, im, { nodeId: IDS.root, importId: IDS.import })),
    ).toBe(toHex(nk));
    await rejectsCode(
      openSealedNodeKeyForImport(kp, im, { nodeId: IDS.folder, importId: IDS.import }),
      'context_mismatch',
    );
  });
});

describe('metadatos cifrados', () => {
  it('relleno: múltiplos de 64 hasta 1 KiB y Padmé por encima', () => {
    expect(paddedLength(0)).toBe(64);
    expect(paddedLength(63)).toBe(64);
    expect(paddedLength(64)).toBe(128);
    expect(paddedLength(1023)).toBe(1024);
    expect(paddedLength(1024)).toBe(padme(1025));
    expect(padme(1025) % 64).toBe(0);
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 5000 }), (data) => {
        const p = pad(data);
        expect(p.byteLength).toBeGreaterThan(data.byteLength);
        expect(toHex(unpad(p))).toBe(toHex(data));
      }),
      { numRuns: 200 },
    );
    expect(() => unpad(new Uint8Array(64))).toThrow(CryptoError);
  });

  it('enc_meta: oculta la longitud exacta y está ligado al nodo', async () => {
    const nk = generateKey();
    const a = await encryptNodeMeta(nk, IDS.file, { name: 'a' });
    const b = await encryptNodeMeta(nk, IDS.file, { name: 'nombre algo más largo.txt' });
    expect(a.byteLength).toBe(b.byteLength);
    expect((await decryptNodeMeta(nk, IDS.file, b)).name).toBe('nombre algo más largo.txt');
    await rejectsCode(decryptNodeMeta(nk, IDS.folder, b), 'decrypt_failed');
    await rejectsCode(decryptNodeMeta(generateKey(), IDS.file, b), 'decrypt_failed');
  });

  it('enc_vmeta: ligado a la versión y valida el tamaño', async () => {
    const cvk = generateKey();
    const v = await encryptVersionMeta(cvk, IDS.blob, { size: 123, mime: 'text/plain' });
    expect(await decryptVersionMeta(cvk, IDS.blob, v)).toEqual({
      size: 123,
      mime: 'text/plain',
    });
    await rejectsCode(decryptVersionMeta(cvk, IDS.blob2, v), 'decrypt_failed');
    await rejectsCode(encryptVersionMeta(cvk, IDS.blob, { size: -1 }), 'invalid_metadata');
  });
});

describe('enlaces', () => {
  it('K_link depende de la contraseña; linkAuth solo con contraseña', async () => {
    const ls = generateKey();
    const nk = generateKey();
    const salt = new Uint8Array(16).fill(3);
    const a = await deriveLinkKeys(ls);
    const b = await deriveLinkKeys(ls, {
      password: 'pw-enlace',
      params: { alg: 'argon2id13', memKiB: 65536, iterations: 3, parallelism: 1, salt },
    });
    expect(a.linkAuth.byteLength).toBe(32); // change 11: prueba de posesión también sin contraseña
    expect(toHex(a.kLink)).not.toBe(toHex(b.kLink));
    const w = await wrapLinkNodeKey(b.kLink, nk, { linkId: IDS.link, nodeId: IDS.file });
    expect(toHex(await unwrapLinkNodeKey(b.kLink, w, { linkId: IDS.link, nodeId: IDS.file }))).toBe(
      toHex(nk),
    );
    await rejectsCode(
      unwrapLinkNodeKey(a.kLink, w, { linkId: IDS.link, nodeId: IDS.file }),
      'decrypt_failed',
    );
    await rejectsCode(
      unwrapLinkNodeKey(b.kLink, w, { linkId: IDS.link, nodeId: IDS.folder }),
      'decrypt_failed',
    );
    await expect(
      deriveLinkKeys(ls, {
        password: 'x',
        params: { alg: 'argon2id13', memKiB: 1024, iterations: 3, parallelism: 1, salt },
      }),
    ).rejects.toMatchObject({ code: 'kdf_below_floor' });
  });

  it('fragmento base64url sin relleno', () => {
    const ls = generateKey();
    const text = encodeFragment(ls);
    expect(text).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(toHex(decodeFragment(text))).toBe(toHex(ls));
    expect(() => decodeFragment(text + 'A')).toThrow(CryptoError);
    expect(() => decodeFragment('!!')).toThrow(CryptoError);
  });
});
