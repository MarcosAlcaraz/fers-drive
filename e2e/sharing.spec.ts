/**
 * Compartir con usuarios (change 10), con dos personas en navegadores distintos: alicia comparte
 * una carpeta con beto como lector, beto la ve y descarga; como editor sube un archivo; alicia le
 * quita el acceso (rotación de claves), beto deja de verla y una versión antigua sigue
 * restaurándose después de la rotación.
 */
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  type Browser,
  type BrowserContext,
  type Locator,
  type Page,
  expect,
  test,
} from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import { E2E_ENV } from '../playwright.config';

test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-ES' });

const ALICIA_PASSWORD = 'Compartir-Alicia faro verde 4418';
const BETO_PASSWORD = 'Compartir-Beto río lento 9035';
const FOLDER = 'Proyecto común';
const cspProblems: string[] = [];
let setupUrl = '';
let aliciaContext: BrowserContext;
let betoContext: BrowserContext;
let alicia: Page;
let beto: Page;
let folderId = '';

async function nextCode(secret: string): Promise<string> {
  return new TOTP({ secret: Secret.fromBase32(secret) }).generate();
}

const item = (page: Page, name: string): Locator =>
  page.locator(`[data-testid="drive-item"][data-name="${name}"]`);
const toast = (page: Page) => page.getByTestId('toast').last();

async function newContext(browser: Browser) {
  const context = await browser.newContext({
    locale: 'es-ES',
    acceptDownloads: true,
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

async function home(page: Page, path = '/') {
  await page.goto(path);
  await expect(page.getByTestId('current-user')).toBeVisible({ timeout: 30_000 });
  // Mi unidad cargada y descifrada: antes, «Nuevo» puede no tener aún carpeta de destino.
  if (path === '/') {
    await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
      timeout: 30_000,
    });
  }
}

async function uploadText(page: Page, name: string, content: string, expectDone: number) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  if (expectDone > 1) {
    await page.getByTestId('duplicate-dialog').getByRole('button', { name: 'Continuar' }).click();
  }
  await expect(
    page.locator(`[data-testid="upload-task"][data-name="${name}"][data-status="done"]`),
  ).toHaveCount(expectDone, { timeout: 30_000 });
}

async function downloadText(page: Page, action: () => Promise<void>): Promise<string> {
  const pending = page.waitForEvent('download');
  await action();
  return readFileSync((await (await pending).path())!, 'utf8');
}

