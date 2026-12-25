/**
 * Mantiene el índice de búsqueda al día con el árbol sincronizado (change 12). Cada vez que el
 * `DriveStore` sincroniza (`/api/sync` incremental y los árboles recibidos) compara la huella del
 * sobre del nombre de cada nodo con la del índice: solo descifra lo nuevo, renombrado o rotado, y
 * borra lo que ya no está (tombstones, revocaciones, purgas). El descifrado va por lotes en el
 * worker y cede el hilo entre lotes. El índice se guarda en IndexedDB cifrado con K_local (nunca
 * en claro) para no descifrar de nuevo 200k nombres en cada recarga.
 */
import type { SyncNode } from '@fers-drive/shared';
import type { LocalVault } from './localVault';
import {
  type NodeFacts,
  type SearchFilters,
  type SearchHit,
  SearchIndex,
  type SearchOptions,
  defaultYield,
  normalize,
  fingerprintSource,
  hashFingerprint,
  kindMatches,
  tokenize,
} from './searchIndex';

/** Lo que el indexador usa del `DriveStore` (interfaz estrecha para probarlo con dobles). */
export interface IndexerStore {
  readonly nodes: ReadonlyMap<string, SyncNode>;
  readonly rootId: string | null;
  subscribe(fn: () => void): () => void;
  isForeign(id: string): boolean;
  trashedSet(): Set<string>;
  peekMeta(id: string): { mime?: string } | null | undefined;
  decryptNames(ids: readonly string[]): Promise<Map<string, string | null>>;
  ancestry(id: string): { chain: SyncNode[]; cycle: boolean };
  /** Camino de claves del nombre de un nodo (ver `fingerprintSource`). */
  nameContext(id: string): string;
  /** Nombre ya descifrado por el store (con sus reglas), sin esperar. */
  peekName(id: string): string | null | undefined;
}

export interface IndexerOptions {
  batch?: number;
  persistDelayMs?: number;
  /** Tras cuánto se reintenta un nombre que no se pudo descifrar (con la misma huella). */
  retryFailedMs?: number;
  yieldFn?: () => Promise<void>;
  now?: () => number;
}

