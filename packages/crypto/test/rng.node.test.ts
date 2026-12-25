import { afterEach, describe, expect, it } from 'vitest';
import { __setRandomSourceForTests, isTestEnvironment, isTestEnvironmentFrom } from '../src/rng.js';
import * as api from '../src/index.js';

describe('RNG sustituible solo en pruebas', () => {
  afterEach(() => {
    __setRandomSourceForTests(null);
  });

  it('el índice público no expone la sustitución del RNG', () => {
    expect(
      Object.keys(api)
        .filter((k) => /random/i.test(k))
        .sort(),
    ).toEqual(['randomBytes', 'randomId']);
  });

  it('detecta entornos de producción (Node sin VITEST, build de Vite, navegador sin env)', () => {
    expect(isTestEnvironmentFrom({ NODE_ENV: 'production' }, undefined)).toBe(false);
    expect(isTestEnvironmentFrom(undefined, { MODE: 'production', PROD: true })).toBe(false);
    expect(isTestEnvironmentFrom(undefined, undefined)).toBe(false);
    expect(isTestEnvironmentFrom({ VITEST: 'true' }, undefined)).toBe(true);
    expect(isTestEnvironmentFrom({ NODE_ENV: 'test' }, undefined)).toBe(true);
    expect(isTestEnvironmentFrom(undefined, { MODE: 'test' })).toBe(true);
  });

  it('en Vitest se permite', () => {
    expect(isTestEnvironment()).toBe(true);
    const restore = __setRandomSourceForTests((n) => new Uint8Array(n).fill(7));
    expect(api.randomBytes(2)).toEqual(Uint8Array.of(7, 7));
    restore();
  });
});
