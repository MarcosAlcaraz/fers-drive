# @fers-drive/crypto

Criptografía de extremo a extremo de Fer's Drive, formato **v1** ([docs/criptografia.md](../../docs/criptografia.md), D-016, D-017, D-018). Isomórfica: navegador, Web Worker y Node 22, con `globalThis.crypto` (WebCrypto) y `libsodium-wrappers-sumo` (cargada de forma perezosa una sola vez). Sin DOM.

Reglas (D-009): solo primitivas auditadas (WebCrypto, libsodium); nada de criptografía propia. El servidor nunca recibe claves ni contenido en claro. Todas las funciones son asíncronas salvo las utilidades de bytes, tamaños y Range. Los errores de verificación son `CryptoError` con un `code` estable y sin datos secretos.

## Uso rápido

```ts
import {
  newKdfParams, derivePasswordKeys, generateKey, wrapMasterKey,
  deriveContentKeys, createEncryptStream, createDecryptStream, randomId,
} from '@fers-drive/crypto';

const kdf = newKdfParams();                                    // Argon2id 64 MiB, t=3, salt 16 B
const { authKey, kekPw } = await derivePasswordKeys(password, kdf);
const mk = generateKey();
const wrappedMkPw = await wrapMasterKey(kekPw, mk, { userId, kind: 'pw' });

const blobId = randomId();                                     // uno por contenido cifrado (D-018)
const keys = await deriveContentKeys(cvk, blobId);             // K_content + K_commit
const blob = file.stream().pipeThrough(createEncryptStream(keys));
const plain = blob.pipeThrough(createDecryptStream(keys, { expectedPlainSize: file.size }));
```

## API pública

| Módulo | Funciones |
|---|---|
| Bytes | `Bytes`, `concatBytes`, `constantTimeEqual`, `memzero`, `toHex`, `fromHex`, `idToBytes`, `bytesToId`, `randomId`, `randomBytes`, `initCrypto` |
| HKDF | `hkdfSha256(ikm, salt, info, len)`, `deriveSubkey(ikm, label)`, `LABELS` (`fd/v1/*`) |
| KDF | `KDF_V1`, `KDF_FLOOR`, `KDF_LIMIT`, `newKdfParams()`, `assertKdfParams(p)`, `kdfNeedsUpgrade(p)`, `argon2id(pw, p)`, `derivePasswordKeys(pw, p) → {authKey, kekPw}` |
| Recuperación | `generateRecoveryKey()`, `formatRecoveryKey(rk)`, `normalizeRecoveryKey(text)`, `parseRecoveryKey(text)`, `deriveRecoveryKeys(rk) → {recAuth, kekRec}` |
| Sobres | `sealEnvelope(key, pt, aad)`, `openEnvelope(key, env, aad)`, `sealToPublicKey(pk, pt)`, `openSealed(pk, sk, env)`, `contextAad(label, ...fields)` |
| Jerarquía | `generateKey()`, `wrap/unwrapMasterKey`, `wrap/unwrapSecretKey`, `wrap/unwrapRootNodeKey`, `wrap/unwrapNodeKey`, `wrap/unwrapContentKey`, `wrap/unwrapRequestSecretKey`, `wrap/unwrapLinkSecret`, `deriveMasterSubkeys(mk) → {prefs, local}`, `deriveDerivativeKey(cvk, 'thumb'|'preview')`, `AAD` |
| Identidad | `generateIdentity()`, `generateBoxKeyPair()`, `boxPublicKeyFromSecret`, `signPublicKeyFromSeed`, `signEncryptionKey`/`verifyEncryptionKey`, `signGrant`/`verifyGrant`, `sealNodeKeyForUser` + `openGrant(keys, grant, sig, grantorSignPk)` (verifica la firma y después abre), `sealNodeKeyForRequest`/`openSealedNodeKeyForRequest`, `sealNodeKeyForImport`/`openSealedNodeKeyForImport`, `identityFingerprint` |
| Metadatos | `encryptNodeMeta`/`decryptNodeMeta`, `encryptVersionMeta`/`decryptVersionMeta`, `pad`, `unpad`, `paddedLength`, `padme` |
| Archivo v1 | `deriveContentKeys(cvk, blobId, {chunkLog2?})`, `createHeader`, `verifyHeader → VerifiedHeader`, `encryptChunk`/`decryptChunk` (API por trozos para subidas en paralelo), `createEncryptStream`, `createDecryptStream`, `chunkSize`, `chunkCount`, `cipherSize`, `plainSizeFromCipherSize`, `chunkOffset`, `planRange`, `decryptRange(keys, verifiedHeader, P, plan, bytes, {realSize?})` (solo acepta cabeceras creadas por `verifyHeader` con esas claves; con relleno exige `realSize`) |
| Enlaces | `deriveLinkKeys(linkSecret, {password, params}?) → {kLink, linkAuth}`, `wrap/unwrapLinkNodeKey`, `encodeFragment`/`decodeFragment` |
| Derivados (13) | `encryptDerivative(cvk, blobId, kind, image)`, `decryptDerivative(cvk, blobId, kind, cipher) → {data, mime}`, `sniffDerivativeMime`, `DERIVATIVE_MAX_PLAIN`, `DERIVATIVE_EDGE`, `derivativeMaxCipher(kind)` (FDRV v1 con `K_deriv = HKDF(CVK, "fd/v1/deriv/<kind>")`; solo WebP/JPEG; D-028) |

