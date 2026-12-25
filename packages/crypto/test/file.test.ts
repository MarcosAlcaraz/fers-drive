import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { type Bytes, concatBytes, toHex, u64be } from '../src/bytes.js';
import { CryptoError } from '../src/errors.js';
import {
  CHUNK_OVERHEAD,
  HEADER_BYTES,
  type ContentKeys,
  chunkCount,
  chunkOffset,
  cipherSize,
  createDecryptStream,
  createEncryptStream,
  createHeader,
  decryptChunk,
  decryptRange,
  deriveContentKeys,
  encryptChunk,
  planRange,
  plainSizeFromCipherSize,
  verifyHeader,
} from '../src/file.js';
import { generateKey, unwrapContentKey, wrapContentKey } from '../src/keys.js';
import { decryptVersionMeta, encryptVersionMeta, padme } from '../src/metadata.js';
import { IDS, pattern, pipeBytes } from './helpers.js';

const SMALL = 12; // trozos de 4 KiB para pruebas rápidas
const C = 4096;

async function keysFor(
  chunkLog2 = SMALL,
  blobId: string = IDS.blob,
  cvk: Uint8Array = CVK,
): Promise<ContentKeys> {
  return deriveContentKeys(cvk, blobId, { chunkLog2 });
}
const CVK = generateKey();

async function encrypt(keys: ContentKeys, plain: Uint8Array, piece?: number, padding = false) {
  return pipeBytes(plain, createEncryptStream(keys, { padding }), piece);
}
async function decrypt(keys: ContentKeys, blob: Uint8Array, piece?: number, opts = {}) {
  return pipeBytes(blob, createDecryptStream(keys, opts), piece);
}

/** Separa un blob en cabecera y trozos. */
function split(blob: Bytes, chunkLog2 = SMALL) {
  const seg = 2 ** chunkLog2 + CHUNK_OVERHEAD;
  const chunks: Bytes[] = [];
  for (let o = HEADER_BYTES; o < blob.byteLength; o += seg) chunks.push(blob.slice(o, o + seg));
  return { header: blob.slice(0, HEADER_BYTES), chunks };
}

describe('tamaños', () => {
  it('S = 64 + P + 28·n y su inversa', () => {
    expect(cipherSize(0, SMALL)).toBe(64 + 28);
    expect(cipherSize(1, SMALL)).toBe(64 + 1 + 28);
    expect(cipherSize(C, SMALL)).toBe(64 + C + 28);
    expect(cipherSize(C + 1, SMALL)).toBe(64 + C + 1 + 56);
    expect(cipherSize(5 * 2 ** 30)).toBe(64 + 5 * 2 ** 30 + 28 * 5 * 1024);
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 40 }), (p) => {
        expect(plainSizeFromCipherSize(cipherSize(p))).toBe(p);
      }),
    );
    // Tamaños imposibles: entre 64+C+28 y 64+C+28+28 (un trozo extra sin contenido).
    expect(() => plainSizeFromCipherSize(64 + C + 28 + 10, SMALL)).toThrow(CryptoError);
    expect(() => plainSizeFromCipherSize(64 + 27, SMALL)).toThrow(CryptoError);
    expect(chunkOffset(3, SMALL)).toBe(64 + 3 * (C + 28));
  });
});

describe('cifrado en streaming', () => {
  it.each([0, 1, C - 1, C, C + 1, 3 * C, 3 * C + 17])(
    'ida y vuelta con P = %i (trozos de 4 KiB)',
    async (size) => {
      const keys = await keysFor();
      const plain = pattern(size, size);
      for (const piece of [1000, C, 7 * C + 3]) {
        const blob = await encrypt(keys, plain, piece);
        expect(blob.byteLength).toBe(cipherSize(size, SMALL));
        expect(await verifyHeader(keys, blob.subarray(0, 64))).toMatchObject({
          flags: 0,
          padded: false,
        });
        expect(toHex(await decrypt(keys, blob, 999, { expectedPlainSize: size }))).toBe(
          toHex(plain),
        );
      }
    },
  );

  it.each([0, 1, 2 ** 20 - 1, 2 ** 20, 2 ** 20 + 1])(
    'ida y vuelta con P = %i (trozos de 1 MiB)',
    async (size) => {
      const keys = await keysFor(20);
      const plain = pattern(size, 1);
      const blob = await encrypt(keys, plain, 300_000);
      expect(blob.byteLength).toBe(cipherSize(size));
      expect(toHex(await decrypt(keys, blob, 500_000))).toBe(toHex(plain));
    },
  );

  it('nonces distintos: el mismo claro produce blobs distintos', async () => {
    const keys = await keysFor();
    const plain = pattern(100);
    const a = await encrypt(keys, plain);
    const b = await encrypt(keys, plain);
    expect(toHex(a.subarray(0, 64))).toBe(toHex(b.subarray(0, 64)));
    expect(toHex(a.subarray(64))).not.toBe(toHex(b.subarray(64)));
  });

  it('relleno Padmé opcional con tamaño real', async () => {
    const keys = await keysFor();
    const plain = pattern(5000);
    const blob = await encrypt(keys, plain, undefined, true);
    expect(blob.byteLength).toBe(cipherSize(padme(5000), SMALL));
    expect((await verifyHeader(keys, blob.subarray(0, 64))).padded).toBe(true);
    expect(toHex(await decrypt(keys, blob, 333, { realSize: 5000 }))).toBe(toHex(plain));
    await expect(decrypt(keys, blob, 333, { realSize: 6000 })).rejects.toMatchObject({
      code: 'size_mismatch',
    });
  });
});

