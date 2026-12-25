import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { RecoveryKeyStep, emergencyKit, recoveryGroups } from './RecoveryKeyStep';

const KEY = 'FDRK-ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789';

describe('RecoveryKeyStep', () => {
  it('solo continúa tras marcar «guardada» y teclear el grupo pedido', async () => {
    const onConfirmed = vi.fn();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <RecoveryKeyStep
          recoveryKey={KEY}
          username="ana"
          appName="Fer's Drive"
          onConfirmed={onConfirmed}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('recovery-key')).toHaveTextContent(KEY);
    const submit = screen.getByRole('button', { name: 'Confirmar y continuar' });
    expect(submit).toBeDisabled();
    await userEvent.click(screen.getByLabelText(/He guardado/));
    const input = screen.getByLabelText(/escribe el grupo n\.º (\d)/);
    const n = Number(/n\.º (\d)/.exec(document.body.textContent ?? '')![1]);
    await userEvent.type(input, 'ZZZZ');
    await userEvent.click(submit);
    expect(onConfirmed).not.toHaveBeenCalled();
    expect(screen.getByText('Ese grupo no coincide. Revisa tu clave.')).toBeVisible();
    await userEvent.clear(input);
    await userEvent.type(input, recoveryGroups(KEY)[n - 1]!.toLowerCase());
    await userEvent.click(submit);
    expect(onConfirmed).toHaveBeenCalledOnce();
  });

  it('el kit de emergencia contiene la clave y el usuario', () => {
    const text = emergencyKit({
      appName: 'Nube',
      username: 'ana',
      recoveryKey: KEY,
      url: 'https://x.test',
      date: '2026-12-24',
      t: (k, v) => `${k}${v ? JSON.stringify(v) : ''}`,
    });
    expect(text).toContain(KEY);
    expect(text).toContain('ana');
    expect(recoveryGroups(KEY)).toHaveLength(8);
  });
});
