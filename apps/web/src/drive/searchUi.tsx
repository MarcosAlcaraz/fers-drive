/**
 * Piezas de interfaz de la búsqueda (change 12): resaltado, ruta de un resultado, contador del
 * índice y chips de filtro de la página de resultados.
 */
import { Check, ChevronDown, X } from 'lucide-react';
import { type ReactNode, useEffect, useId, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { SearchIndexer } from './indexer';
import { KIND_OPTIONS, LOCATION_OPTIONS, MODIFIED_OPTIONS, OWNER_OPTIONS } from './searchParams';
import { DEFAULT_FILTERS, type SearchFilters } from './searchIndex';
import type { DriveStore } from './store';

/** Texto con los tramos coincidentes en `<mark>` (nunca HTML: solo nodos de texto). */
export function Highlighted({ text, ranges }: { text: string; ranges?: [number, number][] }) {
  if (!ranges || ranges.length === 0) return <>{text}</>;
  const out: ReactNode[] = [];
  let at = 0;
  ranges.forEach(([a, b], i) => {
    if (a > at) out.push(text.slice(at, a));
    out.push(
      <mark key={i} className="fd-mark">
        {text.slice(a, b)}
      </mark>,
    );
    at = b;
  });
  if (at < text.length) out.push(text.slice(at));
  return <>{out}</>;
}

/**
 * Ruta legible de un resultado: «Mi unidad › Documentos» o «Compartido conmigo › Proyecto». Los
 * nombres salen del `DriveStore` (descifrados por su camino de claves), nunca del índice.
 */
export function locationText(
  indexer: SearchIndexer,
  store: DriveStore,
  id: string,
  labels: { home: string; shared: string; unknown: string },
): string {
  const ids = indexer.pathIds(id);
  const parts = ids.map((p) => {
    if (p === store.rootId) return labels.home;
    const name = store.peekName(p);
    return name === undefined || name === null ? labels.unknown : name;
  });
  if (store.isForeign(id)) parts.unshift(labels.shared);
  return parts.join(' › ');
}

/** Contador que sube cuando cambia el índice, como mucho cada `ms` (el primer cambio, ya). */
export function useIndexTick(indexer: SearchIndexer, ms = 400): number {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let last = 0;
    const off = indexer.subscribe(() => {
      if (timer) return;
      const wait = Math.max(0, last + ms - Date.now());
      timer = setTimeout(() => {
        timer = null;
        last = Date.now();
        setTick((x) => x + 1);
      }, wait);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [indexer, ms]);
  return tick;
}

type ChipKey = 'kind' | 'owner' | 'modified' | 'location';

/** Chip con un menú de opciones (botón + lista de botones con `aria-pressed`). */
function Chip({
  label,
  active,
  options,
  value,
  onPick,
  testId,
  children,
}: {
  label: string;
  active: boolean;
  options: { value: string; label: string }[];
  value: string;
  onPick: (v: string) => void;
  testId: string;
  children?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const ref = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    ref.current?.querySelector<HTMLElement>('[aria-pressed="true"], .fd-chip__option')?.focus();
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [open]);
  return (
    <div
      className="fd-chip-wrap"
      ref={ref}
      onKeyDown={(e) => {
        if (e.key === 'Escape' && open) {
          e.stopPropagation();
          setOpen(false);
          button.current?.focus();
        }
      }}
    >
      <button
        ref={button}
        type="button"
        className={`fd-chip${active ? ' fd-chip--active' : ''}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={id}
        data-testid={testId}
        onClick={() => setOpen((v) => !v)}
      >
        {active && <Check size={16} aria-hidden="true" />}
        {label}
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      <div id={id} className="fd-chip__menu" hidden={!open} role="group" aria-label={label}>
        {options.map((o) => (
          <button
            key={o.value}
            type="button"
            className="fd-chip__option"
            aria-pressed={o.value === value}
            onClick={() => {
              onPick(o.value);
              if (!(o.value === 'custom')) {
                setOpen(false);
                button.current?.focus();
              }
            }}
          >
            {o.label}
          </button>
        ))}
        {children}
      </div>
    </div>
  );
}

/** Chips de filtro estilo Drive: tipo, propietario, modificado y ubicación. */
export function SearchChips({
  filters,
  onChange,
}: {
  filters: SearchFilters;
  onChange: (f: SearchFilters) => void;
}) {
  const { t } = useTranslation();
  const set = (key: ChipKey, value: string) =>
    onChange({ ...filters, [key]: value } as SearchFilters);
  const any = t('search.any');
  const kindLabel =
    filters.kind === 'any' ? t('search.filters.type') : t(`explorer.kinds.${filters.kind}`);
  const ownerLabel =
    filters.owner === 'any' ? t('search.filters.owner') : t(`search.owner.${filters.owner}`);
  const modifiedLabel =
    filters.modified === 'any'
      ? t('search.filters.modified')
      : filters.modified === 'custom'
        ? [filters.after, filters.before].some(Boolean)
          ? `${filters.after ?? '…'} – ${filters.before ?? '…'}`
          : t('search.modified.custom')
        : t(`search.modified.${filters.modified}`);
  const locationLabel =
    filters.location === 'any'
      ? t('search.filters.location')
      : t(`search.location.${filters.location}`);
  return (
    <div className="fd-chips" role="group" aria-label={t('search.filters.label')}>
      <Chip
        label={kindLabel}
        active={filters.kind !== 'any'}
        value={filters.kind}
        testId="chip-type"
        options={[
          { value: 'any', label: any },
          ...KIND_OPTIONS.map((k) => ({
            value: k,
            label: k === 'generic' ? t('search.otherKind') : t(`explorer.kinds.${k}`),
          })),
        ]}
        onPick={(v) => set('kind', v)}
      />
      <Chip
        label={ownerLabel}
        active={filters.owner !== 'any'}
        value={filters.owner}
        testId="chip-owner"
        options={OWNER_OPTIONS.map((o) => ({
          value: o,
          label: o === 'any' ? any : t(`search.owner.${o}`),
        }))}
        onPick={(v) => set('owner', v)}
      />
      <Chip
        label={modifiedLabel}
        active={filters.modified !== 'any'}
        value={filters.modified}
        testId="chip-modified"
        options={MODIFIED_OPTIONS.map((o) => ({
          value: o,
          label: o === 'any' ? any : t(`search.modified.${o}`),
        }))}
        onPick={(v) => set('modified', v)}
      >
        {filters.modified === 'custom' && (
          <div className="fd-chip__range">
            <label>
              <span>{t('search.after')}</span>
              <input
                type="date"
                className="fd-input"
                value={filters.after ?? ''}
                max={filters.before}
                onChange={(e) => {
                  const next = { ...filters };
                  if (e.target.value) next.after = e.target.value;
                  else delete next.after;
                  onChange(next);
                }}
              />
            </label>
            <label>
              <span>{t('search.before')}</span>
              <input
                type="date"
                className="fd-input"
                value={filters.before ?? ''}
                min={filters.after}
                onChange={(e) => {
                  const next = { ...filters };
                  if (e.target.value) next.before = e.target.value;
                  else delete next.before;
                  onChange(next);
                }}
              />
            </label>
          </div>
        )}
      </Chip>
      <Chip
        label={locationLabel}
        active={filters.location !== 'any'}
        value={filters.location}
        testId="chip-location"
        options={LOCATION_OPTIONS.map((o) => ({
          value: o,
          label: o === 'any' ? t('search.location.anyNoTrash') : t(`search.location.${o}`),
        }))}
        onPick={(v) => set('location', v)}
      />
      {(filters.kind !== 'any' ||
        filters.owner !== 'any' ||
        filters.modified !== 'any' ||
        filters.location !== 'any') && (
        <button
          type="button"
          className="fd-button fd-button--text"
          onClick={() => onChange(DEFAULT_FILTERS)}
          data-testid="chip-clear"
        >
          <X size={16} aria-hidden="true" />
          {t('search.clearFilters')}
        </button>
      )}
    </div>
  );
}
