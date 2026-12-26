/**
 * Cuentas de extremo a extremo (change 03): alta del admin con TOTP, invitación y registro con
 * clave de recuperación, recarga sin contraseña, cambio de contraseña, recuperación con la RK y
 * cierre de sesión en todos los dispositivos. Canarios: la contraseña y la RK nunca aparecen en
 * ninguna petición, ni en la base de datos, ni en el log de la API. Tampoco hay violaciones de CSP.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import { E2E_ENV } from '../playwright.config';

test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-ES' });

const ADMIN_PASSWORD = 'Canario-Admin lámpara verde 7319';
const ANA_PASSWORD = 'Canario-Ana montaña azul 4821';
const ANA_PASSWORD_2 = 'Canario-Ana2 río tranquilo 5530';
const ANA_PASSWORD_3 = 'Canario-Ana3 bosque dorado 6644';
const PASSWORDS = [ADMIN_PASSWORD, ANA_PASSWORD, ANA_PASSWORD_2, ANA_PASSWORD_3];
// Nombres de carpeta (canarios): nunca deben llegar al servidor en claro.
const FOLDER_A = 'Canario-Carpeta azul 9182';
const FOLDER_A2 = 'Canario-Renombrada ámbar 3377';
const FOLDER_B = 'Canario-Destino 5521';
const FOLDER_C = 'Canario-Borrar 4410';
const FOLDER_NAMES = [FOLDER_A, FOLDER_A2, FOLDER_B, FOLDER_C];
const recoveryKeys: string[] = [];

const requests: { url: string; body: string }[] = [];
const cspProblems: string[] = [];
let setupUrl = '';
let adminTotpSecret = '';
const lastStep = new Map<string, number>();

/** Código TOTP de un paso aún no usado (el servidor rechaza reutilizar un paso). */
async function nextCode(secret: string): Promise<string> {
  for (;;) {
    const step = Math.floor(Date.now() / 30_000);
    if (step > (lastStep.get(secret) ?? 0)) {
      lastStep.set(secret, step);
      return TOTP.generate({ secret: Secret.fromBase32(secret), timestamp: Date.now() });
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function newContext(browser: Browser): Promise<BrowserContext> {
  const context = await browser.newContext({ locale: 'es-ES', acceptDownloads: true });
  context.on('request', (request) => {
    // Cuerpos binarios (trozos cifrados) se escanean también como latin1.
    const buf = request.postDataBuffer();
    requests.push({
      url: request.url(),
      body: buf ? `${buf.toString('utf8')}\n${buf.toString('latin1')}` : '',
    });
  });
  context.on('console', (msg) => {
    const text = msg.text();
    if (/Content Security Policy|Trusted ?Type|TrustedScript|TrustedHTML|ERR_BLOCKED/i.test(text))
      cspProblems.push(text);
  });
  context.on('weberror', (error) => cspProblems.push(`pageerror: ${error.error().message}`));
  return context;
}

async function confirmRecoveryKey(page: Page): Promise<string> {
  const key = (await page.getByTestId('recovery-key').textContent())!.trim();
  expect(key).toMatch(/^FDRK(-[0-9A-Z]{4}){8}$/);
  const download = page.waitForEvent('download');
  await page.getByRole('button', { name: /Descargar kit de emergencia/ }).click();
  const file = await download;
  const kit = readFileSync((await file.path())!, 'utf8');
  expect(kit).toContain(key);
  await page.getByLabel(/He guardado mi clave/).check();
  const label = (await page.getByText(/escribe el grupo n\.º \d/).textContent())!;
  const n = Number(/n\.º (\d)/.exec(label)![1]);
  await page.getByLabel(/escribe el grupo n\.º/).fill(key.split('-')[n]!);
  recoveryKeys.push(key);
  return key;
}

async function fillNewPassword(page: Page, password: string, label = 'Contraseña') {
  await page.getByLabel(label, { exact: true }).fill(password);
  await page.getByLabel('Repite la contraseña').fill(password);
  await expect(page.locator('.fd-strength[data-ok="true"]')).toBeVisible();
}

async function expectHome(page: Page, username: string) {
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await expect(page.getByTestId('root-name')).toHaveText('Mi unidad');
  await expect(page.getByTestId('current-user')).toHaveText(username);
}

async function login(page: Page, username: string, password: string, totpSecret?: string) {
  await page.goto('/login');
  await page.getByLabel('Nombre de usuario').fill(username);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar' }).click();
  if (totpSecret) {
    await page.getByLabel('Código de verificación').fill(await nextCode(totpSecret));
    await page.getByRole('button', { name: 'Verificar' }).click();
  }
  await expectHome(page, username);
}

/** Menú de la cuenta (avatar de la barra superior). */
async function openAccountMenu(page: Page) {
  await page.getByRole('button', { name: /^Cuenta de / }).click();
}

async function logout(page: Page) {
  await openAccountMenu(page);
  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
}

test.beforeAll(() => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  return (async () => {
    // El servidor ya aplicó las migraciones al arrancar; limpia lo que dejen ejecuciones anteriores.
    await sql`truncate table audit_log, sessions, invitations, blob_deletions, uploads, file_versions, stars, node_tombstones, nodes, users restart identity cascade`;
    await sql`delete from instance_settings where key = 'privacy_notice'`;
    await sql.end();
    const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'admin'], {
      env: { ...process.env, ...E2E_ENV },
      encoding: 'utf8',
    });
    setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
  })();
});

