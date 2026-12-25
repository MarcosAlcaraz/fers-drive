import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { BrowserCheck } from '../support/BrowserCheck';
import { MaintenanceScreen } from './Maintenance';
import { Turnstile, parseTurnstileMessage } from './Turnstile';

const wrap = (ui: React.ReactNode) =>
  render(
    <I18nextProvider i18n={createI18n('es')}>
      <MemoryRouter>{ui}</MemoryRouter>
    </I18nextProvider>,
  );

function post(source: MessageEventSource | null, origin: string, data: unknown) {
  window.dispatchEvent(new MessageEvent('message', { source, origin, data }));
}

describe('Turnstile', () => {
  it('origen dedicado: iframe en ese origen y solo acepta mensajes de su ventana y su origen', () => {
    const onToken = vi.fn();
    wrap(
      <Turnstile siteKey="site" origin="https://t.example.test" action="login" onToken={onToken} />,
    );
    const frame = document.querySelector<HTMLIFrameElement>('iframe.fd-turnstile')!;
    expect(frame.getAttribute('src')).toMatch(/^https:\/\/t\.example\.test\/turnstile\.html#/);
    expect(frame.getAttribute('src')).toContain(`origin=${encodeURIComponent(location.origin)}`);
    expect(frame.getAttribute('src')).toContain('action=login');
    expect(frame.getAttribute('sandbox')).toBe('allow-scripts allow-same-origin');
    const win = frame.contentWindow!;
    post(win, location.origin, { type: 'fd-turnstile', token: 'a' }); // origen de la app: no
    post(window, 'https://t.example.test', { type: 'fd-turnstile', token: 'b' }); // otra ventana
    post(win, 'https://t.example.test', { type: 'otro', token: 'c' }); // otro tipo
    expect(onToken).not.toHaveBeenCalled();
    post(win, 'https://t.example.test', { type: 'fd-turnstile', token: 'ok' });
    expect(onToken).toHaveBeenCalledWith('ok');
    post(win, 'https://t.example.test', { type: 'fd-turnstile', token: null });
    expect(onToken).toHaveBeenLastCalledWith(null);
  });

  it('modo de compatibilidad: documento del propio origen', () => {
    const onToken = vi.fn();
    wrap(<Turnstile siteKey="site" action="login" onToken={onToken} />);
    const frame = document.querySelector<HTMLIFrameElement>('iframe.fd-turnstile')!;
    expect(frame.getAttribute('src')).toMatch(/^\/turnstile\.html#/);
    post(frame.contentWindow, 'https://t.example.test', { type: 'fd-turnstile', token: 'x' });
    expect(onToken).not.toHaveBeenCalled();
    post(frame.contentWindow, location.origin, { type: 'fd-turnstile', token: 'x' });
    expect(onToken).toHaveBeenCalledWith('x');
  });

  it('parseTurnstileMessage descarta tokens raros', () => {
    expect(parseTurnstileMessage(null)).toBeNull();
    expect(parseTurnstileMessage({ type: 'fd-turnstile', token: 'x'.repeat(5000) })).toEqual({
      token: null,
    });
    expect(parseTurnstileMessage({ type: 'fd-turnstile', token: 42 })).toEqual({ token: null });
  });
});

describe('BrowserCheck', () => {
  it('bloquea la app si falta algo crítico', async () => {
    wrap(
      <BrowserCheck check={async () => ({ critical: ['webcrypto'], warnings: [] })}>
        <p>contenido</p>
      </BrowserCheck>,
    );
    expect(await screen.findByTestId('browser-blocked')).toHaveTextContent('WebCrypto');
    expect(screen.queryByText('contenido')).toBeNull();
  });

  it('avisa sin bloquear y el aviso se puede cerrar', async () => {
    sessionStorage.clear();
    wrap(
      <BrowserCheck check={async () => ({ critical: [], warnings: ['private_mode'] })}>
        <p>contenido</p>
      </BrowserCheck>,
    );
    const banner = await screen.findByTestId('browser-warning');
    expect(banner).toHaveTextContent('ventana privada');
    expect(screen.getByText('contenido')).toBeVisible();
    screen.getByRole('button', { name: 'Entendido' }).click();
    await waitFor(() => expect(screen.queryByTestId('browser-warning')).toBeNull());
  });
});

describe('MaintenanceScreen', () => {
  it('muestra el mensaje del admin o el genérico', () => {
    const { unmount } = wrap(<MaintenanceScreen message={{ es: 'Vuelvo a las 18:00', en: '' }} />);
    expect(screen.getByTestId('maintenance')).toHaveTextContent('Vuelvo a las 18:00');
    unmount();
    wrap(<MaintenanceScreen message={null} />);
    expect(screen.getByTestId('maintenance')).toHaveTextContent('Tus archivos siguen a salvo');
  });
});
