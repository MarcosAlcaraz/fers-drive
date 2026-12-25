import { ATTRIBUTION } from '@fers-drive/shared';
import { act, render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { createI18n } from '../i18n';
import { Credits } from './Credits';

describe('Credits', () => {
  it('shows the Spanish attribution linking to the author', () => {
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <MemoryRouter>
          <Credits />
        </MemoryRouter>
      </I18nextProvider>,
    );
    const link = screen.getByRole('link', {
      name: "Hecho con Fer's Drive · por Fernando Alcaraz",
    });
    expect(link).toHaveAttribute('href', ATTRIBUTION.url);
    expect(link).toHaveAttribute('href', 'https://github.com/MarcosAlcaraz');
    expect(link).toHaveAttribute('rel', expect.stringContaining('noopener'));
  });

  it('links to the source code from every page (AGPLv3 §13)', () => {
    render(
      <I18nextProvider i18n={createI18n('es')}>
        <MemoryRouter>
          <Credits />
        </MemoryRouter>
      </I18nextProvider>,
    );
    expect(screen.getByRole('link', { name: 'Código fuente' })).toHaveAttribute(
      'href',
      '/about#source',
    );
  });

  it('translates to English', async () => {
    const i18n = createI18n('es');
    render(
      <I18nextProvider i18n={i18n}>
        <MemoryRouter>
          <Credits />
        </MemoryRouter>
      </I18nextProvider>,
    );
    await act(() => i18n.changeLanguage('en'));
    expect(
      screen.getByRole('link', { name: "Made with Fer's Drive · by Fernando Alcaraz" }),
    ).toBeVisible();
  });
});
