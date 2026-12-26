/**
 * Pool de destinos (change 18): un directorio temporal hace de «disco nuevo» montado
 * (`FD_STORAGE_MOUNTS=disco2=…`). El admin abre el asistente, ve el diagnóstico, añade el disco,
 * comprueba que el espejo se rechaza en el mismo sistema de archivos (dos carpetas de un disco no
 * son un espejo), elige repartir vaciando el destino inicial, confirma con contraseña y TOTP, y el
 * trabajo mueve el archivo verificándolo. El archivo se descarga idéntico desde el disco nuevo, la
 * verificación queda en el panel y el registro no contiene nombres.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type BrowserContext, type Page, expect, test } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import { E2E_DISKS_DIR, E2E_ENV, E2E_POOL_DIR } from '../playwright.config';

test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-ES' });

const PASSWORD = 'Pool-Root alameda cobre 7781';
const FILE = 'pool-canario-3f9d.bin';
const CONTENT = randomBytes(2_400_000);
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

/** Archivos de objetos bajo una raíz de destino. */
function objectFiles(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    if (!existsSync(dir)) return;
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else out.push(e.name);
    }
  };
  walk(join(root, 'objects'));
  return out;
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table storage_jobs, imports, usage_metrics, audit_log, sessions, invitations, blob_deletions, uploads, derivatives, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'root'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
});

test.afterAll(async () => {
  await context?.close();
  expect(cspProblems).toEqual([]);
});

test('alta del admin y un archivo subido', async ({ browser }) => {
  context = await browser.newContext({
    locale: 'es-ES',
    viewport: { width: 1440, height: 900 },
    extraHTTPHeaders: { 'x-forwarded-for': '10.18.0.18' },
  });
  context.on('console', (msg) => {
    if (/Content Security Policy|Trusted ?Type|TrustedHTML|ERR_BLOCKED/i.test(msg.text()))
      cspProblems.push(msg.text());
  });
  page = await context.newPage();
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
  const path = join(tmpdir(), FILE);
  writeFileSync(path, CONTENT);
  await page.getByTestId('upload-input').setInputFiles(path);
  await expect(page.locator(`[data-testid="upload-task"][data-name="${FILE}"]`)).toHaveAttribute(
    'data-status',
    'done',
    { timeout: 60_000 },
  );
  await expect(item(FILE)).toBeVisible();
});

test('asistente: diagnóstico, espejo rechazado en el mismo disco, repartir vaciando el inicial', async () => {
  await page.goto('/admin');
  const pool = page.getByTestId('storage-pool');
  await expect(pool.getByTestId('pool-mode')).toHaveAttribute('data-mode', 'spread');
  await pool.getByTestId('pool-wizard-open').click();
  const wizard = page.getByTestId('pool-wizard');
  // Raíz de discos (change 20): un disco sin montar sale como tal, sin «Añadir» y sin escribir nada.
  const unplugged = wizard.locator('[data-testid="wizard-candidate"][data-source="disk"]');
  await expect(unplugged).toHaveAttribute('data-state', 'not_mounted');
  await expect(unplugged).toContainText('disco9');
  await expect(unplugged.getByRole('button', { name: 'Añadir' })).toHaveCount(0);
  await expect(wizard.getByTestId('disk-label-command')).toContainText(
    'sudo fd-disk label /dev/sdX1',
  );
  expect(readdirSync(join(E2E_DISKS_DIR, 'disco9'))).toEqual([]);
  // Diagnóstico de solo lectura de la ruta montada.
  const candidate = wizard.locator('[data-testid="wizard-candidate"][data-source="mount"]');
  await expect(candidate).toHaveAttribute('data-state', 'ready');
  await expect(candidate).toContainText('disco2');
  expect(objectFiles(E2E_POOL_DIR)).toEqual([]);
  await candidate.getByRole('button', { name: 'Añadir' }).click();
  const disk2 = wizard.locator('[data-testid="wizard-target"][data-name="disco2"]');
  await expect(disk2).toBeVisible();
  await expect(disk2.getByRole('checkbox')).toBeChecked();
  // Espejo: dos carpetas del mismo disco no valen.
  await wizard.getByRole('button', { name: 'Siguiente' }).click();
  await wizard.getByRole('radio', { name: /Espejo/ }).check();
  await wizard.getByRole('button', { name: 'Siguiente' }).click();
  await expect(wizard.getByTestId('pool-plan-errors')).toContainText('tantos discos distintos');
  await expect(wizard.getByRole('button', { name: 'Siguiente' })).toBeDisabled();
  // Vuelta a los discos: el inicial fuera del pool y vaciado.
  await wizard.getByRole('button', { name: 'Atrás' }).click();
  await wizard.getByRole('button', { name: 'Atrás' }).click();
  const principal = wizard.locator('[data-testid="wizard-target"][data-name="principal"]');
  await principal.getByLabel('principal en el pool').uncheck();
  await principal.getByLabel(/Vaciar principal/).check();
  await wizard.getByRole('button', { name: 'Siguiente' }).click();
  await wizard.getByRole('radio', { name: /Repartir por espacio libre/ }).check();
  await wizard.getByRole('button', { name: 'Siguiente' }).click();
  const review = wizard.getByTestId('pool-step-review');
  await expect(review).toHaveAttribute('data-ok', 'true');
  await expect(review.getByTestId('pool-plan-volumes')).toContainText(
    '1 archivo cambiará de disco',
  );
  await wizard.getByRole('button', { name: 'Siguiente' }).click();
  await wizard.getByLabel('Tu contraseña de administrador').fill(PASSWORD);
  await wizard.getByLabel('Código de verificación').fill(await freshCode(lastStep));
  await wizard.getByRole('button', { name: 'Aplicar' }).click();
  await expect(wizard).toHaveCount(0);
  const job = pool.getByTestId('storage-job');
  await expect(job).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  await expect(job.getByTestId('storage-job-progress')).toContainText('1 movidos');
  await expect(
    pool
      .locator('[data-testid="storage-target"][data-name="principal"]')
      .getByTestId('target-role'),
  ).toContainText('Retirado');
  // El blob está ahora (solo) en el disco nuevo, tras vaciarse la cola de borrado.
  expect(objectFiles(E2E_POOL_DIR)).toHaveLength(1);
});

test('el archivo se descarga idéntico desde el disco nuevo y la verificación queda en el panel', async () => {
  await page.goto('/');
  await expect(item(FILE)).toBeVisible({ timeout: 30_000 });
  const pending = page.waitForEvent('download');
  await item(FILE).click({ button: 'right' });
  await page
    .getByTestId('context-menu')
    .getByRole('menuitem', { name: 'Descargar', exact: true })
    .click();
  const download = await pending;
  expect(sha(readFileSync((await download.path())!))).toBe(sha(CONTENT));

  await page.goto('/admin');
  const pool = page.getByTestId('storage-pool');
  await pool.getByRole('button', { name: 'Verificar ahora' }).click();
  await expect(pool.getByTestId('storage-job')).toHaveAttribute('data-status', 'done', {
    timeout: 60_000,
  });
  await page.reload();
  await expect(
    page
      .getByTestId('storage-pool')
      .locator('[data-testid="storage-target"][data-name="disco2"]')
      .getByTestId('target-verify'),
  ).toContainText('1 revisados', { timeout: 30_000 });
});

test('el registro del servidor no contiene el nombre del archivo', async () => {
  const log = readFileSync('e2e-logs/api.log', 'utf8');
  expect(log.includes(FILE)).toBe(false);
});