describe('detección de manipulaciones', () => {
  it('cada byte de un blob de un trozo (cabecera, nonce, ct, tag)', async () => {
    const keys = await keysFor();
    const blob = await encrypt(keys, pattern(100));
    for (let i = 0; i < blob.byteLength; i++) {
      const bad = blob.slice();
      bad[i]! ^= 0x80;
      await expect(decrypt(keys, bad)).rejects.toBeInstanceOf(CryptoError);
    }
  });

  it('cabecera: cada byte alterado es rechazado por verifyHeader', async () => {
    const keys = await keysFor();
    const header = await createHeader(keys);
    for (let i = 0; i < HEADER_BYTES; i++) {
      const bad = header.slice();
      bad[i]! ^= 0x01;
      await expect(verifyHeader(keys, bad)).rejects.toBeInstanceOf(CryptoError);
    }
    await expect(verifyHeader(keys, header.subarray(0, 63))).rejects.toMatchObject({
      code: 'invalid_header',
    });
  });

  it('trozos de un archivo de varios: cada byte de nonce y tag, y muestras del ct', async () => {
    const keys = await keysFor();
    const blob = await encrypt(keys, pattern(3 * C + 10));
    const seg = C + CHUNK_OVERHEAD;
    const positions = new Set<number>();
    for (let k = 0; k < 4; k++) {
      const base = HEADER_BYTES + k * seg;
      const len = k === 3 ? 10 + CHUNK_OVERHEAD : seg;
      for (let j = 0; j < 12; j++) positions.add(base + j);
      for (let j = len - 16; j < len; j++) positions.add(base + j);
      for (let j = 12; j < len - 16; j += 401) positions.add(base + j);
    }
    for (const i of positions) {
      const bad = blob.slice();
      bad[i]! ^= 0x01;
      await expect(decrypt(keys, bad)).rejects.toBeInstanceOf(CryptoError);
    }
  });

  it('reordenar, quitar, duplicar o añadir trozos', async () => {
    const keys = await keysFor();
    const blob = await encrypt(keys, pattern(3 * C + 10));
    const { header, chunks } = split(blob);
    const [c0, c1, c2, c3] = chunks as [Bytes, Bytes, Bytes, Bytes];
    const variants = {
      swap: [c1, c0, c2, c3],
      dropMiddle: [c0, c2, c3],
      dropLast: [c0, c1, c2], // truncado en frontera de trozo
      dropFirst: [c1, c2, c3],
      duplicate: [c0, c0, c1, c2, c3],
      appendCopy: [c0, c1, c2, c3, c3],
      onlyHeader: [],
    };
    for (const parts of Object.values(variants)) {
      await expect(decrypt(keys, concatBytes(header, ...parts))).rejects.toBeInstanceOf(
        CryptoError,
      );
    }
    // Añadir basura o truncar a mitad de trozo.
    await expect(decrypt(keys, concatBytes(blob, new Uint8Array(5)))).rejects.toBeInstanceOf(
      CryptoError,
    );
    await expect(decrypt(keys, blob.subarray(0, blob.byteLength - 1))).rejects.toBeInstanceOf(
      CryptoError,
    );
    await expect(decrypt(keys, blob.subarray(0, 40))).rejects.toMatchObject({ code: 'truncated' });
    // Un trozo final con todos sus datos pero cifrado como no final se rechaza.
    const c3fake = await encryptChunk(keys, 3, false, new Uint8Array(C));
    await expect(decrypt(keys, concatBytes(header, c0, c1, c2, c3fake))).rejects.toBeInstanceOf(
      CryptoError,
    );
  });

  it('blob de otra versión o con otra CVK', async () => {
    const keys = await keysFor();
    const blob = await encrypt(keys, pattern(500));
    await expect(decrypt(await keysFor(SMALL, IDS.blob2), blob)).rejects.toMatchObject({
      code: 'invalid_header',
    });
    await expect(
      decrypt(await keysFor(SMALL, IDS.blob, generateKey()), blob),
    ).rejects.toMatchObject({ code: 'header_commit' });
    // Trozos de otro blob con la cabecera correcta: el AAD incluye el blobId.
    const other = await keysFor(SMALL, IDS.blob2);
    const foreign = await encrypt(other, pattern(500));
    await expect(
      decrypt(keys, concatBytes(blob.subarray(0, 64), foreign.subarray(64))),
    ).rejects.toMatchObject({ code: 'chunk_failed' });
    // Tamaño de trozo distinto al esperado.
    await expect(decrypt(await keysFor(13), blob)).rejects.toMatchObject({
      code: 'invalid_header',
    });
  });

  it('la API por trozos valida formas', async () => {
    const keys = await keysFor();
    await expect(encryptChunk(keys, 0, false, new Uint8Array(10))).rejects.toThrow(RangeError);
    await expect(encryptChunk(keys, 1, true, new Uint8Array(0))).rejects.toThrow(RangeError);
    await expect(encryptChunk(keys, 0, true, new Uint8Array(C + 1))).rejects.toThrow(RangeError);
    const ch = await encryptChunk(keys, 5, true, new Uint8Array(10));
    expect(toHex(await decryptChunk(keys, 5, true, ch))).toBe(toHex(new Uint8Array(10)));
    await expect(decryptChunk(keys, 4, true, ch)).rejects.toMatchObject({ code: 'chunk_failed' });
    await expect(decryptChunk(keys, 5, false, ch)).rejects.toMatchObject({ code: 'chunk_failed' });
  });

  it('fuzzing: bytes arbitrarios al descifrador solo producen CryptoError', async () => {
    const keys = await keysFor();
    const valid = await encrypt(keys, pattern(300));
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.uint8Array({ maxLength: 400 }),
          fc
            .tuple(
              fc.integer({ min: 0, max: valid.byteLength - 1 }),
              fc.integer({ min: 1, max: 255 }),
            )
            .map(([i, x]) => {
              const b = valid.slice();
              b[i]! ^= x;
              return b;
            }),
          fc.integer({ min: 0, max: valid.byteLength - 1 }).map((n) => valid.slice(0, n)),
        ),
        fc.integer({ min: 1, max: 200 }),
        async (data, piece) => {
          await expect(decrypt(keys, data, piece)).rejects.toBeInstanceOf(CryptoError);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe('Range', () => {
  it('mapeo de rangos a trozos (§2.12)', () => {
    const p = planRange(3 * C + 10, C - 1, C + 1, SMALL);
    expect(p).toMatchObject({
      firstChunk: 0,
      lastChunk: 1,
      totalChunks: 4,
      skip: C - 1,
      length: 3,
    });
    expect(p.cipherStart).toBe(64);
    expect(p.cipherEnd).toBe(64 + 2 * (C + 28) - 1);
    const last = planRange(3 * C + 10, 3 * C + 9, 3 * C + 9, SMALL);
    expect(last.cipherEnd).toBe(cipherSize(3 * C + 10, SMALL) - 1);
    expect(() => planRange(10, 5, 10, SMALL)).toThrow(CryptoError);
    expect(() => planRange(0, 0, 0, SMALL)).toThrow(CryptoError);
    expect(() => planRange(10, 6, 5, SMALL)).toThrow(CryptoError);
  });

  it('propiedad: descifrar cualquier rango coincide con el claro (fast-check)', async () => {
    const keys = await keysFor();
    const sizes = fc.oneof(
      fc.constantFrom(1, C - 1, C, C + 1, 2 * C, 2 * C + 1),
      fc.integer({ min: 1, max: 6 * C }),
    );
    const cache = new Map<number, { plain: Bytes; blob: Bytes }>();
    await fc.assert(
      fc.asyncProperty(
        sizes.chain((size) =>
          fc.tuple(
            fc.constant(size),
            fc.integer({ min: 0, max: size - 1 }),
            fc.integer({ min: 0, max: size - 1 }),
          ),
        ),
        async ([size, x, y]) => {
          let entry = cache.get(size);
          if (!entry) {
            const plain = pattern(size, size);
            entry = { plain, blob: await encrypt(keys, plain, 5000) };
            cache.set(size, entry);
          }
          const [a, b] = x <= y ? [x, y] : [y, x];
          const plan = planRange(size, a, b, SMALL);
          expect(plan.totalChunks).toBe(chunkCount(size, SMALL));
          const header = await verifyHeader(keys, entry.blob.subarray(0, HEADER_BYTES));
          const out = await decryptRange(
            keys,
            header,
            size,
            plan,
            entry.blob.subarray(plan.cipherStart, plan.cipherEnd + 1),
          );
          expect(toHex(out)).toBe(toHex(entry.plain.subarray(a, b + 1)));
        },
      ),
      { numRuns: 250 },
    );
  });

  it('rangos con trozos ajenos, bytes de menos o tamaño incoherente fallan', async () => {
    const keys = await keysFor();
    const size = 3 * C + 10;
    const blob = await encrypt(keys, pattern(size));
    const header = await verifyHeader(keys, blob.subarray(0, HEADER_BYTES));
    const plan = planRange(size, C + 5, C + 50, SMALL);
    const bytes = blob.subarray(plan.cipherStart, plan.cipherEnd + 1);
    await expect(decryptRange(keys, header, size, plan, bytes.subarray(1))).rejects.toMatchObject({
      code: 'size_mismatch',
    });
    const wrong = blob.subarray(chunkOffset(2, SMALL), chunkOffset(3, SMALL));
    await expect(decryptRange(keys, header, size, plan, wrong)).rejects.toMatchObject({
      code: 'chunk_failed',
    });
    await expect(decryptRange(keys, header, size + C, plan, bytes)).rejects.toMatchObject({
      code: 'size_mismatch',
    });
    // Último trozo pedido como si no fuese final (P mal declarado): falla.
    const tail = planRange(size, size - 1, size - 1, SMALL);
    const lying = { ...tail, totalChunks: 5 };
    await expect(
      decryptRange(keys, header, size + 2 * C, lying, blob.subarray(tail.cipherStart)),
    ).rejects.toBeInstanceOf(CryptoError);
  });

  it('Range exige una cabecera verificada con las mismas claves', async () => {
    const keys = await keysFor();
    const size = 2 * C;
    const blob = await encrypt(keys, pattern(size));
    const plan = planRange(size, 0, 10, SMALL);
    const bytes = blob.subarray(plan.cipherStart, plan.cipherEnd + 1);
    // Cabecera de otra CVK o de otro blob: verifyHeader la rechaza.
    const otherCvk = await keysFor(SMALL, IDS.blob, generateKey());
    await expect(verifyHeader(otherCvk, blob.subarray(0, HEADER_BYTES))).rejects.toMatchObject({
      code: 'header_commit',
    });
    const otherBlob = await keysFor(SMALL, IDS.blob2);
    await expect(verifyHeader(otherBlob, blob.subarray(0, HEADER_BYTES))).rejects.toMatchObject({
      code: 'invalid_header',
    });
    // Una cabecera verificada con otras claves, o un objeto forjado, no sirve.
    const foreignBlob = await encrypt(otherCvk, pattern(size));
    const foreignHeader = await verifyHeader(otherCvk, foreignBlob.subarray(0, HEADER_BYTES));
    await expect(decryptRange(keys, foreignHeader, size, plan, bytes)).rejects.toMatchObject({
      code: 'invalid_header',
    });
    const forged = { flags: 0, padded: false, blobId: keys.blobId, chunkLog2: SMALL };
    await expect(decryptRange(keys, forged, size, plan, bytes)).rejects.toMatchObject({
      code: 'invalid_header',
    });
    const header = await verifyHeader(keys, blob.subarray(0, HEADER_BYTES));
    expect(toHex(await decryptRange(keys, header, size, plan, bytes))).toBe(
      toHex(pattern(size).subarray(0, 11)),
    );
  });

  it('Range respeta el relleno: tamaño real obligatorio y rango dentro de él', async () => {
    const keys = await keysFor();
    const real = 5000;
    const padded = padme(real);
    const plain = pattern(real, 3);
    const blob = await encrypt(keys, plain, undefined, true);
    const header = await verifyHeader(keys, blob.subarray(0, HEADER_BYTES));
    const ok = planRange(padded, 4090, real - 1, SMALL);
    const okBytes = blob.subarray(ok.cipherStart, ok.cipherEnd + 1);
    expect(toHex(await decryptRange(keys, header, padded, ok, okBytes, { realSize: real }))).toBe(
      toHex(plain.subarray(4090)),
    );
    await expect(decryptRange(keys, header, padded, ok, okBytes)).rejects.toMatchObject({
      code: 'size_mismatch',
    });
    await expect(
      decryptRange(keys, header, padded, ok, okBytes, { realSize: real + 200 }),
    ).rejects.toMatchObject({ code: 'size_mismatch' });
    const beyond = planRange(padded, real - 1, real, SMALL);
    await expect(
      decryptRange(
        keys,
        header,
        padded,
        beyond,
        blob.subarray(beyond.cipherStart, beyond.cipherEnd + 1),
        {
          realSize: real,
        },
      ),
    ).rejects.toMatchObject({ code: 'invalid_range' });
    // El stream también exige el tamaño real de un blob con relleno.
    await expect(decrypt(keys, blob)).rejects.toMatchObject({ code: 'size_mismatch' });
  });
});

describe('trozo final vacío', () => {
  /** Cifra a mano (con la clave de contenido) un trozo final vacío con índice `index`. */
  async function emptyFinal(keys: ContentKeys, index: number): Promise<Bytes> {
    const nonce = new Uint8Array(12);
    const aad = concatBytes(
      new TextEncoder().encode('FDC1'),
      keys.blobId,
      u64be(index),
      Uint8Array.of(1),
    );
    const ct = await globalThis.crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: nonce, additionalData: aad, tagLength: 128 },
      keys.content,
      new Uint8Array(0),
    );
    return concatBytes(nonce, new Uint8Array(ct));
  }

  it('se rechaza con índice > 0 en el stream, en Range y por trozos', async () => {
    const keys = await keysFor();
    // Blob de exactamente C bytes cuyo último trozo de datos no es final + trozo final vacío.
    const header = await createHeader(keys);
    const full = await encryptChunk(keys, 0, false, pattern(C));
    const tail = await emptyFinal(keys, 1);
    const blob = concatBytes(header, full, tail);
    await expect(decrypt(keys, blob)).rejects.toMatchObject({ code: 'chunk_failed' });
    await expect(decryptChunk(keys, 1, true, tail)).rejects.toMatchObject({ code: 'chunk_failed' });
    // Range: ningún P coherente da ese tamaño de blob, y decryptRange usa decryptChunk.
    expect(() => plainSizeFromCipherSize(blob.byteLength, SMALL)).toThrow(CryptoError);
    // Índice 0 vacío y final (archivo vacío) sigue siendo válido.
    const empty = concatBytes(header, await emptyFinal(keys, 0));
    expect((await decrypt(keys, empty, undefined, { expectedPlainSize: 0 })).byteLength).toBe(0);
  });
});

describe('copiar reutiliza la CVK (blobId, D-018)', () => {
  it('una copia física del blob se descifra desde la versión nueva del nodo nuevo', async () => {
    const cvk = generateKey();
    const nkA = generateKey();
    const nkB = generateKey();
    const keys = await deriveContentKeys(cvk, IDS.blob, { chunkLog2: SMALL });
    const plain = pattern(2 * C + 7, 5);
    const blob = await encrypt(keys, plain);
    const vmeta = await encryptVersionMeta(cvk, IDS.blob, { size: plain.byteLength });
    // Versión original en el nodo A.
    const wrappedA = await wrapContentKey(nkA, cvk, {
      versionId: IDS.version,
      nodeId: IDS.file,
      epoch: 0,
    });
    // Copia: versión nueva en el nodo B, misma CVK re-envuelta y copia física con el mismo blobId.
    const cvkA = await unwrapContentKey(nkA, wrappedA, {
      versionId: IDS.version,
      nodeId: IDS.file,
      epoch: 0,
    });
    const wrappedB = await wrapContentKey(nkB, cvkA, {
      versionId: IDS.version2,
      nodeId: IDS.folder,
      epoch: 0,
    });
    const copy = blob.slice();
    const cvkB = await unwrapContentKey(nkB, wrappedB, {
      versionId: IDS.version2,
      nodeId: IDS.folder,
      epoch: 0,
    });
    const keysB = await deriveContentKeys(cvkB, IDS.blob, { chunkLog2: SMALL });
    expect(
      toHex(await decrypt(keysB, copy, undefined, { expectedPlainSize: plain.byteLength })),
    ).toBe(toHex(plain));
    expect((await decryptVersionMeta(cvkB, IDS.blob, vmeta)).size).toBe(plain.byteLength);
    // La envoltura de A no sirve para el contexto de B.
    await expect(
      unwrapContentKey(nkB, wrappedA, { versionId: IDS.version2, nodeId: IDS.folder, epoch: 0 }),
    ).rejects.toMatchObject({ code: 'decrypt_failed' });
  });
});
