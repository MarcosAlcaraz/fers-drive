/** Ordenación del explorador: carpetas siempre antes; nombre, modificado o tamaño, asc/desc. */
export type SortKey = 'name' | 'modified' | 'size';
export type SortDir = 'asc' | 'desc';
export interface SortSpec {
  key: SortKey;
  dir: SortDir;
}

export const DEFAULT_SORT: SortSpec = { key: 'name', dir: 'asc' };

export interface Sortable {
  id: string;
  type: 'folder' | 'file';
  name: string | null;
  modified: string;
  size: number;
}

export function makeComparator(spec: SortSpec, locale: string) {
  const collator = new Intl.Collator(locale, { numeric: true, sensitivity: 'base' });
  const byName = (a: Sortable, b: Sortable) =>
    collator.compare(a.name ?? '', b.name ?? '') || a.id.localeCompare(b.id);
  const sign = spec.dir === 'asc' ? 1 : -1;
  return (a: Sortable, b: Sortable): number => {
    if (a.type !== b.type) return a.type === 'folder' ? -1 : 1;
    let r = 0;
    if (spec.key === 'modified') r = Date.parse(a.modified) - Date.parse(b.modified);
    // Las carpetas no tienen tamaño: entre ellas, por nombre.
    else if (spec.key === 'size' && a.type === 'file') r = a.size - b.size;
    if (r === 0) r = byName(a, b);
    return r * sign;
  };
}

export function sortItems<T extends Sortable>(
  items: readonly T[],
  spec: SortSpec,
  locale: string,
): T[] {
  return [...items].sort(makeComparator(spec, locale));
}

/** Clic en una columna: la misma invierte el sentido; otra empieza en su sentido natural. */
export function nextSort(current: SortSpec, key: SortKey): SortSpec {
  if (current.key === key) return { key, dir: current.dir === 'asc' ? 'desc' : 'asc' };
  return { key, dir: key === 'name' ? 'asc' : 'desc' };
}
