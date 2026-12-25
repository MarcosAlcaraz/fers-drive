/**
 * Búsqueda, Recientes y Destacados (change 12), con dos personas: alicia crea un árbol, beto le
 * comparte una carpeta; alicia busca por nombre (parcial, con y sin acentos) en todo Mi unidad y lo
 * compartido, filtra por tipo, fecha, propietario y ubicación, abre un compartido (Recientes) y
 * destaca un compartido (Destacados). Ninguna petición lleva la consulta.
 */
import { execFileSync } from 'node:child_process';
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

const ALICIA_PASSWORD = 'Buscar-Alicia faro verde 4418';
const BETO_PASSWORD = 'Buscar-Beto río lento 9035';
const SHARED = 'Proyecto común';
const problems: string[] = [];
const requestUrls: string[] = [];
let setupUrl = '';
let aliciaContext: BrowserContext;
let betoContext: BrowserContext;
let alicia: Page;
let beto: Page;

const item = (page: Page, name: string): Locator =>
  page.locator(`[data-testid="drive-item"][data-name="${name}"]`);
const names = (page: Page) =>
  page.getByTestId('drive-item').evaluateAll((els) => els.map((e) => e.getAttribute('data-name')));
const toast = (page: Page) => page.getByTestId('toast').last();
const searchBox = (page: Page) => page.getByRole('combobox', { name: 'Buscar' });
const metaRequests = () =>
  requestUrls.filter((u) => /\/api\/nodes\/[^/]+\/versions|\/derivatives\/|\/api\/blobs\//.test(u));

/** Busca desde la barra superior y abre la página de resultados. */
async function searchFor(page: Page, q: string) {
  await searchBox(page).click();
  await searchBox(page).fill(q);
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/search$/);
}

async function newContext(browser: Browser) {
  const context = await browser.newContext({
    locale: 'es-ES',
    viewport: { width: 1440, height: 900 },
  });
  context.on('console', (msg) => {
    if (/Content Security Policy|Trusted ?Type|TrustedHTML|ERR_BLOCKED/i.test(msg.text()))
      problems.push(msg.text());
  });
  context.on('weberror', (e) => problems.push(`pageerror: ${e.error().message}`));
  context.on('request', (r) => requestUrls.push(r.url()));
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

async function newFolder(page: Page, name: string) {
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Carpeta nueva' }).click();
  await page.keyboard.type(name);
  await page.getByRole('button', { name: 'Crear' }).click();
  await expect(item(page, name)).toBeVisible();
}

async function upload(page: Page, files: { name: string; mimeType: string; text: string }[]) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (await chooser).setFiles(files.map((f) => ({ ...f, buffer: Buffer.from(f.text) })));
  for (const f of files) {
    await expect(
      page.locator(`[data-testid="upload-task"][data-name="${f.name}"][data-status="done"]`),
    ).toHaveCount(1, { timeout: 30_000 });
  }
}

async function contextMenu(page: Page, name: string) {
  await item(page, name).click({ button: 'right' });
  return page.getByTestId('context-menu');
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
  await betoContext?.close();
});

test('alta de alicia y de beto', async ({ browser }) => {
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
  await alicia
    .getByLabel('Código de verificación')
    .fill(new TOTP({ secret: Secret.fromBase32(secret) }).generate());
  await alicia.getByRole('button', { name: 'Activar y terminar' }).click();
  await expect(alicia.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });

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
});

