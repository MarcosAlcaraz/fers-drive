/**
 * Importación del admin desde una ruta montada (change 17): una carpeta de prueba hace de fuente
 * (`FD_IMPORT_ROOTS=e2e=…`); el admin se reautentica, explora, elige, importa, acepta con claves
 * nuevas y descarga la carpeta importada en zip: misma estructura y mismo contenido. Ni los nombres
 * ni el contenido aparecen en el registro del servidor.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import { E2E_ENV, E2E_IMPORT_DIR } from '../playwright.config';

test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-ES' });

const PASSWORD = 'Importar-Root ribera caoba 4410';
const CANARY = 'canario-importacion-9c1e';
const BIG = randomBytes(1_600_000);
let setupUrl = '';
let totpSecret = '';
let context: BrowserContext;
let page: Page;
const cspProblems: string[] = [];

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const item = (name: string) =>
  page.getByTestId('drive-item').filter({ has: page.getByText(name, { exact: true }) });

async function confirmRecoveryKey(p: Page) {
  const key = (await p.getByTestId('recovery-key').textContent())!.trim();
  await p.getByLabel(/He guardado mi clave/).check();
  const label = (await p.getByText(/escribe el grupo n\.º \d/).textContent())!;
  await p
    .getByLabel(/escribe el grupo n\.º/)
    .fill(key.split('-')[Number(/n\.º (\d)/.exec(label)![1])]!);
}

/** Código TOTP de un paso aún no usado (el servidor rechaza repetir paso). */
async function freshCode(last: { step: number }): Promise<string> {
  for (;;) {
    const step = Math.floor(Date.now() / 30_000);
    if (step !== last.step) {
      last.step = step;
      return new TOTP({ secret: Secret.fromBase32(totpSecret) }).generate();
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}
const lastStep = { step: 0 };

/** Lee un zip sin compresión (central directory) → nombre → contenido. */
function readZip(buf: Buffer): Map<string, Buffer> {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  const count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    const size = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const local = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    const lNameLen = buf.readUInt16LE(local + 26);
    const lExtraLen = buf.readUInt16LE(local + 28);
    const start = local + 30 + lNameLen + lExtraLen;
    out.set(name, buf.subarray(start, start + size));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table imports, usage_metrics, audit_log, sessions, invitations, blob_deletions, uploads, derivatives, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'root'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
  // La «memoria USB»: estructura con subcarpetas, un enlace simbólico hacia fuera y un vacío.
  mkdirSync(join(E2E_IMPORT_DIR, 'fotos', 'viaje'), { recursive: true });
  writeFileSync(join(E2E_IMPORT_DIR, 'fotos', 'leeme.txt'), `${CANARY} hola\n`);
  writeFileSync(join(E2E_IMPORT_DIR, 'fotos', 'viaje', 'grande.bin'), BIG);
  writeFileSync(join(E2E_IMPORT_DIR, 'fotos', 'vacio.txt'), '');
  writeFileSync(join(E2E_IMPORT_DIR, 'notas.md'), `# ${CANARY}\n`);
  symlinkSync('/etc/passwd', join(E2E_IMPORT_DIR, 'fotos', 'enlace'));
});

test.afterAll(async () => {
  await context?.close();
  expect(cspProblems).toEqual([]);
});

test('alta del admin', async ({ browser }) => {
  context = await browser.newContext({
    locale: 'es-ES',
    viewport: { width: 1440, height: 900 },
    // IP propia (FD_TRUST_PROXY=127.0.0.1 en e2e): no comparte los límites por IP del resto.
    extraHTTPHeaders: { 'x-forwarded-for': '10.17.0.17' },
  });
  context.on('console', (msg) => {
    if (/Content Security Policy|Trusted ?Type|TrustedHTML|ERR_BLOCKED/i.test(msg.text()))
      cspProblems.push(msg.text());
  });
  page = await context.newPage();
  // Descarga como blob (sin el selector de archivos del sistema).
  await page.addInitScript(() => localStorage.setItem('fd.saveMode', 'blob'));
  await page.goto(setupUrl);
  await page.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Repite la contraseña').fill(PASSWORD);
  await page.getByLabel('He leído y acepto el aviso').check();
  await page.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(page);
  await page.getByRole('button', { name: 'Confirmar y continuar' }).click();
  totpSecret = (await page.getByTestId('totp-secret').getAttribute('data-secret'))!;
  await page.getByLabel('Código de verificación').fill(await freshCode(lastStep));
  await page.getByRole('button', { name: 'Activar y terminar' }).click();
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
});

test('reautenticarse, explorar, elegir e importar', async () => {
  await page.goto('/admin');
  const section = page.getByTestId('admin-import');
  await expect(section).toBeVisible();
  // Sin reautenticarse no se ve la fuente.
  await expect(section.getByTestId('import-browser')).toHaveCount(0);
  const unlock = section.getByTestId('import-unlock');
  await unlock.getByLabel('Tu contraseña de administrador').fill(PASSWORD);
  await unlock.getByLabel('Código de verificación').fill(await freshCode(lastStep));
  await unlock.getByRole('button', { name: 'Desbloquear' }).click();

  const browser = section.getByTestId('import-browser');
  await expect(browser.locator('[data-testid="import-entry"][data-name="fotos"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(section.getByTestId('import-totals')).toContainText('1 carpetas, 1 archivos');
  // Dentro de «fotos»: el enlace simbólico se ve, pero no se puede elegir.
  await browser.getByRole('button', { name: 'fotos/' }).click();
  const link = browser.locator('[data-testid="import-entry"][data-name="enlace"]');
  await expect(link).toContainText('enlace simbólico');
  await expect(link.getByRole('checkbox')).toHaveCount(0);
  await browser.getByRole('button', { name: 'e2e', exact: true }).click();

  await browser.getByLabel('Elegir fotos').check();
  await browser.getByLabel('Elegir notas.md').check();
  await section.getByRole('button', { name: 'Calcular totales' }).click();
  await expect(section.getByTestId('import-scan')).toContainText('2 carpetas, 4 archivos');
  await section.getByLabel('Nombre de la carpeta importada').fill('Importado e2e');
  await section.getByTestId('import-start').click();

  const job = section.getByTestId('import-job').first();
  await expect(job).toHaveAttribute('data-status', 'completed', { timeout: 60_000 });
  await expect(job.getByTestId('import-progress')).toContainText('4 de 4 archivos');
  await expect(job.getByTestId('import-pending')).toBeVisible();
  // El informe (sellado hacia el admin) lista el enlace omitido.
  await job.getByRole('button', { name: 'Ver informe' }).click();
  await expect(job.getByTestId('import-report')).toContainText('fotos/enlace');
});

test('aceptar con claves nuevas y descargar: misma estructura y contenido', async () => {
  const section = page.getByTestId('admin-import');
  const job = section.getByTestId('import-job').first();
  await job.getByRole('button', { name: 'Aceptar importación' }).click();
  await expect(job.getByTestId('import-pending')).toHaveCount(0, { timeout: 60_000 });

  await page.goto('/');
  await expect(item('Importado e2e')).toBeVisible({ timeout: 30_000 });
  await item('Importado e2e').dblclick();
  await expect(item('fotos')).toBeVisible();
  await expect(item('notas.md')).toBeVisible();
  await page.goto('/');
  await expect(item('Importado e2e')).toBeVisible();
  const pending = page.waitForEvent('download');
  await item('Importado e2e').click({ button: 'right' });
  await page
    .getByTestId('context-menu')
    .getByRole('menuitem', { name: 'Descargar', exact: true })
    .click();
  const download = await pending;
  const zip = readZip(readFileSync((await download.path())!));
  expect(zip.get('Importado e2e/notas.md')?.toString()).toBe(`# ${CANARY}\n`);
  expect(zip.get('Importado e2e/fotos/leeme.txt')?.toString()).toBe(`${CANARY} hola\n`);
  expect(zip.get('Importado e2e/fotos/vacio.txt')?.length).toBe(0);
  expect(sha(zip.get('Importado e2e/fotos/viaje/grande.bin')!)).toBe(sha(BIG));
  expect([...zip.keys()].some((k) => k.includes('enlace'))).toBe(false);
});

test('el registro del servidor no contiene nombres ni contenido importado', async () => {
  const log = readFileSync('e2e-logs/api.log', 'utf8');
  for (const needle of [CANARY, 'leeme.txt', 'grande.bin', 'notas.md', E2E_IMPORT_DIR]) {
    expect(log.includes(needle), needle).toBe(false);
  }
});
