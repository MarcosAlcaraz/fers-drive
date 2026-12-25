/**
 * Índice de nombres para la búsqueda (change 12). Vive en el navegador: los nombres llegan ya
 * descifrados del `DriveStore` y nunca salen de aquí (en IndexedDB solo cifrados con K_local, ver
 * `indexer.ts`). Es una estructura pura y sin dependencias del DOM para poder probarla sola.
 *
 * Búsqueda: subcadenas normalizadas (sin mayúsculas ni acentos), todas las palabras de la consulta
 * deben aparecer. Con 200k nombres un recorrido lineal con `indexOf` cuesta decenas de ms, así que
 * `search()` recorre por trozos y cede el hilo entre ellos (no bloquea la interfaz) y acepta
 * `AbortSignal` para descartar una búsqueda al seguir escribiendo.
 */
import type { SyncNode } from '@fers-drive/shared';
import { type FileKind, kindOf } from './fileTypes';

/** Sin acentos ni mayúsculas (NFD sin marcas diacríticas, minúsculas). */
export function normalize(s: string): string {
  return s.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
}

/**
 * Normaliza y devuelve, para cada carácter del resultado, su posición en el original (para
 * resaltar en el nombre real lo que coincidió en el normalizado). `map[norm.length]` = longitud.
 */
export function normalizeWithMap(s: string): { norm: string; map: number[] } {
  let norm = '';
  const map: number[] = [];
  let i = 0;
  for (const ch of s) {
    const n = normalize(ch);
    for (let k = 0; k < n.length; k++) map.push(i);
    norm += n;
    i += ch.length;
  }
  map.push(s.length);
  return { norm, map };
}

