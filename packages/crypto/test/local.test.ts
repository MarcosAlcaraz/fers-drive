import { describe, expect, it } from 'vitest';
import { generateKey } from '../src/keys.js';
import { decryptLocal, encryptLocal } from '../src/metadata.js';

const USER = '0190a8b4-5c1e-7b2a-9c3d-1e2f3a4b5c6d';
const OTHER = '0190a8b4-5c1e-7b2a-9c3d-1e2f3a4b5c6e';

describe('datos locales con K_local (change 12)', () => {
  it('ida y vuelta, sin texto en claro en el sobre', async () => {
    const mk = generateKey();
    const value = { v: 1, entries: [['id', 'fp', 'Presupuesto año 2026.xlsx']] };
    const env = await encryptLocal(mk, USER, 'search-index', value);
    expect(new TextDecoder().decode(env)).not.toContain('Presupuesto');
    expect(await decryptLocal(mk, USER, 'search-index', env)).toEqual(value);
  });

  it('no se abre con otra MK, otra cuenta ni otro uso', async () => {
    const mk = generateKey();
    const env = await encryptLocal(mk, USER, 'recent', { v: 1, events: [] });
    await expect(decryptLocal(generateKey(), USER, 'recent', env)).rejects.toThrow();
    await expect(decryptLocal(mk, OTHER, 'recent', env)).rejects.toThrow();
    await expect(decryptLocal(mk, USER, 'search-index', env)).rejects.toThrow();
  });

  it('rechaza usos desconocidos', async () => {
    const mk = generateKey();
    await expect(encryptLocal(mk, USER, 'otro' as 'recent', {})).rejects.toThrow(TypeError);
  });
});
