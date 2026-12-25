import { UPSTREAM_SOURCE_URL } from '@fers-drive/shared';
import { render, screen } from '@testing-library/react';
import { I18nextProvider } from 'react-i18next';
import { MemoryRouter } from 'react-router';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createI18n } from '../i18n';
import { AboutPage } from './About';

const about = { version: '0.1.0', license: 'AGPL-3.0-or-later', sourceUrl: null as string | null };

vi.mock('../api', () => ({
  get: vi.fn(async (path: string) => {
    if (path === '/api/about') return { ...about };
    if (path === '/api/notice') return { es: 'Aviso', en: 'Notice' };
    throw new Error(`unexpected ${path}`);
  }),
}));

function renderAbout() {
  return render(
    <I18nextProvider i18n={createI18n('es')}>
      <MemoryRouter>
        <AboutPage />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

// AGPLv3 §13 (change 19): la página ofrece siempre un enlace al código fuente.
describe('AboutPage source code', () => {
  beforeEach(() => {
    about.sourceUrl = null;
  });

  it('links to the instance source when FD_SOURCE_URL is set', async () => {
    about.sourceUrl = 'https://git.example.com/drive';
    renderAbout();
    const link = await screen.findByRole('link', { name: 'Código fuente de esta instancia' });
    expect(link).toHaveAttribute('href', 'https://git.example.com/drive');
    expect(screen.queryByText(/versión modificada/)).toBeNull();
  });

  it('falls back to the unmodified upstream source with a notice for modified versions', async () => {
    renderAbout();
    const link = await screen.findByRole('link', {
      name: "Código fuente de Fer's Drive (versión sin modificar)",
    });
    expect(link).toHaveAttribute('href', `${UPSTREAM_SOURCE_URL}/tree/v0.1.0`);
    expect(screen.getByTestId('about-source')).toHaveTextContent(/FD_SOURCE_URL/);
  });
});
