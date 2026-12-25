import { describe, expect, it } from 'vitest';
import { ACTIVITY_MAX, RecentActivity } from './activity';
import { memoryVault } from './localVault';
import { parseSearchState, searchTarget } from './searchParams';
import { DEFAULT_FILTERS } from './searchIndex';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

describe('RecentActivity (solo local, cifrada por el almacén)', () => {
  it('registra, ordena, recorta y guarda', async () => {
    const vault = memoryVault();
    const a = new RecentActivity(vault, 0);
    await a.load();
    a.record(uuid(1), 'open', 1000);
    a.record(uuid(2), 'upload', 3000);
    a.record(uuid(1), 'open', 5000);
    expect(a.list().map((e) => e.id)).toEqual([uuid(1), uuid(2)]);
    for (let i = 0; i < ACTIVITY_MAX + 10; i++) a.record(uuid(100 + i), 'open', 10_000 + i);
    expect(a.list()).toHaveLength(ACTIVITY_MAX);
    await a.flush();
    const b = new RecentActivity(vault, 0);
    await b.load();
    expect(b.list()).toHaveLength(ACTIVITY_MAX);
    expect(b.get(uuid(1))).toBeUndefined();
    a.dispose();
    b.dispose();
  });

  it('descarta lo guardado mal formado y olvida lo que ya no existe', async () => {
    const vault = memoryVault();
    vault.data.set('recent', {
      v: 1,
      events: [
        [uuid(1), 5, 'open'],
        ['x', 5, 'open'],
        [uuid(2), 'n', 'open'],
        [uuid(3), 1, 'mal'],
      ],
    });
    const a = new RecentActivity(vault, 0);
    await a.load();
    expect(a.list().map((e) => e.id)).toEqual([uuid(1)]);
    a.prune(() => false);
    expect(a.list()).toEqual([]);
    a.dispose();
  });
});

describe('estado de la búsqueda (historial, no URL)', () => {
  it('ida y vuelta, con valores no válidos ignorados', () => {
    const f = {
      ...DEFAULT_FILTERS,
      kind: 'pdf' as const,
      modified: 'custom' as const,
      after: '2026-01-01',
      before: '2026-02-01',
      location: 'trash' as const,
    };
    const [to, opts] = searchTarget(' informe año ', f);
    expect(to).toBe('/search');
    expect(parseSearchState(opts.state)).toEqual({ q: 'informe año', filters: f });
    expect(
      parseSearchState({
        search: { kind: 'exe', owner: 'nadie', modified: 'custom', after: 'ayer', q: 5 },
      }),
    ).toEqual({ q: '', filters: { ...DEFAULT_FILTERS, modified: 'custom' } });
    expect(parseSearchState(null)).toEqual({ q: '', filters: DEFAULT_FILTERS });
  });
});
