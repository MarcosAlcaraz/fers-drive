import { chunkCount, chunkOffset, cipherSize, plainSizeFromCipherSize } from '@fers-drive/crypto';
import {
  UPLOAD_MAX_REQUEST_BYTES,
  chunkCountForCipher,
  chunkOffsetInBlob,
  chunkSpan,
  cipherSizeForPlain,
  mergeRange,
  missingRanges,
} from '@fers-drive/shared';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

describe('aritmética de subidas (shared) frente a @fers-drive/crypto', () => {
  it('coincide con cipherSize/chunkCount/chunkOffset del formato v1', () => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 2 ** 40 }), (p) => {
        expect(cipherSizeForPlain(p)).toBe(cipherSize(p));
        expect(chunkCountForCipher(cipherSize(p))).toBe(chunkCount(p));
        expect(plainSizeFromCipherSize(cipherSize(p))).toBe(p);
      }),
    );
    for (const i of [0, 1, 7, 1000]) expect(chunkOffsetInBlob(i)).toBe(chunkOffset(i));
  });

  it('rechaza tamaños cifrados imposibles', () => {
    expect(chunkCountForCipher(10)).toBeNull();
    expect(chunkCountForCipher(64 + 2 ** 20 + 28 + 28)).toBeNull();
    expect(chunkCountForCipher(64 + 28)).toBe(1);
  });

  it('el último tramo se recorta al tamaño cifrado y 47 trozos caben en < 50 MB', () => {
    const s = cipherSize(2 ** 20 * 2 + 5);
    expect(chunkSpan(s, 2, 1)).toEqual({ start: chunkOffset(2), end: s });
    expect(UPLOAD_MAX_REQUEST_BYTES).toBeLessThan(50_000_000);
  });

  it('fusiona rangos y calcula los que faltan', () => {
    let r: [number, number][] = [];
    r = mergeRange(r, [4, 5]);
    r = mergeRange(r, [0, 2]);
    expect(missingRanges(r, 6)).toEqual([
      [2, 4],
      [5, 6],
    ]);
    r = mergeRange(r, [2, 4]);
    expect(r).toEqual([[0, 5]]);
    expect(missingRanges(r, 5)).toEqual([]);
  });
});
