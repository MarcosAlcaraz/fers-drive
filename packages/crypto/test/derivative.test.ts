import { describe, expect, it } from 'vitest';
import { CryptoError } from '../src/errors.js';
import {
  DERIVATIVE_MAX_PLAIN,
  decryptDerivative,
  derivativeMaxCipher,
  derivativePaddedSize,
  encryptDerivative,
  sniffDerivativeMime,
} from '../src/derivative.js';
import {
  HEADER_BYTES,
  createDecryptStream,
  createEncryptStream,
  deriveContentKeys,
  cipherSize,
} from '../src/file.js';
import { LABELS, deriveSubkey } from '../src/hkdf.js';
import { deriveDerivativeKey, generateKey } from '../src/keys.js';
import { padme } from '../src/metadata.js';
import { IDS, pipeBytes } from './helpers.js';

/** WebP con cabecera VP8L de `w`×`h` seguida de relleno (basta para olfateo y dimensiones). */
function fakeWebp(size = 300, w = 200, h = 100): Uint8Array {
  const b = new Uint8Array(size);
  b.set(new TextEncoder().encode('RIFF'), 0);
  b.set(new TextEncoder().encode('WEBPVP8L'), 8);
  b[20] = 0x2f;
  const bits = (w - 1) | ((h - 1) << 14);
  b.set([bits & 0xff, (bits >>> 8) & 0xff, (bits >>> 16) & 0xff, (bits >>> 24) & 0xff], 21);
  for (let i = 25; i < size; i++) b[i] = i & 0xff;
  return b;
}
/** WebP VP8X que declara un lienzo de `w`×`h` (la bomba del revisor). */
function vp8x(w: number, h: number, flags = 0x10): Uint8Array {
  const b = new Uint8Array(64);
  b.set(new TextEncoder().encode('RIFF'), 0);
  b.set(new TextEncoder().encode('WEBPVP8X'), 8);
  b[16] = 10;
  b[20] = flags;
  const W = w - 1;
  const H = h - 1;
  b.set([W & 255, (W >> 8) & 255, W >> 16, H & 255, (H >> 8) & 255, H >> 16], 24);
  return b;
}
/** JPEG con APP0 y SOF0 de `w`×`h`. */
function fakeJpeg(size = 300, w = 120, h = 90): Uint8Array {
  const b = new Uint8Array(size);
  b.set([0xff, 0xd8, 0xff, 0xe0, 0, 16]);
  b.set([0xff, 0xc0, 0, 17, 8, h >> 8, h & 0xff, w >> 8, w & 0xff, 3], 20);
  return b;
}

/** Cifra un claro arbitrario con la clave del derivado (lo que podría hacer quien tenga la CVK). */
async function forge(cvk: Uint8Array, plain: Uint8Array, kind: 'thumb' | 'preview' = 'thumb') {
  const dk = await deriveDerivativeKey(cvk, kind);
  return pipeBytes(plain, createEncryptStream(await deriveContentKeys(dk, IDS.blob)));
}
/** Claro con prefijo de longitud y relleno Padmé correctos. */
function padded(image: Uint8Array): Uint8Array {
  const out = new Uint8Array(derivativePaddedSize(image.byteLength));
  new DataView(out.buffer).setUint32(0, image.byteLength);
  out.set(image, 4);
  return out;
}

const OTHER_BLOB = '0b8f6f8e-7c3a-4b1e-9a77-2f6c1d3e4a5b';

async function rejects(p: Promise<unknown>, code?: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(CryptoError);
  if (code) expect((err as CryptoError).code).toBe(code);
}