let adminContext: BrowserContext;
let adminPage: Page;
let anaContext: BrowserContext;
let anaPage: Page;

test.afterAll(async () => {
  await adminContext?.close();
  await anaContext?.close();
});

test('alta del admin con TOTP obligatorio', async ({ browser }) => {
  adminContext = await newContext(browser);
  adminPage = await adminContext.newPage();
  await adminPage.goto(setupUrl);
  await expect(adminPage.getByTestId('setup-username')).toHaveText('admin');
  // El token se quita de la barra de direcciones.
  expect(new URL(adminPage.url()).hash).toBe('');
  await fillNewPassword(adminPage, ADMIN_PASSWORD);
  await adminPage.getByLabel('He leído y acepto el aviso').check();
  await adminPage.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(adminPage);
  await adminPage.getByRole('button', { name: 'Confirmar y continuar' }).click();
  await expect(adminPage.getByRole('img', { name: /Código QR/ })).toBeVisible();
  adminTotpSecret = (await adminPage.getByTestId('totp-secret').getAttribute('data-secret'))!;
  await adminPage.getByLabel('Código de verificación').fill(await nextCode(adminTotpSecret));
  await adminPage.getByRole('button', { name: 'Activar y terminar' }).click();
  await expectHome(adminPage, 'admin');
  await openAccountMenu(adminPage);
  await expect(adminPage.getByRole('link', { name: 'Administración' })).toBeVisible();
  // El enlace de configuración ya no sirve (en otro navegador, sin sesión).
  const fresh = await newContext(browser);
  const reuse = await fresh.newPage();
  await reuse.goto(setupUrl);
  await expect(reuse.getByRole('alert')).toContainText('no es válido');
  await fresh.close();
});

test('invitación y registro con clave de recuperación', async ({ browser }) => {
  await adminPage.getByRole('link', { name: 'Administración' }).click();
  await adminPage.getByRole('button', { name: 'Crear invitación' }).click();
  const inviteUrl = await adminPage.getByTestId('one-time-link').inputValue();
  expect(inviteUrl).toMatch(/\/invite#[\w-]{43}$/);

  anaContext = await newContext(browser);
  anaPage = await anaContext.newPage();
  await anaPage.goto(inviteUrl);
  await anaPage.getByLabel('Nombre de usuario').fill('ana');
  await fillNewPassword(anaPage, ANA_PASSWORD);
  await anaPage.getByLabel('He leído y acepto el aviso').check();
  await anaPage.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(anaPage);
  await anaPage.getByRole('button', { name: 'Confirmar y continuar' }).click();
  // Tras registrarse por invitación se abren los primeros pasos (change 15).
  await anaPage.getByTestId('welcome-start').click();
  await expectHome(anaPage, 'ana');
  await openAccountMenu(anaPage);
  await expect(anaPage.getByRole('link', { name: 'Ajustes' })).toBeVisible();
  await expect(anaPage.getByRole('link', { name: 'Administración' })).toHaveCount(0);
  await anaPage.keyboard.press('Escape');

  await adminPage.reload();
  await expect(adminPage.locator('tr[data-username="ana"]')).toContainText('Activo');
});

test('recarga sin volver a pedir la contraseña', async () => {
  await anaPage.reload();
  await expectHome(anaPage, 'ana');
  await anaPage.goto('/settings');
  await expect(anaPage.getByRole('heading', { name: 'Ajustes de la cuenta' })).toBeVisible();
});

test('cambio de contraseña', async () => {
  await anaPage.getByLabel('Contraseña actual').fill(ANA_PASSWORD);
  await fillNewPassword(anaPage, ANA_PASSWORD_2, 'Contraseña nueva');
  await anaPage.getByRole('button', { name: 'Cambiar contraseña' }).click();
  await expect(anaPage.getByText('Contraseña cambiada')).toBeVisible({ timeout: 30_000 });
  await logout(anaPage);
  await anaPage.getByLabel('Nombre de usuario').fill('ana');
  await anaPage.getByLabel('Contraseña', { exact: true }).fill(ANA_PASSWORD);
  await anaPage.getByRole('button', { name: 'Entrar' }).click();
  await expect(anaPage.getByRole('alert')).toHaveText('Usuario o contraseña incorrectos.');
  await login(anaPage, 'ana', ANA_PASSWORD_2);
});

test('recuperación con la clave de recuperación', async () => {
  const anaKey = recoveryKeys[1]!;
  await logout(anaPage);
  await anaPage.getByRole('link', { name: '¿Olvidaste tu contraseña?' }).click();
  // La navegación del router va en una transición de React: hasta que se pinta la página de
  // recuperación sigue en pantalla el formulario de inicio de sesión, que también tiene «Nombre de
  // usuario». Sin esta espera, `fill` puede escribir en el formulario que está a punto de irse.
  await expect(anaPage.getByRole('heading', { name: 'Recuperar la cuenta' })).toBeVisible();
  await anaPage.getByLabel('Nombre de usuario').fill('ana');
  // Escrita a mano: minúsculas y espacios.
  await anaPage.getByLabel('Clave de recuperación').fill(anaKey.toLowerCase().replace(/-/g, ' '));
  await anaPage.getByRole('button', { name: 'Continuar' }).click();
  await expect(anaPage.getByText('Clave correcta')).toBeVisible({ timeout: 30_000 });
  await fillNewPassword(anaPage, ANA_PASSWORD_3, 'Contraseña nueva');
  await anaPage.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(anaPage);
  await anaPage.getByRole('button', { name: 'Guardar y entrar' }).click();
  await expectHome(anaPage, 'ana');
  await logout(anaPage);
  await login(anaPage, 'ana', ANA_PASSWORD_3);
});

test('cerrar sesión en todos los dispositivos', async ({ browser }) => {
  const other = await newContext(browser);
  const otherPage = await other.newPage();
  await login(otherPage, 'ana', ANA_PASSWORD_3);
  await anaPage.goto('/settings');
  await anaPage.getByRole('button', { name: 'Cerrar sesión en todos los dispositivos' }).click();
  await expect(anaPage.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
  await otherPage.reload();
  await expect(otherPage.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
  // El registro del dispositivo se borró al recibir 401.
  const records = await otherPage.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const req = indexedDB.open('fd-device', 1);
        req.onsuccess = () => {
          const tx = req.result.transaction('session', 'readonly');
          const count = tx.objectStore('session').count();
          count.onsuccess = () => resolve(count.result);
        };
        req.onerror = () => resolve(-1);
      }),
  );
  expect(records).toBe(0);
  await other.close();
});

