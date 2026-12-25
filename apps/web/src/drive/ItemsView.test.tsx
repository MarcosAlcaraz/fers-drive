import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { ItemsView, type Layout, type Row } from './ItemsView';
import { EMPTY_SELECTION, type Selection } from './selection';
import type { SortKey, SortSpec } from './sort';

const row = (id: string, type: 'folder' | 'file', label: string): Row => ({
  id,
  type,
  label,
  kind: type === 'folder' ? 'folder' : 'text',
  starred: false,
  shared: false,
  dateText: '1 dic',
  sizeText: type === 'folder' ? '—' : '1 KB',
  description: label,
});

const rows = [
  row('f1', 'folder', 'Fotos'),
  row('a', 'file', 'a.txt'),
  row('b', 'file', 'b.txt'),
  row('c', 'file', 'c.txt'),
];

function Harness({
  layout = 'list',
  lang = 'es',
  onOpen = () => undefined,
  onContextMenu = () => undefined,
  onSort = () => undefined,
}: {
  layout?: Layout;
  lang?: 'es' | 'en';
  onOpen?: (id: string) => void;
  onContextMenu?: (id: string | null) => void;
  onSort?: (k: SortKey) => void;
}) {
  const [sel, setSel] = useState<Selection>(EMPTY_SELECTION);
  const sort: SortSpec = { key: 'name', dir: 'asc' };
  return (
    <I18nextProvider i18n={createI18n(lang)}>
      <ItemsView
        layout={layout}
        sections={
          layout === 'list'
            ? [{ key: 'all', title: null, rows }]
            : [
                { key: 'folders', title: 'Carpetas', rows: rows.slice(0, 1) },
                { key: 'files', title: 'Archivos', rows: rows.slice(1) },
              ]
        }
        selection={sel}
        onSelection={setSel}
        onOpen={onOpen}
        onContextMenu={(id) => onContextMenu(id)}
        sort={sort}
        onSort={onSort}
        dateLabel={lang === 'es' ? 'Modificado' : 'Modified'}
        label="Mi unidad"
        draggable
        canDropOn={() => true}
        onDropNodes={() => undefined}
        onDropFiles={() => undefined}
        empty={<p>vacío</p>}
        touchSelecting={false}
      />
      <output data-testid="count">{sel.selected.size}</output>
    </I18nextProvider>
  );
}

const option = (name: string) => screen.getByRole('option', { name });
const selected = () =>
  screen
    .getAllByRole('option')
    .filter((o) => o.getAttribute('aria-selected') === 'true')
    .map((o) => o.getAttribute('aria-label'));

// jsdom no maqueta: el contenedor mide 1000×800 y cada fila 48 px para que el virtualizador pinte.
const realRect = HTMLElement.prototype.getBoundingClientRect;
const size = (el: HTMLElement) => (el.classList.contains('fd-items__scroller') ? 800 : 48);
beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return size(this);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => 1000,
  });
  HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
    const big = this.classList.contains('fd-items__scroller');
    const h = big ? 800 : 48;
    return {
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      width: 1000,
      height: h,
      right: 1000,
      bottom: h,
      toJSON: () => ({}),
    } as DOMRect;
  };
});
afterAll(() => {
  HTMLElement.prototype.getBoundingClientRect = realRect;
  delete (HTMLElement.prototype as { clientHeight?: number }).clientHeight;
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
});

describe('ItemsView', () => {
  it('renders a multiselect listbox with options in order', () => {
    render(<Harness />);
    const list = screen.getByRole('listbox', { name: 'Mi unidad' });
    expect(list).toHaveAttribute('aria-multiselectable', 'true');
    expect(
      within(list)
        .getAllByRole('option')
        .map((o) => o.getAttribute('aria-label')),
    ).toEqual(['Fotos', 'a.txt', 'b.txt', 'c.txt']);
  });

  it('click, Ctrl+click and Shift+click selection', () => {
    render(<Harness />);
    fireEvent.click(option('a.txt'));
    expect(selected()).toEqual(['a.txt']);
    fireEvent.click(option('c.txt'), { ctrlKey: true });
    expect(selected()).toEqual(['a.txt', 'c.txt']);
    // El ancla es el último Ctrl+clic (c.txt): el rango llega hasta Fotos.
    fireEvent.click(option('Fotos'), { shiftKey: true });
    expect(selected()).toEqual(['Fotos', 'a.txt', 'b.txt', 'c.txt']);
    fireEvent.click(option('b.txt'), { metaKey: true });
    expect(selected()).toEqual(['Fotos', 'a.txt', 'c.txt']);
    expect(screen.getByRole('listbox')).toHaveAttribute('aria-activedescendant', 'fd-item-b');
  });

  it('double click opens and right click keeps the selection and opens the menu', () => {
    const onOpen = vi.fn();
    const onContextMenu = vi.fn();
    render(<Harness onOpen={onOpen} onContextMenu={onContextMenu} />);
    fireEvent.doubleClick(option('Fotos'));
    expect(onOpen).toHaveBeenCalledWith('f1');
    fireEvent.click(option('a.txt'));
    fireEvent.click(option('b.txt'), { ctrlKey: true });
    fireEvent.contextMenu(option('b.txt'));
    expect(onContextMenu).toHaveBeenCalledWith('b');
    expect(selected()).toEqual(['a.txt', 'b.txt']);
    fireEvent.contextMenu(option('c.txt'));
    expect(selected()).toEqual(['c.txt']);
  });

  it('sorts from the column headers and announces the direction', () => {
    const onSort = vi.fn();
    render(<Harness onSort={onSort} />);
    const name = screen.getByRole('button', { name: /Nombre/ });
    expect(name).toHaveAttribute('aria-pressed', 'true');
    expect(name).toHaveTextContent('ascendente');
    fireEvent.click(screen.getByRole('button', { name: 'Tamaño' }));
    expect(onSort).toHaveBeenCalledWith('size');
  });

  it('grid shows sections and is translated', () => {
    render(<Harness layout="grid" lang="en" />);
    expect(screen.getByText('Carpetas')).toBeInTheDocument();
    expect(screen.getByRole('listbox')).toHaveAttribute('data-layout', 'grid');
    expect(screen.getAllByRole('option')).toHaveLength(4);
  });

  it('virtualizes thousands of rows', () => {
    const many = Array.from({ length: 5000 }, (_, i) => row(`id${i}`, 'file', `archivo ${i}.txt`));
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <ItemsView
          layout="list"
          sections={[{ key: 'all', title: null, rows: many }]}
          selection={EMPTY_SELECTION}
          onSelection={() => undefined}
          onOpen={() => undefined}
          onContextMenu={() => undefined}
          sort={{ key: 'name', dir: 'asc' }}
          onSort={() => undefined}
          dateLabel="Modificado"
          label="Mi unidad"
          draggable
          canDropOn={() => true}
          onDropNodes={() => undefined}
          onDropFiles={() => undefined}
          empty={null}
          touchSelecting={false}
        />
      </I18nextProvider>,
    );
    const rendered = screen.getAllByRole('option').length;
    expect(rendered).toBeGreaterThan(5);
    expect(rendered).toBeLessThan(100);
  });

  it('English column headers', () => {
    render(<Harness lang="en" />);
    expect(screen.getByRole('button', { name: /Name/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'File size' })).toBeInTheDocument();
  });
});