test('alicia crea su árbol y beto le comparte una carpeta', async () => {
  await home(alicia);
  await newFolder(alicia, 'Documentos');
  await item(alicia, 'Documentos').dblclick();
  await expect(alicia).toHaveURL(/\/folders\//);
  await newFolder(alicia, 'Música');
  await upload(alicia, [
    { name: 'Canción de cuna.txt', mimeType: 'text/plain', text: 'la la la' },
    { name: 'Informe año 2026.pdf', mimeType: 'application/pdf', text: '%PDF-1.4 falso' },
    { name: 'presupuesto.xlsx', mimeType: 'application/octet-stream', text: 'x' },
  ]);
  await item(alicia, 'Música').dblclick();
  await upload(alicia, [{ name: 'cancionero.txt', mimeType: 'text/plain', text: 'do re mi' }]);

  await home(beto);
  await newFolder(beto, SHARED);
  await item(beto, SHARED).dblclick();
  await upload(beto, [{ name: 'plan común.txt', mimeType: 'text/plain', text: 'plan de beto' }]);
  await home(beto);
  await (await contextMenu(beto, SHARED)).getByRole('menuitem', { name: 'Compartir' }).click();
  const dialog = beto.getByTestId('share-dialog');
  await dialog.getByLabel('Nombre de usuario').fill('alicia');
  await dialog.getByRole('button', { name: 'Buscar' }).click();
  const candidate = dialog.getByTestId('share-candidate');
  await candidate.getByTestId('verify-checkbox').check();
  await candidate.getByTestId('share-submit').click();
  await expect(dialog.getByTestId('share-alicia')).toBeVisible();
  await dialog.getByRole('button', { name: 'Hecho' }).click();

  await home(alicia, '/shared');
  const pending = alicia.getByTestId('pending-share');
  await expect(pending).toContainText('beto', { timeout: 30_000 });
  await pending.getByTestId('accept-share').click();
  await expect(item(alicia, SHARED)).toBeVisible({ timeout: 30_000 });
});

test('sugerencias mientras se escribe: parcial, sin acentos, con ruta y teclado', async () => {
  await home(alicia);
  await expect(item(alicia, 'Documentos')).toBeVisible();
  await alicia.keyboard.press('/');
  await expect(searchBox(alicia)).toBeFocused();
  await alicia.keyboard.type('CANCION');
  const suggestions = alicia.getByTestId('search-suggestion');
  await expect(suggestions).toHaveCount(2, { timeout: 30_000 });
  const song = alicia.locator('[data-testid="search-suggestion"][data-name="Canción de cuna.txt"]');
  await expect(song).toContainText('Mi unidad › Documentos');
  await expect(song.locator('mark')).toHaveText('Canción');
  // Con acento también.
  await searchBox(alicia).fill('común');
  await expect(suggestions).toHaveCount(2);
  const plan = alicia.locator('[data-testid="search-suggestion"][data-name="plan común.txt"]');
  await expect(plan).toContainText(`Compartido conmigo › ${SHARED}`);
  // Teclado: ↓ hasta la carpeta compartida e Intro la abre.
  await searchBox(alicia).fill('proyecto com');
  await expect(suggestions).toHaveCount(1);
  await alicia.keyboard.press('ArrowDown');
  await expect(suggestions.first()).toHaveAttribute('aria-selected', 'true');
  await alicia.keyboard.press('Enter');
  await expect(alicia).toHaveURL(/\/folders\//);
  await expect(item(alicia, 'plan común.txt')).toBeVisible();
});

test('página de resultados con filtros de tipo, fecha, propietario y ubicación', async () => {
  await home(alicia);
  const metaBefore = metaRequests().length;
  await alicia.keyboard.press('/');
  await alicia.keyboard.type('an');
  await alicia.keyboard.press('Enter');
  // La consulta no va en la URL (ni query ni fragmento): en el estado del historial.
  await expect(alicia).toHaveURL(/\/search$/);
  await expect(alicia.getByTestId('search-count')).toBeVisible();
  // «an»: Canción, cancionero, Informe año, plan común.
  await expect
    .poll(async () => (await names(alicia)).sort())
    .toEqual(['Canción de cuna.txt', 'Informe año 2026.pdf', 'cancionero.txt', 'plan común.txt']);
  await expect(item(alicia, 'cancionero.txt').getByTestId('item-location')).toHaveText(
    'Mi unidad › Documentos › Música',
  );

  // Mostrar resultados no pide nada por resultado (diría al servidor qué ids coinciden): ni
  // metadatos ni miniaturas, tampoco en cuadrícula.
  await alicia.getByRole('button', { name: 'Vista de cuadrícula' }).click();
  await expect(alicia.getByTestId('drive-list')).toHaveAttribute('data-layout', 'grid');
  await alicia.waitForTimeout(500);
  expect(metaRequests().length).toBe(metaBefore);
  await alicia.getByRole('button', { name: 'Vista de lista' }).click();

  await alicia.getByTestId('chip-type').click();
  await alicia.getByRole('button', { name: 'PDF', exact: true }).click();
  await expect.poll(() => names(alicia)).toEqual(['Informe año 2026.pdf']);
  await alicia.getByTestId('chip-clear').click();

  await alicia.getByTestId('chip-owner').click();
  await alicia.getByRole('button', { name: 'Otras personas' }).click();
  await expect.poll(() => names(alicia)).toEqual(['plan común.txt']);
  await alicia.getByTestId('chip-clear').click();

  await alicia.getByTestId('chip-modified').click();
  await alicia.getByRole('button', { name: 'Hoy' }).click();
  await expect.poll(async () => (await names(alicia)).length).toBe(4);
  await alicia.getByTestId('chip-modified').click();
  await alicia.getByRole('button', { name: 'Rango personalizado' }).click();
  await alicia.getByLabel('Hasta').fill('2020-01-01');
  await alicia.keyboard.press('Escape');
  await expect(alicia.getByTestId('empty-state')).toContainText('Sin resultados');
  await alicia.getByTestId('chip-clear').click();

  // La papelera va aparte.
  await searchFor(alicia, 'presupuesto');
  await expect.poll(() => names(alicia)).toEqual(['presupuesto.xlsx']);
  await item(alicia, 'presupuesto.xlsx').click();
  await alicia.keyboard.press('Delete');
  await expect(toast(alicia)).toContainText('movido a la papelera');
  await expect(alicia.getByTestId('empty-state')).toBeVisible();
  await alicia.getByTestId('chip-location').click();
  await alicia.getByRole('button', { name: 'Papelera', exact: true }).click();
  await expect.poll(() => names(alicia)).toEqual(['presupuesto.xlsx']);

  expect(metaRequests().length).toBe(metaBefore);
  // Recargar conserva la búsqueda (va en el estado del historial).
  await alicia.reload();
  await expect.poll(() => names(alicia), { timeout: 30_000 }).toEqual(['presupuesto.xlsx']);
});

test('Recientes incluye lo abierto de lo compartido; Destacados incluye lo compartido', async () => {
  // Abrir (vista previa) un archivo compartido.
  await home(alicia, '/shared');
  await item(alicia, SHARED).dblclick();
  await item(alicia, 'plan común.txt').dblclick();
  await expect(alicia.getByTestId('preview-text')).toContainText('plan de beto');
  await alicia.keyboard.press('Escape');

  // Navegación dentro de la app (la actividad se guarda cifrada en local con un pequeño retardo).
  await alicia.getByTestId('nav-recent').click();
  await expect(item(alicia, 'plan común.txt')).toBeVisible({ timeout: 30_000 });
  await expect(item(alicia, 'cancionero.txt')).toBeVisible();
  // Lo de la papelera no sale en Recientes.
  await expect(item(alicia, 'presupuesto.xlsx')).toHaveCount(0);
  await expect(alicia.getByText('Hoy', { exact: true })).toBeVisible();

  // Destacar la carpeta compartida (raíz del grant) y un archivo propio.
  await home(alicia, '/shared');
  await (await contextMenu(alicia, SHARED)).getByRole('menuitem', { name: 'Destacar' }).click();
  await expect(toast(alicia)).toContainText('Añadido a Destacados');
  await searchFor(alicia, 'cuna');
  await expect(item(alicia, 'Canción de cuna.txt')).toBeVisible({ timeout: 30_000 });
  await (
    await contextMenu(alicia, 'Canción de cuna.txt')
  )
    .getByRole('menuitem', { name: 'Destacar' })
    .click();
  await expect(toast(alicia)).toContainText('Añadido a Destacados');
  await home(alicia, '/starred');
  await expect
    .poll(async () => (await names(alicia)).sort())
    .toEqual(['Canción de cuna.txt', SHARED]);
});

test('Ajustes: borrar los datos locales de este dispositivo', async () => {
  await home(alicia, '/settings');
  const section = alicia.getByTestId('local-data');
  await expect(section).toContainText('No marcaste «Recordar este dispositivo»');
  await section.getByRole('button', { name: 'Borrar datos locales de este dispositivo' }).click();
  await expect(section).toContainText('Datos locales borrados.');
});

test('la consulta nunca viaja al servidor y sin errores de CSP', async () => {
  const leaks = requestUrls.filter((u) =>
    /cancion|canci%C3%B3n|presupuesto|com%C3%BAn|proyecto%20com|q=/i.test(u.replace(/#.*$/, '')),
  );
  expect(leaks).toEqual([]);
  expect(problems).toEqual([]);
});
