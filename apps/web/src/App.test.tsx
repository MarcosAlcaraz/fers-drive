import { DEFAULT_BRAND, buildInstanceInfo } from '@fers-drive/shared';
import { render, screen, waitFor } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { App } from './App';
import { createI18n } from './i18n';

function renderApp(loadInstance: Parameters<typeof App>[0]['loadInstance']) {
  return render(
    <I18nextProvider i18n={createI18n('es')}>
      <MemoryRouter initialEntries={['/']}>
        <App
          loadInstance={loadInstance}
          restore={async () => null}
          checkBrowser={async () => ({ critical: [], warnings: [] })}
        />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

describe('App', () => {
  it('applies the instance brand and keeps the credits', async () => {
    const info = buildInstanceInfo({ ...DEFAULT_BRAND, name: 'Nube Familiar', color: '#7c3aed' });
    renderApp(async () => info);
    await waitFor(() => {
      expect(screen.getByTestId('brand-name')).toHaveTextContent('Nube Familiar');
      expect(document.documentElement.style.getPropertyValue('--fd-brand')).toBe('#7c3aed');
    });
    expect(screen.getByTestId('credits')).toHaveTextContent("Hecho con Fer's Drive");
  });

  it('sends anonymous visitors to the login page', async () => {
    renderApp(async () => buildInstanceInfo(DEFAULT_BRAND));
    expect(await screen.findByRole('heading', { level: 1, name: 'Iniciar sesión' })).toBeVisible();
    expect(screen.getByLabelText('Nombre de usuario')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: '¿Olvidaste tu contraseña?' })).toHaveAttribute(
      'href',
      '/recover',
    );
  });

  it('falls back to the build brand when the API fails', async () => {
    renderApp(async () => {
      throw new Error('offline');
    });
    expect(
      await screen.findByText(
        'No se pudo cargar la configuración de la instancia; se muestran los valores por defecto.',
      ),
    ).toBeInTheDocument();
    expect(screen.getByTestId('brand-name')).toHaveTextContent(DEFAULT_BRAND.name);
    expect(screen.getByTestId('credits')).toBeVisible();
  });
});