**Solo pruebas**: `@fers-drive/crypto/testing` exporta `deterministicRandom(seed)`, `withDeterministicRandom(seed, fn)` y `__setRandomSourceForTests`. No se compila en `dist/` (el subpath solo tiene condición `source`), ESLint (`no-restricted-imports`) prohíbe importarlo fuera de pruebas y la sustitución lanza fuera de Vitest/`NODE_ENV=test`. `@fers-drive/crypto` no permite cambiar el RNG.

## Formatos

**Sobre** (objetos pequeños): `[ver=1][alg][nonce 24 B][ct ‖ tag 16 B]`. `alg 1` = XChaCha20-Poly1305-IETF con AAD efectivo `[ver][alg] ‖ AAD_contexto`; `alg 2` = sealed box `[1][2][sealed]`. El AAD de contexto nunca se guarda: se reconstruye.

**AAD y mensajes**: `etiqueta UTF-8 ‖ 0x00 ‖ campos`. Ids = UUID en 16 bytes; `epoch`, `keyVersion` = u32 big-endian; `kind` pw=1/rec=2; tipo de sk enc=1/sign=2; rol reader=1/editor=2.

| Objeto | Clave | AAD / mensaje |
|---|---|---|
| MK | KEK_pw, KEK_rec | `fd/v1/mk ‖ userId ‖ u8 kind` |
| sk_enc, sk_sign (semilla Ed25519) | `K_mkwrap = HKDF(MK, fd/v1/mk-wrap)` | `fd/v1/sk ‖ userId ‖ u32 keyVersion ‖ u8 tipo` |
| NK raíz | K_mkwrap | `fd/v1/nk-root ‖ userId ‖ nodeId` |
| NK hijo | `K_wrap = HKDF(NK_padre, fd/v1/wrap)` | `fd/v1/nk ‖ childId ‖ parentId ‖ u32 epoch` |
| CVK | K_wrap(NK) | `fd/v1/cvk ‖ versionId ‖ nodeId ‖ u32 epoch` |
| sk_req | K_wrap(NK carpeta) | `fd/v1/req ‖ requestId ‖ folderId` |
| linkSecret | K_wrap(NK) | `fd/v1/link ‖ linkId ‖ nodeId` |
| wrapped_nk de enlace | K_link | `fd/v1/link-nk ‖ linkId ‖ nodeId` |
| enc_meta | `K_meta = HKDF(NK, fd/v1/meta)` | `fd/v1/meta ‖ nodeId` |
| enc_vmeta | `K_vmeta = HKDF(CVK, fd/v1/vmeta)` | `fd/v1/vmeta ‖ blobId` |
| Firma de pk_enc | Ed25519 | `fd/v1/pk ‖ userId ‖ pk_enc` |
| Firma de grant | Ed25519 | `fd/v1/grant ‖ grantId ‖ nodeId ‖ granteeId ‖ u8 rol ‖ u32 epoch ‖ BLAKE2b-256(sealed)` |
| NK sellada | X25519 sealed box | carga `fd/v1/seal-user ‖ nodeId ‖ u32 epoch ‖ NK` · `fd/v1/seal-req ‖ nodeId ‖ requestId ‖ NK` · `fd/v1/seal-import ‖ nodeId ‖ importId ‖ NK` (etiqueta ‖ 0x00 ‖ campos) |

**Clave de recuperación**: 16 B aleatorios + 4 B de BLAKE2b-128(`fd/v1/rk-check\0` ‖ RK) en Crockford base32 → `FDRK-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX-XXXX`.

**Metadatos**: JSON UTF-8 con relleno ISO/IEC 7816-4 hasta múltiplo de 64 B (≤ 1 KiB) o Padmé por encima.

**Archivo v1**: cabecera de 64 B (`FDRV`, `format_version=1`, `content_alg=1`, `chunk_log2=20`, flags (bit0 = relleno Padmé), blobId, HMAC-SHA256(K_commit, bytes[0..24)), 8 B a cero) y trozos `nonce 12 B ‖ AES-256-GCM(K_content, pt_i)` con AAD `FDC1 ‖ blobId ‖ u64be(i) ‖ u8(final)`. S = 64 + P + 28·n, n = max(1, ⌈P/C⌉). Un trozo final vacío solo es válido con índice 0 (archivo vacío). El claro de `createDecryptStream` solo es válido si el stream termina sin error; con relleno exige `realSize`.

**blobId** (D-018): UUID aleatorio por contenido cifrado. Copiar = versión nueva que apunta a una copia física del blob con el mismo blobId y la misma CVK re-envuelta bajo la NK del nodo nuevo (`enc_vmeta` se reutiliza).

## Vectores

`test-vectors/*.json` son la referencia del formato v1 y se reproducen byte a byte en Node y navegadores (`pnpm test`, `pnpm test:browser`). Para regenerarlos: `pnpm --filter @fers-drive/crypto vectors:generate` (solo cambia `sealed.json`, que no es determinista; si cambia otro archivo, el formato ha cambiado).
