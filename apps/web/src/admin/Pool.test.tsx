import type { AdminStorage, PoolPlanResponse } from '@fers-drive/shared';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { PoolHealth, STORAGE_CHOICE_DISMISSED_KEY } from './Pool';

vi.mock('../auth/flows', () => ({ reauthKey: vi.fn(async () => 'AUTHKEY') }));

// jsdom no implementa `showModal`: el diálogo se abre con el atributo.
HTMLDialogElement.prototype.showModal = function (this: HTMLDialogElement) {
  this.setAttribute('open', '');
};
HTMLDialogElement.prototype.close = function (this: HTMLDialogElement) {
  this.removeAttribute('open');
};

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';

const target = (id: string, name: string, over: Partial<AdminStorage['targets'][number]> = {}) => ({
  id,
  name,
  rootPath: `/data/${name}`,
  status: 'active' as const,
  priority: 0,
  minFreeBytes: null,
  capacityBytes: null,
  available: true,
  problem: null,
  freeBytes: 500e9,
  totalBytes: 1000e9,
  usedBytes: 2e9,
  pendingBytes: 0,
  poolMember: true,
  replicaBytes: 0,
  sharesFilesystemWith: [],
  lastVerifiedAt: null,
  lastVerify: null,
  draining: false,
  ...over,
});

const state: AdminStorage = {
  limits: { maxBytes: 150e9, minFreeBytes: 50e9 },
  usedBytes: 2e9,
  targets: [
    target(A, 'principal', {
      lastVerifiedAt: '2026-12-24T10:00:00.000Z',
      lastVerify: { checked: 4, missing: 0, corrupt: 1, repaired: 1, unreadable: 0 },
    }),
    target(B, 'usb', { available: false, problem: 'io_timeout', poolMember: false, usedBytes: 0 }),
  ],
  pool: { mode: 'mirror', copies: 2, degraded: true, missingCopies: 3, usableBytes: 400e9 },
  job: {
    id: '33333333-3333-4333-8333-333333333333',
    kind: 'apply',
    status: 'waiting',
    auto: false,
    stats: {
      scanned: 1,
      total: 4,
      moved: 0,
      copied: 1,
      removed: 0,
      repaired: 0,
      unrepaired: 0,
      failed: 0,
      bytes: 1e9,
      skipped: 2,
    },
    errorCode: 'target_unavailable',
    createdAt: '2026-12-24T10:00:00.000Z',
    updatedAt: '2026-12-24T10:00:00.000Z',
    finishedAt: null,
  },
  policy: {
    defaultQuotaBytes: 20e9,
    versionKeepCount: 10,
    versionKeepDays: 30,
    trashRetentionDays: 30,
  },
  policyGraceUntil: null,
  users: [],
};

