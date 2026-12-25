import { beforeEach, describe, expect, it } from 'vitest';
import { LANGUAGE_STORAGE_KEY, createI18n, pickLanguage } from './i18n';
import en from './locales/en.json';
import es from './locales/es.json';

function keys(value: unknown, prefix = ''): string[] {
  if (value === null || typeof value !== 'object') return [prefix];
  return Object.entries(value).flatMap(([k, v]) => keys(v, prefix ? `${prefix}.${k}` : k));
}

describe('translations', () => {
  it('es and en have exactly the same keys', () => {
    expect(keys(en).sort()).toEqual(keys(es).sort());
  });

  it('has no empty strings', () => {
    for (const dict of [es, en]) {
      for (const key of keys(dict)) {
        const value = key.split('.').reduce<unknown>((acc, part) => (acc as never)[part], dict);
        expect(value, key).not.toBe('');
      }
    }
  });
});

describe('pickLanguage', () => {
  it('prefers a stored choice', () => {
    expect(pickLanguage('en', ['es-ES'])).toBe('en');
  });

  it('uses the browser language base', () => {
    expect(pickLanguage(null, ['en-US', 'es'])).toBe('en');
  });

  it('skips unsupported languages', () => {
    expect(pickLanguage(null, ['fr-FR', 'en-GB'])).toBe('en');
  });

  it('falls back to Spanish', () => {
    expect(pickLanguage(null, ['fr'])).toBe('es');
    expect(pickLanguage('de', [])).toBe('es');
  });
});

describe('createI18n', () => {
  beforeEach(() => localStorage.clear());

  it('persists the choice and updates <html lang>', async () => {
    const i18n = createI18n('es');
    expect(document.documentElement.lang).toBe('es');
    await i18n.changeLanguage('en');
    expect(document.documentElement.lang).toBe('en');
    expect(localStorage.getItem(LANGUAGE_STORAGE_KEY)).toBe('en');
    expect(i18n.t('credits.by', { author: 'A' })).toBe('by A');
  });

  it('reads the stored language on start', () => {
    localStorage.setItem(LANGUAGE_STORAGE_KEY, 'en');
    expect(createI18n().language).toBe('en');
  });
});
