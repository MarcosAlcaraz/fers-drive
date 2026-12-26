/**
 * Lista y cuadrícula del explorador, virtualizadas (@tanstack/react-virtual) para carpetas con
 * miles de elementos. Un único `listbox` multiselección con `aria-activedescendant`: el foco DOM
 * se queda en el contenedor y el elemento activo puede desmontarse al hacer scroll sin perderse.
 */
import { useVirtualizer } from '@tanstack/react-virtual';
import { ArrowDown, ArrowUp, EllipsisVertical, Inbox, Star, Users } from 'lucide-react';
import {
  type DragEvent,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';
import { FileIcon } from './icons';
import { Highlighted } from './searchUi';
import type { FileKind } from './fileTypes';
import { type Selection, clickSelect, contextSelect, rectSelect } from './selection';
import { ignoreReleaseClick } from './releaseClick';
import type { SortKey, SortSpec } from './sort';
import type { MenuAnchor } from './ui';

export const NODE_DRAG_TYPE = 'application/x-fers-drive-nodes';

export interface Row {
  id: string;
  type: 'folder' | 'file';
  label: string;
  kind: FileKind;
  starred: boolean;
  /** Propietario: el elemento tiene grants directos (icono de compartido). */
  shared?: boolean;
  /** Recibido por una solicitud y aún sin aceptar (no admite cambios hasta aceptarlo). */
  pending?: boolean;
  /** Propietario si no es uno mismo (compartido conmigo). */
  owner?: string;
  /** Fecha formateada de la columna «Modificado» (o «Eliminado» en la papelera). */
  dateText: string;
  /** Línea secundaria bajo la fecha (p. ej. días restantes en la papelera). */
  noteText?: string;
  sizeText: string;
  description: string;
  /** Resultados de búsqueda (change 12): ruta de la carpeta y tramos del nombre a resaltar. */
  location?: string;
  highlight?: [number, number][];
}

export interface Section {
  key: string;
  title: string | null;
  rows: Row[];
}

export type Layout = 'list' | 'grid';

export interface ItemsViewHandle {
  focus(): void;
  /** Ids por fila visual (para las flechas). */
  rows(): string[][];
}

interface Props {
  layout: Layout;
  sections: Section[];
  selection: Selection;
  /** Acepta un valor o una función (como `setState`), para no pisar cambios del mismo evento. */
  onSelection: (sel: Selection | ((prev: Selection) => Selection)) => void;
  onOpen: (id: string) => void;
  onContextMenu: (id: string | null, anchor: MenuAnchor) => void;
  sort: SortSpec;
  onSort: (key: SortKey) => void;
  dateLabel: string;
  label: string;
  /** Se pueden arrastrar elementos (no en la papelera). */
  draggable: boolean;
  canDropOn: (id: string) => boolean;
  onDropNodes: (targetId: string, ids: string[]) => void;
  /** Miniatura de un archivo en la cuadrícula (change 13); sin ella, el icono del tipo. */
  renderThumb?: (row: Row) => ReactNode;
  onDropFiles: (targetId: string, dt: DataTransfer) => void;
  onVisible?: (ids: string[]) => void;
  empty: ReactNode;
  touchSelecting: boolean;
}

const LIST_ROW = 48;
const GRID_HEADER = 44;
const FOLDER_CARD = 56;
const FILE_CARD = 196;
const GAP = 12;
const MIN_CARD = 200;

type VRow =
  | { kind: 'header'; key: string; title: string }
  | { kind: 'items'; key: string; rows: Row[]; folder: boolean };

function useWidth(ref: React.RefObject<HTMLElement | null>): number {
  const [width, setWidth] = useState(0);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    setWidth(el.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  }, [ref]);
  return width;
}

function hasNodes(dt: DataTransfer): boolean {
  return [...dt.types].includes(NODE_DRAG_TYPE);
}

function hasFiles(dt: DataTransfer): boolean {
  return [...dt.types].includes('Files') && !hasNodes(dt);
}

