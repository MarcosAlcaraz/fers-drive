/** Vectores públicos: RFC 5869, draft-irtf-cfrg-xchacha, RFC 7748, RFC 8032 y AES-GCM (NIST/McGrew-Viega). */
import { describe, expect, it } from 'vitest';
import { type Bytes, fromHex, toHex, utf8 } from '../src/bytes.js';
import { hkdfSha256 } from '../src/hkdf.js';
import { getSodium } from '../src/sodium.js';

describe('HKDF-SHA256 (RFC 5869)', () => {
  it('caso 1', async () => {
    const okm = await hkdfSha256(
      fromHex('0b'.repeat(22)),
      fromHex('000102030405060708090a0b0c'),
      fromHex('f0f1f2f3f4f5f6f7f8f9'),
      42,
    );
    expect(toHex(okm)).toBe(
      '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865',
    );
  });
  it('caso 3 (salt e info vacíos, como en fd/v1)', async () => {
    const okm = await hkdfSha256(
      fromHex('0b'.repeat(22)),
      new Uint8Array(0),
      new Uint8Array(0),
      42,
    );
    expect(toHex(okm)).toBe(
      '8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8',
    );
  });
});

describe('XChaCha20-Poly1305-IETF (draft-irtf-cfrg-xchacha-03, A.3.1)', () => {
  const key = fromHex('808182838485868788898a8b8c8d8e8f909192939495969798999a9b9c9d9e9f');
  const nonce = fromHex('404142434445464748494a4b4c4d4e4f5051525354555657');
  const aad = fromHex('50515253c0c1c2c3c4c5c6c7');
  const pt = utf8(
    "Ladies and Gentlemen of the class of '99: If I could offer you only one tip for the future, sunscreen would be it.",
  );
  const ct =
    'bd6d179d3e83d43b9576579493c0e939572a1700252bfaccbed2902c21396cbb731c7f1b0b4aa6440bf3a82f4eda7e39ae64c6708c54c216cb96b72e1213b4522f8c9ba40db5d945b11b69b982c1bb9e3f3fac2bc369488f76b2383565d3fff921f9664c97637da9768812f615c68b13b52e';
  const tag = 'c0875924c1c7987947deafd8780acf49';

  it('cifra y descifra', async () => {
    const sodium = await getSodium();
    const out = sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(pt, aad, null, nonce, key);
    expect(toHex(out)).toBe(ct + tag);
    const back = sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(null, out, aad, nonce, key);
    expect(toHex(back)).toBe(toHex(pt));
  });
});

describe('X25519 (RFC 7748 §6.1)', () => {
  it('claves públicas y secreto compartido', async () => {
    const sodium = await getSodium();
    const aSk = fromHex('77076d0a7318a57d3c16c17251b26645df4c2f87ebc0992ab177fba51db92c2a');
    const bSk = fromHex('5dab087e624a8a4b79e17f8b83800ee66f3bb1292618b6fd1c2f8b27ff88e0eb');
    const aPk = sodium.crypto_scalarmult_base(aSk);
    const bPk = sodium.crypto_scalarmult_base(bSk);
    expect(toHex(aPk)).toBe('8520f0098930a754748b7ddcb43ef75a0dbf3a0d26381af4eba4a98eaa9b4e6a');
    expect(toHex(bPk)).toBe('de9edb7d7b7dc1b4d35b61c2ece435373f8343c85b78674dadfc7e146f882b4f');
    const shared = '4a5d9d5ba4ce2de1728e3bf480350f25e07e21c947d19e3376f09b3c1e161742';
    expect(toHex(sodium.crypto_scalarmult(aSk, bPk))).toBe(shared);
    expect(toHex(sodium.crypto_scalarmult(bSk, aPk))).toBe(shared);
  });
});

describe('Ed25519 (RFC 8032 §7.1)', () => {
  it('prueba 1 (mensaje vacío) y prueba 2', async () => {
    const sodium = await getSodium();
    const cases = [
      {
        seed: '9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60',
        pk: 'd75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a',
        msg: '',
        sig: 'e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b',
      },
      {
        seed: '4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb',
        pk: '3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c',
        msg: '72',
        sig: '92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00',
      },
    ];
    for (const c of cases) {
      const kp = sodium.crypto_sign_seed_keypair(fromHex(c.seed));
      expect(toHex(kp.publicKey)).toBe(c.pk);
      const sig = sodium.crypto_sign_detached(fromHex(c.msg), kp.privateKey);
      expect(toHex(sig)).toBe(c.sig);
      expect(sodium.crypto_sign_verify_detached(sig, fromHex(c.msg), kp.publicKey)).toBe(true);
    }
  });
});

describe('AES-256-GCM (WebCrypto; casos 13, 14 y 16 de McGrew-Viega / NIST)', () => {
  async function gcm(keyHex: string, ivHex: string, ptHex: string, aadHex: string) {
    const key = await globalThis.crypto.subtle.importKey('raw', fromHex(keyHex), 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
    const params = {
      name: 'AES-GCM',
      iv: fromHex(ivHex),
      additionalData: fromHex(aadHex),
      tagLength: 128,
    };
    const out = new Uint8Array(
      await globalThis.crypto.subtle.encrypt(params, key, fromHex(ptHex)),
    ) as Bytes;
    const back = new Uint8Array(await globalThis.crypto.subtle.decrypt(params, key, out));
    expect(toHex(back)).toBe(ptHex);
    return toHex(out);
  }
  it('caso 13: clave cero, sin texto', async () => {
    expect(await gcm('00'.repeat(32), '00'.repeat(12), '', '')).toBe(
      '530f8afbc74536b9a963b4f1c4cb738b',
    );
  });
  it('caso 14: 16 bytes cero', async () => {
    expect(await gcm('00'.repeat(32), '00'.repeat(12), '00'.repeat(16), '')).toBe(
      'cea7403d4d606b6e074ec5d3baf39d18' + 'd0d1c8a799996bf0265b98b5d48ab919',
    );
  });
  it('caso 16: con AAD', async () => {
    const out = await gcm(
      'feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308',
      'cafebabefacedbaddecaf888',
      'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39',
      'feedfacedeadbeeffeedfacedeadbeefabaddad2',
    );
    expect(out).toBe(
      '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662' +
        '76fc6ece0f4e1768cddf8853bb2d551b',
    );
  });
});
