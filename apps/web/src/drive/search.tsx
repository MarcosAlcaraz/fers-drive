import { createContext, type ReactNode, useContext, useMemo, useState } from 'react';

/**
 * Texto del buscador de la barra superior, compartido con la página de resultados. Desde el
 * change 12 la búsqueda es global con el índice local (`SearchBox.tsx`, `indexer.ts`).
 */
interface SearchValue {
  query: string;
  setQuery: (q: string) => void;
}

const SearchCtx = createContext<SearchValue>({ query: '', setQuery: () => undefined });

export function SearchProvider({ children }: { children: ReactNode }) {
  const [query, setQuery] = useState('');
  const value = useMemo(() => ({ query, setQuery }), [query]);
  return <SearchCtx.Provider value={value}>{children}</SearchCtx.Provider>;
}

export const useSearch = () => useContext(SearchCtx);

export const SEARCH_INPUT_ID = 'fd-search';
