import { describe, expect, it } from 'vitest';
import {
  DEFAULT_FILTERS,
  type NodeFacts,
  SearchIndex,
  dateRange,
  highlightRanges,
  normalize,
  normalizeWithMap,
  tokenize,
} from './searchIndex';

const NOW = new Date(2026, 11, 24, 12, 0, 0);
const DAY = 86_400_000;

function build(entries: [string, string, 'folder' | 'file', Partial<NodeFacts>?][]) {
  const index = new SearchIndex();
  const facts = new Map<string, NodeFacts>();
  for (const [id, name, type, f] of entries) {
    index.set(id, `fp-${id}`, name, type);
    facts.set(id, { foreign: false, trashed: false, updatedAt: NOW.getTime(), ...f });
  }
  return { index, facts: (id: string) => facts.get(id) ?? null };
}

const ids = (r: { hits: { id: string }[] }) => r.hits.map((h) => h.id).sort();

describe('normalización', () => {
  it('sin mayúsculas ni acentos (ñ, ü, ç…)', () => {
    expect(normalize('Canción ÑANDÚ Über Façade')).toBe('cancion nandu uber facade');
    expect(tokenize('  Año  año AÑO   informe ')).toEqual(['ano', 'informe']);
  });

  it('mapa de posiciones con caracteres compuestos y emoji', () => {
    const s = 'e\u0301😀Ñu';
    const { norm, map } = normalizeWithMap(s);
    expect(norm).toBe('e😀nu');
    expect(s.slice(map[1], map[3])).toBe('😀');
    expect(map[norm.length]).toBe(s.length);
  });

  it('resaltado sobre el nombre original', () => {
    const name = 'Presupuesto AÑO 2026 – año nuevo.xlsx';
    const ranges = highlightRanges(name, tokenize('ano'));
    expect(ranges.map(([a, b]) => name.slice(a, b))).toEqual(['AÑO', 'año']);
    expect(highlightRanges('aaaa', ['aa', 'a'])).toEqual([[0, 4]]);
    expect(highlightRanges('x', [])).toEqual([]);
  });
});