function json(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('PoolHealth', () => {
  it('muestra modo, espejo degradado, estado por destino, verificación y trabajo en espera', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({})),
    );
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <PoolHealth data={state} onChanged={() => {}} />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('pool-mode')).toHaveTextContent('Espejo · 2 copias');
    expect(screen.getByTestId('pool-degraded')).toHaveTextContent('3 archivos');
    const rows = screen.getAllByTestId('storage-target');
    expect(within(rows[1]!).getByTestId('target-state')).toHaveTextContent('No responde');
    expect(within(rows[1]!).getByTestId('target-role')).toHaveTextContent('Aislado');
    expect(within(rows[0]!).getByTestId('target-verify')).toHaveTextContent(
      '1 dañados, 1 reparados',
    );
    expect(screen.getByTestId('storage-job')).toHaveAttribute('data-status', 'waiting');
    expect(screen.getByTestId('storage-job-progress')).toHaveTextContent(
      '1 de 4 archivos revisados',
    );
    expect(screen.getByTestId('storage-job-skipped')).toHaveTextContent('2 archivos se saltaron');
    // En espejo no se ofrece reequilibrar.
    expect(screen.queryByRole('button', { name: 'Reequilibrar' })).toBeNull();
  });

  it('asistente: diagnóstico, modo con explicación, plan con errores y aplicar con reautenticación', async () => {
    const spread: AdminStorage = {
      ...state,
      pool: { ...state.pool, mode: 'spread', degraded: false },
      job: null,
    };
    let plan: PoolPlanResponse = {
      ok: false,
      errors: ['mirror_needs_filesystems'],
      warnings: [],
      moves: { blobs: 0, bytes: 0 },
      copies: { blobs: 4, bytes: 2e9 },
      removals: { blobs: 0, bytes: 0 },
      usableBytes: 200e9,
      requiredBytes: 4e9,
    };
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        const body = init?.body ? JSON.parse(init.body as string) : undefined;
        calls.push({ url, body });
        if (url === '/api/admin/storage/wizard') {
          return json({
            candidates: [
              {
                name: 'disco2',
                path: '/storage/disco2',
                state: 'ready',
                freeBytes: 900e9,
                totalBytes: 1000e9,
                sharesFilesystemWith: [],
              },
              {
                name: 'usb',
                path: '/storage/usb',
                state: 'missing',
                freeBytes: null,
                totalBytes: null,
                sharesFilesystemWith: [],
              },
            ],
          });
        }
        if (url === '/api/admin/storage/pool/plan') return json(plan);
        if (url === '/api/admin/storage/pool') return json({ job: state.job });
        return json(spread);
      }),
    );
    const onChanged = vi.fn();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <PoolHealth data={spread} onChanged={onChanged} />
      </I18nextProvider>,
    );
    await userEvent.click(screen.getByTestId('pool-wizard-open'));
    const wizard = screen.getByTestId('pool-wizard');
    const candidates = await within(wizard).findAllByTestId('wizard-candidate');
    expect(candidates[0]).toHaveTextContent('Listo para añadir');
    expect(candidates[1]).toHaveTextContent('No existe (¿sin montar?)');
    await userEvent.click(within(wizard).getByRole('button', { name: 'Siguiente' }));
    // Repartir viene marcado (el modo actual) y recomendado.
    expect(within(wizard).getByRole('radio', { name: /Repartir por espacio libre/ })).toBeChecked();
    await userEvent.click(within(wizard).getByRole('radio', { name: /Espejo/ }));
    await userEvent.click(within(wizard).getByRole('button', { name: 'Siguiente' }));
    expect(await within(wizard).findByTestId('pool-plan-errors')).toHaveTextContent(
      'tantos discos distintos',
    );
    expect(within(wizard).getByRole('button', { name: 'Siguiente' })).toBeDisabled();
    // Volver y elegir repartir: el plan pasa.
    plan = { ...plan, ok: true, errors: [], copies: { blobs: 0, bytes: 0 } };
    await userEvent.click(within(wizard).getByRole('button', { name: 'Atrás' }));
    await userEvent.click(
      within(wizard).getByRole('radio', { name: /Repartir por espacio libre/ }),
    );
    await userEvent.click(within(wizard).getByRole('button', { name: 'Siguiente' }));
    await waitFor(() =>
      expect(within(wizard).getByTestId('pool-step-review')).toHaveAttribute('data-ok', 'true'),
    );
    await userEvent.click(within(wizard).getByRole('button', { name: 'Siguiente' }));
    await userEvent.type(
      within(wizard).getByLabelText('Tu contraseña de administrador'),
      'secreta',
    );
    await userEvent.type(within(wizard).getByLabelText('Código de verificación'), '123456');
    await userEvent.click(within(wizard).getByRole('button', { name: 'Aplicar' }));
    await waitFor(() => expect(onChanged).toHaveBeenCalled());
    const put = calls.find((c) => c.url === '/api/admin/storage/pool');
    expect(put?.body).toEqual({
      mode: 'spread',
      copies: 2,
      members: [A],
      drain: [],
      authKey: 'AUTHKEY',
      totpCode: '123456',
    });
  });

  it('discos de la raíz de discos: montado, sin montar y el comando exacto de etiquetado', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) => {
        if (url === '/api/admin/storage/wizard') {
          return json({
            disksRoot: '/disks',
            disksRootState: 'ok',
            candidates: [
              {
                name: 'disco1',
                path: '/disks/disco1',
                state: 'ready',
                freeBytes: 3900e9,
                totalBytes: 4000e9,
                sharesFilesystemWith: [],
                source: 'disk',
                mounted: true,
              },
              {
                name: 'disco2',
                path: '/disks/disco2',
                state: 'not_mounted',
                freeBytes: null,
                totalBytes: null,
                sharesFilesystemWith: [],
                source: 'disk',
                mounted: false,
              },
            ],
          });
        }
        return json(state);
      }),
    );
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <PoolHealth data={{ ...state, job: null }} onChanged={() => {}} />
      </I18nextProvider>,
    );
    await userEvent.click(screen.getByTestId('pool-wizard-open'));
    const wizard = screen.getByTestId('pool-wizard');
    const candidates = await within(wizard).findAllByTestId('wizard-candidate');
    expect(candidates[0]).toHaveTextContent('Listo para añadir');
    expect(candidates[0]).toHaveTextContent(/3\.?900 GB \/ 4\.?000 GB/);
    expect(within(candidates[0]!).getByRole('button', { name: 'Añadir' })).toBeEnabled();
    expect(candidates[1]).toHaveTextContent('Sin montar (disco desconectado)');
    expect(within(candidates[1]!).queryByRole('button', { name: 'Añadir' })).toBeNull();
    // El siguiente nombre libre, y el comando sigue lo que escribe el admin.
    const cmd = within(wizard).getByTestId('disk-label-command');
    expect(cmd).toHaveTextContent('sudo fd-disk label /dev/sdX1 disco3');
    const input = within(wizard).getByLabelText('Nombre del disco');
    await userEvent.clear(input);
    await userEvent.type(input, 'pool1');
    expect(cmd).toHaveTextContent('sudo fd-disk label /dev/sdX1 pool1');
    expect(within(wizard).getByTestId('disk-allow-command')).toHaveTextContent(
      'sudo fd-disk allow /dev/sdX1',
    );
    // Como mucho 9 caracteres (lo que cabe en una etiqueta ext4 tras FDRIVE-).
    expect(input).toHaveAttribute('maxLength', '9');
  });

  it('sin raíz de discos: instrucciones cortas del instalador del host', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string) =>
        url === '/api/admin/storage/wizard'
          ? json({ candidates: [], disksRoot: null, disksRootState: null })
          : json(state),
      ),
    );
    render(
      <I18nextProvider i18n={createI18n('en')}>
        <PoolHealth data={{ ...state, job: null }} onChanged={() => {}} />
      </I18nextProvider>,
    );
    await userEvent.click(screen.getByTestId('pool-wizard-open'));
    const setup = await screen.findByTestId('disks-setup');
    expect(setup).toHaveTextContent('sudo deploy/host/install-disks.sh');
    expect(setup).toHaveTextContent('sudo fd-disk label /dev/sdX1 disco1');
    expect(setup).toHaveTextContent('sudo fd-disk allow /dev/sdX1');
    expect(setup).toHaveTextContent('Plug it in');
  });

  it('aviso «elige dónde guardar» solo en una instalación nueva, y se puede descartar', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => json({ candidates: [], disksRoot: null, disksRootState: null })),
    );
    const fresh: AdminStorage = {
      ...state,
      usedBytes: 0,
      job: null,
      targets: [target(A, 'principal', { rootPath: '/data/storage', usedBytes: 0 })],
    };
    const { unmount } = render(
      <I18nextProvider i18n={createI18n('es')}>
        <PoolHealth data={fresh} onChanged={() => {}} />
      </I18nextProvider>,
    );
    const card = screen.getByTestId('storage-choice');
    expect(card).toHaveTextContent('/data/storage');
    await userEvent.click(within(card).getByRole('button', { name: 'Elegir disco' }));
    expect(screen.getByTestId('pool-wizard')).toBeInTheDocument();
    await userEvent.click(
      within(screen.getByTestId('storage-choice')).getByRole('button', {
        name: 'Seguir con la ruta por defecto',
      }),
    );
    expect(screen.queryByTestId('storage-choice')).toBeNull();
    expect(localStorage.getItem(STORAGE_CHOICE_DISMISSED_KEY)).toBe('1');
    unmount();
    localStorage.clear();
    // Una instancia con datos (producción) no lo ve nunca.
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <PoolHealth
          data={{ ...state, job: null, targets: [target(A, 'principal')] }}
          onChanged={() => {}}
        />
      </I18nextProvider>,
    );
    expect(screen.queryByTestId('storage-choice')).toBeNull();
  });
});
