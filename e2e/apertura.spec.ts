/**
 * Apertura a testers (change 15): el admin ve el estado y la lista de comprobaciones, crea una
 * invitación con nota y cuota; la tester se registra (aviso, clave de recuperación verificada) y
 * llega a los primeros pasos con su cuota; sesiones activas desde Ajustes; aviso de intentos
 * fallidos; modo «solo admin» con mensaje; «Acerca de» con versión y créditos.
 */
import { execFileSync } from 'node:child_process';
import { type Browser, type BrowserContext, type Page, expect, test } from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import { E2E_ENV } from '../playwright.config';

test.describe.configure({ mode: 'serial' });
test.use({ locale: 'es-ES' });

const ROOT_PASSWORD = 'Apertura-Root faro cobalto 4410';
const TERE_PASSWORD = 'Apertura-Tere vereda limón 9182';
const problems: string[] = [];
let setupUrl = '';
let inviteUrl = '';
let rootContext: BrowserContext;
let tereContext: BrowserContext;
let root: Page;
let tere: Page;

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
  return context;
}

async function confirmRecoveryKey(page: Page, firstWrong = false) {
  const key = (await page.getByTestId('recovery-key').textContent())!.trim();
  await page.getByLabel(/He guardado mi clave/).check();
  const label = (await page.getByText(/escribe el grupo n\.º \d/).textContent())!;
  const group = key.split('-')[Number(/n\.º (\d)/.exec(label)![1])]!;
  const field = page.getByLabel(/escribe el grupo n\.º/);
  if (firstWrong) {
    await field.fill(group === 'AAAA' ? 'BBBB' : 'AAAA');
    await page.getByRole('button', { name: 'Confirmar y continuar' }).click();
    await expect(page.getByText(/no coincide/i)).toBeVisible();
  }
  await field.fill(group);
}

async function login(page: Page, username: string, password: string) {
  await page.goto('/login');
  await page.getByLabel('Nombre de usuario').fill(username);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Entrar' }).click();
}

async function expectDrive(page: Page) {
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table usage_metrics, audit_log, sessions, invitations, blob_deletions, uploads, derivatives, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
  await sql`delete from instance_settings where key in ('privacy_notice', 'access_mode')`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'root'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
});

test.afterAll(async () => {
  await rootContext?.close();
  await tereContext?.close();
  // El modo «solo admin» no debe quedarse puesto si una prueba falla a medias.
  execFileSync('node', ['apps/api/dist/cli.js', 'access-mode', 'open'], {
    env: { ...process.env, ...E2E_ENV },
  });
});

test('alta del admin y estado de la instancia', async ({ browser }) => {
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
  await expectDrive(root);

  await root.goto('/admin');
  const status = root.getByTestId('admin-status');
  await expect(status.getByTestId('status-version')).not.toBeEmpty();
  // Instancia de pruebas: sin Turnstile y con el aviso por defecto (marcadores sin completar).
  await expect(status.locator('[data-check="notice_placeholders"]')).toBeVisible();
  await expect(status.locator('[data-check="turnstile_off"]')).toBeVisible();
  await expect(status.getByTestId('locks-empty')).toBeVisible();
});

