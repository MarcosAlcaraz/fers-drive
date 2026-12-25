import {
  type AdminLimits,
  type AdminMetrics,
  DEFAULT_LIMITS_POLICY,
  MBPS,
  UNLIMITED_USER_LIMITS,
} from '@fers-drive/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { UsageAdmin, formatLimit } from './Usage';

const ADMIN = '00000000-0000-4000-8000-000000000001';
const ANA = '00000000-0000-4000-8000-000000000002';

vi.mock('../auth/AuthContext', () => ({ useAuth: () => ({ me: { id: ADMIN } }) }));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});
afterEach(() => vi.unstubAllGlobals());

const zero = { bytesUp: 0, bytesDown: 0, requests: 0, limited: 0 };
const series = Array.from({ length: 24 }, (_, i) => ({
  hour: new Date(Date.UTC(2026, 11, 24, i)).toISOString(),
  ...zero,
  bytesUp: i * 1000,
}));

function metrics(): AdminMetrics {
  const user = (id: string, username: string, role: 'admin' | 'user', up: number) => ({
    id,
    username,
    role,
    status: 'active' as const,
    windows: { hour: zero, day: { ...zero, bytesUp: up, limited: up > 0 ? 3 : 0 }, month: zero },
    series,
    activeUploads: up > 0 ? 1 : 0,
    activeTransfers: 0,
    usedBytes: 5e9,
    quotaBytes: role === 'admin' ? null : 20e9,
    lastActiveAt: null,
    limits: role === 'admin' ? UNLIMITED_USER_LIMITS : DEFAULT_LIMITS_POLICY.defaults,
    override: {},
  });
  return {
    at: new Date().toISOString(),
    global: {
      windows: { hour: zero, day: zero, month: zero },
      series,
      activeTransfers: 2,
      queuedTransfers: 1,
      anonActiveTransfers: 0,
      openConnections: 3,
      maxConnections: 512,
      anon: { hour: zero, day: zero, month: zero },
    },
    users: [user(ADMIN, 'root', 'admin', 10), user(ANA, 'ana', 'user', 5_000_000)],
    abuse: [
      {
        id: 1,
        at: new Date().toISOString(),
        event: 'abuse_rate_limited',
        username: 'ana',
        count: 120,
      },
    ],
  };
}

const limits: AdminLimits = {
  policy: DEFAULT_LIMITS_POLICY,
  initial: {
    defaults: DEFAULT_LIMITS_POLICY.defaults,
    global: DEFAULT_LIMITS_POLICY.global,
    anon: DEFAULT_LIMITS_POLICY.anon,
  },
};

function setup() {
  const puts: { url: string; body: unknown }[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') puts.push({ url, body: JSON.parse(String(init.body)) });
      const body = url.endsWith('/metrics') ? metrics() : url.endsWith('/limits') ? limits : {};
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  render(
    <I18nextProvider i18n={createI18n('es')}>
      <UsageAdmin />
    </I18nextProvider>,
  );
  return { puts };
}

describe('panel de uso y límites', () => {
  it('formatea anchos de banda en Mbps y «sin límite»', () => {
    expect(formatLimit('uploadBytesPerSec', 40 * MBPS, 'es', 'Sin límite')).toBe('40 Mbps');
    expect(formatLimit('uploadConcurrency', null, 'es', 'Sin límite')).toBe('Sin límite');
  });

  it('muestra la tabla ordenable, la gráfica de 24 h y los eventos de abuso', async () => {
    setup();
    const table = await screen.findByTestId('usage-table');
    let rows = within(table).getAllByTestId('usage-row');
    // Orden por defecto: más subido primero.
    expect(rows.map((r) => r.dataset.usageUser)).toEqual(['ana', 'root']);
    await userEvent.click(within(table).getByRole('button', { name: /Usuario|Nombre/ }));
    rows = within(table).getAllByTestId('usage-row');
    expect(rows.map((r) => r.dataset.usageUser)).toEqual(['ana', 'root']);
    await userEvent.click(within(table).getByRole('button', { name: /Usuario|Nombre/ }));
    rows = within(table).getAllByTestId('usage-row');
    expect(rows.map((r) => r.dataset.usageUser)).toEqual(['root', 'ana']);
    const chart = screen.getByTestId('usage-chart');
    expect(chart.querySelectorAll('rect')).toHaveLength(48);
    expect(screen.getByTestId('usage-summary').textContent).toContain('2 transferencias');
    expect(screen.getByTestId('abuse-list').textContent).toContain('120');
  });

  it('cambia las subidas simultáneas de un usuario con un override', async () => {
    const { puts } = setup();
    const table = await screen.findByTestId('usage-table');
    const row = within(table)
      .getAllByTestId('usage-row')
      .find((r) => r.dataset.usageUser === 'ana')!;
    await userEvent.click(within(row).getByRole('button', { name: 'Límites' }));
    const dialog = await screen.findByTestId('user-limits-dialog');
    await userEvent.selectOptions(
      within(dialog).getByLabelText('Modo de Subidas simultáneas'),
      'custom',
    );
    const input = within(dialog).getByLabelText('Valor');
    await userEvent.clear(input);
    await userEvent.type(input, '1');
    await userEvent.click(within(dialog).getByRole('button', { name: 'Guardar límites' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]).toEqual({
      url: `/api/admin/users/${ANA}/limits`,
      body: { uploadConcurrency: 1 },
    });
  });

  it('guarda los límites globales en Mbps', async () => {
    const { puts } = setup();
    const form = await screen.findByTestId('limits-form');
    const field = within(form).getByLabelText('Bajada total (Mbps)');
    await userEvent.clear(field);
    await userEvent.type(field, '50');
    await userEvent.click(within(form).getByRole('button', { name: 'Guardar límites' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.url).toBe('/api/admin/limits');
    expect((puts[0]!.body as AdminLimits['initial']).global.downloadBytesPerSec).toBe(50 * MBPS);
  });
});