export const ItemsView = forwardRef<ItemsViewHandle, Props>(function ItemsView(props, ref) {
  const { t } = useTranslation();
  const {
    layout,
    sections,
    selection,
    onSelection,
    sort,
    onSort,
    draggable,
    canDropOn,
    onDropNodes,
    onDropFiles,
    onVisible,
  } = props;
  const scroller = useRef<HTMLDivElement>(null);
  const listbox = useRef<HTMLDivElement>(null);
  const width = useWidth(scroller);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [rect, setRect] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const longPress = useRef<{
    timer: ReturnType<typeof setTimeout>;
    fired: boolean;
    x: number;
    y: number;
  } | null>(null);
  /** Tipo del último puntero sobre un elemento (para no duplicar el menú en táctil). */
  const lastPointer = useRef<string>('mouse');

  const cols =
    layout === 'grid'
      ? Math.min(10, Math.max(1, Math.floor((width - 16 + GAP) / (MIN_CARD + GAP))))
      : 1;

  const vrows = useMemo<VRow[]>(() => {
    const out: VRow[] = [];
    for (const section of sections) {
      if (section.rows.length === 0) continue;
      if (section.title)
        out.push({ kind: 'header', key: `h:${section.key}`, title: section.title });
      if (layout === 'list') {
        for (const row of section.rows)
          out.push({ kind: 'items', key: row.id, rows: [row], folder: false });
      } else {
        // En la cuadrícula carpetas y archivos van en filas distintas (tarjetas de alto distinto).
        const folders = section.rows.filter((r) => r.type === 'folder');
        const files = section.rows.filter((r) => r.type === 'file');
        for (const [group, folder] of [
          [folders, true],
          [files, false],
        ] as const) {
          for (let i = 0; i < group.length; i += cols) {
            const chunk = group.slice(i, i + cols);
            out.push({ kind: 'items', key: `${section.key}:${chunk[0]!.id}`, rows: chunk, folder });
          }
        }
      }
    }
    return out;
  }, [sections, layout, cols]);

  const order = useMemo(
    () => vrows.flatMap((r) => (r.kind === 'items' ? r.rows.map((x) => x.id) : [])),
    [vrows],
  );
  const rowOf = useMemo(() => {
    const m = new Map<string, number>();
    vrows.forEach((r, i) => {
      if (r.kind === 'items') for (const x of r.rows) m.set(x.id, i);
    });
    return m;
  }, [vrows]);

  // El virtualizador devuelve funciones no memoizables: este componente no usa React Compiler.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: vrows.length,
    getScrollElement: () => scroller.current,
    estimateSize: (i) => {
      const r = vrows[i]!;
      if (r.kind === 'header') return GRID_HEADER;
      if (layout === 'list') return LIST_ROW;
      return (r.folder ? FOLDER_CARD : FILE_CARD) + GAP;
    },
    getItemKey: (i) => vrows[i]!.key,
    overscan: 6,
    initialRect: { width: 1024, height: 768 },
  });

  useEffect(() => {
    virtualizer.measure();
  }, [layout, cols, virtualizer]);

  useImperativeHandle(
    ref,
    () => ({
      focus: () => listbox.current?.focus({ preventScroll: true }),
      rows: () => vrows.flatMap((r) => (r.kind === 'items' ? [r.rows.map((x) => x.id)] : [])),
    }),
    [vrows],
  );

  // El elemento activo siempre a la vista (teclado).
  useEffect(() => {
    if (!selection.focus) return;
    const index = rowOf.get(selection.focus);
    if (index !== undefined) virtualizer.scrollToIndex(index, { align: 'auto' });
  }, [selection.focus, rowOf, virtualizer]);

  const items = virtualizer.getVirtualItems();
  const visibleKey = items.map((i) => i.key).join('|');
  useEffect(() => {
    if (!onVisible) return;
    const ids: string[] = [];
    for (const it of virtualizer.getVirtualItems()) {
      const r = vrows[it.index];
      if (r?.kind === 'items') for (const x of r.rows) ids.push(x.id);
    }
    onVisible(ids);
    // Solo cuando cambia lo que se ve.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visibleKey, onVisible]);

  const total = virtualizer.getTotalSize();
  const inner = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (inner.current) inner.current.style.height = `${total}px`;
  }, [total]);

  const optionId = (id: string) => `fd-item-${id}`;

  const onItemClick = (e: MouseEvent, row: Row) => {
    if (longPress.current?.fired) {
      longPress.current = null;
      return;
    }
    const touch = (e.nativeEvent as globalThis.PointerEvent).pointerType === 'touch';
    if (touch && !props.touchSelecting) {
      props.onOpen(row.id);
      return;
    }
    // Primero el foco (su onFocus podría fijar un elemento activo) y luego la selección.
    listbox.current?.focus({ preventScroll: true });
    onSelection(
      clickSelect(selection, order, row.id, {
        toggle: e.ctrlKey || e.metaKey || (touch && props.touchSelecting),
        range: e.shiftKey,
      }),
    );
  };

  const onItemContext = (e: MouseEvent, row: Row) => {
    e.preventDefault();
    e.stopPropagation();
    // En táctil, el navegador lanza `contextmenu` con la pulsación larga: es la misma acción (sin
    // duplicarla si el temporizador ya la hizo).
    if (lastPointer.current === 'touch') {
      fireLongPress(row, e.currentTarget as HTMLElement);
      return;
    }
    onSelection(contextSelect(selection, row.id));
    props.onContextMenu(row.id, { x: e.clientX, y: e.clientY });
  };

  const onDragStart = (e: DragEvent, row: Row) => {
    if (!draggable) {
      e.preventDefault();
      return;
    }
    let ids = [...selection.selected];
    if (!selection.selected.has(row.id)) {
      ids = [row.id];
      onSelection(clickSelect(selection, order, row.id));
    }
    e.dataTransfer.setData(NODE_DRAG_TYPE, JSON.stringify(ids));
    e.dataTransfer.effectAllowed = 'move';
    const ghost = document.createElement('div');
    ghost.className = 'fd-drag-ghost';
    ghost.textContent = ids.length === 1 ? row.label : t('explorer.items', { count: ids.length });
    document.body.append(ghost);
    e.dataTransfer.setDragImage(ghost, 12, 12);
    setTimeout(() => ghost.remove(), 0);
  };

  const dropProps = (row: Row) =>
    row.type === 'folder'
      ? {
          onDragOver: (e: DragEvent) => {
            const nodes = hasNodes(e.dataTransfer);
            if (!nodes && !hasFiles(e.dataTransfer)) return;
            if (nodes && !canDropOn(row.id)) return;
            e.preventDefault();
            e.stopPropagation();
            e.dataTransfer.dropEffect = nodes ? 'move' : 'copy';
            setDropTarget(row.id);
          },
          onDragLeave: () => setDropTarget((cur) => (cur === row.id ? null : cur)),
          onDrop: (e: DragEvent) => {
            e.preventDefault();
            e.stopPropagation();
            setDropTarget(null);
            const raw = e.dataTransfer.getData(NODE_DRAG_TYPE);
            if (raw) {
              const ids = (JSON.parse(raw) as unknown[]).filter(
                (x): x is string => typeof x === 'string',
              );
              if (canDropOn(row.id)) onDropNodes(row.id, ids);
            } else if (e.dataTransfer.files.length > 0 || e.dataTransfer.items.length > 0) {
              onDropFiles(row.id, e.dataTransfer);
            }
          },
        }
      : {};

  /**
   * Pulsación larga (táctil): sin selección, selecciona el elemento y abre su menú contextual
   * (como el clic derecho); con selección, lo añade o lo quita (selección múltiple). Moverse más de
   * 10 px (desplazar la lista) la cancela. La lanza el temporizador o el `contextmenu` del navegador,
   * lo que llegue antes.
   */
  const fireLongPress = (row: Row, el: HTMLElement) => {
    const lp = longPress.current;
    if (!lp || lp.fired) return;
    clearTimeout(lp.timer);
    lp.fired = true;
    ignoreReleaseClick(() => {
      if (longPress.current === lp) longPress.current = null;
    });
    onSelection(clickSelect(selection, order, row.id, { toggle: true }));
    navigator.vibrate?.(20);
    // Anclado al elemento (debajo o encima). En pantallas bajas puede no caber y quedar bajo el
    // dedo: `ignoreReleaseClick` evita que soltar elija una opción.
    if (!props.touchSelecting && el.isConnected) {
      props.onContextMenu(row.id, { rect: el.getBoundingClientRect(), align: 'end' });
    }
  };

  const touchProps = (row: Row) => ({
    onPointerDown: (e: PointerEvent) => {
      lastPointer.current = e.pointerType;
      if (e.pointerType !== 'touch') return;
      const el = e.currentTarget as HTMLElement;
      const timer = setTimeout(() => fireLongPress(row, el), 450);
      longPress.current = { timer, fired: false, x: e.clientX, y: e.clientY };
    },
    onPointerMove: (e: PointerEvent) => {
      const lp = longPress.current;
      if (!lp || lp.fired || e.pointerType !== 'touch') return;
      if (Math.hypot(e.clientX - lp.x, e.clientY - lp.y) > 10) {
        clearTimeout(lp.timer);
        longPress.current = null;
      }
    },
    onPointerUp: () => {
      if (longPress.current && !longPress.current.fired) {
        clearTimeout(longPress.current.timer);
        longPress.current = null;
      }
    },
    onPointerCancel: () => {
      // El navegador cancela el puntero al empezar a desplazar o tras su propia pulsación larga.
      const lp = longPress.current;
      if (lp && !lp.fired) {
        clearTimeout(lp.timer);
        longPress.current = null;
      }
    },
  });

  // --- Rectángulo de selección (ratón sobre el fondo) ---------------------------------------
  const drag = useRef<{
    x: number;
    y: number;
    base: Selection;
    moved: boolean;
    additive: boolean;
  } | null>(null);
  const onBgPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || e.pointerType !== 'mouse') return;
    if ((e.target as HTMLElement).closest('[data-item-id], button, a, input')) return;
    const box = scroller.current!.getBoundingClientRect();
    drag.current = {
      x: e.clientX - box.left,
      y: e.clientY - box.top + scroller.current!.scrollTop,
      base: selection,
      moved: false,
      additive: e.ctrlKey || e.metaKey || e.shiftKey,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
    listbox.current?.focus({ preventScroll: true });
  };
  const onBgPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d) return;
    const el = scroller.current!;
    const box = el.getBoundingClientRect();
    const x = e.clientX - box.left;
    const y = e.clientY - box.top + el.scrollTop;
    if (!d.moved && Math.abs(x - d.x) + Math.abs(y - d.y) < 6) return;
    d.moved = true;
    const r = {
      x: Math.min(x, d.x),
      y: Math.min(y, d.y),
      w: Math.abs(x - d.x),
      h: Math.abs(y - d.y),
    };
    setRect(r);
    // Desplaza al acercarse a los bordes.
    if (e.clientY > box.bottom - 24) el.scrollTop += 16;
    else if (e.clientY < box.top + 24) el.scrollTop -= 16;
    const left = box.left + r.x;
    const top = box.top + r.y - el.scrollTop;
    const right = left + r.w;
    const bottom = top + r.h;
    const hits: string[] = [];
    for (const node of el.querySelectorAll<HTMLElement>('[data-item-id]')) {
      const b = node.getBoundingClientRect();
      if (b.right >= left && b.left <= right && b.bottom >= top && b.top <= bottom)
        hits.push(node.dataset.itemId!);
    }
    hits.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    onSelection(rectSelect(d.base, hits, d.additive));
  };
  const onBgPointerUp = () => {
    const d = drag.current;
    drag.current = null;
    setRect(null);
    if (d && !d.moved && !d.additive && selection.selected.size > 0)
      onSelection({ selected: new Set(), anchor: null, focus: selection.focus });
  };
  const rectEl = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = rectEl.current;
    if (!el || !rect) return;
    el.style.left = `${rect.x}px`;
    el.style.top = `${rect.y}px`;
    el.style.width = `${rect.w}px`;
    el.style.height = `${rect.h}px`;
  }, [rect]);

  const sortHeader = (key: SortKey, text: string, className: string) => {
    const active = sort.key === key;
    return (
      <div className={`fd-cols__cell ${className}`}>
        <button
          type="button"
          className={`fd-cols__sort${active ? ' fd-cols__sort--active' : ''}`}
          aria-pressed={active}
          onClick={() => onSort(key)}
        >
          {text}
          {active && (
            <span className="fd-visually-hidden">
              {sort.dir === 'asc' ? t('explorer.sort.asc') : t('explorer.sort.desc')}
            </span>
          )}
          {active &&
            (sort.dir === 'asc' ? (
              <ArrowUp size={16} aria-hidden="true" />
            ) : (
              <ArrowDown size={16} aria-hidden="true" />
            ))}
        </button>
      </div>
    );
  };

  const renderItem = (row: Row) => {
    const selected = selection.selected.has(row.id);
    const common = {
      id: optionId(row.id),
      role: 'option' as const,
      'aria-selected': selected,
      'aria-label': row.label,
      'aria-describedby': `${optionId(row.id)}-d`,
      'data-item-id': row.id,
      'data-testid': 'drive-item',
      'data-name': row.label,
      'data-type': row.type,
      'data-selected': selected,
      'data-active': selection.focus === row.id,
      'data-drop': dropTarget === row.id,
      draggable,
      onClick: (e: MouseEvent) => onItemClick(e, row),
      onDoubleClick: () => props.onOpen(row.id),
      onContextMenu: (e: MouseEvent) => onItemContext(e, row),
      onDragStart: (e: DragEvent) => onDragStart(e, row),
      onDragEnd: () => setDropTarget(null),
      ...dropProps(row),
      ...touchProps(row),
    };
    const more = (
      <button
        type="button"
        tabIndex={-1}
        className="fd-icon-button fd-item__more"
        aria-label={t('explorer.moreActions', { name: row.label })}
        title={t('explorer.moreActions', { name: row.label })}
        onClick={(e) => {
          e.stopPropagation();
          // En táctil, «⋮» no entra en modo selección (como en Drive): solo abre el menú.
          if ((e.nativeEvent as globalThis.PointerEvent).pointerType !== 'touch') {
            onSelection(contextSelect(selection, row.id));
          }
          props.onContextMenu(row.id, {
            rect: e.currentTarget.getBoundingClientRect(),
            align: 'end',
          });
        }}
        onDoubleClick={(e) => e.stopPropagation()}
      >
        <EllipsisVertical size={18} aria-hidden="true" />
      </button>
    );
    const star = row.starred && (
      <Star size={14} className="fd-item__star" aria-label={t('drive.starred')} role="img" />
    );
    const shared = row.shared && (
      <Users
        size={14}
        className="fd-item__shared"
        aria-label={t('share.sharedIndicator')}
        role="img"
        data-testid="shared-indicator"
      />
    );
    const pendingMark = row.pending && (
      <Inbox
        size={14}
        className="fd-item__pending"
        aria-label={t('requests.pendingIndicator')}
        role="img"
        data-testid="pending-indicator"
      />
    );
    const desc = (
      <span id={`${optionId(row.id)}-d`} className="fd-visually-hidden">
        {row.description}
      </span>
    );
    if (layout === 'list') {
      return (
        <div key={row.id} className="fd-row" {...common}>
          <span className="fd-row__name">
            <FileIcon kind={row.kind} />
            <span className="fd-row__label">
              <Highlighted text={row.label} ranges={row.highlight} />
              {row.location && (
                <span className="fd-row__location" aria-hidden="true" data-testid="item-location">
                  {row.location}
                </span>
              )}
            </span>
            {pendingMark}
            {shared}
            {star}
          </span>
          <span className="fd-row__owner" aria-hidden="true">
            {row.owner ?? t('explorer.me')}
          </span>
          <span className="fd-row__date" aria-hidden="true">
            {row.dateText}
            {row.noteText && <span className="fd-row__note">{row.noteText}</span>}
          </span>
          <span className="fd-row__size" aria-hidden="true">
            {row.sizeText}
          </span>
          <span className="fd-row__more">{more}</span>
          {desc}
        </div>
      );
    }
    if (row.type === 'folder') {
      return (
        <div key={row.id} className="fd-card-item fd-card-item--folder" {...common}>
          <FileIcon kind="folder" />
          <span className="fd-card-item__label">
            <Highlighted text={row.label} ranges={row.highlight} />
          </span>
          {shared}
          {star}
          {more}
          {desc}
        </div>
      );
    }
    return (
      <div key={row.id} className="fd-card-item fd-card-item--file" {...common}>
        <span className="fd-card-item__head">
          <FileIcon kind={row.kind} size={18} />
          <span className="fd-card-item__label">
            <Highlighted text={row.label} ranges={row.highlight} />
          </span>
          {more}
        </span>
        <span className="fd-card-item__thumb">
          {props.renderThumb ? props.renderThumb(row) : <FileIcon kind={row.kind} size={64} />}
        </span>
        <span className="fd-card-item__meta" aria-hidden="true">
          {pendingMark}
          {shared}
          {star}
          {row.dateText}
          {row.noteText && ` · ${row.noteText}`}
        </span>
        {desc}
      </div>
    );
  };

  const empty = order.length === 0;
  return (
    <div className={`fd-items fd-items--${layout}`}>
      {layout === 'list' && !empty && (
        <div className="fd-cols" role="group" aria-label={t('explorer.sort.label')}>
          {sortHeader('name', t('explorer.columns.name'), 'fd-cols__name')}
          <div className="fd-cols__cell fd-cols__owner" aria-hidden="true">
            {t('explorer.columns.owner')}
          </div>
          {sortHeader('modified', props.dateLabel, 'fd-cols__date')}
          {sortHeader('size', t('explorer.columns.size'), 'fd-cols__size')}
          <div className="fd-cols__cell fd-cols__more" />
        </div>
      )}
      <div
        ref={scroller}
        className="fd-items__scroller"
        onPointerDown={onBgPointerDown}
        onPointerMove={onBgPointerMove}
        onPointerUp={onBgPointerUp}
        onContextMenu={(e) => {
          if ((e.target as HTMLElement).closest('[data-item-id]')) return;
          e.preventDefault();
          props.onContextMenu(null, { x: e.clientX, y: e.clientY });
        }}
      >
        {empty ? (
          props.empty
        ) : (
          <div
            ref={listbox}
            className="fd-items__listbox"
            role="listbox"
            aria-multiselectable="true"
            aria-label={props.label}
            aria-activedescendant={selection.focus ? optionId(selection.focus) : undefined}
            tabIndex={0}
            data-testid="drive-list"
            data-layout={layout}
            onFocus={() => {
              const first = order[0];
              if (!first) return;
              onSelection((prev) =>
                prev.focus ? prev : { ...prev, focus: first, anchor: prev.anchor ?? first },
              );
            }}
          >
            <div ref={inner} className="fd-items__inner">
              {items.map((it) => {
                const r = vrows[it.index]!;
                return (
                  <VirtualRow
                    key={it.key}
                    index={it.index}
                    start={it.start}
                    measure={virtualizer.measureElement}
                  >
                    {r.kind === 'header' ? (
                      <div className="fd-items__section" role="presentation">
                        {r.title}
                      </div>
                    ) : layout === 'list' ? (
                      renderItem(r.rows[0]!)
                    ) : (
                      <div
                        className={`fd-grid-row fd-grid-row--${cols}`}
                        role="presentation"
                        data-cols={cols}
                      >
                        {r.rows.map(renderItem)}
                      </div>
                    )}
                  </VirtualRow>
                );
              })}
            </div>
            {rect && <div ref={rectEl} className="fd-rubber" aria-hidden="true" />}
          </div>
        )}
      </div>
    </div>
  );
});

function VirtualRow({
  index,
  start,
  measure,
  children,
}: {
  index: number;
  start: number;
  measure: (el: Element | null) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (ref.current) ref.current.style.transform = `translateY(${start}px)`;
  }, [start]);
  const setRef = useCallback(
    (el: HTMLDivElement | null) => {
      ref.current = el;
      measure(el);
    },
    [measure],
  );
  return (
    <div ref={setRef} data-index={index} className="fd-vrow" role="presentation">
      {children}
    </div>
  );
}
