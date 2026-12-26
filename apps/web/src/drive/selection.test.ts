import { describe, expect, it } from 'vitest';
import {
  EMPTY_SELECTION,
  clickSelect,
  contextSelect,
  detailsTarget,
  keyboardMove,
  neighbour,
  pruneSelection,
  rectSelect,
  selectAll,
  toggleFocused,
} from './selection';

const order = ['a', 'b', 'c', 'd', 'e'];
const ids = (s: { selected: ReadonlySet<string> }) => [...s.selected].sort();

describe('selection', () => {
  it('plain click selects only the item', () => {
    const s = clickSelect(clickSelect(EMPTY_SELECTION, order, 'a'), order, 'c');
    expect(ids(s)).toEqual(['c']);
    expect(s.anchor).toBe('c');
  });

  it('Ctrl/Cmd toggles items', () => {
    let s = clickSelect(EMPTY_SELECTION, order, 'a');
    s = clickSelect(s, order, 'c', { toggle: true });
    expect(ids(s)).toEqual(['a', 'c']);
    s = clickSelect(s, order, 'a', { toggle: true });
    expect(ids(s)).toEqual(['c']);
  });

  it('Shift selects a range from the anchor in both directions', () => {
    let s = clickSelect(EMPTY_SELECTION, order, 'b');
    s = clickSelect(s, order, 'd', { range: true });
    expect(ids(s)).toEqual(['b', 'c', 'd']);
    s = clickSelect(s, order, 'a', { range: true });
    expect(ids(s)).toEqual(['a', 'b']);
    expect(s.anchor).toBe('b');
  });

  it('Ctrl+Shift adds the range to the selection', () => {
    let s = clickSelect(EMPTY_SELECTION, order, 'a');
    s = clickSelect(s, order, 'd', { toggle: true });
    s = clickSelect(s, order, 'e', { range: true, toggle: true });
    expect(ids(s)).toEqual(['a', 'd', 'e']);
  });

  it('right click keeps an existing selection and replaces it otherwise', () => {
    let s = clickSelect(clickSelect(EMPTY_SELECTION, order, 'a'), order, 'b', { toggle: true });
    expect(ids(contextSelect(s, 'b'))).toEqual(['a', 'b']);
    s = contextSelect(s, 'e');
    expect(ids(s)).toEqual(['e']);
  });

  it('keyboard: plain moves, Shift extends, Ctrl moves focus only, Space toggles', () => {
    let s = keyboardMove(EMPTY_SELECTION, order, 'b');
    s = keyboardMove(s, order, 'c', { range: true });
    s = keyboardMove(s, order, 'd', { range: true });
    expect(ids(s)).toEqual(['b', 'c', 'd']);
    s = keyboardMove(s, order, 'e', { toggle: true });
    expect(ids(s)).toEqual(['b', 'c', 'd']);
    expect(s.focus).toBe('e');
    s = toggleFocused(s);
    expect(ids(s)).toEqual(['b', 'c', 'd', 'e']);
  });

  it('select all, rectangle and prune', () => {
    expect(ids(selectAll(order, EMPTY_SELECTION))).toEqual(order);
    const base = clickSelect(EMPTY_SELECTION, order, 'a');
    expect(ids(rectSelect(base, ['c', 'd'], false))).toEqual(['c', 'd']);
    expect(ids(rectSelect(base, ['c', 'd'], true))).toEqual(['a', 'c', 'd']);
    const s = selectAll(order, EMPTY_SELECTION);
    const pruned = pruneSelection(s, ['a', 'b']);
    expect(ids(pruned)).toEqual(['a', 'b']);
    expect(pruneSelection(pruned, ['a', 'b'])).toBe(pruned);
  });

  it('neighbour in a list and in a grid', () => {
    const list = order.map((x) => [x]);
    expect(neighbour(list, 'b', 'ArrowDown')).toBe('c');
    expect(neighbour(list, 'a', 'ArrowUp')).toBeNull();
    expect(neighbour(list, null, 'ArrowDown')).toBe('a');
    expect(neighbour(list, 'c', 'End')).toBe('e');
    const grid = [
      ['a', 'b', 'c'],
      ['d', 'e'],
    ];
    expect(neighbour(grid, 'c', 'ArrowDown')).toBe('e');
    expect(neighbour(grid, 'e', 'ArrowUp')).toBe('b');
    expect(neighbour(grid, 'c', 'ArrowRight')).toBe('d');
    expect(neighbour(grid, 'a', 'ArrowLeft')).toBeNull();
  });
});

describe('detailsTarget (panel de detalles)', () => {
  const all = () => true;
  const none: ReadonlySet<string> = new Set();

  it('sin nada pedido ni seleccionado: vacío (el panel muestra la carpeta actual)', () => {
    expect(detailsTarget(null, none, [], all)).toEqual([]);
  });

  it('un elemento seleccionado: ese elemento', () => {
    const sel = new Set(['b']);
    expect(detailsTarget(null, sel, ['b'], all)).toEqual(['b']);
  });

  it('desde el «⋮» táctil (sin seleccionar): el elemento del menú, no la carpeta', () => {
    expect(detailsTarget({ ids: ['c'], selected: none }, none, [], all)).toEqual(['c']);
  });

  it('desde el menú de la selección: la selección', () => {
    const sel = new Set(['a', 'b']);
    expect(detailsTarget({ ids: ['a', 'b'], selected: sel }, sel, ['a', 'b'], all)).toEqual([
      'a',
      'b',
    ]);
  });

  it('si la selección cambia después, manda la selección nueva', () => {
    const later = new Set(['d']);
    expect(detailsTarget({ ids: ['c'], selected: none }, later, ['d'], all)).toEqual(['d']);
    // Quitar la selección también es un cambio: vuelve a la carpeta.
    const cleared: ReadonlySet<string> = new Set();
    expect(detailsTarget({ ids: ['c'], selected: later }, cleared, [], all)).toEqual([]);
  });

  it('si el elemento pedido ya no existe, vuelve a la selección', () => {
    expect(detailsTarget({ ids: ['c'], selected: none }, none, [], (id) => id !== 'c')).toEqual([]);
  });
});
