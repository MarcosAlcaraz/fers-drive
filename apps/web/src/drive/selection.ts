/**
 * Selección del explorador como funciones puras (clic, Ctrl/Cmd, Mayús, teclado, rectángulo):
 * `order` es el orden visible de los ids.
 */
export interface Selection {
  readonly selected: ReadonlySet<string>;
  /** Origen de los rangos con Mayús. */
  readonly anchor: string | null;
  /** Elemento activo (foco de teclado). */
  readonly focus: string | null;
}

export const EMPTY_SELECTION: Selection = { selected: new Set(), anchor: null, focus: null };

export interface Modifiers {
  /** Ctrl o Cmd. */
  toggle?: boolean;
  range?: boolean;
}

function range(order: readonly string[], from: string | null, to: string): string[] {
  const end = order.indexOf(to);
  if (end < 0) return [];
  const start = from === null ? -1 : order.indexOf(from);
  if (start < 0) return [to];
  const [a, b] = start <= end ? [start, end] : [end, start];
  return order.slice(a, b + 1);
}

export function clickSelect(
  sel: Selection,
  order: readonly string[],
  id: string,
  mods: Modifiers = {},
): Selection {
  if (mods.range) {
    const ids = range(order, sel.anchor, id);
    const selected = new Set(mods.toggle ? [...sel.selected, ...ids] : ids);
    return { selected, anchor: sel.anchor ?? id, focus: id };
  }
  if (mods.toggle) {
    const selected = new Set(sel.selected);
    if (selected.has(id)) selected.delete(id);
    else selected.add(id);
    return { selected, anchor: id, focus: id };
  }
  return { selected: new Set([id]), anchor: id, focus: id };
}

/** Clic derecho: si el elemento ya está seleccionado se conserva la selección. */
export function contextSelect(sel: Selection, id: string): Selection {
  if (sel.selected.has(id)) return { ...sel, focus: id };
  return { selected: new Set([id]), anchor: id, focus: id };
}

/** Mueve el foco con el teclado; Mayús amplía desde el ancla, Ctrl mueve el foco sin seleccionar. */
export function keyboardMove(
  sel: Selection,
  order: readonly string[],
  target: string,
  mods: Modifiers = {},
): Selection {
  if (mods.range) {
    const anchor = sel.anchor ?? sel.focus ?? target;
    return { selected: new Set(range(order, anchor, target)), anchor, focus: target };
  }
  if (mods.toggle) return { ...sel, focus: target };
  return { selected: new Set([target]), anchor: target, focus: target };
}

/** Espacio: alterna el elemento activo. */
export function toggleFocused(sel: Selection): Selection {
  if (!sel.focus) return sel;
  return clickSelect(sel, [], sel.focus, { toggle: true });
}

export function selectAll(order: readonly string[], sel: Selection): Selection {
  return {
    selected: new Set(order),
    anchor: sel.anchor ?? order[0] ?? null,
    focus: sel.focus ?? order[0] ?? null,
  };
}

/** Rectángulo: `base` es la selección al empezar (con Ctrl se suma). */
export function rectSelect(base: Selection, hits: readonly string[], additive: boolean): Selection {
  const selected = new Set(additive ? [...base.selected, ...hits] : hits);
  const last = hits[hits.length - 1] ?? base.focus;
  return { selected, anchor: hits[0] ?? base.anchor, focus: last ?? null };
}

/** Quita lo que ya no está visible (cambio de carpeta, borrados, filtro). */
export function pruneSelection(sel: Selection, order: readonly string[]): Selection {
  const visible = new Set(order);
  const selected = new Set([...sel.selected].filter((id) => visible.has(id)));
  const anchor = sel.anchor && visible.has(sel.anchor) ? sel.anchor : null;
  const focus = sel.focus && visible.has(sel.focus) ? sel.focus : null;
  if (selected.size === sel.selected.size && anchor === sel.anchor && focus === sel.focus)
    return sel;
  return { selected, anchor, focus };
}

/**
 * Siguiente elemento con las flechas en una distribución por filas (`rows`: ids por fila; la
 * lista es una columna, la cuadrícula N columnas). Devuelve null si no hay hacia dónde ir.
 */
export function neighbour(
  rows: readonly (readonly string[])[],
  current: string | null,
  key: 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight' | 'Home' | 'End',
): string | null {
  const flat = rows.flat();
  if (flat.length === 0) return null;
  if (key === 'Home') return flat[0]!;
  if (key === 'End') return flat[flat.length - 1]!;
  if (current === null) return flat[0]!;
  let r = -1;
  let c = -1;
  for (let i = 0; i < rows.length && r < 0; i++) {
    const j = rows[i]!.indexOf(current);
    if (j >= 0) {
      r = i;
      c = j;
    }
  }
  if (r < 0) return flat[0]!;
  if (key === 'ArrowLeft' || key === 'ArrowRight') {
    const idx = flat.indexOf(current) + (key === 'ArrowRight' ? 1 : -1);
    return flat[idx] ?? null;
  }
  const next = rows[r + (key === 'ArrowDown' ? 1 : -1)];
  if (!next || next.length === 0) return null;
  return next[Math.min(c, next.length - 1)]!;
}

/**
 * Elementos sobre los que se pidió «Detalles» desde un menú (el «⋮» o el menú contextual de un
 * elemento, o «Más acciones» de la barra de selección). `selected` es la selección de ese momento:
 * en táctil «⋮» abre el menú sin seleccionar, así que el objetivo no se puede deducir de ella.
 */
export interface DetailsPin {
  readonly ids: readonly string[];
  readonly selected: ReadonlySet<string>;
}

/**
 * Qué muestra el panel de detalles: lo pedido desde el menú mientras la selección siga siendo la
 * de entonces (y exista); si no, la selección. Vacío = la carpeta actual (lo decide el panel).
 */
export function detailsTarget(
  pin: DetailsPin | null,
  selected: ReadonlySet<string>,
  selectedIds: readonly string[],
  exists: (id: string) => boolean,
): readonly string[] {
  if (pin && pin.selected === selected) {
    const ids = pin.ids.filter(exists);
    if (ids.length > 0) return ids;
  }
  return selectedIds;
}
