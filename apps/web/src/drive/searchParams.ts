/**
 * Consulta y filtros de la página de resultados. Van en el **estado del historial**
 * (`history.state`, vía el `state` de React Router), no en la URL: ni en la query (las
 * navegaciones van primero a la red, sw-navigation.ts, y quedaría en los registros del servidor o
 * del proxy) ni en el fragmento (quedaría en el historial y en las sugerencias de la barra de
 * direcciones). El estado sobrevive a recargar y a atrás/adelante en la misma pestaña, y no se
 * envía nunca. La URL es siempre `/search`.
 */
import { FILE_KINDS } from './fileTypes';
import {
  DEFAULT_FILTERS,
  type KindFilter,
  type LocationFilter,
  type ModifiedFilter,
  type OwnerFilter,
  type SearchFilters,
} from './searchIndex';

export const KIND_OPTIONS: KindFilter[] = [...FILE_KINDS];
export const OWNER_OPTIONS: OwnerFilter[] = ['any', 'me', 'others'];
export const MODIFIED_OPTIONS: ModifiedFilter[] = ['any', 'today', '7d', '30d', 'year', 'custom'];
export const LOCATION_OPTIONS: LocationFilter[] = ['any', 'drive', 'shared', 'trash'];

const DAY = /^\d{4}-\d{2}-\d{2}$/;

function pick<T extends string>(value: string | null, options: readonly T[], fallback: T): T {
  return value !== null && (options as readonly string[]).includes(value) ? (value as T) : fallback;
}

export interface SearchState {
  q: string;
  filters: SearchFilters;
}

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null);

/** Lee y valida el estado del historial (`location.state`); sin estado, búsqueda vacía. */
export function parseSearchState(state: unknown): SearchState {
  const raw = (state as { search?: Record<string, unknown> } | null)?.search ?? {};
  const filters: SearchFilters = {
    kind: pick(str(raw.kind), ['any', ...KIND_OPTIONS], 'any'),
    owner: pick(str(raw.owner), OWNER_OPTIONS, 'any'),
    modified: pick(str(raw.modified), MODIFIED_OPTIONS, 'any'),
    location: pick(str(raw.location), LOCATION_OPTIONS, 'any'),
  };
  if (filters.modified === 'custom') {
    const after = str(raw.after);
    const before = str(raw.before);
    if (after && DAY.test(after)) filters.after = after;
    if (before && DAY.test(before)) filters.before = before;
  }
  return { q: (str(raw.q) ?? '').slice(0, 200), filters };
}

/** Destino y estado para `navigate()` hacia la página de resultados. */
export function searchTarget(
  q: string,
  filters: SearchFilters = DEFAULT_FILTERS,
): [string, { state: { search: Record<string, string> } }] {
  const search: Record<string, string> = {
    q: q.trim(),
    kind: filters.kind,
    owner: filters.owner,
    modified: filters.modified,
    location: filters.location,
  };
  if (filters.modified === 'custom') {
    if (filters.after) search.after = filters.after;
    if (filters.before) search.before = filters.before;
  }
  return ['/search', { state: { search } }];
}
