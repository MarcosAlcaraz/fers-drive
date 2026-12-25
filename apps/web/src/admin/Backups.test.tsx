import { DEFAULT_BACKUP_CONFIG, type AdminBackups } from '@fers-drive/shared';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { BackupsAdmin } from './Backups';

const state: AdminBackups = {
  config: DEFAULT_BACKUP_CONFIG,
  destinations: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      name: 'hdd',
      rootPath: '/backups',
      enabled: true,
      lastFreeBytes: 2_000_000_000,
      lastTotalBytes: 4_000_000_000,
      lastSuccessAt: null,
    },
  ],
  runs: [
    {
      id: 'r1',
      destinationId: '11111111-1111-4111-8111-111111111111',
      trigger: 'schedule',
      status: 'failed',
      startedAt: '2026-12-24T03:30:00.000Z',
      finishedAt: '2026-12-24T03:30:01.000Z',
      dumpName: null,
      dbBytes: 0,
      objectsTotal: 0,
      objectsCopied: 0,
      bytesCopied: 0,
      objectsRemoved: 0,
      dumpsRemoved: 0,
      missingObjects: 0,
      error: 'destination_unavailable',
    },
  ],
  running: false,
  lastSuccessAt: null,
  nextRunAt: '2026-12-25T03:30:00.000Z',
  alerts: ['never', 'last_failed'],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe('BackupsAdmin', () => {
  it('muestra alertas, destinos e historial, y lanza un respaldo con CSRF', async () => {
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/admin/backups/run' && init?.method === 'POST') {
        return json({ started: true }, 202);
      }
      return json(state);
    });
    vi.stubGlobal('fetch', fetchMock);
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <BackupsAdmin />
      </I18nextProvider>,
    );
    expect(await screen.findByText('El último respaldo falló.')).toBeVisible();
    expect(screen.getByText('Todavía no hay ningún respaldo correcto.')).toBeVisible();
    expect(screen.getByTestId('backup-destination')).toHaveTextContent('/backups');
    expect(screen.getByTestId('backup-run')).toHaveTextContent('Destino no disponible');
    await userEvent.click(screen.getByRole('button', { name: 'Respaldar ahora' }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/admin/backups/run',
        expect.objectContaining({
          method: 'POST',
          headers: expect.objectContaining({ 'x-fd-csrf': '1' }),
        }),
      ),
    );
  });
});
