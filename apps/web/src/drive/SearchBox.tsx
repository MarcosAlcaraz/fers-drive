/**
 * Buscador de la barra superior (change 12): busca por nombre en todo Mi unidad y Compartido
 * conmigo con el índice descifrado en el navegador y sugiere mientras se escribe. Patrón
 * «combobox» con lista de sugerencias (ARIA 1.2): el foco se queda en el campo y la opción activa
 * se anuncia con `aria-activedescendant`. Intro abre la sugerencia activa o la página de
 * resultados; Esc cierra las sugerencias y, si no hay, vacía el campo.
 */
import { Search, X } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router';
import { FileIcon } from './icons';
import { kindOf } from './fileTypes';
import { SEARCH_INPUT_ID, useSearch } from './search';
import { parseSearchState, searchTarget } from './searchParams';
import { DEFAULT_FILTERS, highlightRanges, tokenize } from './searchIndex';
import { Highlighted, locationText, useIndexTick } from './searchUi';
import { driveSession } from './session';

const MAX_SUGGESTIONS = 8;

interface Suggestion {
  id: string;
  name: string;
  type: 'folder' | 'file';
  path: string;
}

export function SearchBox({ userId }: { userId: string }) {
  const { t } = useTranslation();
  const { query, setQuery } = useSearch();
  const navigate = useNavigate();
  const location = useLocation();
  const { store, indexer } = useMemo(() => driveSession(userId), [userId]);
  const tick = useIndexTick(indexer);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const [items, setItems] = useState<Suggestion[]>([]);
  const listId = useId();
  const wrap = useRef<HTMLDivElement>(null);
  const tokens = useMemo(() => tokenize(query), [query]);

  useEffect(() => {
    if (!open || tokens.length === 0) return;
    const ctrl = new AbortController();
    const timer = setTimeout(() => {
      void indexer
        .search(query, DEFAULT_FILTERS, { limit: MAX_SUGGESTIONS * 2, signal: ctrl.signal })
        // Lo que se muestra se comprueba (y se descifra) con el store: el índice solo encuentra.
        .then(({ hits }) => indexer.confirm(hits, query, DEFAULT_FILTERS))
        .then((hits) => {
          if (ctrl.signal.aborted) return;
          const labels = {
            home: t('nav.home'),
            shared: t('explorer.viewNames.shared'),
            unknown: '…',
          };
          setItems(
            hits.slice(0, MAX_SUGGESTIONS).flatMap((h) => {
              const node = store.nodes.get(h.id);
              const name = store.peekName(h.id);
              if (!node || typeof name !== 'string') return [];
              return [
                {
                  id: h.id,
                  name,
                  type: node.type,
                  path: locationText(indexer, store, h.id, labels),
                },
              ];
            }),
          );
        })
        .catch(() => undefined);
    }, 80);
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, query, tokens.length, indexer, store, t, tick]);

  // Opciones: sugerencias y, al final, «Ver todos los resultados».
  const count = items.length + (tokens.length > 0 ? 1 : 0);
  const showList = open && tokens.length > 0;
  const optionId = (i: number) => `${listId}-o${i}`;
  const pending = indexer.progress().pending;

  const goToResults = () => {
    const filters =
      location.pathname === '/search' ? parseSearchState(location.state).filters : DEFAULT_FILTERS;
    setOpen(false);
    const [to, opts] = searchTarget(query, filters);
    navigate(to, opts);
  };

  const choose = (s: Suggestion) => {
    setOpen(false);
    const node = store.nodes.get(s.id);
    if (!node) return;
    if (node.type === 'folder') {
      navigate(`/folders/${s.id}`);
      return;
    }
    // Archivo: a su carpeta, seleccionado y en vista previa.
    const parent = node.parentId;
    const target =
      parent === null ? '/shared' : parent === store.rootId ? '/' : `/folders/${parent}`;
    navigate(target, { state: { reveal: s.id } });
  };

  return (
    <div
      className="fd-search"
      role="search"
      ref={wrap}
      onBlur={(e) => {
        if (!wrap.current?.contains(e.relatedTarget as Node | null)) setOpen(false);
      }}
    >
      <Search size={20} aria-hidden="true" className="fd-search__icon" />
      <input
        id={SEARCH_INPUT_ID}
        type="search"
        role="combobox"
        className="fd-search__input"
        placeholder={t('search.placeholder')}
        aria-label={t('explorer.search.label')}
        aria-keyshortcuts="/"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList && active >= 0 ? optionId(active) : undefined}
        autoComplete="off"
        spellCheck={false}
        value={query}
        onChange={(e) => {
          setQuery(e.target.value);
          setOpen(true);
          setActive(-1);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown' && count > 0) {
            e.preventDefault();
            setOpen(true);
            setActive((a) => (a + 1) % count);
          } else if (e.key === 'ArrowUp' && count > 0) {
            e.preventDefault();
            setOpen(true);
            setActive((a) => (a <= 0 ? count - 1 : a - 1));
          } else if (e.key === 'Enter') {
            e.preventDefault();
            if (showList && active >= 0 && active < items.length) choose(items[active]!);
            else if (tokens.length > 0) goToResults();
            e.currentTarget.blur();
          } else if (e.key === 'Escape') {
            if (showList) {
              setOpen(false);
              setActive(-1);
            } else {
              setQuery('');
              e.currentTarget.blur();
            }
          }
        }}
      />
      {query && (
        <button
          type="button"
          className="fd-icon-button"
          aria-label={t('explorer.search.clear')}
          onClick={() => {
            setQuery('');
            setItems([]);
            document.getElementById(SEARCH_INPUT_ID)?.focus();
          }}
        >
          <X size={18} aria-hidden="true" />
        </button>
      )}
      <div className="fd-suggest" hidden={!showList} data-testid="search-suggestions">
        <ul id={listId} role="listbox" aria-label={t('search.suggestions')}>
          {items.map((s, i) => (
            <li
              key={s.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              className="fd-suggest__item"
              data-testid="search-suggestion"
              data-name={s.name}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(i)}
              onClick={() => choose(s)}
            >
              <FileIcon kind={kindOf(s.type, s.name)} size={20} />
              <span className="fd-suggest__text">
                <span className="fd-suggest__name">
                  <Highlighted text={s.name} ranges={highlightRanges(s.name, tokens)} />
                </span>
                <span className="fd-suggest__path">{s.path}</span>
              </span>
            </li>
          ))}
          {tokens.length > 0 && (
            <li
              id={optionId(items.length)}
              role="option"
              aria-selected={active === items.length}
              className="fd-suggest__item fd-suggest__all"
              data-testid="search-all"
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setActive(items.length)}
              onClick={goToResults}
            >
              <Search size={20} aria-hidden="true" />
              <span>{t('search.allResults', { query: query.trim() })}</span>
            </li>
          )}
        </ul>
        {pending > 0 && (
          <p className="fd-suggest__hint">{t('search.indexing', { count: pending })}</p>
        )}
      </div>
      <p className="fd-visually-hidden" role="status" aria-live="polite">
        {showList ? t('search.suggestionCount', { count: items.length }) : ''}
      </p>
    </div>
  );
}