async function contextMenu(page: Page, name: string) {
  await item(page, name).click({ button: 'right' });
  return page.getByTestId('context-menu');
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table audit_log, sessions, invitations, blob_deletions, uploads, file_versions, stars, node_tombstones, shares, pending_rotations, nodes, users restart identity cascade`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'alicia'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
});

test.afterAll(async () => {
  await aliciaContext?.close();
  await betoContext?.close();
});

test('alta de alicia (admin) y de beto por invitación', async ({ browser }) => {
  aliciaContext = await newContext(browser);
  alicia = await aliciaContext.newPage();
  await alicia.goto(setupUrl);
  await alicia.getByLabel('Contraseña', { exact: true }).fill(ALICIA_PASSWORD);
  await alicia.getByLabel('Repite la contraseña').fill(ALICIA_PASSWORD);
  await alicia.getByLabel('He leído y acepto el aviso').check();
  await alicia.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(alicia);
  await alicia.getByRole('button', { name: 'Confirmar y continuar' }).click();
  const secret = (await alicia.getByTestId('totp-secret').getAttribute('data-secret'))!;
  await alicia.getByLabel('Código de verificación').fill(await nextCode(secret));
  await alicia.getByRole('button', { name: 'Activar y terminar' }).click();
  await expect(alicia.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await alicia.evaluate(() => localStorage.setItem('fd.saveMode', 'blob'));

  await alicia.goto('/admin');
  await alicia.getByRole('button', { name: 'Crear invitación' }).click();
  const inviteUrl = await alicia.getByTestId('one-time-link').inputValue();

  betoContext = await newContext(browser);
  beto = await betoContext.newPage();
  await beto.goto(inviteUrl);
  await beto.getByLabel('Nombre de usuario').fill('beto');
  await beto.getByLabel('Contraseña', { exact: true }).fill(BETO_PASSWORD);
  await beto.getByLabel('Repite la contraseña').fill(BETO_PASSWORD);
  await beto.getByLabel('He leído y acepto el aviso').check();
  await beto.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(beto);
  await beto.getByRole('button', { name: 'Confirmar y continuar' }).click();
  // Tras registrarse por invitación se abren los primeros pasos (change 15).
  await beto.getByTestId('welcome-start').click();
  await expect(beto.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await beto.evaluate(() => localStorage.setItem('fd.saveMode', 'blob'));
});

test('alicia crea una carpeta con un archivo de dos versiones y la comparte con beto', async () => {
  await home(alicia);
  await alicia.getByTestId('new-button').click();
  await alicia.getByRole('menuitem', { name: 'Carpeta nueva' }).click();
  await alicia.keyboard.type(FOLDER);
  await alicia.getByRole('button', { name: 'Crear' }).click();
  await item(alicia, FOLDER).dblclick();
  await expect(alicia).toHaveURL(/\/folders\//);
  folderId = /\/folders\/([^/?#]+)/.exec(alicia.url())![1]!;
  await uploadText(alicia, 'plan.txt', 'versión uno', 1);
  await uploadText(alicia, 'plan.txt', 'versión dos', 2);

  await home(alicia);
  await (await contextMenu(alicia, FOLDER)).getByRole('menuitem', { name: 'Compartir' }).click();
  const dialog = alicia.getByTestId('share-dialog');
  await expect(dialog).toContainText(`Compartir «${FOLDER}»`);
  // Sin enumeración: un nombre inexistente da el mismo «no encontrado».
  await dialog.getByLabel('Nombre de usuario').fill('nadie');
  await dialog.getByRole('button', { name: 'Buscar' }).click();
  await expect(dialog.getByTestId('share-error')).toContainText('nombre exacto');
  await dialog.getByLabel('Nombre de usuario').fill('beto');
  await dialog.getByRole('button', { name: 'Buscar' }).click();
  const candidate = dialog.getByTestId('share-candidate');
  await expect(candidate).toContainText('beto');
  await expect(candidate.getByTestId('trust-badge')).toHaveText('Nuevo contacto');
  await expect(candidate.getByTestId('candidate-fingerprint')).toHaveText(/\w{4}/);
  await candidate.getByTestId('verify-checkbox').check();
  await expect(candidate.getByTestId('share-role')).toHaveValue('reader');
  await candidate.getByTestId('share-submit').click();
  await expect(dialog.getByTestId('share-beto')).toContainText('Huella verificada');
  await expect(dialog.getByTestId('share-beto').getByRole('combobox')).toHaveValue('reader');
  await dialog.getByRole('button', { name: 'Hecho' }).click();
  await expect(item(alicia, FOLDER).getByTestId('shared-indicator')).toBeVisible();
});

test('beto la ve en «Compartido conmigo», la abre y descarga como lector', async () => {
  await home(beto, '/shared');
  // Primera vez que ve a alicia: el grant queda pendiente hasta comparar su huella y aceptarla.
  const pending = beto.getByTestId('pending-share');
  await expect(pending).toContainText('alicia', { timeout: 30_000 });
  await expect(item(beto, FOLDER)).toHaveCount(0);
  await pending.getByTestId('accept-share').click();
  await expect(item(beto, FOLDER)).toBeVisible({ timeout: 30_000 });
  await expect(item(beto, FOLDER)).toContainText('alicia');
  await item(beto, FOLDER).dblclick();
  await expect(beto.getByTestId('crumb-shared')).toBeVisible();
  await expect(item(beto, 'plan.txt')).toBeVisible();
  const menu = await contextMenu(beto, 'plan.txt');
  await expect(menu.getByRole('menuitem', { name: 'Descargar' })).toBeVisible();
  await expect(menu.getByRole('menuitem', { name: 'Renombrar' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'Mover a la papelera' })).toHaveCount(0);
  await expect(menu.getByRole('menuitem', { name: 'Compartir' })).toHaveCount(0);
  const text = await downloadText(beto, () =>
    menu.getByRole('menuitem', { name: 'Descargar' }).click(),
  );
  expect(text).toBe('versión dos');
  // El lector no puede crear ni subir aquí.
  await beto.getByTestId('current-folder').click();
  await expect(beto.getByRole('menu')).toHaveCount(0);
});

test('como editor, beto sube un archivo a la carpeta de alicia', async () => {
  await home(alicia);
  await (await contextMenu(alicia, FOLDER)).getByRole('menuitem', { name: 'Compartir' }).click();
  const dialog = alicia.getByTestId('share-dialog');
  await dialog.getByTestId('share-beto').getByRole('combobox').selectOption('editor');
  await expect(toast(alicia)).toContainText('Rol de beto cambiado');
  await dialog.getByRole('button', { name: 'Hecho' }).click();

  await home(beto, `/folders/${folderId}`);
  await expect(item(beto, 'plan.txt')).toBeVisible({ timeout: 30_000 });
  await uploadText(beto, 'de-beto.txt', 'hola desde beto', 1);
  await expect(item(beto, 'de-beto.txt')).toBeVisible();

  await home(alicia, `/folders/${folderId}`);
  await expect(item(alicia, 'de-beto.txt')).toBeVisible({ timeout: 30_000 });
  const text = await downloadText(alicia, async () =>
    (await contextMenu(alicia, 'de-beto.txt')).getByRole('menuitem', { name: 'Descargar' }).click(),
  );
  expect(text).toBe('hola desde beto');
});

test('alicia quita el acceso: se rotan las claves y beto deja de verla', async () => {
  await home(alicia);
  await (await contextMenu(alicia, FOLDER)).getByRole('menuitem', { name: 'Compartir' }).click();
  const dialog = alicia.getByTestId('share-dialog');
  await dialog.getByRole('button', { name: 'Quitar el acceso de beto' }).click();
  await expect(toast(alicia)).toContainText('claves actualizadas', { timeout: 30_000 });
  await expect(dialog.getByTestId('share-beto')).toHaveCount(0);
  await expect(dialog.getByTestId('rotation-pending')).toHaveCount(0);
  await dialog.getByRole('button', { name: 'Hecho' }).click();
  await expect(item(alicia, FOLDER).getByTestId('shared-indicator')).toHaveCount(0);

  await home(beto, `/folders/${folderId}`);
  await expect(
    beto.getByTestId('not-found').getByRole('heading', { name: 'Carpeta no encontrada' }),
  ).toBeVisible({ timeout: 30_000 });
  await home(beto, '/shared');
  await expect(item(beto, FOLDER)).toHaveCount(0);
});

test('tras la rotación, alicia sigue abriendo todo y restaura una versión antigua', async () => {
  await home(alicia, `/folders/${folderId}`);
  await expect(item(alicia, 'plan.txt')).toBeVisible({ timeout: 30_000 });
  await item(alicia, 'plan.txt').click();
  await alicia.getByTestId('details-toggle').click();
  const versions = alicia.getByTestId('details-panel').getByTestId('version-item');
  await expect(versions).toHaveCount(2);
  await versions.nth(1).getByTestId('version-restore').click();
  await alicia
    .getByTestId('restore-version-dialog')
    .getByRole('button', { name: 'Restaurar esta versión' })
    .click();
  await expect(toast(alicia)).toContainText('Versión restaurada');
  const text = await downloadText(alicia, async () =>
    (await contextMenu(alicia, 'plan.txt')).getByRole('menuitem', { name: 'Descargar' }).click(),
  );
  expect(text).toBe('versión uno');
  await item(alicia, 'de-beto.txt').click();
  const other = await downloadText(alicia, () =>
    alicia
      .getByRole('toolbar', { name: 'Acciones de la selección' })
      .getByRole('button', { name: 'Descargar' })
      .click(),
  );
  expect(other).toBe('hola desde beto');
});

test('sin violaciones de CSP ni Trusted Types', () => {
  expect(cspProblems).toEqual([]);
});
