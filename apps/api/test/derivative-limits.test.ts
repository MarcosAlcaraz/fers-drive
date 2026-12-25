import { describe, expect, it } from 'vitest';
import { derivativeMaxCipher, derivativeMaxPadded } from '@fers-drive/crypto';
import { DERIVATIVE_MAX_PLAIN_BYTES, derivativeMaxCipherBytes } from '@fers-drive/shared';

describe('topes de derivados (change 13)', () => {
  it('los del servidor (shared) coinciden con los de cripto, relleno Padmé incluido', () => {
    for (const kind of ['thumb', 'preview'] as const) {
      expect(DERIVATIVE_MAX_PLAIN_BYTES[kind]).toBe(derivativeMaxPadded(kind));
      expect(derivativeMaxCipherBytes(kind)).toBe(derivativeMaxCipher(kind));
    }
  });
});
