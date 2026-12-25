/**
 * Explorador web (change 06): «Nuevo», subir arrastrando, selección múltiple y mover arrastrando,
 * menú contextual, papelera con deshacer, vaciar papelera, cuadrícula, atajos, detalles, vista
 * previa y móvil. Con FD_SCREENS=<carpeta> guarda capturas (claro/oscuro, escritorio/móvil).
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, type Locator, type Page, expect, test } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import { E2E_ENV } from '../playwright.config';

test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-ES' });

const PASSWORD = 'Explorador-Admin faro naranja 2290';
const SCREENS = process.env.FD_SCREENS ?? '';
const cspProblems: string[] = [];
let setupUrl = '';
let context: BrowserContext;
let page: Page;

async function nextCode(secret: string, last: { step: number }): Promise<string> {
  for (;;) {
    const step = Math.floor(Date.now() / 30_000);
    if (step !== last.step) {
      last.step = step;
      return new TOTP({ secret: Secret.fromBase32(secret) }).generate();
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function shot(name: string) {
  if (!SCREENS) return;
  mkdirSync(SCREENS, { recursive: true });
  await page.mouse.move(1, 1);
  await page.screenshot({ path: join(SCREENS, `${name}.png`) });
}

async function setTheme(theme: 'light' | 'dark') {
  await page.evaluate((t) => localStorage.setItem('fd.theme', t), theme);
  await page.reload();
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true');
}

const item = (name: string): Locator =>
  page.locator(`[data-testid="drive-item"][data-name="${name}"]`);
const toast = () => page.getByTestId('toast').last();

/** Suelta archivos «del sistema» sobre un elemento (DataTransfer sintético). */
async function dropFiles(
  target: Locator,
  files: { name: string; content: string; type: string }[],
) {
  const dt = await page.evaluateHandle((list) => {
    const d = new DataTransfer();
    for (const f of list) d.items.add(new File([f.content], f.name, { type: f.type }));
    return d;
  }, files);
  await target.dispatchEvent('dragenter', { dataTransfer: dt });
  await target.dispatchEvent('dragover', { dataTransfer: dt });
  await expect(page.getByTestId('drop-overlay')).toBeVisible();
  await target.dispatchEvent('drop', { dataTransfer: dt });
}

