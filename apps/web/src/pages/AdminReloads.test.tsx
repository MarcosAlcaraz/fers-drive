import type {
  AdminBackups,
  AdminLimits,
  AdminMetrics,
  AdminStatus,
  AdminStorage,
  AdminNotice,
} from '@fers-drive/shared';
import { DEFAULT_BACKUP_CONFIG, DEFAULT_LIMITS_POLICY } from '@fers-drive/shared';
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { AdminPage } from './Admin';

/**
 * Regresión: los efectos de carga del panel dependían de `useErrorMessage()`, que devolvía una
 * función nueva en cada render; cada respuesta provocaba un render, el render otra petición… y el
 * panel hacía miles de peticiones `/api/admin/*`. Aquí se cuenta cuántas hace al montar y esperar.
 */

vi.mock('../auth/flows', () => ({ reauthKey: vi.fn(async () => 'AUTHKEY') }));
const auth = vi.hoisted(() => ({ totpEnabled: true }));
vi.mock('../auth/AuthContext', () => ({
  useAuth: () => ({
    me: { id: 'admin-id', username: 'admin', role: 'admin', totpEnabled: auth.totpEnabled },
  }),
}));

const ADMIN_ID = '00000000-0000-4000-8000-000000000001';
const ANA_ID = '00000000-0000-4000-8000-000000000002';

const storage: AdminStorage = {
  limits: { maxBytes: 100e9, minFreeBytes: 1e9 },
  usedBytes: 0,
  targets: [],
  pool: { mode: 'spread', copies: 2, degraded: false, missingCopies: 0, usableBytes: 0 },
  job: null,
  policy: {
    defaultQuotaBytes: 20e9,
    versionKeepCount: 10,
    versionKeepDays: 30,
    trashRetentionDays: 30,
  },
  policyGraceUntil: null,
  users: [ADMIN_ID, ANA_ID].map((id, i) => ({
    id,
    username: i === 0 ? 'admin' : 'ana',
    role: i === 0 ? ('admin' as const) : ('user' as const),
    usedBytes: 0,
    quotaMode: 'default' as const,
    quotaCustomBytes: null,
    quotaBytes: 20e9,
    metadataBytes: 0,
    nodes: 1,
    uploads: 0,
    pendingBytes: 0,
  })),
};
const backups: AdminBackups = {
  config: DEFAULT_BACKUP_CONFIG,
  destinations: [],
  runs: [],
  running: false,
  lastSuccessAt: null,
  nextRunAt: null,
  alerts: ['no_destination'],
};
const notice: AdminNotice = {
  es: 'Aviso',
  en: 'Notice',
  version: 1,
  retention: { auditLogDays: 90, backupDbDays: 14, backupConfigured: true },
};
const zero = { bytesUp: 0, bytesDown: 0, requests: 0, limited: 0 };
const windows = { hour: zero, day: zero, month: zero };
const metrics: AdminMetrics = {
  at: '2026-01-01T00:00:00.000Z',
  global: {
    windows,
    series: [],
    activeTransfers: 0,
    queuedTransfers: 0,
    anonActiveTransfers: 0,
    openConnections: 3,
    maxConnections: 512,
    anon: windows,
  },
  users: [],
  abuse: [],
};
const limits: AdminLimits = {
  policy: DEFAULT_LIMITS_POLICY,
  initial: {
    defaults: DEFAULT_LIMITS_POLICY.defaults,
    global: DEFAULT_LIMITS_POLICY.global,
    anon: DEFAULT_LIMITS_POLICY.anon,
  },
};

const status: AdminStatus = {
  version: '0.1.0',
  startedAt: '2026-01-01T00:00:00.000Z',
  uptimeSec: 3700,
  node: 'v22.0.0',
  accessMode: { mode: 'open', message: null, since: null },
  security: {
    turnstile: 'dedicated',
    turnstileOrigin: 'https://t.example.test',
    hstsMaxAge: 31536000,
    cookieSecure: true,
    trustProxy: true,
    publicUrl: 'https://drive.example.test',
  },
  storage: { usedBytes: 0, maxBytes: 150e9, targets: [] },
  backup: null,
  users: { total: 2, active: 2, disabled: 0 },
  locks: 0,
  checks: [{ id: 'notice_placeholders', severity: 'error' }],
};

const initialUsers = [
  {
    id: ANA_ID,
    username: 'ana',
    role: 'user',
    status: 'active',
    totpEnabled: false,
    createdAt: '2026-01-01T00:00:00.000Z',
  },
];

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

let users = initialUsers;

function stubApi() {
  users = initialUsers;
  const calls: string[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), 'http://localhost').pathname;
      const method = init?.method ?? 'GET';
      calls.push(`${method} ${url}`);
      // Respuesta en otra tarea (como la red): un bucle de recargas no bloquea los temporizadores
      // y la prueba falla con el recuento en lugar de por tiempo.
      await new Promise((r) => setTimeout(r, 1));
      if (method === 'POST' && url.endsWith('/disable')) {
        users = users.map((u) => ({ ...u, status: 'disabled' }));
        return json({});
      }
      switch (url) {
        case '/api/admin/invitations':
          return json([]);
        case '/api/admin/users':
          return json(users);
        case '/api/admin/storage':
          return json(storage);
        case '/api/admin/backups':
          return json(backups);
        case '/api/admin/notice':
          return json(notice);
        case '/api/admin/metrics':
          return json(metrics);
        case '/api/admin/limits':
          return json(limits);
        case '/api/admin/status':
          return json(status);
        case '/api/admin/security/locks':
        case '/api/admin/imports':
          return json([]);
        default:
          return json({});
      }
    }),
  );
  return calls;
}