test('el admin entra con TOTP', async () => {
  await logout(adminPage);
  await login(adminPage, 'admin', ADMIN_PASSWORD, adminTotpSecret);
});

/** Elemento de la lista de «Mi unidad» con ese nombre (descifrado en el worker). */
const item = (page: Page, name: string) =>
  page.getByTestId('drive-item').filter({ has: page.getByText(name, { exact: true }) });

async function newFolder(page: Page, name: string) {
  await page.getByTestId('new-button').click();
  await page.getByRole('menuitem', { name: 'Carpeta nueva' }).click();
  await page.getByLabel('Nombre de la carpeta').fill(name);
  await page.getByRole('button', { name: 'Crear' }).click();
  await expect(item(page, name)).toBeVisible();
}

/** Acción del menú contextual (clic derecho) de un elemento. */
async function menuAction(page: Page, name: string, action: string) {
  await item(page, name).click({ button: 'right' });
  await page
    .getByTestId('context-menu')
    .getByRole('menuitem', { name: action, exact: true })
    .click();
}

test('Mi unidad: crear, renombrar, mover, papelera y recargar con nombres descifrados', async () => {
  await login(anaPage, 'ana', ANA_PASSWORD_3);
  await expect(anaPage.getByTestId('drive')).toBeVisible();
  await expect(anaPage.getByText('Esta carpeta está vacía')).toBeVisible();

  await newFolder(anaPage, FOLDER_A);
  await newFolder(anaPage, FOLDER_B);

  // Renombrar.
  await menuAction(anaPage, FOLDER_A, 'Renombrar');
  await anaPage.getByLabel('Nombre nuevo').fill(FOLDER_A2);
  await anaPage.getByRole('button', { name: 'Guardar' }).click();
  await expect(item(anaPage, FOLDER_A2)).toBeVisible();
  await expect(item(anaPage, FOLDER_A)).toHaveCount(0);

  // Mover dentro de la otra carpeta (re-envolviendo la NK en el worker).
  await menuAction(anaPage, FOLDER_A2, 'Mover a…');
  const dialog = anaPage.getByTestId('move-dialog');
  await dialog.locator(`[data-testid="move-folder"][data-name="${FOLDER_B}"]`).click();
  await dialog.getByRole('button', { name: 'Mover aquí' }).click();
  await expect(item(anaPage, FOLDER_A2)).toHaveCount(0);

  // Recargar: el árbol se rehace desde el servidor y los nombres se descifran de nuevo.
  await anaPage.reload();
  await expectHome(anaPage, 'ana');
  await item(anaPage, FOLDER_B).dblclick();
  await expect(anaPage.getByTestId('current-folder')).toHaveText(FOLDER_B);
  await expect(item(anaPage, FOLDER_A2)).toBeVisible();

  // Papelera y restaurar.
  await menuAction(anaPage, FOLDER_A2, 'Mover a la papelera');
  await expect(item(anaPage, FOLDER_A2)).toHaveCount(0);
  await anaPage.getByTestId('nav-trash').click();
  await menuAction(anaPage, FOLDER_A2, 'Restaurar');
  await expect(anaPage.getByText('La papelera está vacía')).toBeVisible();
  await anaPage.goBack();
  await expect(item(anaPage, FOLDER_A2)).toBeVisible();

  // Borrado definitivo desde la papelera.
  await anaPage.getByTestId('nav-drive').click();
  await newFolder(anaPage, FOLDER_C);
  await menuAction(anaPage, FOLDER_C, 'Mover a la papelera');
  await anaPage.getByTestId('nav-trash').click();
  await menuAction(anaPage, FOLDER_C, 'Eliminar definitivamente');
  await anaPage
    .getByTestId('purge-dialog')
    .getByRole('button', { name: 'Eliminar definitivamente' })
    .click();
  await expect(anaPage.getByText('La papelera está vacía')).toBeVisible();
});