/** Palabras normalizadas de la consulta, sin repetir. */
export function tokenize(query: string): string[] {
  const out: string[] = [];
  for (const t of normalize(query).split(/\s+/)) {
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/** Tramos `[inicio, fin)` del nombre original que coinciden con alguna palabra (fusionados). */
export function highlightRanges(name: string, tokens: string[]): [number, number][] {
  if (tokens.length === 0) return [];
  const { norm, map } = normalizeWithMap(name);
  const ranges: [number, number][] = [];
  for (const t of tokens) {
    let from = 0;
    for (;;) {
      const at = norm.indexOf(t, from);
      if (at < 0) break;
      ranges.push([map[at]!, map[at + t.length]!]);
      from = at + t.length;
    }
  }
  ranges.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const merged: [number, number][] = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

/**
 * Texto del que sale la huella de un nodo: el sobre del nombre y su **camino de claves** (sobre de
 * la NK, padre, forma de envolver, epoch, origen propio o grant y, en la raíz de un grant, el grant
 * entero). Si cualquiera cambia (renombrar, rotar, mover, otro grant…), el nombre se vuelve a
 * descifrar por el `DriveStore`, con sus reglas (M1, A2), y no se reutiliza el guardado.
 */
export function fingerprintSource(node: Pick<SyncNode, 'encMeta'>, keyPath: string): string {
  return `${node.encMeta}\n${keyPath}`;
}

/** Huella = SHA-256 (128 bits en base64url) del texto anterior: no se fabrica otra igual. */
export async function hashFingerprint(source: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', new TextEncoder().encode(source)),
  );
  let bin = '';
  for (let i = 0; i < 16; i++) bin += String.fromCharCode(digest[i]!);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export type KindFilter = FileKind | 'any';
export type OwnerFilter = 'any' | 'me' | 'others';
export type ModifiedFilter = 'any' | 'today' | '7d' | '30d' | 'year' | 'custom';
export type LocationFilter = 'any' | 'drive' | 'shared' | 'trash';

export interface SearchFilters {
  kind: KindFilter;
  owner: OwnerFilter;
  modified: ModifiedFilter;
  /** Rango personalizado (fechas locales `AAAA-MM-DD`, ambas incluidas). */
  after?: string;
  before?: string;
  location: LocationFilter;
}

export const DEFAULT_FILTERS: SearchFilters = {
  kind: 'any',
  owner: 'any',
  modified: 'any',
  location: 'any',
};

/** ¿El elemento es del tipo pedido? (extensión del nombre; mime si no hay extensión conocida). */
export function kindMatches(
  kind: KindFilter,
  type: 'folder' | 'file',
  name: string,
  mime?: string,
): boolean {
  if (kind === 'any') return true;
  let k = kindOf(type, name);
  if (k === 'generic' && mime) k = kindOf('file', null, mime);
  return k === kind;
}

export function hasFilters(f: SearchFilters): boolean {
  return f.kind !== 'any' || f.owner !== 'any' || f.modified !== 'any' || f.location !== 'any';
}

/** Lo que la búsqueda necesita saber de cada nodo (del árbol sincronizado, no del índice). */
export interface NodeFacts {
  foreign: boolean;
  /** En la papelera, él o un ancestro. */
  trashed: boolean;
  /**
   * Puesto en la papelera él mismo (no por un ancestro). Con la ubicación «Papelera» solo salen
   * estos, como en la vista Papelera: los únicos que se pueden restaurar o eliminar.
   */
  trashedSelf?: boolean;
  /** ms desde epoch. */
  updatedAt: number;
  /** Mime de `enc_vmeta` si ya se descifró (para el tipo de archivos sin extensión conocida). */
  mime?: string;
}

export interface SearchHit {
  id: string;
  score: number;
  updatedAt: number;
}

export interface SearchOptions {
  signal?: AbortSignal;
  /** Nombres por trozo antes de ceder el hilo. */
  chunk?: number;
  /** Máximo de resultados devueltos (`total` cuenta todos). */
  limit?: number;
  now?: Date;
  /** Cómo ceder el hilo (pruebas). */
  yieldFn?: () => Promise<void>;
}

const DAY = 86_400_000;

function localDay(s: string | undefined, endOfDay: boolean): number | null {
  if (!s || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const [y, m, d] = s.split('-').map(Number) as [number, number, number];
  const t = new Date(y, m - 1, d).getTime();
  if (Number.isNaN(t)) return null;
  return endOfDay ? t + DAY : t;
}

/** Intervalo `[desde, hasta)` en ms de un filtro de fecha. */
export function dateRange(f: SearchFilters, now: Date): [number, number] {
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  switch (f.modified) {
    case 'today':
      return [start, Infinity];
    case '7d':
      return [now.getTime() - 7 * DAY, Infinity];
    case '30d':
      return [now.getTime() - 30 * DAY, Infinity];
    case 'year':
      return [new Date(now.getFullYear(), 0, 1).getTime(), Infinity];
    case 'custom':
      return [localDay(f.after, false) ?? -Infinity, localDay(f.before, true) ?? Infinity];
    default:
      return [-Infinity, Infinity];
  }
}

export const defaultYield = (): Promise<void> => {
  const s = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (s?.yield) return s.yield();
  return new Promise((resolve) => setTimeout(resolve, 0));
};

export class SearchIndex {
  private ids: string[] = [];
  private names: string[] = [];
  private norms: string[] = [];
  private kinds: FileKind[] = [];
  private fps: string[] = [];
  private readonly slot = new Map<string, number>();

  get size(): number {
    return this.ids.length;
  }

  has(id: string): boolean {
    return this.slot.has(id);
  }

  name(id: string): string | undefined {
    const i = this.slot.get(id);
    return i === undefined ? undefined : this.names[i];
  }

  fingerprintOf(id: string): string | undefined {
    const i = this.slot.get(id);
    return i === undefined ? undefined : this.fps[i];
  }

  kindOf(id: string): FileKind | undefined {
    const i = this.slot.get(id);
    return i === undefined ? undefined : this.kinds[i];
  }

  /** Alta o actualización (renombrado, rotación: nueva huella). */
  set(id: string, fp: string, name: string, type: 'folder' | 'file'): void {
    const norm = normalize(name);
    const kind = kindOf(type, name);
    const i = this.slot.get(id);
    if (i === undefined) {
      this.slot.set(id, this.ids.length);
      this.ids.push(id);
      this.names.push(name);
      this.norms.push(norm);
      this.kinds.push(kind);
      this.fps.push(fp);
    } else {
      this.names[i] = name;
      this.norms[i] = norm;
      this.kinds[i] = kind;
      this.fps[i] = fp;
    }
  }

  /** Baja en O(1): el último ocupa el hueco. */
  delete(id: string): boolean {
    const i = this.slot.get(id);
    if (i === undefined) return false;
    const last = this.ids.length - 1;
    if (i !== last) {
      const moved = this.ids[last]!;
      this.ids[i] = moved;
      this.names[i] = this.names[last]!;
      this.norms[i] = this.norms[last]!;
      this.kinds[i] = this.kinds[last]!;
      this.fps[i] = this.fps[last]!;
      this.slot.set(moved, i);
    }
    this.ids.pop();
    this.names.pop();
    this.norms.pop();
    this.kinds.pop();
    this.fps.pop();
    this.slot.delete(id);
    return true;
  }

  clear(): void {
    this.ids = [];
    this.names = [];
    this.norms = [];
    this.kinds = [];
    this.fps = [];
    this.slot.clear();
  }

  allIds(): readonly string[] {
    return this.ids;
  }

  /** Para persistir (cifrado): `[id, huella, nombre]`. */
  entries(): [string, string, string][] {
    return this.ids.map((id, i) => [id, this.fps[i]!, this.names[i]!]);
  }

  /**
   * Busca por nombre con filtros. Sin palabras, solo con filtros, devuelve todo lo que los cumpla;
   * sin palabras ni filtros, nada. Lo que no esté en el árbol (`facts` null) no se devuelve. Orden:
   * relevancia (empieza por la palabra, empieza una palabra, contiene) y luego lo más reciente.
   */
  async search(
    query: string,
    filters: SearchFilters,
    facts: (id: string) => NodeFacts | null,
    opts: SearchOptions = {},
  ): Promise<{ hits: SearchHit[]; total: number }> {
    const tokens = tokenize(query);
    if (tokens.length === 0 && !hasFilters(filters)) return { hits: [], total: 0 };
    const now = opts.now ?? new Date();
    const [from, to] = dateRange(filters, now);
    const chunk = opts.chunk ?? 25_000;
    const yieldFn = opts.yieldFn ?? defaultYield;
    const hits: SearchHit[] = [];
    // Copia de las referencias: si el índice cambia mientras se cede el hilo, se busca en la foto.
    const ids = this.ids;
    const norms = this.norms;
    const kinds = this.kinds;
    const n = ids.length;
    for (let start = 0; start < n; start += chunk) {
      if (start > 0) {
        await yieldFn();
      }
      if (opts.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      const end = Math.min(n, start + chunk);
      for (let i = start; i < end; i++) {
        const norm = norms[i]!;
        let score = 0;
        let ok = true;
        for (const t of tokens) {
          const at = norm.indexOf(t);
          if (at < 0) {
            ok = false;
            break;
          }
          score += at === 0 ? 3 : /[\p{L}\p{N}]/u.test(norm[at - 1]!) ? 1 : 2;
        }
        if (!ok) continue;
        const id = ids[i]!;
        const f = facts(id);
        if (!f) continue;
        if (filters.location === 'trash') {
          if (!f.trashedSelf || f.foreign) continue;
        } else if (f.trashed) continue;
        if (filters.location === 'drive' && f.foreign) continue;
        if (filters.location === 'shared' && !f.foreign) continue;
        if (filters.owner === 'me' && f.foreign) continue;
        if (filters.owner === 'others' && !f.foreign) continue;
        if (f.updatedAt < from || f.updatedAt >= to) continue;
        if (filters.kind !== 'any') {
          let kind = kinds[i]!;
          if (kind === 'generic' && f.mime) kind = kindOf('file', null, f.mime);
          if (kind !== filters.kind) continue;
        }
        hits.push({ id, score, updatedAt: f.updatedAt });
      }
    }
    hits.sort((a, b) => b.score - a.score || b.updatedAt - a.updatedAt);
    const total = hits.length;
    return { hits: opts.limit !== undefined ? hits.slice(0, opts.limit) : hits, total };
  }
}
