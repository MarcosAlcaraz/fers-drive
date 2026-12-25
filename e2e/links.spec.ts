/**
 * Enlaces públicos y solicitudes de archivos (change 11): alicia crea un enlace a una carpeta, un
 * visitante sin cuenta (otro navegador) la abre y descarga; un enlace con contraseña; revocar
 * corta el acceso; una solicitud recibe dos archivos de alguien sin cuenta que alicia ve y
 * descarga, y con la cuota agotada el remitente recibe un aviso sin cifras.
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

const PASSWORD = 'Enlaces-Alicia pino claro 7731';
const FOLDER = 'Para compartir';
const cspProblems: string[] = [];
const requests: string[] = [];
let setupUrl = '';
let aliciaContext: BrowserContext;
let alicia: Page;
let folderId = '';
let firstLink = '';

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
  // Ninguna petición lleva el secreto del fragmento.
  context.on('request', (r) => requests.push(`${r.url()} ${r.headers()['referer'] ?? ''}`));
  return context;
}

/** Visitante sin cuenta: contexto nuevo, sin cookies ni datos de alicia. */
async function visitor(browser: Browser) {
  const context = await newContext(browser);
  const page = await context.newPage();
  await page.addInitScript(() => localStorage.setItem('fd.saveMode', 'blob'));
  return { context, page };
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

async function uploadText(page: Page, name: string, content: string) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  await expect(
    page.locator(`[data-testid="upload-task"][data-name="${name}"][data-status="done"]`),
  ).toHaveCount(1, { timeout: 30_000 });
}

async function downloadText(page: Page, action: () => Promise<void>): Promise<string> {
  const pending = page.waitForEvent('download');
  await action();
  return readFileSync((await (await pending).path())!, 'utf8');
}

async function shareDialog() {
  await home(alicia);
  await item(alicia, FOLDER).click({ button: 'right' });
  await alicia.getByTestId('context-menu').getByRole('menuitem', { name: 'Compartir' }).click();
  return alicia.getByTestId('share-dialog');
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table audit_log, sessions, invitations, blob_deletions, uploads, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'alicia'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
});

test.afterAll(async () => {
  await aliciaContext?.close();
});

