import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { I18nextProvider } from 'react-i18next';
import { describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { normalizeRecoveryKey } from '@fers-drive/crypto';
import {
  RecoveryKeyStep,
  emergencyKit,
  normalizeRecoveryGroup,
  recoveryGroups,
} from './RecoveryKeyStep';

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

  it('no confirma mientras está bloqueado (Turnstile sin token) y muestra el contenido antes del botón', async () => {
    const onConfirmed = vi.fn();
    const { rerender } = render(
      <I18nextProvider i18n={createI18n('es')}>
        <RecoveryKeyStep
          recoveryKey={KEY}
          username="ana"
          appName="Fer's Drive"
          onConfirmed={onConfirmed}
          blocked
        >
          <p>widget</p>
        </RecoveryKeyStep>
      </I18nextProvider>,
    );
    expect(screen.getByText('widget')).toBeVisible();
    await userEvent.click(screen.getByLabelText(/He guardado/));
    const n = Number(/n\.º (\d)/.exec(document.body.textContent ?? '')![1]);
    await userEvent.type(screen.getByLabelText(/escribe el grupo/), recoveryGroups(KEY)[n - 1]!);
    const submit = screen.getByRole('button', { name: 'Confirmar y continuar' });
    expect(submit).toBeDisabled();
    rerender(
      <I18nextProvider i18n={createI18n('es')}>
        <RecoveryKeyStep
          recoveryKey={KEY}
          username="ana"
          appName="Fer's Drive"
          onConfirmed={onConfirmed}
          blocked={false}
        >
          <p>widget</p>
        </RecoveryKeyStep>
      </I18nextProvider>,
    );
    await userEvent.click(screen.getByRole('button', { name: 'Confirmar y continuar' }));
    expect(onConfirmed).toHaveBeenCalledOnce();
  });

  it('acepta el grupo con O en vez de 0, I/L en vez de 1, espacios y guiones', async () => {
    // Clave con 0 y 1 en todos los grupos: así el grupo pedido, sea cual sea, admite la confusión.
    const key = 'FDRK-0A1B-1C0D-0E1F-1G0H-0J1K-1M0N-0P1Q-1R0S';
    const onConfirmed = vi.fn();
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <RecoveryKeyStep
          recoveryKey={key}
          username="ana"
          appName="Nube"
          onConfirmed={onConfirmed}
        />
      </I18nextProvider>,
    );
    await userEvent.click(screen.getByLabelText(/He guardado/));
    const label = screen.getByText(/escribe el grupo n\.º \d+ de tu clave \(sin contar «FDRK»\)/);
    const n = Number(/n\.º (\d+)/.exec(label.textContent ?? '')![1]);
    const group = recoveryGroups(key)[n - 1]!;
    // 0→o, 1→l (o I), con un espacio y un guion en medio.
    const confused = group.replace(/0/g, 'o').replace(/1/, 'l').replace(/1/, 'I');
    const input = screen.getByLabelText(/escribe el grupo n\.º/);
    await userEvent.type(input, ` ${confused.slice(0, 2)}-${confused.slice(2)} `);
    await userEvent.click(screen.getByRole('button', { name: 'Confirmar y continuar' }));
    expect(onConfirmed).toHaveBeenCalledOnce();
  });

  it('la etiqueta en inglés aclara que el prefijo FDRK no cuenta', async () => {
    render(
      <I18nextProvider i18n={createI18n('en')}>
        <RecoveryKeyStep recoveryKey={KEY} username="ana" appName="Nube" onConfirmed={vi.fn()} />
      </I18nextProvider>,
    );
    await userEvent.click(screen.getByLabelText(/I have saved/));
    expect(
      screen.getByText(/type group no\. \d of your key \(not counting «FDRK»\)/),
    ).toBeVisible();
  });

  it('normaliza los grupos igual que normalizeRecoveryKey', () => {
    const samples = [
      'FDRK-ABCD-EFGH-JKMN-PQRS-TVWX-YZ01-2345-6789',
      'fdrk 0a1b 1c0d 0e1f 1g0h 0j1k 1m0n 0p1q 1r0s',
      'oOiI-lL01-a.b_cd-E F GH-JKMN-PQRS-TVWX-YZ23',
    ];
    for (const input of samples) {
      // Sin el prefijo, el grupo normalizado concatenado es el cuerpo que devuelve la de crypto.
      const body = input.replace(/^fdrk/i, '');
      expect(normalizeRecoveryGroup(body)).toBe(normalizeRecoveryKey(input));
    }
    expect(normalizeRecoveryGroup(' o-I.l_O ')).toBe('0110');
    expect(normalizeRecoveryGroup('zzzz')).toBe('ZZZZ');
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
