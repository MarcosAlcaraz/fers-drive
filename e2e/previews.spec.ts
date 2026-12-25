/**
 * Vistas previas y miniaturas (change 13): alicia sube una imagen y un PDF, el navegador genera
 * las miniaturas cifradas (el servidor solo guarda bytes opacos), la cuadrícula las muestra, el
 * visor amplía la imagen y pagina el PDF, y un enlace público muestra la miniatura al visitante.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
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

const PASSWORD = 'Vistas-Alicia roble alto 4410';
const FOLDER = 'Galería';
const cspProblems: string[] = [];
let setupUrl = '';
let aliciaContext: BrowserContext;
let alicia: Page;

const item = (page: Page, name: string): Locator =>
  page.locator(`[data-testid="drive-item"][data-name="${name}"]`);
const toast = (page: Page) => page.getByTestId('toast').last();

/** PNG RGB de `w`×`h` con un degradado (sin dependencias). Lleva un tEXt «canario». */
function png(w: number, h: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) {
      raw[row + 1 + x * 3] = (x * 255) / w;
      raw[row + 2 + x * 3] = (y * 255) / h;
      raw[row + 3 + x * 3] = 140;
    }
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('tEXt', Buffer.from('Comment\0CANARIO-METADATOS-PNG', 'latin1')),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** PDF de `pages` páginas con rectángulos de colores (sin fuentes), con xref calculada. */
function pdf(pages: number): Buffer {
  const objects: string[] = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    `<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages} >>`,
  ];
  for (let i = 0; i < pages; i++) {
    const content = `${(i * 0.3) % 1} 0.5 0.4 rg 40 40 ${200 + i * 20} 300 re f`;
    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents ${4 + i * 2} 0 R >>`,
      `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
    );
  }
  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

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

async function upload(page: Page, name: string, mimeType: string, buffer: Buffer) {
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).click();
  await (await chooser).setFiles({ name, mimeType, buffer });
  await expect(
    page.locator(`[data-testid="upload-task"][data-name="${name}"][data-status="done"]`),
  ).toHaveCount(1, { timeout: 30_000 });
}

async function derivativeCount(): Promise<number> {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  const [row] = await sql<{ n: number }[]>`select count(*)::int as n from derivatives`;
  await sql.end();
  return row!.n;
}

async function derivativeIds(): Promise<string[]> {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  const rows = await sql<{ id: string }[]>`select id from derivatives order by id`;
  await sql.end();
  return rows.map((r) => r.id);
}

/** Todos los ficheros del almacenamiento de pruebas (para buscar texto en claro). */
function storedFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((f) => {
    const p = join(dir, f);
    return statSync(p).isDirectory() ? storedFiles(p) : [p];
  });
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table audit_log, sessions, invitations, blob_deletions, uploads, derivatives, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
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