test('alta de alicia y carpeta con un archivo', async ({ browser }) => {
  aliciaContext = await newContext(browser);
  alicia = await aliciaContext.newPage();
  await alicia.goto(setupUrl);
  await alicia.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
  await alicia.getByLabel('Repite la contraseña').fill(PASSWORD);
  await alicia.getByLabel('He leído y acepto el aviso').check();
  await alicia.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(alicia);
  await alicia.getByRole('button', { name: 'Confirmar y continuar' }).click();
  const secret = (await alicia.getByTestId('totp-secret').getAttribute('data-secret'))!;
  await alicia
    .getByLabel('Código de verificación')
    .fill(new TOTP({ secret: Secret.fromBase32(secret) }).generate());
  await alicia.getByRole('button', { name: 'Activar y terminar' }).click();
  await expect(alicia.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await alicia.evaluate(() => localStorage.setItem('fd.saveMode', 'blob'));
  await alicia.getByTestId('new-button').click();
  await alicia.getByRole('menuitem', { name: 'Carpeta nueva' }).click();
  await alicia.keyboard.type(FOLDER);
  await alicia.getByRole('button', { name: 'Crear' }).click();
  await item(alicia, FOLDER).dblclick();
  await expect(alicia).toHaveURL(/\/folders\//);
  folderId = /\/folders\/([^/?#]+)/.exec(alicia.url())![1]!;
  await uploadText(alicia, 'informe.txt', 'contenido del informe');
});

test('enlace sin contraseña: un visitante sin cuenta abre la carpeta y descarga', async ({
  browser,
}) => {
  const dialog = await shareDialog();
  const section = dialog.getByTestId('link-section');
  await section.getByTestId('link-create').click();
  await expect(toast(alicia)).toContainText('Enlace creado');
  firstLink = await section.getByTestId('link-url').first().inputValue();
  expect(firstLink).toMatch(/\/s\/[0-9a-f-]{36}#[A-Za-z0-9_-]{43}$/);
  await dialog.getByRole('button', { name: 'Hecho' }).click();
  await expect(item(alicia, FOLDER).getByTestId('shared-indicator')).toBeVisible();

  const v = await visitor(browser);
  await v.page.goto(firstLink);
  await expect(v.page.getByTestId('public-link-title')).toContainText(FOLDER, {
    timeout: 30_000,
  });
  await expect(v.page.getByTestId('credits')).toBeVisible();
  const row = v.page.getByTestId('public-item').filter({ hasText: 'informe.txt' });
  const text = await downloadText(v.page, () => row.getByTestId('public-item-download').click());
  expect(text).toBe('contenido del informe');
  // Zip de toda la carpeta.
  const zip = v.page.waitForEvent('download');
  await v.page.getByTestId('public-download-zip').click();
  expect((await zip).suggestedFilename()).toBe(`${FOLDER}.zip`);
  await v.context.close();
  // Sin bucles de peticiones al abrir (el enlace se consulta una vez).
  expect(requests.filter((r) => /\/api\/public\/links\/[0-9a-f-]+ /.test(r)).length).toBeLessThan(
    4,
  );
  // El secreto del fragmento nunca viajó en una URL ni en un Referer.
  const secret = firstLink.split('#')[1]!;
  expect(requests.filter((r) => r.includes(secret))).toEqual([]);
});

test('enlace con contraseña: la incorrecta no abre, la correcta sí', async ({ browser }) => {
  const dialog = await shareDialog();
  const section = dialog.getByTestId('link-section');
  await section.getByTestId('link-password').fill('clave del enlace');
  await section.getByTestId('link-create').click();
  await expect(toast(alicia)).toContainText('Enlace creado');
  await expect(section.getByTestId('link-item')).toHaveCount(2);
  const url = await section.getByTestId('link-url').last().inputValue();
  expect(url).not.toBe(firstLink);
  await dialog.getByRole('button', { name: 'Hecho' }).click();

  const v = await visitor(browser);
  await v.page.goto(url);
  await v.page.getByTestId('public-link-password').fill('otra cosa');
  await v.page.getByRole('button', { name: 'Abrir' }).click();
  await expect(v.page.getByTestId('public-link-wrong')).toBeVisible({ timeout: 30_000 });
  await v.page.getByTestId('public-link-password').fill('clave del enlace');
  await v.page.getByRole('button', { name: 'Abrir' }).click();
  await expect(v.page.getByTestId('public-item')).toContainText('informe.txt', {
    timeout: 30_000,
  });
  await v.context.close();
});

test('revocar el enlace: deja de abrir y se rotan las claves', async ({ browser }) => {
  const dialog = await shareDialog();
  const section = dialog.getByTestId('link-section');
  // El primero (sin contraseña).
  const first = section.getByTestId('link-item').first();
  await expect(first.getByText('Con contraseña')).toHaveCount(0);
  await first.getByTestId('link-revoke').click();
  await expect(toast(alicia)).toContainText('Enlace revocado', { timeout: 30_000 });
  await expect(section.getByTestId('link-item')).toHaveCount(1);
  await dialog.getByRole('button', { name: 'Hecho' }).click();

  const v = await visitor(browser);
  await v.page.goto(firstLink);
  await expect(v.page.getByTestId('public-link-error')).toContainText('no existe o se revocó', {
    timeout: 30_000,
  });
  await v.context.close();
  // Alicia sigue abriendo su archivo con las claves nuevas.
  await home(alicia, `/folders/${folderId}`);
  const text = await downloadText(alicia, async () => {
    await item(alicia, 'informe.txt').click({ button: 'right' });
    await alicia.getByTestId('context-menu').getByRole('menuitem', { name: 'Descargar' }).click();
  });
  expect(text).toBe('contenido del informe');
});

test('solicitud: alguien sin cuenta sube dos archivos y alicia los ve y descarga', async ({
  browser,
}) => {
  const dialog = await shareDialog();
  const section = dialog.getByTestId('request-section');
  await section.getByTestId('request-title').fill('Fotos del viaje');
  await section.getByTestId('request-create').click();
  await expect(toast(alicia)).toContainText('Solicitud creada');
  const url = await section.getByTestId('request-url').last().inputValue();
  expect(url).toMatch(/\/r\/[0-9a-f-]{36}#[A-Za-z0-9_-]{86}$/);
  await dialog.getByRole('button', { name: 'Hecho' }).click();

  const v = await visitor(browser);
  await v.page.goto(url);
  await expect(v.page.getByTestId('public-request-title')).toHaveText('Fotos del viaje', {
    timeout: 30_000,
  });
  await v.page.getByTestId('public-request-name').fill('Ana');
  await v.page.getByTestId('public-request-files').setInputFiles([
    { name: 'uno.txt', mimeType: 'text/plain', buffer: Buffer.from('primer archivo') },
    { name: 'dos.txt', mimeType: 'text/plain', buffer: Buffer.from('segundo archivo') },
  ]);
  await v.page.getByTestId('public-request-send').click();
  await expect(v.page.locator('[data-testid="upload-row"][data-state="done"]')).toHaveCount(2, {
    timeout: 30_000,
  });
  await v.context.close();

  await home(alicia, `/folders/${folderId}`);
  await expect(item(alicia, 'uno.txt')).toBeVisible({ timeout: 30_000 });
  await expect(item(alicia, 'dos.txt')).toBeVisible();
  const text = await downloadText(alicia, async () => {
    await item(alicia, 'dos.txt').click({ button: 'right' });
    await alicia.getByTestId('context-menu').getByRole('menuitem', { name: 'Descargar' }).click();
  });
  expect(text).toBe('segundo archivo');
  // Tras abrir la carpeta, lo recibido queda aceptado con una NK nueva (epoch 1; la carpeta y su
  // archivo previo ya rotaron al revocar el enlace).
  await expect
    .poll(
      async () => {
        const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
        const [row] = await sql<{ n: number }[]>`
          select count(*)::int as n from nodes
           where wrap_kind = 'sealed_request'
              or (parent_id = ${folderId} and type = 'file' and key_epoch = 0)`;
        await sql.end();
        return row!.n;
      },
      { timeout: 30_000 },
    )
    .toBe(0);
  // El nombre del remitente se muestra como declarado por él (texto libre, sin verificar).
  await item(alicia, 'uno.txt').click();
  await alicia.getByTestId('details-toggle').click();
  await expect(alicia.getByTestId('details-list')).toContainText(
    'Ana (declarado por el remitente)',
  );
  await alicia.getByTestId('details-toggle').click();
});

test('con la cuota de alicia agotada, el remitente recibe un aviso sin cifras', async ({
  browser,
}) => {
  const dialog = await shareDialog();
  const section = dialog.getByTestId('request-section');
  await section.getByTestId('request-title').fill('Sin espacio');
  await section.getByTestId('request-create').click();
  await expect(toast(alicia)).toContainText('Solicitud creada');
  const url = await section.getByTestId('request-url').last().inputValue();
  await dialog.getByRole('button', { name: 'Hecho' }).click();
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`update users set quota_bytes = 1 where username = 'alicia'`;
  await sql.end();

  const v = await visitor(browser);
  await v.page.goto(url);
  await expect(v.page.getByTestId('public-request-title')).toHaveText('Sin espacio', {
    timeout: 30_000,
  });
  await v.page
    .getByTestId('public-request-files')
    .setInputFiles({ name: 'grande.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
  await v.page.getByTestId('public-request-send').click();
  const row = v.page.locator('[data-testid="upload-row"][data-state="error"]');
  await expect(row).toContainText('no tiene espacio suficiente', { timeout: 30_000 });
  await expect(row).not.toContainText(/\d+\s*(B|KB|MB|GB)/);
  await v.context.close();
  expect(cspProblems).toEqual([]);
});
