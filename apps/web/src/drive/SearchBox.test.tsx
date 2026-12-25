/**
 * Buscador con sugerencias (change 12): combobox accesible con teclado, resaltado, ruta y página
 * de resultados con la consulta en el estado del historial (nunca en la URL).
 */
import type { SyncNode } from '@fers-drive/shared';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router';
import { describe, expect, it } from 'vitest';
import { createI18n } from '../i18n';
import { SearchBox } from './SearchBox';
import { SearchProvider } from './search';
import { driveSession } from './session';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const USER = uuid(999);

const node = (n: number, parent: number | null, type: 'folder' | 'file'): SyncNode => ({
  id: uuid(n),
  parentId: parent === null ? null : uuid(parent),
  type,
  encMeta: `e${n}`,
  wrappedKey: `w${n}`,
  wrapKind: parent === null ? 'master' : 'parent',
  keyEpoch: 0,
  currentVersionId: type === 'file' ? uuid(n + 500) : null,
  cipherBytes: 0,
  starred: false,
  shared: false,
  trashedAt: null,
  trashedBy: null,
  createdAt: '2026-12-01T00:00:00Z',
  updatedAt: '2026-12-20T00:00:00Z',
  changeSeq: n,
});

function Where() {
  const loc = useLocation();
  return (
    <output data-testid="where">
      {loc.pathname}
      {loc.search}
      {loc.hash}|{(loc.state as { reveal?: string } | null)?.reveal ?? ''}|
      {(loc.state as { search?: { q?: string } } | null)?.search?.q ?? ''}
    </output>
  );
}

function setup() {
  const { store, indexer } = driveSession(USER);
  store.rootId = uuid(0);
  const names: [number, number | null, 'folder' | 'file', string][] = [
    [0, null, 'folder', 'Mi unidad'],
    [1, 0, 'folder', 'Documentos'],
    [2, 1, 'file', 'Canción de cuna.mp3'],
    [3, 0, 'file', 'cancionero.pdf'],
  ];
  const plain = new Map<string, string>();
  for (const [n, p, type, name] of names) {
    const sn = node(n, p, type);
    store.nodes.set(sn.id, sn);
    plain.set(sn.id, name);
    if (n !== 0) indexer.index.set(sn.id, 'fp', name, type);
  }
  // Sin worker: el «descifrado» del store devuelve los nombres de la tabla.
  const resolved = new Map<string, string | null>();
  store.decryptNames = async (ids) =>
    new Map(
      ids.map((id) => {
        resolved.set(id, plain.get(id) ?? null);
        return [id, plain.get(id) ?? null];
      }),
    );
  store.peekName = (id) => resolved.get(id);
  render(
    <I18nextProvider i18n={createI18n('es')}>
      <SearchProvider>
        <MemoryRouter initialEntries={['/']}>
          <SearchBox userId={USER} />
          <Routes>
            <Route path="*" element={<Where />} />
          </Routes>
        </MemoryRouter>
      </SearchProvider>
    </I18nextProvider>,
  );
  return screen.getByRole('combobox', { name: 'Buscar' });
}

const wait = () => act(() => new Promise((r) => setTimeout(r, 150)));

describe('SearchBox', () => {
  it('sugiere con acentos y parciales, con ruta y resaltado', async () => {
    const input = setup();
    fireEvent.change(input, { target: { value: 'CANCIO' } });
    await wait();
    const options = screen.getAllByTestId('search-suggestion');
    expect(options.map((o) => o.dataset.name).sort()).toEqual([
      'Canción de cuna.mp3',
      'cancionero.pdf',
    ]);
    expect(input).toHaveAttribute('aria-expanded', 'true');
    const song = options.find((o) => o.dataset.name === 'Canción de cuna.mp3')!;
    expect(song.querySelector('mark')?.textContent).toBe('Canció');
    expect(song).toHaveTextContent('Mi unidad › Documentos');
    expect(screen.getByText('2 sugerencias')).toHaveAttribute('aria-live', 'polite');
  });

  it('teclado: flechas, Intro sobre un archivo y sobre «ver todos»', async () => {
    const input = setup();
    fireEvent.change(input, { target: { value: 'cuna' } });
    await wait();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    const first = screen.getAllByTestId('search-suggestion')[0]!;
    expect(input).toHaveAttribute('aria-activedescendant', first.id);
    expect(first).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    // Archivo: a su carpeta con la orden de mostrarlo.
    expect(screen.getByTestId('where')).toHaveTextContent(`/folders/${uuid(1)}|${uuid(2)}|`);

    fireEvent.change(input, { target: { value: 'año único' } });
    fireEvent.focus(input);
    await wait();
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(screen.getByTestId('search-all')).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });
    const where = screen.getByTestId('where').textContent!;
    // La consulta va en el estado del historial: ni en la query ni en el fragmento de la URL.
    expect(where).toBe('/search||año único');
  });

  it('Esc cierra y luego vacía', async () => {
    const input = setup();
    fireEvent.change(input, { target: { value: 'doc' } });
    await wait();
    expect(screen.getByTestId('search-suggestions')).toBeVisible();
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveAttribute('aria-expanded', 'false');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(input).toHaveValue('');
  });
});
