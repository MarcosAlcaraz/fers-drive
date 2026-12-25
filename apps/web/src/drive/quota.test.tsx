import type { FileVersion, SyncNode } from '@fers-drive/shared';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { DetailsPanel } from './DetailsPanel';
import { Sidebar } from './Sidebar';
import { trashDaysLeft } from './fileTypes';
import type { DriveStore } from './store';

const wrap = (ui: React.ReactNode) => (
  <I18nextProvider i18n={createI18n('es')}>
    <MemoryRouter>{ui}</MemoryRouter>
  </I18nextProvider>
);

function sidebar(usedBytes: number, quotaBytes: number | null) {
  return render(
    wrap(
      <Sidebar
        view="drive"
        open={false}
        onNew={() => undefined}
        onDropToRoot={() => undefined}
        onDropToTrash={() => undefined}
        usedBytes={usedBytes}
        quotaBytes={quotaBytes}
        freeable={{ trash: 3e9, oldVersions: 1e9 }}
        onNavigate={() => undefined}
      />,
    ),
  );
}

describe('Sidebar: uso y cuota', () => {
  it('muestra «X de 20 GB» sin avisos por debajo del 90 %', () => {
    sidebar(5e9, 20e9);
    const usage = screen.getByTestId('storage-usage');
    expect(usage).toHaveTextContent(/5 GB de 20 GB/);
    expect(screen.queryByTestId('quota-warn')).toBeNull();
    expect(screen.queryByTestId('quota-full')).toBeNull();
  });

  it('avisa al 90 % y bloquea con enlace a la papelera al 100 %', () => {
    const { unmount } = sidebar(18.5e9, 20e9);
    expect(screen.getByTestId('quota-warn')).toHaveTextContent(/poco espacio/);
    unmount();
    sidebar(20e9, 20e9);
    const full = screen.getByRole('alert');
    expect(full).toHaveTextContent(/lleno/);
    expect(full).toHaveTextContent(/3 GB/);
    expect(within(full).getByRole('link', { name: 'Ir a la papelera' })).toHaveAttribute(
      'href',
      '/trash',
    );
  });

  it('sin cuota no hay avisos', () => {
    sidebar(500e9, null);
    expect(screen.getByTestId('storage-usage')).toHaveTextContent(/500 GB usados/);
    expect(screen.queryByRole('alert')).toBeNull();
  });
});

describe('trashDaysLeft', () => {
  it('cuenta los días que quedan hasta la purga', () => {
    const now = Date.parse('2026-12-24T12:00:00Z');
    expect(trashDaysLeft('2026-12-24T12:00:00Z', 30, now)).toBe(30);
    expect(trashDaysLeft('2026-12-01T12:00:00Z', 30, now)).toBe(7);
    expect(trashDaysLeft('2026-11-01T12:00:00Z', 30, now)).toBe(0);
  });
});

const NODE: SyncNode = {
  id: '11111111-1111-4111-8111-111111111111',
  parentId: null,
  type: 'file',
  encMeta: '',
  wrappedKey: '',
  wrapKind: 'parent',
  keyEpoch: 0,
  currentVersionId: 'v3',
  cipherBytes: 600,
  starred: false,
  shared: false,
  trashedBy: null,
  trashedAt: null,
  createdAt: '2026-12-01T10:00:00.000Z',
  updatedAt: '2026-12-20T10:00:00.000Z',
  changeSeq: 1,
};

const version = (id: string, day: number, current: boolean, createdBy: string | null) =>
  ({
    id,
    blobId: id,
    wrappedCvk: '',
    encVmeta: '',
    formatVersion: 1,
    contentAlg: 1,
    chunkLog2: 20,
    cipherSize: 200,
    current,
    createdAt: `2026-12-${String(day).padStart(2, '0')}T10:00:00.000Z`,
    createdBy,
  }) satisfies FileVersion;

describe('DetailsPanel: versiones', () => {
  it('lista versiones con quién las subió y ofrece descargar, restaurar y eliminar las antiguas', async () => {
    const versions = [
      version('v3', 20, true, 'me'),
      version('v2', 10, false, 'me'),
      version('v1', 5, false, null),
    ];
    const store = {
      nodes: new Map([[NODE.id, NODE]]),
      meta: vi.fn(async () => null),
      versions: vi.fn(async () => versions),
      peekName: () => 'informe.txt',
      ancestry: () => ({ chain: [NODE], cycle: false }),
      role: () => 'owner',
      canWrite: () => true,
      ownerOf: () => null,
      senderOf: () => 'Ana <b>admin</b>',
    } as unknown as DriveStore;
    const onDownload = vi.fn();
    const onRestore = vi.fn();
    const onDelete = vi.fn();
    render(
      wrap(
        <DetailsPanel
          store={store}
          ids={[NODE.id]}
          fallbackId={null}
          label={() => 'informe.txt'}
          onClose={() => undefined}
          tick={0}
          meId="me"
          onDownloadVersion={onDownload}
          onRestoreVersion={onRestore}
          onDeleteVersion={onDelete}
          retention={{ count: 10, days: 30 }}
        />,
      ),
    );
    const items = await screen.findAllByTestId('version-item');
    expect(items).toHaveLength(3);
    // B4: el remitente de una solicitud, como texto y marcado como declarado por él.
    expect(screen.getByTestId('details-list')).toHaveTextContent(
      'Ana <b>admin</b> (declarado por el remitente)',
    );
    expect(items[0]).toHaveTextContent('Versión 3');
    expect(items[0]).toHaveTextContent(/actual/i);
    expect(items[2]).toHaveTextContent('Otro usuario');
    // La actual solo se descarga; las antiguas también se restauran o eliminan.
    expect(within(items[0]!).queryByTestId('version-restore')).toBeNull();
    expect(within(items[0]!).queryByTestId('version-delete')).toBeNull();
    const user = userEvent.setup();
    await user.click(within(items[0]!).getByTestId('version-download'));
    expect(onDownload).toHaveBeenCalledWith(NODE.id, versions[0]);
    await user.click(within(items[2]!).getByTestId('version-restore'));
    expect(onRestore).toHaveBeenCalledWith(NODE.id, versions[2]);
    await user.click(within(items[1]!).getByTestId('version-delete'));
    expect(onDelete).toHaveBeenCalledWith(NODE.id, versions[1]);
    expect(screen.getByText(/últimas 10 versiones/)).toBeInTheDocument();
  });
});