describe('SearchIndex.search', () => {
  const sample = () =>
    build([
      ['1', 'Presupuesto 2026.xlsx', 'file'],
      ['2', 'Canción de cuna.mp3', 'file'],
      ['3', 'Fotos del año', 'folder'],
      ['4', 'cancionero.pdf', 'file', { foreign: true }],
      ['5', 'Viejo informe.docx', 'file', { trashed: true, trashedSelf: true }],
      ['6', 'Notas', 'file', { mime: 'text/plain' }],
      ['7', 'Mi canción favorita.MP3', 'file', { updatedAt: NOW.getTime() - 40 * DAY }],
    ]);

  it('parcial, sin acentos ni mayúsculas, todas las palabras', async () => {
    const { index, facts } = sample();
    const opts = { now: NOW };
    expect(ids(await index.search('CANCI', DEFAULT_FILTERS, facts, opts))).toEqual(['2', '4', '7']);
    expect(ids(await index.search('canción cuna', DEFAULT_FILTERS, facts, opts))).toEqual(['2']);
    expect(ids(await index.search('año', DEFAULT_FILTERS, facts, opts))).toEqual(['3']);
    expect(ids(await index.search('zzz', DEFAULT_FILTERS, facts, opts))).toEqual([]);
    expect(ids(await index.search('   ', DEFAULT_FILTERS, facts, opts))).toEqual([]);
  });

  it('relevancia: empieza por la palabra antes que la contiene', async () => {
    const { index, facts } = sample();
    const r = await index.search('canci', DEFAULT_FILTERS, facts, { now: NOW });
    // «Canción…» y «cancionero» empiezan por la palabra; «Mi canción» la contiene.
    expect(
      r.hits
        .map((h) => h.id)
        .slice(0, 2)
        .sort(),
    ).toEqual(['2', '4']);
    expect(r.hits[2]!.id).toBe('7');
  });

  it('excluye la papelera salvo que se pida', async () => {
    const { index, facts } = sample();
    expect(ids(await index.search('informe', DEFAULT_FILTERS, facts))).toEqual([]);
    expect(
      ids(await index.search('informe', { ...DEFAULT_FILTERS, location: 'trash' }, facts)),
    ).toEqual(['5']);
  });

  it('filtros de tipo (extensión y mime), propietario, ubicación y fecha', async () => {
    const { index, facts } = sample();
    const f = DEFAULT_FILTERS;
    expect(ids(await index.search('', { ...f, kind: 'audio' }, facts, { now: NOW }))).toEqual([
      '2',
      '7',
    ]);
    expect(ids(await index.search('', { ...f, kind: 'text' }, facts, { now: NOW }))).toEqual(['6']);
    expect(ids(await index.search('', { ...f, kind: 'folder' }, facts, { now: NOW }))).toEqual([
      '3',
    ]);
    expect(ids(await index.search('canc', { ...f, owner: 'others' }, facts))).toEqual(['4']);
    expect(ids(await index.search('canc', { ...f, owner: 'me' }, facts))).toEqual(['2', '7']);
    expect(ids(await index.search('canc', { ...f, location: 'shared' }, facts))).toEqual(['4']);
    expect(ids(await index.search('canc', { ...f, location: 'drive' }, facts))).toEqual(['2', '7']);
    expect(ids(await index.search('canc', { ...f, modified: '30d' }, facts, { now: NOW }))).toEqual(
      ['2', '4'],
    );
    expect(
      ids(
        await index.search(
          'canc',
          { ...f, modified: 'custom', after: '2026-11-01', before: '2026-11-30' },
          facts,
          { now: NOW },
        ),
      ),
    ).toEqual(['7']);
  });

  it('lo que no está en el árbol no sale', async () => {
    const { index } = sample();
    expect(ids(await index.search('canc', DEFAULT_FILTERS, () => null))).toEqual([]);
  });

  it('altas, renombrados y bajas incrementales', async () => {
    const { index, facts } = sample();
    index.set('2', 'fp-2b', 'Nana.mp3', 'file');
    expect(index.size).toBe(7);
    expect(index.fingerprintOf('2')).toBe('fp-2b');
    expect(ids(await index.search('canci', DEFAULT_FILTERS, facts))).toEqual(['4', '7']);
    expect(ids(await index.search('nana', DEFAULT_FILTERS, facts))).toEqual(['2']);
    expect(index.delete('1')).toBe(true);
    expect(index.delete('1')).toBe(false);
    expect(index.has('1')).toBe(false);
    // El último ocupó el hueco y sigue encontrándose.
    expect(ids(await index.search('favorita', DEFAULT_FILTERS, facts))).toEqual(['7']);
    expect(index.size).toBe(6);
  });

  it('por trozos: cede el hilo y se puede cancelar', async () => {
    const index = new SearchIndex();
    for (let i = 0; i < 1000; i++) index.set(`n${i}`, 'fp', `archivo ${i}.txt`, 'file');
    const facts = () => ({ foreign: false, trashed: false, updatedAt: 0 });
    let yields = 0;
    const r = await index.search('archivo', DEFAULT_FILTERS, facts, {
      chunk: 100,
      limit: 10,
      yieldFn: async () => {
        yields++;
      },
    });
    expect(yields).toBe(9);
    expect(r.total).toBe(1000);
    expect(r.hits).toHaveLength(10);
    const ctrl = new AbortController();
    const p = index.search('archivo', DEFAULT_FILTERS, facts, {
      chunk: 100,
      signal: ctrl.signal,
      yieldFn: async () => ctrl.abort(),
    });
    await expect(p).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('rangos de fecha', () => {
    const [today] = dateRange({ ...DEFAULT_FILTERS, modified: 'today' }, NOW);
    expect(today).toBe(new Date(2026, 11, 24).getTime());
    const [year] = dateRange({ ...DEFAULT_FILTERS, modified: 'year' }, NOW);
    expect(year).toBe(new Date(2026, 0, 1).getTime());
    expect(dateRange({ ...DEFAULT_FILTERS, modified: 'custom', after: 'mal' }, NOW)).toEqual([
      -Infinity,
      Infinity,
    ]);
  });
});