describe('derivados (miniatura y vista previa, change 13)', () => {
  it('la clave del derivado es HKDF(CVK, fd/v1/deriv/…) y distinta de la de contenido', async () => {
    const cvk = generateKey();
    const thumb = await deriveDerivativeKey(cvk, 'thumb');
    const preview = await deriveDerivativeKey(cvk, 'preview');
    expect(thumb).toEqual(await deriveSubkey(cvk, LABELS.derivThumb));
    expect(preview).toEqual(await deriveSubkey(cvk, LABELS.derivPreview));
    expect(thumb).not.toEqual(preview);
    expect(thumb).not.toEqual(cvk);
    expect(thumb).not.toEqual(await deriveSubkey(cvk, LABELS.content));
  });

  it('cifra y descifra WebP y JPEG con el blobId de la versión', async () => {
    const cvk = generateKey();
    for (const image of [fakeWebp(), fakeJpeg()]) {
      const cipher = await encryptDerivative(cvk, IDS.blob, 'thumb', image);
      // Claro relleno: Padmé(4 + longitud).
      expect(cipher.byteLength).toBe(cipherSize(padme(4 + image.byteLength)));
      // El servidor puede comprobar el blobId de la cabecera sin claves.
      expect(cipher.subarray(8, 24)).toEqual(
        new Uint8Array(
          IDS.blob
            .replace(/-/g, '')
            .match(/../g)!
            .map((h) => parseInt(h, 16)),
        ),
      );
      const out = await decryptDerivative(cvk, IDS.blob, 'thumb', cipher);
      expect(out.data).toEqual(image);
      expect(out.mime).toBe(sniffDerivativeMime(image));
    }
  });

  it('no se puede pasar una miniatura por la vista previa, ni por otra versión u otro blob', async () => {
    const cvk = generateKey();
    const cipher = await encryptDerivative(cvk, IDS.blob, 'thumb', fakeWebp());
    await rejects(decryptDerivative(cvk, IDS.blob, 'preview', cipher), 'header_commit');
    await rejects(decryptDerivative(generateKey(), IDS.blob, 'thumb', cipher), 'header_commit');
    await rejects(decryptDerivative(cvk, OTHER_BLOB, 'thumb', cipher), 'invalid_header');
  });

  it('el contenido de la versión no se descifra como derivado (ni al revés)', async () => {
    const cvk = generateKey();
    const keys = await deriveContentKeys(cvk, IDS.blob);
    const content = await pipeBytes(fakeWebp(), createEncryptStream(keys));
    await rejects(decryptDerivative(cvk, IDS.blob, 'thumb', content), 'header_commit');
    const thumb = await encryptDerivative(cvk, IDS.blob, 'thumb', fakeWebp());
    await expect(pipeBytes(thumb, createDecryptStream(keys))).rejects.toBeInstanceOf(CryptoError);
  });

  it('detecta cualquier byte manipulado', async () => {
    const cvk = generateKey();
    const cipher = await encryptDerivative(cvk, IDS.blob, 'thumb', fakeJpeg(100));
    for (const i of [0, 7, 30, HEADER_BYTES + 3, cipher.byteLength - 1]) {
      const bad = cipher.slice();
      bad[i]! ^= 0x01;
      await rejects(decryptDerivative(cvk, IDS.blob, 'thumb', bad));
    }
    await rejects(decryptDerivative(cvk, IDS.blob, 'thumb', cipher.subarray(0, cipher.length - 1)));
  });

  it('límites: vacío, demasiado grande y formatos que no son WebP/JPEG', async () => {
    const cvk = generateKey();
    await rejects(encryptDerivative(cvk, IDS.blob, 'thumb', new Uint8Array(0)), 'size_mismatch');
    await rejects(
      encryptDerivative(cvk, IDS.blob, 'thumb', fakeWebp(DERIVATIVE_MAX_PLAIN.thumb + 1)),
      'size_mismatch',
    );
    // PNG, SVG o HTML no se aceptan nunca como derivado.
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
    const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>');
    await rejects(encryptDerivative(cvk, IDS.blob, 'thumb', png), 'invalid_argument');
    await rejects(encryptDerivative(cvk, IDS.blob, 'thumb', svg), 'invalid_argument');
    // Aunque alguien con la CVK cifre un SVG en formato de archivo, el descifrado lo rechaza.
    const dk = await deriveDerivativeKey(cvk, 'thumb');
    const keys = await deriveContentKeys(dk, IDS.blob);
    const forged = await pipeBytes(svg, createEncryptStream(keys));
    await rejects(decryptDerivative(cvk, IDS.blob, 'thumb', forged), 'invalid_metadata');
    await rejects(
      decryptDerivative(cvk, IDS.blob, 'thumb', await forge(cvk, padded(svg))),
      'invalid_metadata',
    );
    // Un cifrado mayor que el tope se rechaza antes de descifrar.
    await rejects(
      decryptDerivative(cvk, IDS.blob, 'thumb', new Uint8Array(derivativeMaxCipher('thumb') + 1)),
      'size_mismatch',
    );
    await rejects(
      // @ts-expect-error tipo desconocido
      encryptDerivative(cvk, IDS.blob, 'original', fakeWebp()),
      'invalid_argument',
    );
  });

  it('bomba de píxeles: dimensiones mayores que el derivado se rechazan al cifrar y al descifrar', async () => {
    const cvk = generateKey();
    // PoC del revisor: WebP de 64 B que declara 16384×16384.
    const bomb = vp8x(16384, 16384);
    await rejects(encryptDerivative(cvk, IDS.blob, 'preview', bomb), 'invalid_argument');
    await rejects(
      decryptDerivative(cvk, IDS.blob, 'preview', await forge(cvk, padded(bomb), 'preview')),
      'invalid_metadata',
    );
    // El lado depende del tipo: 300 px vale como vista previa, no como miniatura.
    const mid = fakeWebp(300, 300, 200);
    await rejects(encryptDerivative(cvk, IDS.blob, 'thumb', mid), 'invalid_argument');
    const ok = await encryptDerivative(cvk, IDS.blob, 'preview', mid);
    expect((await decryptDerivative(cvk, IDS.blob, 'preview', ok)).data).toEqual(mid);
    await rejects(
      decryptDerivative(cvk, IDS.blob, 'thumb', await forge(cvk, padded(mid))),
      'invalid_metadata',
    );
    await rejects(
      encryptDerivative(cvk, IDS.blob, 'thumb', fakeJpeg(300, 4000, 10)),
      'invalid_argument',
    );
    // WebP animado, JPEG sin SOF y WebP sin cabecera de imagen: fuera.
    await rejects(
      encryptDerivative(cvk, IDS.blob, 'thumb', vp8x(100, 100, 0x12)),
      'invalid_argument',
    );
    await rejects(
      encryptDerivative(
        cvk,
        IDS.blob,
        'thumb',
        new Uint8Array([0xff, 0xd8, 0xff, 0xd9, ...new Uint8Array(40)]),
      ),
      'invalid_argument',
    );
    const noChunk = fakeWebp();
    noChunk.set(new TextEncoder().encode('XXXX'), 12);
    await rejects(encryptDerivative(cvk, IDS.blob, 'thumb', noChunk), 'invalid_argument');
  });

  it('relleno Padmé con prefijo de longitud: estricto al descifrar', async () => {
    const cvk = generateKey();
    const img = fakeWebp(1000);
    const good = padded(img);
    expect((await decryptDerivative(cvk, IDS.blob, 'thumb', await forge(cvk, good))).data).toEqual(
      img,
    );
    // Sin relleno, longitud que no cuadra, o relleno que no es cero.
    await rejects(
      decryptDerivative(cvk, IDS.blob, 'thumb', await forge(cvk, img)),
      'invalid_metadata',
    );
    const badLen = good.slice();
    new DataView(badLen.buffer).setUint32(0, img.byteLength - 1);
    await rejects(
      decryptDerivative(cvk, IDS.blob, 'thumb', await forge(cvk, badLen)),
      'invalid_metadata',
    );
    const dirty = good.slice();
    dirty[dirty.length - 1] = 1;
    if (dirty.length > 4 + img.byteLength) {
      await rejects(
        decryptDerivative(cvk, IDS.blob, 'thumb', await forge(cvk, dirty)),
        'invalid_metadata',
      );
    }
    // Tamaños parecidos dan el mismo cifrado.
    const a = await encryptDerivative(cvk, IDS.blob, 'thumb', fakeWebp(10_000));
    const b = await encryptDerivative(cvk, IDS.blob, 'thumb', fakeWebp(10_100));
    expect(a.byteLength).toBe(b.byteLength);
  });

  it('la vista previa admite varios trozos', async () => {
    const cvk = generateKey();
    const big = fakeWebp(DERIVATIVE_MAX_PLAIN.preview);
    const cipher = await encryptDerivative(cvk, IDS.blob, 'preview', big);
    expect(cipher.byteLength).toBe(derivativeMaxCipher('preview'));
    expect((await decryptDerivative(cvk, IDS.blob, 'preview', cipher)).data).toEqual(big);
  });
});