test('invitación con nota y cuota', async () => {
  await root.getByLabel('Nota').fill('Para Tere');
  await root.getByLabel('Cuota inicial (GB)').fill('5');
  await root.getByRole('button', { name: 'Crear invitación' }).click();
  inviteUrl = await root.getByTestId('one-time-link').inputValue();
  expect(inviteUrl).toMatch(/\/invite#[\w-]{43}$/);
  const row = root.getByTestId('invitation-row').first();
  await expect(row).toHaveAttribute('data-status', 'active');
  await expect(row).toContainText('Para Tere');
  await expect(row).toContainText('5 GB');
});

test('registro de la tester y primeros pasos', async ({ browser }) => {
  tereContext = await newContext(browser);
  tere = await tereContext.newPage();
  await tere.goto(inviteUrl);
  await expect(tere.locator('.fd-notice-text')).toContainText('Cifrado de extremo a extremo');
  await tere.getByLabel('Nombre de usuario').fill('tere');
  await tere.getByLabel('Contraseña', { exact: true }).fill(TERE_PASSWORD);
  await tere.getByLabel('Repite la contraseña').fill(TERE_PASSWORD);
  await tere.getByLabel('He leído y acepto el aviso').check();
  await tere.getByRole('button', { name: 'Continuar' }).click();
  await confirmRecoveryKey(tere, true);
  await tere.getByRole('button', { name: 'Confirmar y continuar' }).click();

  const welcome = tere.getByTestId('welcome');
  await expect(welcome).toBeVisible({ timeout: 30_000 });
  await expect(tere).toHaveURL(/\/welcome$/);
  await expect(welcome).toContainText('el administrador no puede recuperarlos', {
    ignoreCase: true,
  });
  await expect(tere.getByTestId('welcome-quota')).toContainText('5 GB');
  await expect(welcome.getByRole('link', { name: 'Activar en Ajustes' })).toBeVisible();
  await tere.getByTestId('welcome-start').click();
  await expectDrive(tere);

  await root.reload();
  const used = root.getByTestId('invitation-row').first();
  await expect(used).toHaveAttribute('data-status', 'used');
  await expect(used.getByTestId('invitation-user')).toContainText('tere');
});

test('sesiones activas: la tester desconecta otro dispositivo', async ({ browser }) => {
  const other = await newContext(browser);
  const otherPage = await other.newPage();
  await login(otherPage, 'tere', TERE_PASSWORD);
  await expectDrive(otherPage);

  await tere.goto('/settings');
  const list = tere.getByTestId('session-list');
  await expect(list.locator('li')).toHaveCount(2);
  await expect(list.locator('li[data-current]')).toContainText('Este dispositivo');
  await list.getByRole('button', { name: 'Desconectar dispositivo' }).click();
  await expect(list.locator('li')).toHaveCount(1);

  await otherPage.reload();
  await expect(otherPage.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible({
    timeout: 30_000,
  });
  await other.close();
});

test('aviso de intentos fallidos al entrar', async ({ browser }) => {
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await login(page, 'tere', 'no es la contraseña de tere 000');
  await expect(page.getByRole('alert')).toHaveText('Usuario o contraseña incorrectos.');
  await page.getByLabel('Contraseña', { exact: true }).fill(TERE_PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expectDrive(page);
  const notice = page.getByTestId('security-notice');
  await expect(notice).toContainText('1 intento fallido');
  await notice.getByRole('button', { name: 'Entendido' }).click();
  await expect(notice).toBeHidden();
  await page.reload();
  await expectDrive(page);
  await expect(page.getByTestId('security-notice')).toHaveCount(0);
  await ctx.close();
});

test('modo «solo admin»: cierra y reabre con un mensaje', async ({ browser }) => {
  await root.goto('/admin');
  const access = root.getByTestId('access-mode');
  await access
    .getByLabel('Mensaje para los usuarios (español)')
    .fill('Mantenimiento hasta las 18:00');
  root.once('dialog', (d) => void d.accept());
  await access.getByRole('button', { name: 'Cerrar a todos menos al admin' }).click();
  await expect(root.getByTestId('access-mode')).toHaveAttribute('data-mode', 'admin_only');

  // La sesión abierta de la tester queda en pausa con el mensaje.
  await tere.goto('/');
  await expect(tere.getByTestId('maintenance')).toContainText('Mantenimiento hasta las 18:00', {
    timeout: 30_000,
  });

  // Una visita nueva ve el aviso en el login y no puede entrar.
  const ctx = await newContext(browser);
  const page = await ctx.newPage();
  await page.goto('/login');
  await expect(page.getByTestId('login-maintenance')).toContainText(
    'Mantenimiento hasta las 18:00',
  );
  await page.getByLabel('Nombre de usuario').fill('tere');
  await page.getByLabel('Contraseña', { exact: true }).fill(TERE_PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('alert')).toContainText('cerrado temporalmente');

  // El admin sigue dentro y reabre.
  await root.reload();
  await root.getByTestId('access-mode').getByRole('button', { name: 'Volver a abrir' }).click();
  await expect(root.getByTestId('access-mode')).toHaveAttribute('data-mode', 'open');
  await tere.reload();
  await expectDrive(tere);
  await ctx.close();
});

/** Espera a que `.fd-main` deje de desplazarse (desplazamientos suaves en curso). */
async function scrollIdle(page: Page) {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const main = document.querySelector('.fd-main')!;
        let last = -1;
        let still = 0;
        const tick = () => {
          still = main.scrollTop === last ? still + 1 : 0;
          last = main.scrollTop;
          if (still >= 10) resolve();
          else requestAnimationFrame(tick);
        };
        tick();
      }),
  );
}