test('subir imagen y PDF: miniaturas cifradas en la cuadrícula', async ({ browser }) => {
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

  await upload(alicia, 'paisaje.png', 'image/png', png(1600, 1000));
  await upload(alicia, 'memoria.pdf', 'application/pdf', pdf(3));
  // Miniatura y vista previa de cada archivo: 4 derivados cifrados en el servidor.
  await expect.poll(derivativeCount, { timeout: 30_000 }).toBe(4);

  await alicia.getByRole('button', { name: 'Vista de cuadrícula' }).click();
  await expect(alicia.getByTestId('drive-list')).toHaveAttribute('data-layout', 'grid');
  for (const name of ['paisaje.png', 'memoria.pdf']) {
    const thumb = item(alicia, name).getByTestId('thumb');
    await expect(thumb).toBeVisible({ timeout: 30_000 });
    await expect(thumb).toHaveJSProperty('complete', true);
    expect(await thumb.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBeGreaterThan(0);
    expect(await thumb.getAttribute('src')).toMatch(/^blob:/);
  }
  // Recargar: las miniaturas se descargan y descifran (no se regeneran).
  await alicia.reload();
  await expect(item(alicia, 'paisaje.png').getByTestId('thumb')).toBeVisible({ timeout: 30_000 });
  expect(await derivativeCount()).toBe(4);
  // Ningún objeto guardado contiene los metadatos de la imagen original en claro.
  for (const f of storedFiles(E2E_ENV.FD_STORAGE_ROOT)) {
    expect(readFileSync(f).includes('CANARIO-METADATOS-PNG')).toBe(false);
  }
});

test('visor: zoom de la imagen y PDF paginado', async () => {
  await item(alicia, 'paisaje.png').dblclick();
  await expect(alicia.getByTestId('preview-image')).toHaveJSProperty('complete', true, {
    timeout: 30_000,
  });
  await expect(alicia.getByTestId('zoom-level')).toHaveText('100 %');
  // El dueño puede regenerar la vista previa: sustituye los derivados (siguen siendo 4).
  const before = await derivativeIds();
  await alicia.getByTestId('preview-regenerate').click();
  await expect(toast(alicia)).toContainText('Vista previa regenerada', { timeout: 30_000 });
  await expect.poll(derivativeIds, { timeout: 30_000 }).not.toEqual(before);
  expect(await derivativeCount()).toBe(4);
  await alicia.getByTestId('zoom-in').click();
  await expect(alicia.getByTestId('zoom-level')).toHaveText('150 %');
  // Navegar con las flechas al PDF (orden por nombre: memoria.pdf, paisaje.png).
  await alicia.keyboard.press('ArrowLeft');
  await expect(alicia.getByTestId('preview-name')).toHaveText('memoria.pdf');
  await expect(alicia.getByTestId('preview-pdf')).toBeVisible({ timeout: 30_000 });
  await expect(alicia.getByTestId('pdf-page')).toHaveText('Página 1 de 3');
  await alicia.getByTestId('pdf-next').click();
  await expect(alicia.getByTestId('pdf-page')).toHaveText('Página 2 de 3');
  // El canvas tiene contenido pintado.
  await expect
    .poll(() =>
      alicia
        .getByTestId('preview-pdf')
        .evaluate((c: HTMLCanvasElement) => c.width > 0 && c.height > c.width),
    )
    .toBe(true);
  await alicia.keyboard.press('Escape');
  await expect(alicia.getByTestId('preview')).toHaveCount(0);
});

test('enlace público: el visitante ve las miniaturas', async ({ browser }) => {
  await alicia.goto('/');
  await expect(alicia.getByTestId('current-user')).toBeVisible({ timeout: 30_000 });
  await item(alicia, FOLDER).click({ button: 'right' });
  await alicia.getByTestId('context-menu').getByRole('menuitem', { name: 'Compartir' }).click();
  const dialog = alicia.getByTestId('share-dialog');
  await dialog.getByTestId('link-section').getByTestId('link-create').click();
  await expect(toast(alicia)).toContainText('Enlace creado');
  const url = await dialog.getByTestId('link-url').first().inputValue();
  await dialog.getByRole('button', { name: 'Hecho' }).click();

  const context = await newContext(browser);
  const page = await context.newPage();
  await page.goto(url);
  await expect(page.getByTestId('public-link-title')).toContainText(FOLDER, { timeout: 30_000 });
  const row = page.getByTestId('public-item').filter({ hasText: 'paisaje.png' });
  const thumb = row.getByTestId('thumb');
  await expect(thumb).toBeVisible({ timeout: 30_000 });
  await expect(thumb).toHaveJSProperty('complete', true);
  // Ver las miniaturas no cuenta como descarga.
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  const [link] = await sql<{ n: number }[]>`select download_count::int as n from links`;
  await sql.end();
  expect(link!.n).toBe(0);
  // El visitante no genera ni sube nada.
  expect(await derivativeCount()).toBe(4);
  await context.close();
  expect(cspProblems).toEqual([]);
});
