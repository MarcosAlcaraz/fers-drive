/**
 * Turnstile real (claves de prueba públicas de Cloudflare) en su documento propio dentro de un
 * iframe con sandbox: el script del iframe y el de Cloudflare cargan, el token llega a la página
 * por postMessage y el servidor lo valida contra Cloudflare. Sin violaciones de CSP ni recursos
 * bloqueados (p. ej. por Cross-Origin-Resource-Policy). Con `sandbox="allow-scripts"` (origen
 * opaco) esta prueba falla: el iframe anidado de Cloudflare hereda el sandbox (origen `null`).
 */
import { expect, test } from '@playwright/test';
import { E2E_TURNSTILE, E2E_TURNSTILE_URL } from '../playwright.config';

test.skip(!E2E_TURNSTILE, 'FD_E2E_TURNSTILE=0: sin salida a challenges.cloudflare.com');
test.use({ locale: 'es-ES', baseURL: E2E_TURNSTILE_URL });

test('login con Turnstile en un iframe con sandbox', async ({ page }) => {
  const problems: string[] = [];
  const ownAssets = new Map<string, number>();
  page.on('console', (msg) => {
    if (
      /Content Security Policy|Trusted ?Type|TrustedScript|TrustedHTML|blocked|ERR_BLOCKED/i.test(
        msg.text(),
      )
    )
      problems.push(msg.text());
  });
  page.on('requestfailed', (request) => {
    if (request.url().startsWith(E2E_TURNSTILE_URL))
      problems.push(`${request.url()}: ${request.failure()?.errorText}`);
  });
  page.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (path === '/turnstile.js' || path === '/turnstile.css')
      ownAssets.set(path, response.status());
  });

  await page.goto('/login');
  const frame = page.frameLocator('iframe.fd-turnstile');
  await expect(page.locator('iframe.fd-turnstile')).toHaveAttribute(
    'sandbox',
    'allow-scripts allow-same-origin',
  );
  await page.getByLabel('Nombre de usuario').fill('nadie');
  await page.getByLabel('Contraseña', { exact: true }).fill('una contraseña cualquiera');
  const submit = page.getByRole('button', { name: 'Entrar' });
  // El botón se habilita cuando el iframe entrega el token de Cloudflare.
  await expect(submit).toBeEnabled({ timeout: 45_000 });
  expect(await frame.locator('#widget').count()).toBe(1);
  expect(ownAssets.get('/turnstile.js')).toBe(200);
  expect(ownAssets.get('/turnstile.css')).toBe(200);

  const login = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
  await submit.click();
  // Turnstile aceptado por el servidor: la respuesta es la de credenciales, no turnstile_failed.
  expect(await (await login).json()).toEqual({ error: 'invalid_credentials' });
  await expect(page.getByRole('alert')).toHaveText('Usuario o contraseña incorrectos.');
  expect(problems).toEqual([]);
});