test('el admin ve el almacenamiento sin nombres de archivos', async () => {
  await openAccountMenu(adminPage);
  await adminPage.getByRole('link', { name: 'Administración' }).click();
  const section = adminPage.getByTestId('admin-storage');
  await expect(section.getByTestId('storage-target')).toHaveCount(1);
  await expect(section.getByTestId('storage-target')).toContainText('Activo');
  await expect(section.locator('tr[data-storage-user="ana"]')).toBeVisible();
  for (const name of FOLDER_NAMES) await expect(adminPage.getByText(name)).toHaveCount(0);
});

test('el panel de administración no recarga en bucle', async () => {
  const adminRequests: string[] = [];
  const onRequest = (request: { url: () => string }) => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith('/api/admin/')) adminRequests.push(pathname);
  };
  adminPage.on('request', onRequest);
  try {
    await adminPage.reload();
    await expect(adminPage.getByTestId('admin-storage').getByTestId('storage-target')).toHaveCount(
      1,
    );
    await adminPage.waitForTimeout(3000);
    // Una petición por sección (invitaciones, usuarios, uso y límites, almacenamiento, respaldos,
    // aviso, estado y bloqueos del change 15, importaciones). El panel de uso se refresca cada 15 s,
    // fuera de esta ventana de 3 s.
    expect(adminRequests.sort()).toEqual([
      '/api/admin/backups',
      '/api/admin/imports',
      '/api/admin/invitations',
      '/api/admin/limits',
      '/api/admin/metrics',
      '/api/admin/notice',
      '/api/admin/security/locks',
      '/api/admin/status',
      '/api/admin/storage',
      '/api/admin/users',
    ]);
  } finally {
    adminPage.off('request', onRequest);
  }
});

// --- Subidas y descargas (change 05) ---------------------------------------------------------------

const FILE_BIG = 'Canario-Informe secreto 7781.bin';
const FILE_RESUME = 'Canario-Reanudable 6620.bin';
const FILE_DUP = 'Canario-Duplicado 3391.txt';
const FILE_AUDIO = 'Canario-Tono 5012.wav';
const FOLDER_UP = 'Canario-Carpeta subida 8840';
const FILE_IN_FOLDER = 'Canario-Dentro 1209.txt';
const FILE_NAMES = [FILE_BIG, FILE_RESUME, FILE_DUP, FILE_AUDIO, FOLDER_UP, FILE_IN_FOLDER];
// Contenido centinela: nunca debe aparecer en claro fuera del navegador.
const CONTENT_CANARY = 'Canario-CONTENIDO-en-claro-4f2a9d';
const workDir = mkdtempSync(join(tmpdir(), 'fd-e2e-'));

const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

/** Contenido de `size` bytes: centinela repetido al principio y bytes pseudoaleatorios. */
function canaryContent(size: number, seed: number): Buffer {
  const out = Buffer.alloc(size);
  let x = seed;
  for (let i = 0; i < size; i++) {
    x = (x * 1103515245 + 12345) >>> 0;
    out[i] = x >>> 24;
  }
  const marker = Buffer.from(`${CONTENT_CANARY}\n`.repeat(64));
  marker.copy(out, 0, 0, Math.min(size, marker.length));
  return out;
}