/** PNG de 2×2 válido (para la vista previa de imágenes). */
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mNk+M9QzwAEjDAGNzYAAAQ+AQ6rDrMZAAAAAElFTkSuQmCC';

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table audit_log, sessions, invitations, blob_deletions, uploads, file_versions, stars, node_tombstones, nodes, users restart identity cascade`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'admin'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
});

test.afterAll(async () => {
  await context?.close();
});

test('alta y explorador vacío', async ({ browser }) => {
  context = await browser.newContext({ locale: 'es-ES', viewport: { width: 1440, height: 900 } });
  context.on('console', (msg) => {
    if (/Content Security Policy|Trusted ?Type|TrustedHTML|ERR_BLOCKED/i.test(msg.text()))
      cspProblems.push(msg.text());
  });
  context.on('weberror', (e) => cspProblems.push(`pageerror: ${e.error().message}`));
  page = await context.newPage();
  await page.goto(setupUrl);
  await page.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Repite la contraseña').fill(PASSWORD);
  await page.getByLabel('He leído y acepto el aviso').check();
  await page.getByRole('button', { name: 'Continuar' }).click();
  const key = (await page.getByTestId('recovery-key').textContent())!.trim();
  await page.getByLabel(/He guardado mi clave/).check();
  const label = (await page.getByText(/escribe el grupo n\.º \d/).textContent())!;
  await page
    .getByLabel(/escribe el grupo n\.º/)
    .fill(key.split('-')[Number(/n\.º (\d)/.exec(label)![1])]!);
  await page.getByRole('button', { name: 'Confirmar y continuar' }).click();
  const secret = (await page.getByTestId('totp-secret').getAttribute('data-secret'))!;
  await page.getByLabel('Código de verificación').fill(await nextCode(secret, { step: 0 }));
  await page.getByRole('button', { name: 'Activar y terminar' }).click();
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('root-name')).toHaveText('Mi unidad');
  await expect(page.getByTestId('empty-state')).toContainText('Esta carpeta está vacía');
  await expect(page.getByTestId('storage-usage')).toContainText('usados');
  await page.evaluate(() => localStorage.setItem('fd.saveMode', 'blob'));
});

test('crear carpetas desde «Nuevo»', async () => {
  for (const name of ['Proyectos', 'Fotos']) {
    await page.getByTestId('new-button').click();
    await page.getByRole('menuitem', { name: 'Carpeta nueva' }).click();
    const input = page.getByTestId('new-folder-dialog').getByLabel('Nombre de la carpeta');
    await expect(input).toHaveValue('Carpeta sin título');
    // El nombre por defecto llega seleccionado: escribir lo sustituye.
    await page.keyboard.type(name);
    await page.getByRole('button', { name: 'Crear' }).click();
    await expect(item(name)).toBeVisible();
  }
});

test('subir arrastrando archivos desde el sistema', async () => {
  await dropFiles(page.locator('.fd-pane'), [
    { name: 'notas.txt', content: 'Hola desde el explorador\nlínea 2', type: 'text/plain' },
    { name: 'informe.pdf', content: '%PDF-1.4 falso', type: 'application/pdf' },
    { name: 'datos.csv', content: 'a,b\n1,2', type: 'text/csv' },
  ]);
  await expect(page.getByTestId('upload-tray')).toBeVisible();
  for (const name of ['notas.txt', 'informe.pdf', 'datos.csv'])
    await expect(item(name)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByTestId('drop-overlay')).toHaveCount(0);
  // Imagen por el botón «Nuevo» → «Subir archivo».
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (
    await chooser
  ).setFiles({
    name: 'pixel.png',
    mimeType: 'image/png',
    buffer: Buffer.from(PNG_B64, 'base64'),
  });
  await expect(item('pixel.png')).toBeVisible({ timeout: 30_000 });
  // Carpetas antes que archivos, por nombre.
  const names = await page
    .getByTestId('drive-item')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-name')));
  expect(names).toEqual([
    'Fotos',
    'Proyectos',
    'datos.csv',
    'informe.pdf',
    'notas.txt',
    'pixel.png',
  ]);
  await shot('01-lista-claro');
});

test('ordenar por columnas', async () => {
  await page.getByRole('button', { name: 'Nombre', exact: false }).first().click();
  const names = await page
    .getByTestId('drive-item')
    .evaluateAll((els) => els.map((e) => e.getAttribute('data-name')));
  expect(names).toEqual([
    'Proyectos',
    'Fotos',
    'pixel.png',
    'notas.txt',
    'informe.pdf',
    'datos.csv',
  ]);
  await page.getByRole('button', { name: 'Nombre', exact: false }).first().click();
  await expect(page.getByTestId('drive-item').first()).toHaveAttribute('data-name', 'Fotos');
});

test('seleccionar varios y moverlos arrastrando a una carpeta', async () => {
  await item('datos.csv').click();
  await item('informe.pdf').click({ modifiers: ['ControlOrMeta'] });
  await expect(page.getByTestId('selection-count')).toHaveText('2 seleccionados');
  await item('informe.pdf').dragTo(item('Proyectos'));
  await expect(toast()).toContainText('2 elementos movidos a «Proyectos»');
  await expect(item('datos.csv')).toHaveCount(0);
  await expect(item('informe.pdf')).toHaveCount(0);
  await item('Proyectos').dblclick();
  await expect(page.getByTestId('current-folder')).toHaveText('Proyectos');
  await expect(item('datos.csv')).toBeVisible();
  await expect(item('informe.pdf')).toBeVisible();
  // Arrastrar a la miga de pan «Mi unidad».
  await item('datos.csv').click();
  await item('datos.csv').dragTo(page.getByRole('link', { name: 'Mi unidad', exact: true }).last());
  await expect(item('datos.csv')).toHaveCount(0);
  await page.goBack();
  await expect(item('datos.csv')).toBeVisible();
});

test('selección con Mayús y rectángulo', async () => {
  await item('Fotos').click();
  await item('notas.txt').click({ modifiers: ['Shift'] });
  await expect(page.getByTestId('selection-count')).toHaveText('4 seleccionados');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('action-bar')).toHaveCount(0);
  // Rectángulo desde el fondo bajo la lista hasta la primera fila.
  const list = page.getByTestId('drive-list');
  const box = (await list.boundingBox())!;
  const first = (await item('Fotos').boundingBox())!;
  await page.mouse.move(box.x + 420, box.y + box.height - 40);
  await page.mouse.down();
  await page.mouse.move(box.x + 400, first.y + 10, { steps: 8 });
  await page.mouse.up();
  await expect(page.getByTestId('selection-count')).toHaveText('5 seleccionados');
  await page.keyboard.press('Escape');
});

test('menú contextual: renombrar sin la extensión seleccionada', async () => {
  await item('notas.txt').click({ button: 'right' });
  const menu = page.getByTestId('context-menu');
  await expect(menu).toBeVisible();
  await shot('03-menu-contextual');
  await menu.getByRole('menuitem', { name: 'Renombrar' }).click();
  const input = page.getByTestId('rename-dialog').getByLabel('Nombre nuevo');
  await expect(input).toBeFocused();
  const sel = await input.evaluate((el: HTMLInputElement) => [el.selectionStart, el.selectionEnd]);
  expect(sel).toEqual([0, 'notas'.length]);
  await page.keyboard.type('apuntes');
  await page.keyboard.press('Enter');
  await expect(item('apuntes.txt')).toBeVisible();
  await expect(item('notas.txt')).toHaveCount(0);
  // Botón «⋮» → Destacar.
  await item('apuntes.txt').hover();
  await item('apuntes.txt').locator('.fd-item__more').click();
  await page.getByRole('menuitem', { name: 'Destacar' }).click();
  await expect(toast()).toContainText('Añadido a Destacados');
});

test('papelera con deshacer (Supr)', async () => {
  await item('pixel.png').click();
  await page.keyboard.press('Delete');
  await expect(toast()).toContainText('«pixel.png» movido a la papelera');
  await expect(item('pixel.png')).toHaveCount(0);
  await toast().getByRole('button', { name: 'Deshacer' }).click();
  await expect(item('pixel.png')).toBeVisible();
});

test('detalles y vista previa', async () => {
  await item('apuntes.txt').click();
  await page.getByTestId('details-toggle').click();
  const panel = page.getByTestId('details-panel');
  await expect(panel).toContainText('Texto');
  await expect(panel).toContainText('Ubicación');
  await expect(panel.getByTestId('details-list')).toContainText('B');
  await shot('04-detalles-claro');
  await page.getByTestId('details-toggle').click();
  await item('apuntes.txt').dblclick();
  await expect(page.getByTestId('preview-text')).toContainText('Hola desde el explorador');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('preview-name')).toHaveText('datos.csv');
  await expect(page.getByTestId('preview-text')).toContainText('a,b');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('preview-image')).toBeVisible();
  await expect(page.getByTestId('preview-image')).toHaveJSProperty('complete', true);
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('preview')).toHaveCount(0);
});

test('vista previa segura: SVG con scripts y HTML como texto', async () => {
  await dropFiles(page.locator('.fd-pane'), [
    {
      name: 'malo.svg',
      content:
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="window.__pwned=1"><script>window.__pwned=2</script><rect width="10" height="10" fill="red"/></svg>',
      type: 'image/svg+xml',
    },
    {
      name: 'pagina.html',
      content: '<script>window.__pwned=3</script><b>hola</b>',
      type: 'text/html',
    },
  ]);
  await expect(item('malo.svg')).toBeVisible({ timeout: 30_000 });
  await expect(item('pagina.html')).toBeVisible({ timeout: 30_000 });
  await item('malo.svg').dblclick();
  await expect(page.getByTestId('preview-image')).toHaveJSProperty('complete', true);
  await page.keyboard.press('Escape');
  await item('pagina.html').dblclick();
  await expect(page.getByTestId('preview-text')).toHaveText(
    '<script>window.__pwned=3</script><b>hola</b>',
  );
  await page.keyboard.press('Escape');
  expect(await page.evaluate(() => (window as { __pwned?: number }).__pwned)).toBeUndefined();
  // Fuera, para no alterar los recuentos de los demás pasos.
  await item('malo.svg').click();
  await item('pagina.html').click({ modifiers: ['ControlOrMeta'] });
  await page.keyboard.press('Delete');
  await expect(item('malo.svg')).toHaveCount(0);
  await page.getByTestId('nav-trash').click();
  await expect(page.getByTestId('drive-item')).toHaveCount(2);
  await page.keyboard.press('ControlOrMeta+a');
  await expect(
    page.getByTestId('action-bar').getByRole('button', { name: 'Restaurar' }),
  ).toBeVisible();
  await page.keyboard.press('Delete');
  await page
    .getByTestId('purge-dialog')
    .getByRole('button', { name: 'Eliminar definitivamente' })
    .click();
  await expect(page.getByTestId('empty-state')).toBeVisible();
  await page.getByTestId('nav-drive').click();
});

test('carpeta inexistente', async () => {
  await page.goto('/folders/00000000-0000-4000-8000-000000000000');
  await expect(page.getByTestId('not-found')).toContainText('Carpeta no encontrada');
  await page.getByRole('link', { name: 'Ir a Mi unidad' }).click();
  await expect(page.getByTestId('root-name')).toHaveText('Mi unidad');
});

test('atajos de teclado', async () => {
  await item('Fotos').click();
  await page.keyboard.press('ArrowDown');
  await expect(item('Proyectos')).toHaveAttribute('aria-selected', 'true');
  await page.keyboard.press('Shift+ArrowDown');
  await expect(page.getByTestId('selection-count')).toHaveText('2 seleccionados');
  await page.keyboard.press('ControlOrMeta+a');
  await expect(page.getByTestId('selection-count')).toHaveText('5 seleccionados');
  await page.keyboard.press('Escape');
  await page.keyboard.press('Home');
  await page.keyboard.press('F2');
  await expect(page.getByTestId('rename-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Enter');
  await expect(page.getByTestId('current-folder')).toHaveText('Fotos');
  await page.keyboard.press('Alt+ArrowUp');
  await expect(page.getByTestId('current-folder')).toHaveText('Mi unidad');
  await page.keyboard.press('?');
  await expect(page.getByTestId('shortcuts-dialog')).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('/');
  await expect(page.getByLabel('Buscar', { exact: true })).toBeFocused();
  await page.keyboard.type('apu');
  // Desde el change 12 la búsqueda es global: sugerencias en lugar de filtrar la vista.
  await expect(page.getByTestId('search-suggestion')).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await expect(page.getByLabel('Buscar', { exact: true })).toHaveValue('');
  await expect(page.getByTestId('drive-item')).toHaveCount(5);
});

test('cuadrícula persistente y vistas Recientes y Destacados', async () => {
  await page.getByRole('button', { name: 'Vista de cuadrícula' }).click();
  await expect(page.getByTestId('drive-list')).toHaveAttribute('data-layout', 'grid');
  await expect(page.getByText('Carpetas', { exact: true })).toBeVisible();
  await expect(page.getByText('Archivos', { exact: true })).toBeVisible();
  await shot('02-cuadricula-claro');
  await page.reload();
  await expect(page.getByTestId('drive-list')).toHaveAttribute('data-layout', 'grid');
  await setTheme('dark');
  await shot('05-cuadricula-oscuro');
  await page.getByRole('button', { name: 'Vista de lista' }).click();
  await shot('06-lista-oscuro');
  await item('apuntes.txt').click({ button: 'right' });
  await shot('07-menu-contextual-oscuro');
  await page.keyboard.press('Escape');
  await item('apuntes.txt').click();
  await page.getByTestId('details-toggle').click();
  await shot('08-detalles-oscuro');
  await page.getByTestId('details-toggle').click();
  await setTheme('light');

  await page.getByTestId('nav-recent').click();
  await expect(page).toHaveURL(/\/recent$/);
  await expect(page.getByText('Hoy', { exact: true })).toBeVisible();
  await expect(item('informe.pdf')).toBeVisible();
  await page.getByTestId('nav-starred').click();
  await expect(page.getByTestId('drive-item')).toHaveCount(1);
  await expect(item('apuntes.txt')).toBeVisible();
  await page.getByTestId('nav-shared').click();
  await expect(page.getByTestId('empty-state')).toContainText('Nadie ha compartido nada contigo');
  await page.getByTestId('nav-drive').click();
});

test('mover con el diálogo «Mover a»', async () => {
  await item('apuntes.txt').click({ button: 'right' });
  await page.getByRole('menuitem', { name: 'Mover a…' }).click();
  const dialog = page.getByTestId('move-dialog');
  await dialog.locator('[data-testid="move-folder"][data-name="Fotos"]').click();
  await dialog.getByRole('button', { name: 'Mover aquí' }).click();
  await expect(toast()).toContainText('«apuntes.txt» movido a «Fotos»');
  await toast().getByRole('button', { name: 'Deshacer' }).click();
  await expect(item('apuntes.txt')).toBeVisible();
});

test('vaciar la papelera con confirmación', async () => {
  await item('datos.csv').click();
  await item('pixel.png').click({ modifiers: ['ControlOrMeta'] });
  await page.getByTestId('action-bar').getByRole('button', { name: 'Mover a la papelera' }).click();
  await expect(toast()).toContainText('2 elementos movidos a la papelera');
  await page.getByTestId('nav-trash').click();
  await expect(page.getByTestId('drive-item')).toHaveCount(2);
  await page.getByRole('button', { name: 'Vaciar papelera' }).click();
  const dialog = page.getByTestId('empty-trash-dialog');
  await expect(dialog).toContainText('2 elementos');
  await dialog.getByRole('button', { name: 'Vaciar papelera' }).click();
  await expect(page.getByTestId('empty-state')).toContainText('La papelera está vacía');
  await page.getByTestId('nav-drive').click();
});

test('móvil: cajón lateral, selección y barra inferior', async () => {
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(page.getByTestId('sidebar')).not.toBeInViewport();
  await shot('09-movil-lista-claro');
  await page.getByRole('button', { name: 'Abrir menú' }).click();
  await expect(page.getByTestId('sidebar')).toBeInViewport();
  await shot('10-movil-cajon');
  await page.getByTestId('nav-starred').click();
  await expect(page.getByTestId('sidebar')).not.toBeInViewport();
  await expect(item('apuntes.txt')).toBeVisible();
  await page
    .getByTestId('nav-drive')
    .click({ force: true })
    .catch(() => undefined);
  await page.goto('/');
  await item('apuntes.txt').click();
  const bar = page.getByTestId('action-bar');
  await expect(bar).toBeVisible();
  const box = (await bar.boundingBox())!;
  expect(box.y + box.height).toBeGreaterThan(844 - 40);
  await shot('11-movil-seleccion');
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Vista de cuadrícula' }).click();
  await shot('12-movil-cuadricula');
  await setTheme('dark');
  await shot('13-movil-oscuro');
  await page.getByRole('button', { name: 'Vista de lista' }).click();
  await setTheme('light');
  await page.setViewportSize({ width: 1440, height: 900 });
});

test('menú de la cuenta: ajustes, idioma y vuelta al explorador', async () => {
  await page.getByRole('button', { name: /^Cuenta de admin/ }).click();
  const menu = page.getByTestId('account-menu');
  await expect(menu.getByRole('link', { name: 'Administración' })).toBeVisible();
  await shot('14-menu-cuenta');
  await menu.getByLabel('Idioma').selectOption('en');
  await expect(page.getByTestId('nav-drive')).toHaveText('My Drive');
  await expect(page.getByLabel('Search', { exact: true })).toBeVisible();
  await menu.getByLabel('Language').selectOption('es');
  await menu.getByRole('link', { name: 'Ajustes' }).click();
  await expect(page.getByRole('heading', { name: 'Ajustes de la cuenta' })).toBeVisible();
  await expect(page.getByLabel('Buscar', { exact: true })).toHaveCount(0);
  await shot('15-ajustes');
  await page.getByTestId('brand-name').click();
  await expect(page.getByTestId('root-name')).toHaveText('Mi unidad');
});

/** Sube un archivo de texto con «Nuevo» → «Subir archivo»; si ya existe, nueva versión. */
async function uploadText(name: string, content: string, expectDone: number) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (await chooser).setFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(content) });
  const dialog = page.getByTestId('duplicate-dialog');
  if (expectDone > 1) {
    await expect(dialog.getByLabel('Reemplazar (nueva versión)')).toBeChecked();
    await dialog.getByRole('button', { name: 'Continuar' }).click();
  }
  await expect(
    page.locator(`[data-testid="upload-task"][data-name="${name}"][data-status="done"]`),
  ).toHaveCount(expectDone, { timeout: 30_000 });
}

async function downloadText(action: () => Promise<void>): Promise<string> {
  const pending = page.waitForEvent('download');
  await action();
  const download = await pending;
  return readFileSync((await download.path())!, 'utf8');
}

test('versiones: subir tres, restaurar la primera, descargar y eliminar', async () => {
  await page.goto('/');
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true');
  await uploadText('versionado.txt', 'versión uno', 1);
  await uploadText('versionado.txt', 'versión dos', 2);
  await uploadText('versionado.txt', 'versión tres', 3);
  await expect(item('versionado.txt')).toHaveCount(1);
  await item('versionado.txt').click();
  await page.getByTestId('details-toggle').click();
  const panel = page.getByTestId('details-panel');
  const versions = panel.getByTestId('version-item');
  await expect(versions).toHaveCount(3);
  await expect(versions.nth(0)).toContainText('Versión 3');
  await expect(versions.nth(0)).toContainText('actual');
  await expect(versions.nth(2)).toContainText('yo');
  await expect(panel).toContainText('últimas 10 versiones');
  await panel.getByTestId('versions-list').scrollIntoViewIfNeeded();
  await shot('16-versiones');

  // Restaurar la primera (la más antigua) con confirmación.
  await versions.nth(2).getByTestId('version-restore').click();
  const confirm = page.getByTestId('restore-version-dialog');
  await expect(confirm).toContainText('pasará a ser la actual');
  await confirm.getByRole('button', { name: 'Restaurar esta versión' }).click();
  await expect(toast()).toContainText('Versión restaurada');
  await expect(versions.nth(2)).toContainText('actual');
  await expect(versions).toHaveCount(3);

  // Descargar el archivo da la versión restaurada; cada versión se descarga por separado.
  const current = await downloadText(async () => {
    await item('versionado.txt').click({ button: 'right' });
    await page.getByTestId('context-menu').getByRole('menuitem', { name: 'Descargar' }).click();
  });
  expect(current).toBe('versión uno');
  const third = await downloadText(() => versions.nth(0).getByTestId('version-download').click());
  expect(third).toBe('versión tres');

  // Eliminar la versión dos.
  await versions.nth(1).getByTestId('version-delete').click();
  const del = page.getByTestId('delete-version-dialog');
  await del.getByRole('button', { name: 'Eliminar esta versión' }).click();
  await expect(toast()).toContainText('Versión eliminada');
  await expect(versions).toHaveCount(2);
  await page.getByTestId('details-toggle').click();
});

test('cuota: el admin fija una cuota pequeña y la subida da quota_exceeded', async () => {
  await page.goto('/admin');
  const row = page.locator('[data-storage-user="admin"]');
  await expect(row.getByTestId('storage-user-quota')).toHaveText('Sin límite');
  await row.getByLabel('Cuota de admin', { exact: true }).selectOption('custom');
  await row.getByLabel('Cuota de admin en GB').fill('0.0000002');
  await row.getByRole('button', { name: 'Guardar' }).click();
  await expect(row.getByTestId('storage-user-quota')).toHaveText(/GB/);
  await expect(row.getByTestId('storage-user-used')).toContainText('%');

  await page.goto('/');
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true');
  const full = page.getByTestId('quota-full');
  await expect(full).toContainText('Tu almacenamiento está lleno');
  await expect(full.getByRole('link', { name: 'Ir a la papelera' })).toBeVisible();
  await expect(page.getByTestId('storage-usage')).toContainText('de 200 B usados');
  await shot('17-cuota-llena');
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (
    await chooser
  ).setFiles({ name: 'no-cabe.txt', mimeType: 'text/plain', buffer: Buffer.from('x') });
  const task = page.locator('[data-testid="upload-task"][data-name="no-cabe.txt"]');
  await expect(task).toHaveAttribute('data-status', 'error', { timeout: 30_000 });
  await expect(task).toContainText('No queda espacio en tu cuota');

  // Volver a la cuota por defecto (el admin no tiene).
  await page.goto('/admin');
  await row.getByLabel('Cuota de admin', { exact: true }).selectOption('default');
  await row.getByRole('button', { name: 'Guardar' }).click();
  await expect(row.getByTestId('storage-user-quota')).toHaveText('Sin límite');
  await page.goto('/');
  await expect(page.getByTestId('quota-full')).toHaveCount(0);
});

test('papelera: fecha de borrado y días restantes', async () => {
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true');
  await item('versionado.txt').click();
  await page.keyboard.press('Delete');
  await expect(toast()).toContainText('movido a la papelera');
  await page.getByTestId('nav-trash').click();
  await expect(page.getByTestId('trash-note')).toContainText('30 días después');
  await expect(item('versionado.txt')).toContainText('quedan 30 días');
  await shot('18-papelera-dias');
  await page.getByTestId('nav-drive').click();
});

test('sin violaciones de CSP ni Trusted Types', () => {
  expect(cspProblems).toEqual([]);
});
