/**
 * Límites de uso y métricas (change 14): el admin baja en caliente a 1 las subidas simultáneas de
 * una tester (y su ancho de banda, para que las subidas se solapen); la web de la tester recibe el
 * `429 upload_concurrency`, espera el `Retry-After` y termina las dos subidas; el panel muestra las
 * métricas (tabla, gráfica de 24 h y los 429 recibidos) sin nombres de archivos.
 */
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import { E2E_ENV } from '../playwright.config';

test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-ES' });

const ROOT_PASSWORD = 'Limites-Root cauce ámbar 5521';
const TINA_PASSWORD = 'Limites-Tina sendero azul 7730';
const cspProblems: string[] = [];
let setupUrl = '';
let rootContext: BrowserContext;
let tinaContext: BrowserContext;
let root: Page;
let tina: Page;

async function newContext(browser: Browser) {
  const context = await browser.newContext({
    locale: 'es-ES',
    viewport: { width: 1440, height: 900 },
  });
  context.on('console', (msg) => {
    if (/Content Security Policy|Trusted ?Type|TrustedHTML|ERR_BLOCKED/i.test(msg.text()))
      cspProblems.push(msg.text());
  });
  context.on('weberror', (e) => cspProblems.push(`pageerror: ${e.error().message}`));
  return context;
}

async function confirmRecoveryKey(page: Page) {
  const key = (await page.getByTestId('recovery-key').textContent())!.trim();
  await page.getByLabel(/He guardado mi clave/).check();
  const label = (await page.getByText(/escribe el grupo n\.º \d/).textContent())!;
  await page
    .getByLabel(/escribe el grupo n\.º/)
    .fill(key.split('-')[Number(/n\.º (\d)/.exec(label)![1])]!);
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table usage_metrics, audit_log, sessions, invitations, blob_deletions, uploads, derivatives, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'root'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
});

test.afterAll(async () => {
  await rootContext?.close();
  await tinaContext?.close();
});

test('alta del admin y de la tester', async ({ browser }) => {
  rootContext = await newContext(browser);
  root = await rootContext.newPage();
  await root.goto(setupUrl);
  await root.getByLabel('Contraseña', { exact: true }).fill(ROOT_PASSWORD);
  await root.getByLabel('Repite la contraseña').fill(ROOT_PASSWORD);
  await root.getByLabel('He leído y acepto el aviso').check();
  await root.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(root);
  await root.getByRole('button', { name: 'Confirmar y continuar' }).click();
  const secret = (await root.getByTestId('totp-secret').getAttribute('data-secret'))!;
  await root
    .getByLabel('Código de verificación')
    .fill(new TOTP({ secret: Secret.fromBase32(secret) }).generate());
  await root.getByRole('button', { name: 'Activar y terminar' }).click();
  await expect(root.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });

  await root.goto('/admin');
  await root.getByRole('button', { name: 'Crear invitación' }).click();
  const inviteUrl = await root.getByTestId('one-time-link').inputValue();

  tinaContext = await newContext(browser);
  tina = await tinaContext.newPage();
  await tina.goto(inviteUrl);
  await tina.getByLabel('Nombre de usuario').fill('tina');
  await tina.getByLabel('Contraseña', { exact: true }).fill(TINA_PASSWORD);
  await tina.getByLabel('Repite la contraseña').fill(TINA_PASSWORD);
  await tina.getByLabel('He leído y acepto el aviso').check();
  await tina.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(tina);
  await tina.getByRole('button', { name: 'Confirmar y continuar' }).click();
  // Tras registrarse por invitación se abren los primeros pasos (change 15).
  await tina.getByTestId('welcome-start').click();
  await expect(tina.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
});

test('el admin baja en caliente las subidas simultáneas de tina a 1', async () => {
  await root.goto('/admin');
  const row = root.locator('[data-testid="usage-row"][data-usage-user="tina"]');
  await expect(row).toBeVisible({ timeout: 30_000 });
  await row.getByRole('button', { name: 'Límites' }).click();
  const dialog = root.getByTestId('user-limits-dialog');
  await dialog.getByLabel('Modo de Subidas simultáneas').selectOption('custom');
  await dialog.locator('fieldset[data-limit="uploadConcurrency"]').getByLabel('Valor').fill('1');
  // 2 Mbps de subida: cada archivo tarda lo suficiente para que las dos subidas se solapen.
  await dialog.getByLabel('Modo de Ancho de banda de subida').selectOption('custom');
  await dialog.locator('fieldset[data-limit="uploadBytesPerSec"]').getByLabel('Valor').fill('2');
  await dialog.getByRole('button', { name: 'Guardar límites' }).click();
  await expect(dialog).toBeHidden();
  await expect(row.getByTestId('override-badge')).toBeVisible();
});

test('la web de tina respeta el 429 y termina las dos subidas', async () => {
  const limited: { code: string; retryAfter: string | null }[] = [];
  tina.on('response', async (res) => {
    if (res.status() === 429 && res.url().includes('/chunks')) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      limited.push({ code: body.error ?? '', retryAfter: await res.headerValue('retry-after') });
    }
  });
  await tina.goto('/');
  await expect(tina.getByTestId('current-user')).toBeVisible({ timeout: 30_000 });
  const chooser = tina.waitForEvent('filechooser');
  await tina.getByTestId('new-button').click();
  await tina.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (
    await chooser
  ).setFiles([
    { name: 'uno.bin', mimeType: 'application/octet-stream', buffer: randomBytes(700_000) },
    { name: 'dos.bin', mimeType: 'application/octet-stream', buffer: randomBytes(700_000) },
  ]);
  await expect(tina.locator('[data-testid="upload-task"][data-waiting="true"]')).toHaveCount(1, {
    timeout: 30_000,
  });
  await expect(tina.locator('[data-testid="upload-task"][data-status="done"]')).toHaveCount(2, {
    timeout: 60_000,
  });
  expect(limited.length).toBeGreaterThan(0);
  expect(limited[0]).toEqual({ code: 'upload_concurrency', retryAfter: '2' });
  await expect(tina.locator('[data-testid="drive-item"][data-name="uno.bin"]')).toBeVisible();
  await expect(tina.locator('[data-testid="drive-item"][data-name="dos.bin"]')).toBeVisible();
});

test('el panel de métricas muestra el uso de tina sin nombres de archivos', async () => {
  await root.goto('/admin');
  const admin = root.getByTestId('usage-admin');
  await expect(admin).toBeVisible();
  const row = admin.locator('[data-testid="usage-row"][data-usage-user="tina"]');
  await expect(row).toBeVisible({ timeout: 30_000 });
  await expect(row.getByTestId('usage-limited')).not.toHaveText('0');
  await expect(admin.getByTestId('usage-chart').locator('rect')).toHaveCount(48);
  await expect(admin).not.toContainText('uno.bin');
  await expect(admin).not.toContainText('dos.bin');
  // Ordenar por 429 (descendente) deja a tina arriba.
  await admin.getByRole('button', { name: /^429/ }).click();
  await expect(admin.getByTestId('usage-row').first()).toHaveAttribute('data-usage-user', 'tina');
  expect(cspProblems).toEqual([]);
});
