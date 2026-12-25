/**
 * Indexador de búsqueda (change 12) con un árbol de prueba: incremental, borrados, renombrados,
 * rotación de claves (change 10), revocaciones, persistencia cifrada y lotes.
 */
import type { SyncNode } from '@fers-drive/shared';
import { describe, expect, it } from 'vitest';
import { type IndexerStore, SearchIndexer } from './indexer';
import { memoryVault } from './localVault';
import { DEFAULT_FILTERS } from './searchIndex';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ROOT = uuid(0);

class FakeStore implements IndexerStore {
  readonly nodes = new Map<string, SyncNode>();
  readonly rootId = ROOT;
  readonly names = new Map<string, string | null>();
  readonly foreign = new Set<string>();
  calls: string[][] = [];
  private listeners = new Set<() => void>();
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit() {
    for (const fn of this.listeners) fn();
  }
  isForeign(id: string) {
    return this.foreign.has(id);
  }
  trashedSet() {
    const out = new Set<string>();
    for (const n of this.nodes.values()) {
      for (
        let c: SyncNode | undefined = n;
        c;
        c = c.parentId ? this.nodes.get(c.parentId) : undefined
      ) {
        if (c.trashedAt) out.add(n.id);
      }
    }
    return out;
  }
  peekMeta() {
    return undefined;
  }
  readonly resolved = new Map<string, string | null>();
  /** El store real descifra por el camino de claves: aquí, «ilegible» si el padre es ajeno. */
  async decryptNames(ids: readonly string[]) {
    this.calls.push([...ids]);
    return new Map(
      ids.map((id) => {
        const n = this.nodes.get(id)!;
        const mixed =
          n.wrappedKey === 'wk-atacante' ||
          (n.parentId !== null && this.foreign.has(id) !== this.foreign.has(n.parentId));
        const name = mixed ? null : (this.names.get(n.encMeta) ?? null);
        this.resolved.set(id, name);
        return [id, name];
      }),
    );
  }
  nameContext(id: string) {
    const n = this.nodes.get(id)!;
    return `${this.foreign.has(id) ? 'f' : 'o'}|${n.parentId}|${n.wrappedKey}|${n.keyEpoch}`;
  }
  peekName(id: string) {
    return this.resolved.get(id);
  }
  ancestry(id: string) {
    const chain: SyncNode[] = [];
    for (let n = this.nodes.get(id); n; n = n.parentId ? this.nodes.get(n.parentId) : undefined) {
      chain.push(n);
    }
    return { chain, cycle: false };
  }
  /** Nodo con nombre: el «sobre» es una cadena única por nombre y versión. */
  put(n: number, name: string, parent: number | null, extra: Partial<SyncNode> = {}) {
    const id = uuid(n);
    const prev = this.nodes.get(id);
    const encMeta = `env-${id}-${name}-${extra.keyEpoch ?? 0}-${Math.random()}`;
    this.names.set(encMeta, name);
    this.nodes.set(id, {
      id,
      parentId: parent === null ? null : uuid(parent),
      type: name.includes('.') ? 'file' : 'folder',
      encMeta,
      wrappedKey: `wk-${id}`,
      wrapKind: parent === null ? 'master' : 'parent',
      keyEpoch: 0,
      currentVersionId: name.includes('.') ? `v-${id}` : null,
      cipherBytes: 0,
      starred: false,
      shared: false,
      trashedAt: null,
      trashedBy: null,
      createdAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-20T00:00:00Z',
      changeSeq: (prev?.changeSeq ?? 0) + 1,
      ...extra,
    });
    return id;
  }
}

const noYield = async () => undefined;

async function setup(opts: { vault?: ReturnType<typeof memoryVault>; batch?: number } = {}) {
  const store = new FakeStore();
  store.put(0, 'Mi unidad', null);
  store.put(1, 'Documentos', 0);
  store.put(2, 'Canción.mp3', 1);
  store.put(3, 'Informe año 2026.pdf', 1);
  const indexer = new SearchIndexer(store, opts.vault ?? null, {
    yieldFn: noYield,
    persistDelayMs: 0,
    batch: opts.batch ?? 500,
  });
  indexer.start();
  await indexer.refresh();
  return { store, indexer };
}

const find = async (indexer: SearchIndexer, q: string, f = DEFAULT_FILTERS) =>
  (await indexer.search(q, f)).hits.map((h) => indexer.index.name(h.id));

