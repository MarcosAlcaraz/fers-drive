/**
 * Turnstile en un origen dedicado (change 15, `FD_TURNSTILE_ORIGIN`): la app en 127.0.0.1 y el
 * documento del widget en `localhost` (mismo proceso, otro origen). Con las claves de prueba
 * públicas de Cloudflare: el widget carga, el token llega por postMessage (comprobando origen y
 * ventana), el servidor lo valida y el documento del widget no puede tocar la página.
 */
import { expect, test } from '@playwright/test';
import {
  E2E_TURNSTILE,
  E2E_TURNSTILE_ORIGIN,
  E2E_TURNSTILE_ORIGIN_APP,
} from '../playwright.config';

test.skip(!E2E_TURNSTILE, 'FD_E2E_TURNSTILE=0: sin salida a challenges.cloudflare.com');
test.use({ locale: 'es-ES', baseURL: E2E_TURNSTILE_ORIGIN_APP });

test('el origen dedicado solo sirve el widget y la app ya no lo sirve', async ({ request }) => {
  expect((await request.get(`${E2E_TURNSTILE_ORIGIN}/turnstile.html`)).status()).toBe(200);
  const doc = await request.get(`${E2E_TURNSTILE_ORIGIN}/turnstile.html`);
  expect(doc.headers()['content-security-policy']).toContain(
    `frame-ancestors ${E2E_TURNSTILE_ORIGIN_APP}`,
  );
  for (const path of ['/', '/api/health', '/api/auth/config', '/sw.js']) {
    expect((await request.get(`${E2E_TURNSTILE_ORIGIN}${path}`)).status(), path).toBe(404);
  }
  expect((await request.get(`${E2E_TURNSTILE_ORIGIN_APP}/turnstile.html`)).status()).toBe(404);
  const index = await request.get(`${E2E_TURNSTILE_ORIGIN_APP}/`);
  expect(index.headers()['content-security-policy']).toContain(`frame-src ${E2E_TURNSTILE_ORIGIN}`);
});

// Un solo 404 en su lista de precarga impide instalarlo: sin él no hay vídeo por streaming.
test('el Service Worker se instala y controla la página', async ({ page }) => {
  await page.goto('/login');
  await expect
    .poll(() => page.evaluate(() => navigator.serviceWorker.controller?.state), { timeout: 20_000 })
    .toBe('activated');
});

test('login con Turnstile aislado en otro origen', async ({ page }) => {
  const problems: string[] = [];
  page.on('console', (msg) => {
    if (
      /Content Security Policy|Trusted ?Type|TrustedScript|TrustedHTML|blocked|ERR_BLOCKED/i.test(
        msg.text(),
      )
    )
      problems.push(msg.text());
  });
  page.on('requestfailed', (request) => {
    const url = request.url();
    if (url.startsWith(E2E_TURNSTILE_ORIGIN) || url.startsWith(E2E_TURNSTILE_ORIGIN_APP))
      problems.push(`${url}: ${request.failure()?.errorText}`);
  });

  await page.goto('/login');
  const iframe = page.locator('iframe.fd-turnstile');
  await expect(iframe).toHaveAttribute(
    'src',
    new RegExp(`^${E2E_TURNSTILE_ORIGIN}/turnstile\\.html#`),
  );
  await expect(iframe).toHaveAttribute('data-origin', 'dedicated');
  await page.getByLabel('Nombre de usuario').fill('nadie');
  await page.getByLabel('Contraseña', { exact: true }).fill('una contraseña cualquiera');
  const submit = page.getByRole('button', { name: 'Entrar' });
  await expect(submit).toBeEnabled({ timeout: 45_000 });

  // El documento del widget es de otro origen: no alcanza el DOM ni el almacenamiento de la app.
  const frame = page.frames().find((f) => f.url().startsWith(E2E_TURNSTILE_ORIGIN))!;
  expect(frame).toBeTruthy();
  const reach = await frame.evaluate(() => {
    try {
      return String(window.parent.document.title);
    } catch {
      return 'blocked';
    }
  });
  expect(reach).toBe('blocked');
  expect(await frame.evaluate(() => location.origin)).toBe(E2E_TURNSTILE_ORIGIN);

  const login = page.waitForResponse((r) => r.url().endsWith('/api/auth/login'));
  await submit.click();
  expect(await (await login).json()).toEqual({ error: 'invalid_credentials' });
  await expect(page.getByRole('alert')).toHaveText('Usuario o contraseña incorrectos.');
  expect(problems).toEqual([]);
});