/** Desplaza `.fd-main` con la rueda (como el usuario) hasta dejar `selector` a `offset` px de arriba. */
async function wheelTo(page: Page, selector: string, offset: number) {
  await scrollIdle(page);
  const main = (await page.locator('.fd-main').boundingBox())!;
  await page.mouse.move(main.x + main.width / 2, main.y + main.height / 2);
  const top = await page.locator(selector).evaluate((el) => el.getBoundingClientRect().top);
  await page.mouse.wheel(0, top - main.y - offset);
  await scrollIdle(page);
}

test('índice del panel: clic, sección activa al desplazarse, enlace profundo y puntos', async () => {
  await root.goto('/admin');
  const index = root.getByTestId('admin-index');
  const link = (slug: string) => root.getByTestId(`admin-index-${slug}`);
  await expect(index.getByRole('link')).toHaveCount(8);
  await expect(link('estado')).toHaveAttribute('aria-current', 'location');
  // Columna propia a la izquierda del contenido.
  const nav = (await index.boundingBox())!;
  const content = (await root.locator('.fd-admin__content').boundingBox())!;
  expect(nav.x + nav.width).toBeLessThanOrEqual(content.x);
  // Puntos: el aviso por defecto tiene marcadores (error) y no hay destino de respaldo (ámbar).
  await expect(root.getByTestId('admin-index-dot-estado')).toHaveAttribute('data-level', 'error');
  await expect(link('estado')).toHaveAccessibleName(/Estado y seguridad.*errores/);
  await expect(root.getByTestId('admin-index-dot-respaldos')).toHaveAttribute('data-level', 'warn');
  await expect(link('respaldos')).toHaveAccessibleName(/Respaldos.*ningún destino/);
  await expect(root.getByTestId('admin-index-dot-usuarios')).toHaveCount(0);

  // Clic: hash, foco en el título, sección activa y el índice sigue a la vista (fijo).
  await link('respaldos').click();
  await expect(root).toHaveURL(/\/admin#respaldos$/);
  await expect(root.locator('#backups-title')).toBeFocused();
  await scrollIdle(root);
  if (process.env.FD_SCREENS) {
    await root.screenshot({ path: `${process.env.FD_SCREENS}/admin-index-desktop.png` });
  }
  await expect(root.locator('#backups-title')).toBeInViewport();
  await expect(link('respaldos')).toHaveAttribute('aria-current', 'location');
  await expect(link('estado')).not.toHaveAttribute('aria-current');
  await expect(index).toBeInViewport();
  // Con el teclado: Tab hasta un enlace del índice e Intro.
  await link('invitaciones').focus();
  await root.keyboard.press('Enter');
  await expect(root.locator('#inv-title')).toBeFocused();
  await expect(root).toHaveURL(/\/admin#invitaciones$/);

  // Desplazarse con la rueda: el título que entra en el tercio superior pasa a ser el activo.
  await wheelTo(root, '#users-title', 120);
  await expect(link('usuarios')).toHaveAttribute('aria-current', 'location');
  await wheelTo(root, '#storage-title', 120);
  await expect(link('almacenamiento')).toHaveAttribute('aria-current', 'location');
  // Al final de la página, la última sección (aunque su título no llegue arriba).
  await root.mouse.wheel(0, 100_000);
  await expect(link('aviso')).toHaveAttribute('aria-current', 'location');

  // Enlace profundo en una carga nueva (las secciones de arriba cargan después).
  await root.goto('about:blank');
  await root.goto('/admin#respaldos');
  await expect(link('respaldos')).toHaveAttribute('aria-current', 'location');
  await expect(root.getByTestId('admin-backups')).toBeVisible();
  await expect(root.getByTestId('storage-used')).toBeVisible();
  await root.waitForLoadState('networkidle');
  await expect(root.locator('#backups-title')).toBeInViewport();
  const title = await root
    .locator('#backups-title')
    .evaluate((el) => el.getBoundingClientRect().top);
  expect(title).toBeLessThan(900 / 3);
});

test('«Acerca de»: versión, licencia y créditos', async () => {
  await tere.getByTestId('about-link').click();
  await expect(tere.getByTestId('about-version')).not.toContainText('…');
  await expect(tere.getByTestId('about-credits')).toContainText(
    "Fer's Drive, por Fernando Alcaraz",
  );
  await expect(tere.getByRole('link', { name: 'github.com/MarcosAlcaraz' })).toHaveAttribute(
    'href',
    'https://github.com/MarcosAlcaraz',
  );
  await expect(tere.getByRole('link', { name: 'GNU AGPLv3' })).toBeVisible();
  await expect(tere.getByTestId('about-notice')).toContainText('Clave de recuperación');
  expect(problems).toEqual([]);
});
