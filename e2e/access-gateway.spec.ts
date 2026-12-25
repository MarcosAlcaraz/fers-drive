import {
  type IncomingMessage,
  type Server,
  type ServerResponse,
  createServer,
  request,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { type Page, expect, test } from '@playwright/test';
import { E2E_BASE_URL } from '../playwright.config';

/**
 * Pasarela de acceso simulada (como Cloudflare Access): un proxy delante de la app que, con la
 * «sesión de la pasarela» caducada, responde a todo con un 302 hacia su login en otro origen
 * (`localhost` frente a `127.0.0.1`). Comprueba que la app llega a ese login en vez de quedarse con
 * el shell en caché y errores de red (change 09, docs/despliegue.md, «Cloudflare Access»).
 */
test.use({ locale: 'es-ES' });
test.describe.configure({ mode: 'serial' });

let gateOn = false;
let proxy: Server;
let login: Server;
let proxyUrl = '';
let loginUrl = '';

function listen(server: Server): Promise<number> {
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)),
  );
}

test.beforeAll(async () => {
  login = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<!doctype html><title>Gateway login</title><h1>Gateway login</h1>');
  });
  loginUrl = `http://localhost:${await listen(login)}/login`;
  const upstream = new URL(E2E_BASE_URL);
  proxy = createServer((req: IncomingMessage, res: ServerResponse) => {
    if (gateOn) {
      res.writeHead(302, {
        location: `${loginUrl}?redirect_url=${encodeURIComponent(req.url ?? '/')}`,
      });
      res.end();
      return;
    }
    const forward = request(
      {
        host: upstream.hostname,
        port: upstream.port,
        path: req.url,
        method: req.method,
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      },
    );
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  proxyUrl = `http://127.0.0.1:${await listen(proxy)}`;
});

test.afterAll(async () => {
  await new Promise((r) => proxy?.close(r));
  await new Promise((r) => login?.close(r));
});

test.beforeEach(() => {
  gateOn = false;
});

async function loadControlledApp(page: Page) {
  await page.goto(`${proxyUrl}/`);
  await page.evaluate(async () => {
    await navigator.serviceWorker.ready;
  });
  // La primera carga no está controlada por el SW: una recarga sí.
  await page.reload();
  await expect
    .poll(() => page.evaluate(() => Boolean(navigator.serviceWorker.controller)))
    .toBe(true);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Iniciar sesión');
}

test('con el SW activo, una navegación llega al login de la pasarela', async ({ page }) => {
  await loadControlledApp(page);
  gateOn = true;
  await page.goto(`${proxyUrl}/folders/00000000-0000-4000-8000-000000000000`);
  await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/login\?redirect_url=/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Gateway login');
});

test('una llamada a la API redirigida recarga la página hasta el login', async ({ page }) => {
  await loadControlledApp(page);
  gateOn = true;
  await page.getByLabel('Nombre de usuario').fill('nadie');
  await page.getByLabel('Contraseña', { exact: true }).fill('una contraseña cualquiera');
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page).toHaveURL(/^http:\/\/localhost:\d+\/login/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Gateway login');
});

test('sin conexión, el SW sigue sirviendo el shell', async ({ page, context }) => {
  await loadControlledApp(page);
  await context.setOffline(true);
  await page.reload();
  await expect(page.getByTestId('brand-name')).toBeVisible();
  await context.setOffline(false);
});