/** WAV PCM de 1 s (tono de 440 Hz, 8 kHz, 16 bits) para probar la reproducción vía SW. */
/** WAV en silencio de 48 kHz estéreo: 192 kB por segundo. */
function longWav(seconds: number): Buffer {
  const data = seconds * 192_000;
  const b = Buffer.alloc(44 + data);
  b.write('RIFF', 0);
  b.writeUInt32LE(36 + data, 4);
  b.write('WAVEfmt ', 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(2, 22);
  b.writeUInt32LE(48_000, 24);
  b.writeUInt32LE(192_000, 28);
  b.writeUInt16LE(4, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36);
  b.writeUInt32LE(data, 40);
  return b;
}

function wav(): Buffer {
  const rate = 8000;
  const data = Buffer.alloc(rate * 2);
  for (let i = 0; i < rate; i++)
    data.writeInt16LE(Math.round(8000 * Math.sin((2 * Math.PI * 440 * i) / rate)), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

/** Lee un zip sin compresión (central directory) → nombre → contenido. */
function readZip(buf: Buffer): Map<string, Buffer> {
  let eocd = buf.length - 22;
  while (eocd >= 0 && buf.readUInt32LE(eocd) !== 0x06054b50) eocd--;
  expect(eocd).toBeGreaterThanOrEqual(0);
  let count = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (count === 0xffff || offset === 0xffffffff) {
    const loc =
      buf.readUInt32LE(eocd - 20) === 0x07064b50 ? Number(buf.readBigUInt64LE(eocd - 12)) : -1;
    count = Number(buf.readBigUInt64LE(loc + 32));
    offset = Number(buf.readBigUInt64LE(loc + 48));
  }
  const out = new Map<string, Buffer>();
  for (let i = 0; i < count; i++) {
    expect(buf.readUInt32LE(offset)).toBe(0x02014b50);
    expect(buf.readUInt16LE(offset + 10)).toBe(0); // sin compresión
    let size = buf.readUInt32LE(offset + 20);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    let local = buf.readUInt32LE(offset + 42);
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    // ZIP64: tamaños u offset en el campo extra 0x0001.
    const extra = buf.subarray(offset + 46 + nameLen, offset + 46 + nameLen + extraLen);
    for (let p = 0; p + 4 <= extra.length;) {
      const id = extra.readUInt16LE(p);
      const len = extra.readUInt16LE(p + 2);
      if (id === 1) {
        let q = p + 4;
        if (buf.readUInt32LE(offset + 24) === 0xffffffff) q += 8;
        if (size === 0xffffffff) {
          size = Number(extra.readBigUInt64LE(q));
          q += 8;
        }
        if (local === 0xffffffff) local = Number(extra.readBigUInt64LE(q));
      }
      p += 4 + len;
    }
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    out.set(name, buf.subarray(start, start + size));
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

async function useBlobDownloads(page: Page) {
  // Chromium sin interfaz tiene File System Access, pero su diálogo no se puede automatizar.
  await page.evaluate(() => localStorage.setItem('fd.saveMode', 'blob'));
}

async function downloadBytes(
  page: Page,
  click: () => Promise<void>,
): Promise<{ name: string; data: Buffer }> {
  const pending = page.waitForEvent('download');
  await click();
  const download = await pending;
  return { name: download.suggestedFilename(), data: readFileSync((await download.path())!) };
}

const task = (page: Page, name: string) =>
  page.locator(`[data-testid="upload-task"][data-name="${name}"]`);

async function uploadPath(page: Page, path: string | string[]) {
  await page.getByTestId('upload-input').setInputFiles(path);
}

test('subir un archivo de varios MB, recargar y descargarlo idéntico', async () => {
  await useBlobDownloads(anaPage);
  await anaPage.getByTestId('nav-drive').click();
  const content = canaryContent(6 * 1024 * 1024 + 4321, 1);
  const path = join(workDir, FILE_BIG);
  writeFileSync(path, content);
  await uploadPath(anaPage, path);
  await expect(task(anaPage, FILE_BIG)).toHaveAttribute('data-status', 'done', { timeout: 60_000 });
  await expect(item(anaPage, FILE_BIG)).toBeVisible();

  await anaPage.reload();
  await expectHome(anaPage, 'ana');
  await expect(item(anaPage, FILE_BIG)).toBeVisible();
  const got = await downloadBytes(anaPage, () => menuAction(anaPage, FILE_BIG, 'Descargar'));
  expect(got.name).toBe(FILE_BIG);
  expect(got.data.length).toBe(content.length);
  expect(sha256(got.data)).toBe(sha256(content));
});

test('una subida interrumpida se reanuda tras recargar al reelegir el archivo', async () => {
  const content = canaryContent(7 * 1024 * 1024 + 99, 2);
  const path = join(workDir, FILE_RESUME);
  writeFileSync(path, content);
  let puts = 0;
  // La segunda petición de trozos se queda colgada: la recarga la interrumpe a mitad.
  await anaPage.route('**/api/uploads/*/chunks**', async (route) => {
    puts++;
    if (puts === 1) await route.continue();
  });
  await uploadPath(anaPage, path);
  await expect.poll(() => puts, { timeout: 30_000 }).toBe(2);
  const pending = await anaPage.evaluate(async () => (await fetch('/api/uploads')).json());
  expect(pending).toHaveLength(1);
  expect(pending[0].received).toEqual([[0, 4]]);

  // La ruta sigue colgando la petición hasta recargar: quitarla antes la deja seguir y la subida
  // podría terminar antes de la recarga (carrera vista en CI).
  await anaPage.reload();
  await anaPage.unrouteAll({ behavior: 'ignoreErrors' });
  await expectHome(anaPage, 'ana');
  // El archivo aún no aparece en la lista; la bandeja ofrece reanudar.
  await expect(item(anaPage, FILE_RESUME)).toHaveCount(0);
  await expect(task(anaPage, FILE_RESUME)).toHaveAttribute('data-status', 'needs_file');
  await task(anaPage, FILE_RESUME).getByTestId('resume-file-input').setInputFiles(path);
  await expect(task(anaPage, FILE_RESUME)).toHaveAttribute('data-status', 'done', {
    timeout: 60_000,
  });
  expect(await anaPage.evaluate(async () => (await fetch('/api/uploads')).json())).toEqual([]);
  const got = await downloadBytes(anaPage, () => menuAction(anaPage, FILE_RESUME, 'Descargar'));
  expect(sha256(got.data)).toBe(sha256(content));
});

test('nombre duplicado: reemplazar (nueva versión) y conservar ambos', async () => {
  const v1 = Buffer.from(`${CONTENT_CANARY} versión 1\n`);
  const v2 = Buffer.from(`${CONTENT_CANARY} versión 2 más larga\n`);
  const path = join(workDir, FILE_DUP);
  writeFileSync(path, v1);
  await uploadPath(anaPage, path);
  await expect(item(anaPage, FILE_DUP)).toBeVisible({ timeout: 30_000 });

  writeFileSync(path, v2);
  await uploadPath(anaPage, path);
  const dialog = anaPage.getByTestId('duplicate-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByLabel('Reemplazar (nueva versión)')).toBeChecked();
  await dialog.getByRole('button', { name: 'Continuar' }).click();
  await expect(
    anaPage.locator(`[data-testid="upload-task"][data-name="${FILE_DUP}"][data-status="done"]`),
  ).toHaveCount(2, { timeout: 30_000 });
  await expect(item(anaPage, FILE_DUP)).toHaveCount(1);
  const versions = await anaPage.evaluate(async () => {
    const sync = await (await fetch('/api/sync?since=0')).json();
    const files = sync.nodes.filter(
      (n: { type: string; currentVersionId: string | null }) => n.type === 'file',
    );
    const counts = [];
    for (const f of files)
      counts.push((await (await fetch(`/api/nodes/${f.id}/versions`)).json()).length);
    return counts;
  });
  expect(versions).toContain(2);
  const got = await downloadBytes(anaPage, () => menuAction(anaPage, FILE_DUP, 'Descargar'));
  expect(got.data.equals(v2)).toBe(true);

  await uploadPath(anaPage, path);
  await anaPage.getByTestId('duplicate-dialog').getByLabel('Conservar ambos').check();
  await anaPage.getByTestId('duplicate-dialog').getByRole('button', { name: 'Continuar' }).click();
  await expect(item(anaPage, 'Canario-Duplicado 3391 (1).txt')).toBeVisible({ timeout: 30_000 });
  await expect(item(anaPage, FILE_DUP)).toHaveCount(1);
});

test('subir una carpeta completa crea la jerarquía', async () => {
  const dir = join(workDir, FOLDER_UP);
  mkdirSync(join(dir, 'sub'), { recursive: true });
  writeFileSync(join(dir, FILE_IN_FOLDER), `${CONTENT_CANARY} dentro\n`);
  writeFileSync(join(dir, 'sub', 'otro.txt'), `${CONTENT_CANARY} sub\n`);
  await anaPage.getByTestId('upload-folder-input').setInputFiles(dir);
  await expect(item(anaPage, FOLDER_UP)).toBeVisible({ timeout: 30_000 });
  await expect(task(anaPage, 'otro.txt')).toHaveAttribute('data-status', 'done', {
    timeout: 30_000,
  });
  await item(anaPage, FOLDER_UP).dblclick();
  await expect(item(anaPage, FILE_IN_FOLDER)).toBeVisible();
  await expect(item(anaPage, 'sub')).toBeVisible();

  // La carpeta entera como zip generado en el navegador.
  await anaPage.getByTestId('nav-drive').click();
  const zip = await downloadBytes(anaPage, () => menuAction(anaPage, FOLDER_UP, 'Descargar'));
  expect(zip.name).toBe(`${FOLDER_UP}.zip`);
  const entries = readZip(zip.data);
  expect(entries.get(`${FOLDER_UP}/${FILE_IN_FOLDER}`)?.toString()).toBe(
    `${CONTENT_CANARY} dentro\n`,
  );
  expect(entries.get(`${FOLDER_UP}/sub/otro.txt`)?.toString()).toBe(`${CONTENT_CANARY} sub\n`);
});

test('descargar una selección en zip y hacer una copia', async () => {
  const big = canaryContent(6 * 1024 * 1024 + 4321, 1);
  await item(anaPage, FILE_BIG).click();
  await item(anaPage, FILE_DUP).click({ modifiers: ['ControlOrMeta'] });
  const zip = await downloadBytes(anaPage, () =>
    anaPage.getByTestId('action-bar').getByRole('button', { name: 'Descargar' }).click(),
  );
  const entries = readZip(zip.data);
  expect(sha256(entries.get(FILE_BIG)!)).toBe(sha256(big));
  expect(entries.get(FILE_DUP)!.toString()).toContain('versión 2');

  await anaPage.keyboard.press('Escape');
  await menuAction(anaPage, FILE_DUP, 'Hacer una copia');
  const copyName = `Copia de ${FILE_DUP}`;
  await expect(item(anaPage, copyName)).toBeVisible();
  const got = await downloadBytes(anaPage, () => menuAction(anaPage, copyName, 'Descargar'));
  expect(got.data.toString()).toContain('versión 2');
});

test('reproducir audio cifrado vía Service Worker (Range → 206 en claro)', async () => {
  // El SW se registra al cargar; tras activarse controla la página (clientsClaim).
  await anaPage.waitForFunction(() => navigator.serviceWorker?.controller !== null, null, {
    timeout: 30_000,
  });
  await anaPage
    .getByTestId('upload-input')
    .setInputFiles({ name: FILE_AUDIO, mimeType: 'audio/wav', buffer: wav() });
  await expect(item(anaPage, FILE_AUDIO)).toBeVisible({ timeout: 30_000 });
  await item(anaPage, FILE_AUDIO).dblclick();
  const player = anaPage.getByTestId('preview');
  await expect(player).toHaveAttribute('data-via', 'sw');
  const src = await player.getByTestId('media-element').getAttribute('src');
  expect(src).toMatch(/^\/_stream\/[0-9a-f]{32}$/);
  await anaPage.waitForFunction(
    () => {
      const el = document.querySelector<HTMLMediaElement>('[data-testid="media-element"]');
      return el !== null && el.readyState >= 1 && Math.abs(el.duration - 1) < 0.05;
    },
    null,
    { timeout: 30_000 },
  );
  // Un rango arbitrario a través del SW devuelve 206 con los bytes en claro del WAV.
  const part = await anaPage.evaluate(async (url) => {
    const res = await fetch(url, { headers: { range: 'bytes=0-11' } });
    return {
      status: res.status,
      range: res.headers.get('content-range'),
      bytes: [...new Uint8Array(await res.arrayBuffer())],
    };
  }, src!);
  expect(part.status).toBe(206);
  expect(part.range).toBe(`bytes 0-11/${wav().length}`);
  expect(Buffer.from(part.bytes).equals(wav().subarray(0, 12))).toBe(true);
  await player.getByRole('button', { name: 'Cerrar' }).click();
  // Al cerrar, el SW olvida las claves de ese stream.
  await expect
    .poll(() => anaPage.evaluate(async (url) => (await fetch(url)).status, src!))
    .toBe(404);
});

test('vídeo cifrado: se reproduce sin tipo en los metadatos y explica lo que no puede', async () => {
  // Un WebM corto grabado en el propio navegador.
  const webm = await anaPage.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const g = canvas.getContext('2d')!;
    const rec = new MediaRecorder(canvas.captureStream(15), { mimeType: 'video/webm' });
    const parts: Blob[] = [];
    rec.ondataavailable = (e) => parts.push(e.data);
    const stopped = new Promise((r) => (rec.onstop = r));
    rec.start();
    for (let i = 0; i < 15; i++) {
      g.fillStyle = `hsl(${i * 24} 80% 50%)`;
      g.fillRect(0, 0, 160, 90);
      await new Promise((r) => setTimeout(r, 60));
    }
    rec.stop();
    await stopped;
    return [...new Uint8Array(await new Blob(parts).arrayBuffer())];
  });
  await anaPage.getByTestId('upload-input').setInputFiles([
    { name: 'sin-tipo.webm', mimeType: '', buffer: Buffer.from(webm) },
    { name: 'roto.mkv', mimeType: 'video/x-matroska', buffer: Buffer.from('no es un vídeo') },
  ]);
  await expect(item(anaPage, 'roto.mkv')).toBeVisible({ timeout: 30_000 });
  await item(anaPage, 'sin-tipo.webm').dblclick();
  const viewer = anaPage.getByTestId('preview');
  await expect(viewer).toHaveAttribute('data-via', 'sw');
  await anaPage.waitForFunction(
    () => {
      const el = document.querySelector<HTMLVideoElement>('video[data-testid="media-element"]');
      return el !== null && el.videoWidth === 160 && el.currentTime > 0;
    },
    null,
    { timeout: 30_000 },
  );
  await expect(viewer.getByTestId('media-sound-only')).toHaveCount(0);
  await viewer.getByRole('button', { name: 'Cerrar' }).click();

  await item(anaPage, 'roto.mkv').dblclick();
  await expect(viewer.getByRole('alert')).toContainText('no puede reproducir');
  await expect(viewer.getByTestId('media-element')).toHaveCount(0);
  await viewer.getByRole('button', { name: 'Cerrar' }).click();
});

test('la reproducción sigue en el mismo punto si el Service Worker olvida el stream', async () => {
  // Bastante grande para que el navegador no lo tenga entero en memoria.
  await anaPage
    .getByTestId('upload-input')
    .setInputFiles({ name: 'largo.wav', mimeType: 'audio/wav', buffer: longWav(240) });
  await expect(item(anaPage, 'largo.wav')).toBeVisible({ timeout: 60_000 });
  await item(anaPage, 'largo.wav').dblclick();
  const el = anaPage.getByTestId('media-element');
  await expect.poll(() => el.evaluate((m: HTMLMediaElement) => m.readyState)).toBeGreaterThan(2);
  const src = (await el.getAttribute('src'))!;
  await el.evaluate((m: HTMLMediaElement) => m.pause());
  await anaPage.evaluate(async (url) => {
    navigator.serviceWorker.controller!.postMessage({
      type: 'fd-stream-close',
      id: url.split('/').pop(),
    });
    while ((await fetch(url)).status !== 404) await new Promise((r) => setTimeout(r, 50));
  }, src);
  await el.evaluate((m: HTMLMediaElement) => {
    m.currentTime = 200;
    void m.play().catch(() => undefined);
  });
  await expect
    .poll(() => el.evaluate((m: HTMLMediaElement) => m.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(200.5);
  expect(await el.getAttribute('src')).not.toBe(src);
  expect(await el.evaluate((m: HTMLMediaElement) => m.currentTime)).toBeLessThan(230);
  // El navegador también puede detener el Service Worker entero: lo que tenía en memoria se pierde.
  const second = (await el.getAttribute('src'))!;
  await el.evaluate((m: HTMLMediaElement) => m.pause());
  const cdp = await anaPage.context().newCDPSession(anaPage);
  await cdp.send('ServiceWorker.enable');
  await cdp.send('ServiceWorker.stopAllWorkers');
  await cdp.detach();
  await el.evaluate((m: HTMLMediaElement) => {
    m.currentTime = 100;
    void m.play().catch(() => undefined);
  });
  await expect
    .poll(() => el.evaluate((m: HTMLMediaElement) => m.currentTime), { timeout: 30_000 })
    .toBeLessThan(130);
  await expect
    .poll(() => el.evaluate((m: HTMLMediaElement) => m.currentTime), { timeout: 30_000 })
    .toBeGreaterThan(100.5);
  expect(await el.getAttribute('src')).not.toBe(second);
  await anaPage.getByTestId('preview').getByRole('button', { name: 'Cerrar' }).click();
});

test('descarga en streaming servida por el Service Worker', async () => {
  await anaPage.evaluate(() => localStorage.setItem('fd.saveMode', 'sw'));
  try {
    const got = await downloadBytes(anaPage, () => menuAction(anaPage, FILE_DUP, 'Descargar'));
    expect(got.name).toBe(FILE_DUP);
    expect(got.data.toString()).toContain('versión 2');
  } finally {
    await useBlobDownloads(anaPage);
  }
});

test('canarios: ni contraseñas ni claves de recuperación salen del navegador', async () => {
  expect(requests.length).toBeGreaterThan(20);
  const secrets = [
    ...PASSWORDS,
    ...PASSWORDS.map((p) => encodeURIComponent(p)),
    ...recoveryKeys,
    ...recoveryKeys.map((k) => k.replace(/-/g, '')),
    ...recoveryKeys.map((k) => k.slice(5).replace(/-/g, '').toLowerCase()),
    ...recoveryKeys.map((k) => k.toLowerCase().replace(/-/g, ' ')),
    ...FOLDER_NAMES,
    ...FOLDER_NAMES.map((n) => encodeURIComponent(n)),
    ...FOLDER_NAMES.map((n) => JSON.stringify(n).slice(1, -1)),
    ...FILE_NAMES,
    ...FILE_NAMES.map((n) => encodeURIComponent(n)),
    ...FILE_NAMES.map((n) => JSON.stringify(n).slice(1, -1)),
    CONTENT_CANARY,
  ];
  const leaks: string[] = [];
  const scan = (where: string, text: string) => {
    for (const secret of secrets)
      if (text.includes(secret)) leaks.push(`${where}: ${secret.slice(0, 6)}…`);
  };
  for (const { url, body } of requests) scan(`petición ${url}`, `${url}\n${body}`);
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  try {
    const tables = [
      'users',
      'sessions',
      'invitations',
      'nodes',
      'node_tombstones',
      'stars',
      'file_versions',
      'uploads',
      'storage_targets',
      'audit_log',
      'instance_settings',
    ];
    let dump = '';
    for (const table of tables) {
      const rows = await sql.unsafe(`select row_to_json(t)::text as j from ${table} t`);
      dump += rows.map((r) => r.j as string).join('\n');
    }
    expect(dump.length).toBeGreaterThan(500);
    scan('base de datos', dump);
  } finally {
    await sql.end();
  }
  const log = readFileSync('e2e-logs/api.log', 'utf8');
  expect(log.length).toBeGreaterThan(1000);
  scan('log de la API', log);
  // Tampoco en el almacenamiento (marcador, temporales y objetos).
  const walk = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      return statSync(path).isDirectory() ? walk(path) : [path];
    });
  expect(existsSync('e2e-logs/storage/.fers-drive-target')).toBe(true);
  const stored = walk('e2e-logs/storage');
  // Hay blobs de archivos subidos (no solo el marcador).
  expect(stored.filter((f) => f.includes('/objects/')).length).toBeGreaterThan(5);
  for (const file of stored) {
    scan(`almacenamiento ${file}`, readFileSync(file, 'utf8'));
    scan(`almacenamiento ${file}`, readFileSync(file, 'latin1'));
  }
  expect(leaks).toEqual([]);
  expect(cspProblems).toEqual([]);
});