export interface IndexProgress {
  indexed: number;
  pending: number;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class SearchIndexer {
  readonly index = new SearchIndex();
  private readonly failed = new Map<string, { fp: string; at: number }>();
  /** Última huella calculada por nodo y el texto del que salió (para no recalcular el hash). */
  private readonly fps = new Map<string, { source: string; fp: string }>();
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;
  private running: Promise<void> | null = null;
  private again = false;
  private loaded: Promise<void> | null = null;
  private persistTimer: ReturnType<typeof setTimeout> | null = null;
  private generation = 0;
  private factsGeneration = -1;
  private trashed = new Set<string>();
  private pending = 0;
  private disposed = false;
  private readonly opts: Required<IndexerOptions>;

  constructor(
    private readonly store: IndexerStore,
    private readonly vault: LocalVault | null,
    opts: IndexerOptions = {},
  ) {
    this.opts = {
      batch: opts.batch ?? 500,
      persistDelayMs: opts.persistDelayMs ?? 5000,
      retryFailedMs: opts.retryFailedMs ?? 5 * 60_000,
      yieldFn: opts.yieldFn ?? defaultYield,
      now: opts.now ?? Date.now,
    };
  }

  /** Empieza a seguir el árbol. Si ya está sincronizado, indexa ya. */
  start(): void {
    if (this.unsubscribe) return;
    this.unsubscribe = this.store.subscribe(() => {
      this.generation++;
      void this.refresh();
    });
    void this.load();
    if (this.store.rootId !== null && this.store.nodes.size > 0) void this.refresh();
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  progress(): IndexProgress {
    return { indexed: this.index.size, pending: this.pending };
  }

  /** ¿Entra en la búsqueda? Ni la raíz propia ni archivos sin versión (subidas a medias). */
  private indexable(n: SyncNode): boolean {
    if (n.id === this.store.rootId) return false;
    return n.type === 'folder' || n.currentVersionId !== null;
  }

  /** Carga el índice guardado (una vez). Las huellas deciden después qué sigue valiendo. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const raw = (await this.vault?.load('search-index').catch(() => null)) as {
        v?: unknown;
        entries?: unknown;
      } | null;
      if (!raw || raw.v !== 1 || !Array.isArray(raw.entries)) return;
      const list = raw.entries as unknown[];
      for (let i = 0; i < list.length; i++) {
        // Con 200k entradas, el alta tarda ~0,4 s: por trozos, cediendo el hilo.
        if (i > 0 && i % 20_000 === 0) await this.opts.yieldFn();
        const e = list[i];
        if (!Array.isArray(e) || e.length !== 4) continue;
        const [id, fp, name, type] = e as unknown[];
        if (typeof id !== 'string' || !UUID.test(id)) continue;
        if (typeof fp !== 'string' || typeof name !== 'string') continue;
        if (type !== 'folder' && type !== 'file') continue;
        if (!this.index.has(id)) this.index.set(id, fp, name, type);
      }
      this.emit();
    })();
    return this.loaded;
  }

  /** Reconcilia con el árbol; si ya hay una pasada en curso, se repite al terminar. */
  refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        await this.load();
        do {
          this.again = false;
          await this.reconcile();
        } while (this.again && !this.disposed);
      } finally {
        this.running = null;
      }
    })();
    return this.running;
  }

  private async reconcile(): Promise<void> {
    const nodes = this.store.nodes;
    let changed = false;
    for (const id of [...this.index.allIds()]) {
      const n = nodes.get(id);
      if (!n || !this.indexable(n)) {
        this.index.delete(id);
        changed = true;
      }
    }
    for (const id of [...this.failed.keys()]) if (!nodes.has(id)) this.failed.delete(id);
    for (const id of [...this.fps.keys()]) if (!nodes.has(id)) this.fps.delete(id);
    const now = this.opts.now();
    // Huellas: el hash solo se recalcula si cambió el texto (sobre o camino de claves).
    const stale: { id: string; source: string }[] = [];
    for (const n of nodes.values()) {
      if (!this.indexable(n)) continue;
      const source = fingerprintSource(n, this.store.nameContext(n.id));
      if (this.fps.get(n.id)?.source !== source) stale.push({ id: n.id, source });
    }
    for (let i = 0; i < stale.length; i += 2000) {
      if (i > 0) await this.opts.yieldFn();
      const slice = stale.slice(i, i + 2000);
      const hashes = await Promise.all(slice.map((s) => hashFingerprint(s.source)));
      slice.forEach((s, k) => this.fps.set(s.id, { source: s.source, fp: hashes[k]! }));
    }
    const todo: { id: string; fp: string }[] = [];
    for (const n of nodes.values()) {
      if (!this.indexable(n)) continue;
      const fp = this.fps.get(n.id)?.fp;
      if (!fp || this.index.fingerprintOf(n.id) === fp) continue;
      const f = this.failed.get(n.id);
      if (f && f.fp === fp && now - f.at < this.opts.retryFailedMs) continue;
      todo.push({ id: n.id, fp });
    }
    this.pending = todo.length;
    if (changed || todo.length > 0) this.emit();
    for (let i = 0; i < todo.length && !this.disposed; i += this.opts.batch) {
      const slice = todo.slice(i, i + this.opts.batch);
      let names: Map<string, string | null>;
      try {
        names = await this.store.decryptNames(slice.map((t) => t.id));
      } catch {
        names = new Map();
      }
      for (const { id, fp } of slice) {
        const node = nodes.get(id);
        if (!node) continue;
        const name = names.get(id) ?? null;
        if (name === null) {
          // Ilegible (servidor malicioso, clave que ya no tengo): fuera del índice.
          this.index.delete(id);
          this.failed.set(id, { fp, at: now });
        } else {
          this.index.set(id, fp, name, node.type);
          this.failed.delete(id);
        }
      }
      this.pending = Math.max(0, todo.length - i - slice.length);
      changed = true;
      this.emit();
      if (this.pending > 0) await this.opts.yieldFn();
    }
    if (changed) this.schedulePersist();
  }

  /** Datos del árbol para los filtros (null si no está o no se busca). */
  facts = (id: string): NodeFacts | null => {
    const n = this.store.nodes.get(id);
    if (!n || !this.indexable(n)) return null;
    const mime = n.type === 'file' ? this.store.peekMeta(id)?.mime : undefined;
    return {
      foreign: this.store.isForeign(id),
      trashed: this.trashed.has(id),
      trashedSelf: Boolean(n.trashedAt),
      updatedAt: Date.parse(n.updatedAt) || 0,
      ...(mime ? { mime } : {}),
    };
  };

  async search(
    query: string,
    filters: SearchFilters,
    opts: SearchOptions = {},
  ): Promise<{ hits: SearchHit[]; total: number }> {
    if (this.factsGeneration !== this.generation || this.factsGeneration < 0) {
      this.trashed = this.store.trashedSet();
      this.factsGeneration = this.generation;
    }
    return this.index.search(query, filters, this.facts, opts);
  }

  /**
   * Comprueba los resultados que se van a mostrar con el `DriveStore`: descifra sus nombres (y los
   * de sus carpetas, para la ruta) por el camino normal de claves, corrige el índice si no coincide
   * y descarta lo que ya no encaja con la consulta o el tipo. El índice (incluido el guardado) solo
   * sirve para **encontrar** candidatos; lo que se ve sale siempre del store.
   */
  async confirm(hits: SearchHit[], query: string, filters: SearchFilters): Promise<SearchHit[]> {
    const ids = new Set<string>();
    for (const h of hits) {
      ids.add(h.id);
      for (const p of this.pathIds(h.id)) ids.add(p);
    }
    let names: Map<string, string | null>;
    try {
      names = await this.store.decryptNames([...ids]);
    } catch {
      return [];
    }
    const tokens = tokenize(query);
    const out: SearchHit[] = [];
    for (const h of hits) {
      const node = this.store.nodes.get(h.id);
      const name = names.get(h.id) ?? null;
      if (!node || name === null) {
        this.index.delete(h.id);
        continue;
      }
      const fp = this.index.fingerprintOf(h.id);
      if (this.index.name(h.id) !== name && fp !== undefined) {
        this.index.set(h.id, fp, name, node.type);
      }
      const norm = normalize(name);
      if (!tokens.every((t) => norm.includes(t))) continue;
      const mime = node.type === 'file' ? this.store.peekMeta(h.id)?.mime : undefined;
      if (!kindMatches(filters.kind, node.type, name, mime)) continue;
      out.push(h);
    }
    return out;
  }

  /** Carpetas que contienen `id`, de la más alta a la más cercana (para mostrar la ruta). */
  pathIds(id: string): string[] {
    const { chain } = this.store.ancestry(id);
    return chain
      .slice(1)
      .reverse()
      .map((n) => n.id);
  }

  private schedulePersist(): void {
    if (!this.vault || this.persistTimer || this.disposed) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = null;
      void this.flush();
    }, this.opts.persistDelayMs);
  }

  /** Guarda el índice (cifrado por el almacén local). */
  async flush(): Promise<void> {
    if (!this.vault) return;
    const entries = this.index
      .entries()
      .map(([id, fp, name]) => [id, fp, name, this.store.nodes.get(id)?.type ?? 'file']);
    await this.vault.save('search-index', { v: 1, entries }).catch(() => undefined);
  }

  dispose(): void {
    this.disposed = true;
    // Nombres en claro fuera de la memoria en cuanto termina la sesión.
    this.index.clear();
    this.fps.clear();
    this.failed.clear();
    this.unsubscribe?.();
    this.unsubscribe = null;
    if (this.persistTimer) clearTimeout(this.persistTimer);
    this.persistTimer = null;
    this.listeners.clear();
  }
}
