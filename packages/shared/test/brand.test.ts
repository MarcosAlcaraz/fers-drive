import { describe, expect, it } from 'vitest';
import {
  ATTRIBUTION,
  DEFAULT_BRAND,
  brandOverrideSchema,
  brandSchema,
  buildInstanceInfo,
  instanceInfoSchema,
  mergeBrand,
} from '../src/index.js';

describe('brand schema', () => {
  it('accepts the default brand', () => {
    expect(brandSchema.parse(DEFAULT_BRAND)).toEqual(DEFAULT_BRAND);
  });

  it.each(['red', '#fff', '#12345g', '#123456;}body{', 'url(x)'])('rejects color %s', (color) => {
    expect(brandSchema.safeParse({ ...DEFAULT_BRAND, color }).success).toBe(false);
  });

  it.each(['javascript:alert(1)', 'http://example.com/logo.png', '//evil.example/x.svg', 'data:x'])(
    'rejects logo %s',
    (logoUrl) => {
      expect(brandSchema.safeParse({ ...DEFAULT_BRAND, logoUrl }).success).toBe(false);
    },
  );

  it.each(['https://example.com/logo.svg', '/branding/logo.png'])('accepts logo %s', (logoUrl) => {
    expect(brandSchema.parse({ ...DEFAULT_BRAND, logoUrl }).logoUrl).toBe(logoUrl);
  });

  it('normalizes the color to lower case', () => {
    expect(brandSchema.parse({ ...DEFAULT_BRAND, color: '#ABCDEF' }).color).toBe('#abcdef');
  });
});

describe('mergeBrand', () => {
  it('overrides field by field', () => {
    const merged = mergeBrand(DEFAULT_BRAND, brandOverrideSchema.parse({ name: 'Nube Familiar' }));
    expect(merged).toEqual({ ...DEFAULT_BRAND, name: 'Nube Familiar' });
  });

  it('can clear the logo with null', () => {
    const base = { ...DEFAULT_BRAND, logoUrl: '/logo.svg' };
    expect(mergeBrand(base, { logoUrl: null }).logoUrl).toBeNull();
  });

  it('drops unknown keys such as credits', () => {
    const parsed = brandOverrideSchema.parse({ name: 'X', credits: 'Nobody', attribution: {} });
    expect(parsed).toEqual({ name: 'X' });
  });
});

describe('instance info', () => {
  it('always carries the original attribution', () => {
    const info = buildInstanceInfo({ ...DEFAULT_BRAND, name: 'Otra' });
    expect(info.attribution).toEqual(ATTRIBUTION);
    expect(instanceInfoSchema.parse(info)).toEqual(info);
  });

  it('rejects a tampered attribution', () => {
    const info = buildInstanceInfo(DEFAULT_BRAND);
    const tampered = { ...info, attribution: { ...info.attribution, author: 'Otro' } };
    expect(instanceInfoSchema.safeParse(tampered).success).toBe(false);
  });
});
