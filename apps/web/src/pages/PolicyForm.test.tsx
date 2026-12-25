import type { StoragePolicy } from '@fers-drive/shared';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { PolicyForm } from './Admin';

vi.mock('../auth/flows', () => ({ reauthKey: vi.fn(async () => 'AUTHKEY') }));

const policy: StoragePolicy = {
  defaultQuotaBytes: 20_000_000_000,
  versionKeepCount: 10,
  versionKeepDays: 30,
  trashRetentionDays: 30,
};

beforeAll(() => {
  // jsdom no implementa `showModal`.
  HTMLDialogElement.prototype.showModal = function showModal(this: HTMLDialogElement) {
    this.setAttribute('open', '');
  };
  HTMLDialogElement.prototype.close = function close(this: HTMLDialogElement) {
    this.removeAttribute('open');
  };
});
afterEach(() => vi.unstubAllGlobals());

function setup() {
  const bodies: Record<string, unknown>[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body ?? '{}')));
      return new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } });
    }),
  );
  const onSaved = vi.fn();
  render(
    <I18nextProvider i18n={createI18n('es')}>
      <PolicyForm policy={policy} graceUntil={null} onSaved={onSaved} />
    </I18nextProvider>,
  );
  return { bodies, onSaved };
}

describe('PolicyForm', () => {
  it('relajar la política o cambiar la cuota a «sin límite» guarda sin pedir credenciales', async () => {
    const { bodies, onSaved } = setup();
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText('Tipo de cuota por defecto'), 'unlimited');
    const trash = screen.getByLabelText('Días en la papelera antes de eliminarse');
    await user.clear(trash);
    await user.type(trash, '60');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(bodies).toEqual([
      {
        defaultQuotaBytes: null,
        versionKeepCount: 10,
        versionKeepDays: 30,
        trashRetentionDays: 60,
      },
    ]);
    expect(screen.queryByTestId('stricter-policy-dialog')).toBeNull();
  });

  it('endurecerla pide confirmación con contraseña y TOTP y explica el efecto', async () => {
    const { bodies, onSaved } = setup();
    const user = userEvent.setup();
    const trash = screen.getByLabelText('Días en la papelera antes de eliminarse');
    await user.clear(trash);
    await user.type(trash, '1');
    await user.click(screen.getByRole('button', { name: 'Guardar política' }));
    const dialog = await screen.findByTestId('stricter-policy-dialog');
    expect(bodies).toEqual([]);
    expect(dialog).toHaveTextContent('irreversible');
    expect(dialog).toHaveTextContent('24 horas');
    expect(dialog).toHaveTextContent('Días en la papelera antes de eliminarse: 30 → 1');
    const submit = screen.getByRole('button', { name: 'Confirmar y guardar' });
    expect(submit).toBeDisabled();
    await user.type(screen.getByLabelText('Tu contraseña de administrador'), 'secreto');
    await user.type(screen.getByLabelText('Código de verificación'), '123456');
    await user.click(submit);
    await waitFor(() => expect(onSaved).toHaveBeenCalled());
    expect(bodies).toEqual([
      {
        defaultQuotaBytes: 20_000_000_000,
        versionKeepCount: 10,
        versionKeepDays: 30,
        trashRetentionDays: 1,
        authKey: 'AUTHKEY',
        totpCode: '123456',
      },
    ]);
  });
});
