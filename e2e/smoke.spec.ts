import { expect, test } from '@playwright/test';

test.use({ locale: 'es-ES' });

test('shows the brand, switches to English and keeps the credits', async ({ page }) => {
  const externalRequests: string[] = [];
  page.on('request', (request) => {
    const url = new URL(request.url());
    if (url.hostname !== '127.0.0.1') externalRequests.push(request.url());
  });

  await page.goto('/');

  await expect(page.getByTestId('brand-name')).toHaveText("Fer's Drive");
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Iniciar sesión');
  const credits = page.getByRole('link', { name: "Hecho con Fer's Drive · por Fernando Alcaraz" });
  await expect(credits).toBeVisible();
  await expect(credits).toHaveAttribute('href', 'https://github.com/MarcosAlcaraz');

  await page.getByLabel('Idioma').selectOption('en');

  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');
  await expect(
    page.getByRole('link', { name: "Made with Fer's Drive · by Fernando Alcaraz" }),
  ).toBeVisible();
  await expect(page.locator('html')).toHaveAttribute('lang', 'en');

  await page.reload();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Sign in');

  // Self-contained: no fonts, icons or scripts from Google or any other third party.
  expect(externalRequests).toEqual([]);
});

test('sends the strict security headers', async ({ request }) => {
  const res = await request.get('/');
  const csp = res.headers()['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'none'");
  expect(csp).toContain("require-trusted-types-for 'script'");
  expect(res.headers()['referrer-policy']).toBe('no-referrer');
  expect(res.headers()['x-frame-options']).toBe('DENY');
});

test('applies the theme preference', async ({ page }) => {
  await page.goto('/');
  await page.getByLabel('Tema').selectOption('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
});