const anaRow = () =>
  waitFor(() => {
    const row = document.querySelector<HTMLTableRowElement>('tr[data-username="ana"]');
    if (!row) throw new Error('sin fila de ana');
    return row;
  });

const settle = () => act(() => new Promise((r) => setTimeout(r, 500)));

beforeAll(() => {
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});
afterEach(() => {
  vi.unstubAllGlobals();
  auth.totpEnabled = true;
});

describe('AdminPage: recargas', () => {
  it('al montar pide cada recurso una sola vez y no vuelve a pedir nada sin interacción', async () => {
    const calls = stubApi();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <AdminPage />
      </I18nextProvider>,
    );
    await anaRow();
    await settle();
    const first = [...calls].sort();
    expect(first).toEqual([
      'GET /api/admin/backups',
      'GET /api/admin/imports',
      'GET /api/admin/invitations',
      'GET /api/admin/limits',
      'GET /api/admin/metrics',
      'GET /api/admin/notice',
      'GET /api/admin/security/locks',
      'GET /api/admin/status',
      'GET /api/admin/storage',
      'GET /api/admin/users',
    ]);
    await settle();
    expect(calls).toHaveLength(first.length);
  });

  it('tras una mutación recarga explícitamente lo afectado (una vez) y vuelve a quedarse quieto', async () => {
    const calls = stubApi();
    const user = userEvent.setup();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <AdminPage />
      </I18nextProvider>,
    );
    const row = await anaRow();
    await settle();
    calls.length = 0;
    await user.click(row.querySelector('button')!);
    await waitFor(async () => expect(await anaRow()).toHaveTextContent('Deshabilitado'));
    await settle();
    expect(calls).toEqual([`POST /api/admin/users/${ANA_ID}/disable`, 'GET /api/admin/users']);
  });

  it('cambiar de idioma no vuelve a pedir datos ni pisa lo que se está editando', async () => {
    const calls = stubApi();
    const i18n = createI18n('es');
    const user = userEvent.setup();
    render(
      <I18nextProvider i18n={i18n}>
        <AdminPage />
      </I18nextProvider>,
    );
    await anaRow();
    await settle();
    calls.length = 0;
    const notice = document.querySelector<HTMLTextAreaElement>('textarea[lang="es"]')!;
    await user.clear(notice);
    await user.type(notice, 'Borrador');
    await act(() => i18n.changeLanguage('en'));
    await settle();
    expect(calls).toEqual([]);
    expect(notice).toHaveValue('Borrador');
  });

  it('junto al editor del aviso muestra los días de registros técnicos y de respaldos (D-038)', async () => {
    stubApi();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <AdminPage />
      </I18nextProvider>,
    );
    const hint = await waitFor(() => {
      const el = document.querySelector('[data-testid="notice-retention"]');
      if (!el) throw new Error('sin pista de conservación');
      return el;
    });
    expect(hint).toHaveTextContent(
      'registros técnicos: 90 días · respaldos de la BD: 14 días (configurado)',
    );
  });
});

describe('AdminPage: índice de secciones (change 23)', () => {
  it('puntos de Estado (error) y Respaldos (sin destino) con los datos ya cargados, sin peticiones extra', async () => {
    const calls = stubApi();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <AdminPage />
      </I18nextProvider>,
    );
    const index = document.querySelector('[data-testid="admin-index"]')!;
    expect(index).toHaveAttribute('aria-label', 'Secciones de administración');
    expect(index.querySelectorAll('a')).toHaveLength(8);
    await waitFor(() =>
      expect(document.querySelector('[data-testid="admin-index-dot-estado"]')).toHaveAttribute(
        'data-level',
        'error',
      ),
    );
    await waitFor(() =>
      expect(document.querySelector('[data-testid="admin-index-dot-respaldos"]')).toHaveAttribute(
        'data-level',
        'warn',
      ),
    );
    expect(document.querySelector('[data-testid="admin-index-estado"]')).toHaveTextContent(
      'Estado y seguridad (hay comprobaciones con errores)',
    );
    await settle();
    // Las mismas peticiones que sin índice: una por recurso.
    expect(calls.filter((c) => c === 'GET /api/admin/status')).toHaveLength(1);
    expect(calls.filter((c) => c === 'GET /api/admin/backups')).toHaveLength(1);
    // Los títulos de las secciones reciben el foco del índice.
    for (const id of ['status-title', 'inv-title', 'users-title', 'usage-title', 'storage-title']) {
      expect(document.getElementById(id)).toHaveAttribute('tabindex', '-1');
    }
    for (const id of ['backups-title', 'import-title', 'notice-edit-title']) {
      expect(document.getElementById(id)).toHaveAttribute('tabindex', '-1');
    }
  });

  it('un admin sin TOTP ve solo el aviso, sin índice', () => {
    auth.totpEnabled = false;
    const calls = stubApi();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <AdminPage />
      </I18nextProvider>,
    );
    expect(document.querySelector('[role="alert"]')).toBeInTheDocument();
    expect(document.querySelector('[data-testid="admin-index"]')).toBeNull();
    expect(calls).toEqual([]);
  });
});