describe('SearchIndexer', () => {
  it('indexa todo menos la raíz y busca con acentos y parciales', async () => {
    const { indexer } = await setup();
    expect(indexer.index.size).toBe(3);
    expect(await find(indexer, 'cancion')).toEqual(['Canción.mp3']);
    expect(await find(indexer, 'AÑO')).toEqual(['Informe año 2026.pdf']);
    expect(await find(indexer, 'unidad')).toEqual([]);
    expect(indexer.pathIds(uuid(2))).toEqual([ROOT, uuid(1)]);
  });

  it('incremental: solo descifra lo nuevo o renombrado', async () => {
    const { store, indexer } = await setup();
    store.calls = [];
    store.put(4, 'Notas.txt', 1);
    store.put(2, 'Nana.mp3', 1);
    store.emit();
    await indexer.refresh();
    expect(store.calls.flat().sort()).toEqual([uuid(2), uuid(4)]);
    expect(await find(indexer, 'cancion')).toEqual([]);
    expect(await find(indexer, 'nana')).toEqual(['Nana.mp3']);
    // Sin cambios no se descifra nada.
    store.calls = [];
    store.emit();
    await indexer.refresh();
    expect(store.calls).toEqual([]);
  });

  it('borrados (tombstones, revocación) salen del índice; la papelera aparte', async () => {
    const { store, indexer } = await setup();
    store.nodes.delete(uuid(3));
    const trashed = store.nodes.get(uuid(2))!;
    store.nodes.set(uuid(2), { ...trashed, trashedAt: '2026-12-24T00:00:00Z' });
    store.emit();
    await indexer.refresh();
    expect(indexer.index.has(uuid(3))).toBe(false);
    expect(await find(indexer, 'informe')).toEqual([]);
    expect(await find(indexer, 'cancion')).toEqual([]);
    expect(await find(indexer, 'cancion', { ...DEFAULT_FILTERS, location: 'trash' })).toEqual([
      'Canción.mp3',
    ]);
  });

  it('rotación de claves: sobre nuevo → se vuelve a descifrar; ilegible → fuera', async () => {
    const { store, indexer } = await setup();
    const before = indexer.index.fingerprintOf(uuid(2));
    store.calls = [];
    store.put(2, 'Canción.mp3', 1, { keyEpoch: 1, wrappedKey: 'wk-rotado' });
    store.emit();
    await indexer.refresh();
    expect(store.calls.flat()).toEqual([uuid(2)]);
    expect(indexer.index.fingerprintOf(uuid(2))).not.toBe(before);
    expect(await find(indexer, 'cancion')).toEqual(['Canción.mp3']);
    // Un sobre que ya no se abre (servidor malicioso, NK que no tengo) no deja el nombre viejo.
    const n = store.nodes.get(uuid(2))!;
    store.nodes.set(uuid(2), { ...n, encMeta: 'basura', keyEpoch: 2 });
    store.emit();
    await indexer.refresh();
    expect(await find(indexer, 'cancion')).toEqual([]);
    // Y no se reintenta en cada sincronización.
    store.calls = [];
    store.emit();
    await indexer.refresh();
    expect(store.calls).toEqual([]);
  });

  it('propietario y ubicación de lo compartido conmigo', async () => {
    const { store, indexer } = await setup();
    store.put(10, 'Proyecto compartido', null);
    store.put(11, 'plan.pdf', 10);
    store.foreign.add(uuid(10));
    store.foreign.add(uuid(11));
    store.emit();
    await indexer.refresh();
    expect(await find(indexer, 'p', { ...DEFAULT_FILTERS, owner: 'others' })).toEqual(
      expect.arrayContaining(['Proyecto compartido', 'plan.pdf']),
    );
    expect(
      await find(indexer, '', { ...DEFAULT_FILTERS, location: 'shared', kind: 'pdf' }),
    ).toEqual(['plan.pdf']);
    expect(await find(indexer, '', { ...DEFAULT_FILTERS, owner: 'me', kind: 'pdf' })).toEqual([
      'Informe año 2026.pdf',
    ]);
  });

  it('persistencia: guarda y recarga sin volver a descifrar lo que no cambió', async () => {
    const vault = memoryVault();
    const { store, indexer } = await setup({ vault });
    await indexer.flush();
    const saved = vault.data.get('search-index') as { v: number; entries: unknown[] };
    expect(saved.v).toBe(1);
    expect(saved.entries).toHaveLength(3);
    indexer.dispose();
    // Nueva sesión con el mismo árbol: carga lo guardado y solo descifra el cambio.
    store.put(3, 'Informe final.pdf', 1);
    const again = new SearchIndexer(store, vault, { yieldFn: noYield, persistDelayMs: 0 });
    store.calls = [];
    again.start();
    await again.refresh();
    expect(store.calls.flat()).toEqual([uuid(3)]);
    expect(await find(again, 'final')).toEqual(['Informe final.pdf']);
    expect(await find(again, 'cancion')).toEqual(['Canción.mp3']);
  });

  it('descarta entradas guardadas mal formadas', async () => {
    const vault = memoryVault();
    vault.data.set('search-index', {
      v: 1,
      entries: [['no-uuid', 'fp', 'x', 'file'], [uuid(9), 1, 'x', 'file'], 'basura'],
    });
    const { indexer } = await setup({ vault });
    expect(indexer.index.size).toBe(3);
  });

  it('por lotes', async () => {
    const store = new FakeStore();
    store.put(0, 'Mi unidad', null);
    for (let i = 1; i <= 25; i++) store.put(i, `f${i}.txt`, 0);
    const indexer = new SearchIndexer(store, null, { yieldFn: noYield, batch: 10 });
    const progress: number[] = [];
    indexer.subscribe(() => progress.push(indexer.progress().pending));
    indexer.start();
    await indexer.refresh();
    expect(store.calls.map((c) => c.length)).toEqual([10, 10, 5]);
    expect(progress).toContain(0);
    expect(indexer.index.size).toBe(25);
  });

  it('huella con el camino de claves: un nombre guardado no sobrevive a otro origen (revisión)', async () => {
    const vault = memoryVault();
    const { store, indexer } = await setup({ vault });
    await indexer.flush();
    indexer.dispose();
    expect(indexer.index.size).toBe(0);
    // Recarga: el servidor sirve el mismo nodo con el mismo enc_meta, pero colgado de un árbol
    // ajeno y con otra NK envuelta.
    store.put(50, 'Árbol de otro', null);
    store.foreign.add(uuid(50));
    store.foreign.add(uuid(3));
    const n = store.nodes.get(uuid(3))!;
    store.nodes.set(uuid(3), { ...n, parentId: uuid(50), wrappedKey: 'wk-atacante' });
    const again = new SearchIndexer(store, vault, { yieldFn: noYield, persistDelayMs: 0 });
    store.calls = [];
    again.start();
    await again.refresh();
    // Se vuelve a descifrar por el store (que lo rechaza) y no queda el nombre guardado.
    expect(store.calls.flat()).toContain(uuid(3));
    expect(again.index.has(uuid(3))).toBe(false);
    const r = await again.search('informe', { ...DEFAULT_FILTERS });
    expect(r.hits).toEqual([]);
  });

  it('confirm: lo que se muestra sale del store y corrige el índice', async () => {
    const { store, indexer } = await setup();
    // Índice envenenado a mano (como si viniera del disco con una huella válida).
    indexer.index.set(uuid(2), indexer.index.fingerprintOf(uuid(2))!, 'Secreto robado.mp3', 'file');
    const { hits } = await indexer.search('secreto', DEFAULT_FILTERS);
    expect(hits).toHaveLength(1);
    expect(await indexer.confirm(hits, 'secreto', DEFAULT_FILTERS)).toEqual([]);
    expect(indexer.index.name(uuid(2))).toBe('Canción.mp3');
    // Un nombre ilegible sale.
    const n = store.nodes.get(uuid(3))!;
    store.nodes.set(uuid(3), { ...n, encMeta: 'basura' });
    const all = await indexer.search('informe', DEFAULT_FILTERS);
    expect(await indexer.confirm(all.hits, 'informe', DEFAULT_FILTERS)).toEqual([]);
    expect(indexer.index.has(uuid(3))).toBe(false);
  });

  it('papelera: solo lo propio puesto en la papelera él mismo', async () => {
    const { store, indexer } = await setup();
    const folder = store.nodes.get(uuid(1))!;
    store.nodes.set(uuid(1), { ...folder, trashedAt: '2026-12-24T00:00:00Z' });
    store.emit();
    await indexer.refresh();
    const trash = { ...DEFAULT_FILTERS, location: 'trash' as const };
    // La carpeta sí; sus archivos (en la papelera por el ancestro) no.
    expect(await find(indexer, '', trash)).toEqual(['Documentos']);
    expect(await find(indexer, 'cancion')).toEqual([]);
  });
});
