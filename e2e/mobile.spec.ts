/**
 * Web en el móvil (change 21): las pantallas en un teléfono (táctil, 412×915 y 360×800, vertical y
 * horizontal) sin desplazamiento horizontal, con el cajón lateral, «Nuevo» flotante, pulsación
 * larga, objetivos táctiles de 44 px y campos de 16 px; y el puente con la app Android simulado
 * (`window.fersDriveNative` falso y el sufijo del user agent): `hello`, guardar por la app en trozos,
 * «Cuentas», `session.changed`, `upload.activity`, compartir archivos con la app y enlaces externos.
 * Con FD_SCREENS=<carpeta> guarda capturas de cada pantalla; con FD_MOBILE_AUDIT=1 lista los problemas
 * táctiles de cada pantalla sin fallar.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Browser,
  type BrowserContext,
  type Page,
  devices,
  expect,
  test,
} from '@playwright/test';
import { Secret, TOTP } from 'otpauth';
import postgres from 'postgres';
import {
  derivePasswordKeys,
  initCrypto,
  randomBytes,
  sealAppHandoff,
  unwrapMasterKey,
} from '../packages/crypto/src/index';
import { E2E_BASE_URL, E2E_ENV } from '../playwright.config';

test.describe.configure({ mode: 'serial' });

const PASSWORD = 'Movil-Admin brújula coral 5521';
const SCREENS = process.env.FD_SCREENS ?? '';
const COLLAPSE = 'Contraer';
const PHONE = devices['Pixel 7'];
const NATIVE_UA = `${PHONE.userAgent} FersDriveAndroid/1.4.0`;
const PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mNk+M9QzwAEjDAGNzYAAAQ+AQ6rDrMZAAAAAElFTkSuQmCC';
const cspProblems: string[] = [];
let setupUrl = '';
let totpSecret = '';
let context: BrowserContext;
let page: Page;
const lastStep = { step: 0 };

async function freshCode(): Promise<string> {
  for (;;) {
    const step = Math.floor(Date.now() / 30_000);
    if (step !== lastStep.step) {
      lastStep.step = step;
      return new TOTP({ secret: Secret.fromBase32(totpSecret) }).generate();
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
}

async function shot(p: Page, name: string) {
  if (!SCREENS) return;
  mkdirSync(SCREENS, { recursive: true });
  await p.screenshot({ path: join(SCREENS, `${name}.png`) });
}

const item = (p: Page, name: string) =>
  p.locator(`[data-testid="drive-item"][data-name="${name}"]`);

/**
 * Sin desplazamiento horizontal: ni la página ni ningún contenedor con scroll propio son más anchos
 * que la pantalla. Se compara con el ancho del dispositivo (`viewportSize`), no con `innerWidth`:
 * en un teléfono (`isMobile`) el navegador ensancha el viewport de diseño hasta el contenido más
 * ancho, así que `scrollWidth` e `innerWidth` crecen juntos y el desbordamiento no se ve.
 */
async function expectNoHorizontalScroll(p: Page, where: string) {
  const width = p.viewportSize()!.width;
  const overflow = await p.evaluate((width) => {
    const desc = (el: Element) =>
      `${el.tagName.toLowerCase()}.${String(el.getAttribute('class') ?? '').replace(/\s+/g, '.')}`;
    const all = [...document.body.querySelectorAll<HTMLElement>('*')];
    const shown = (el: HTMLElement) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && !el.closest('.fd-sidebar:not(.fd-sidebar--open)');
    };
    // Lo que se sale por la derecha sin un antepasado que lo recorte dentro de la pantalla
    // (también lo fijo, p. ej. una hoja inferior más ancha que la pantalla, que no ensancha la página).
    const clipped = (el: HTMLElement) => {
      for (let a = el.parentElement; a && a !== document.body; a = a.parentElement) {
        if (
          getComputedStyle(a).overflowX !== 'visible' &&
          a.getBoundingClientRect().right <= width + 1
        )
          return true;
      }
      return false;
    };
    const wide = all
      .filter((el) => shown(el) && el.getBoundingClientRect().right > width + 1 && !clipped(el))
      .map((el) => `${desc(el)} (${Math.round(el.getBoundingClientRect().right)} px)`);
    // Contenedores con scroll propio más anchos que su caja (las tablas anchas sí se desplazan).
    const scrollers = all
      .filter((el) => shown(el) && /auto|scroll/.test(getComputedStyle(el).overflowX))
      .filter(
        (el) =>
          !el.matches(
            '.fd-table-scroll, .fd-table-scroll *, .fd-admin-index__list, input, textarea',
          ),
      )
      .filter((el) => el.scrollWidth > el.clientWidth + 1)
      .map((el) => `${desc(el)} ${el.scrollWidth}>${el.clientWidth}`);
    // Contenedores desplazados en horizontal (p. ej. un `overflow: hidden` movido por un foco).
    const shifted = [document.documentElement, ...all]
      .filter(
        (el) =>
          el.scrollLeft > 0 &&
          !el.matches('.fd-table-scroll, .fd-table-scroll *, .fd-admin-index__list, input'),
      )
      .map((el) => `${desc(el)}:${el.scrollLeft}`);
    return {
      doc: Math.max(document.documentElement.scrollWidth, window.innerWidth) - width,
      wide,
      scrollers,
      shifted,
    };
  }, width);
  if (process.env.FD_MOBILE_AUDIT) {
    if (
      overflow.doc > 0 ||
      overflow.scrollers.length ||
      overflow.shifted.length ||
      overflow.wide.length
    ) {
      console.log(where, 'SCROLL', overflow);
    }
    return;
  }
  expect(overflow.shifted, `${where}: desplazado en horizontal`).toEqual([]);
  expect(overflow.scrollers, `${where}: contenedores con scroll horizontal`).toEqual([]);
  expect(overflow.wide.slice(-6), `${where}: fuera de la pantalla`).toEqual([]);
  expect(overflow.doc, `${where}: página más ancha que ${width} px`).toBeLessThanOrEqual(0);
}

/** Botones visibles más pequeños que 44 px (objetivo táctil), con su descripción. */
async function smallTargets(p: Page): Promise<string[]> {
  return p.evaluate(() => {
    const out: string[] = [];
    for (const el of document.querySelectorAll<HTMLElement>(
      'button, a.fd-button, [role="menuitem"], .fd-sidebar__link, .fd-account__link, select, input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="file"])',
    )) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      const style = getComputedStyle(el);
      if (style.visibility === 'hidden' || el.closest('[hidden], .fd-visually-hidden')) continue;
      if (r.right < 0 || r.left > window.innerWidth) continue;
      if (Math.round(r.height) < 44 || Math.round(r.width) < 44) {
        out.push(
          `${el.tagName.toLowerCase()}.${el.className} «${(el.getAttribute('aria-label') ?? el.textContent ?? '').trim().slice(0, 30)}» ${Math.round(r.width)}×${Math.round(r.height)}`,
        );
      }
    }
    return out;
  });
}

/** Campos de texto con letra < 16 px (el navegador del móvil haría zoom al enfocarlos). */
async function smallInputs(p: Page): Promise<string[]> {
  return p.evaluate(() =>
    [
      ...document.querySelectorAll<HTMLElement>(
        'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]):not([type="hidden"]), select, textarea',
      ),
    ]
      .filter((el) => el.getBoundingClientRect().width > 0)
      .filter((el) => parseFloat(getComputedStyle(el).fontSize) < 16)
      .map((el) => `${el.tagName.toLowerCase()}.${el.className}`),
  );
}

async function expectTouchFriendly(p: Page, where: string) {
  if (process.env.FD_MOBILE_AUDIT) {
    // Diagnóstico: lista los problemas sin fallar (para revisar todas las pantallas de una vez).
    await expectNoHorizontalScroll(p, where);
    console.log(where, { targets: await smallTargets(p), inputs: await smallInputs(p) });
    return;
  }
  await expectNoHorizontalScroll(p, where);
  expect(await smallTargets(p), `${where}: objetivos táctiles < 44 px`).toEqual([]);
  expect(await smallInputs(p), `${where}: campos < 16 px`).toEqual([]);
}

function watch(ctx: BrowserContext) {
  ctx.on('console', (msg) => {
    if (/Content Security Policy|Trusted ?Type|TrustedHTML|ERR_BLOCKED/i.test(msg.text()))
      cspProblems.push(msg.text());
  });
  ctx.on('weberror', (e) => cspProblems.push(`pageerror: ${e.error().message}`));
}

async function phone(browser: Browser, extra: Parameters<Browser['newContext']>[0] = {}) {
  const ctx = await browser.newContext({ ...PHONE, locale: 'es-ES', ...extra });
  watch(ctx);
  return ctx;
}

async function login(p: Page) {
  await p.goto('/login');
  await p.getByLabel('Nombre de usuario').fill('movil');
  await p.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
  await p.getByRole('button', { name: 'Entrar' }).tap();
  await p.getByLabel('Código de verificación').fill(await freshCode());
  await p.getByRole('button', { name: 'Verificar' }).tap();
  await expect(p.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
}

async function uploadFrom(p: Page, files: { name: string; mimeType: string; buffer: Buffer }[]) {
  const chooser = p.waitForEvent('filechooser');
  await p.getByTestId('fab-new').tap();
  await p.getByRole('menuitem', { name: 'Subir archivo' }).tap();
  await (await chooser).setFiles(files);
  for (const f of files) {
    await expect(
      p.locator(`[data-testid="upload-task"][data-name="${f.name}"][data-status="done"]`),
    ).toHaveCount(1, { timeout: 30_000 });
  }
  // Desplegada, la bandeja tapa «Nuevo»; plegada, el botón sube por encima.
  await expect(p.getByTestId('fab-new')).toBeHidden();
  await p.getByTestId('upload-tray').getByRole('button', { name: COLLAPSE }).tap();
  await expect(p.getByTestId('fab-new')).toBeInViewport();
}

/** Pulsación larga con un dedo de verdad (eventos táctiles por CDP: el navegador hace el resto). */
async function longPress(p: Page, selector: string) {
  const box = (await p.locator(selector).first().boundingBox())!;
  const point = { x: box.x + Math.min(60, box.width / 2), y: box.y + box.height / 2 };
  const cdp = await p.context().newCDPSession(p);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await p.waitForTimeout(800);
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
  return point;
}

test.beforeAll(async () => {
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table storage_jobs, imports, usage_metrics, audit_log, sessions, invitations, blob_deletions, uploads, derivatives, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
  await sql.end();
  const out = execFileSync('node', ['apps/api/dist/cli.js', 'create-admin', 'movil'], {
    env: { ...process.env, ...E2E_ENV },
    encoding: 'utf8',
  });
  setupUrl = /https?:\/\/\S+\/setup#\S+/.exec(out)![0];
});

test.afterAll(async () => {
  await context?.close();
});

test('alta desde el teléfono: campos de 16 px y botones táctiles', async ({ browser }) => {
  context = await phone(browser);
  page = await context.newPage();
  await page.goto(setupUrl);
  await expect(page.getByLabel('Contraseña', { exact: true })).toBeVisible();
  await shot(page, 'setup');
  await expectTouchFriendly(page, 'alta');
  await page.getByLabel('Contraseña', { exact: true }).fill(PASSWORD);
  await page.getByLabel('Repite la contraseña').fill(PASSWORD);
  await page.getByLabel('He leído y acepto el aviso').check();
  await page.getByRole('button', { name: 'Continuar' }).tap();
  const key = (await page.getByTestId('recovery-key').textContent())!.trim();
  await shot(page, 'setup-recovery');
  await expectNoHorizontalScroll(page, 'clave de recuperación');
  await page.getByLabel(/He guardado mi clave/).check();
  const label = (await page.getByText(/escribe el grupo n\.º \d/).textContent())!;
  await page
    .getByLabel(/escribe el grupo n\.º/)
    .fill(key.split('-')[Number(/n\.º (\d)/.exec(label)![1])]!);
  await page.getByRole('button', { name: 'Confirmar y continuar' }).tap();
  totpSecret = (await page.getByTestId('totp-secret').getAttribute('data-secret'))!;
  await shot(page, 'setup-totp');
  await expectNoHorizontalScroll(page, 'TOTP');
  await page.getByLabel('Código de verificación').fill(await freshCode());
  await page.getByRole('button', { name: 'Activar y terminar' }).tap();
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await page.evaluate(() => localStorage.setItem('fd.saveMode', 'blob'));
});

test('explorador: cajón lateral, «Nuevo» flotante y carpeta nueva', async () => {
  await expect(page.getByTestId('sidebar')).not.toBeInViewport();
  await expect(page.getByTestId('fab-new')).toBeVisible();
  await shot(page, 'drive-empty');
  await expectTouchFriendly(page, 'explorador vacío');
  await page.getByRole('button', { name: 'Abrir menú' }).tap();
  await expect(page.getByTestId('sidebar')).toBeInViewport();
  await shot(page, 'drawer');
  await expectTouchFriendly(page, 'cajón');
  await page.getByTestId('nav-recent').tap();
  await expect(page).toHaveURL(/\/recent$/);
  await expect(page.getByTestId('sidebar')).not.toBeInViewport();
  await page.getByRole('button', { name: 'Abrir menú' }).tap();
  await page.getByTestId('nav-drive').tap();
  await page.getByTestId('fab-new').tap();
  await shot(page, 'new-menu');
  await page.getByRole('menuitem', { name: 'Carpeta nueva' }).tap();
  const input = page.getByTestId('new-folder-dialog').getByLabel('Nombre de la carpeta');
  await input.fill('Viajes');
  await shot(page, 'new-folder-dialog');
  await expectTouchFriendly(page, 'diálogo carpeta nueva');
  await page.getByRole('button', { name: 'Crear' }).tap();
  await expect(item(page, 'Viajes')).toBeVisible();
});

test('subir, abrir la vista previa y descargar tocando', async () => {
  await uploadFrom(page, [
    { name: 'notas.txt', mimeType: 'text/plain', buffer: Buffer.from('Hola desde el móvil\n') },
    { name: 'foto.png', mimeType: 'image/png', buffer: Buffer.from(PNG_B64, 'base64') },
  ]);
  await shot(page, 'drive-list');
  await expectTouchFriendly(page, 'lista');
  // Un toque abre (sin selección), como en Drive.
  await item(page, 'notas.txt').tap();
  await expect(page.getByTestId('preview')).toBeVisible();
  await expect(page.getByTestId('preview')).toContainText('Hola desde el móvil');
  await shot(page, 'preview-text');
  await expectNoHorizontalScroll(page, 'vista previa');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('preview')).toBeHidden();
  // Descarga desde el menú «⋮» del elemento.
  const download = page.waitForEvent('download');
  await item(page, 'notas.txt')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await page.getByTestId('context-menu').getByRole('menuitem', { name: 'Descargar' }).tap();
  expect(readFileSync((await (await download).path())!, 'utf8')).toBe('Hola desde el móvil\n');
});

test('enlace a un elemento: la app nativa lo abre o lo selecciona sin recargar la página', async () => {
  const node = item(page, 'notas.txt');
  const id = await node.getAttribute('data-item-id');
  const path = new URL(page.url()).pathname;
  // Como `AccountSession.visit` en la app: una entrada del historial para React Router.
  const visit = (to: string) =>
    page.evaluate((p) => {
      (window as { fdSamePage?: boolean }).fdSamePage = true;
      const idx = ((history.state as { idx?: number } | null)?.idx ?? 0) + 1;
      const key = Math.random().toString(36).slice(2, 10);
      history.pushState({ usr: null, key, idx }, '', p);
      window.dispatchEvent(new PopStateEvent('popstate', { state: history.state }));
    }, to);
  for (let i = 0; i < 2; i++) {
    await visit(`${path}#item=${id}`);
    await expect(page.getByTestId('preview')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('preview')).toBeHidden();
  }
  // Con la vista previa abierta, atrás y otro enlace la cierran.
  await page.goBack();
  await expect(page.getByTestId('preview')).toBeVisible();
  await visit(`${path}#select=${id}`);
  await expect(node).toHaveAttribute('data-selected', 'true');
  await expect(page.getByTestId('preview')).toBeHidden();
  await visit(`${path}#item=${id}`);
  await expect(page.getByTestId('preview')).toBeVisible();
  await page.goBack();
  await expect(page.getByTestId('preview')).toBeHidden();
  await visit(`${path}#item=00000000-0000-4000-8000-000000000000`);
  await expect(page.getByTestId('preview')).toBeHidden();
  expect(await page.evaluate(() => (window as { fdSamePage?: boolean }).fdSamePage)).toBe(true);
  await page.keyboard.press('Escape');
  await expect(node).toHaveAttribute('data-selected', 'false');
});

test('pulsación larga: menú contextual y luego selección múltiple', async () => {
  await longPress(page, '[data-testid="drive-item"][data-name="notas.txt"]');
  await expect(page.getByTestId('context-menu')).toBeVisible();
  await shot(page, 'long-press-menu');
  await expectTouchFriendly(page, 'menú contextual');
  // El menú no queda bajo el dedo: soltar no eligió nada y el elemento quedó seleccionado.
  await page.getByTestId('context-menu').press('Escape');
  await expect(page.getByTestId('selection-count')).toHaveText('1 seleccionado');
  // Con selección, tocar otro lo añade; la barra inferior tiene todas las acciones.
  await item(page, 'foto.png').tap();
  await expect(page.getByTestId('selection-count')).toHaveText('2 seleccionados');
  await expect(page.getByTestId('fab-new')).toBeHidden();
  await shot(page, 'selection-bar');
  await expectTouchFriendly(page, 'barra de selección');
  await page.getByRole('button', { name: 'Más acciones', exact: true }).tap();
  await expect(
    page.getByTestId('context-menu').getByRole('menuitem', { name: 'Destacar' }),
  ).toBeVisible();
  await page.getByTestId('context-menu').press('Escape');
  await page.getByRole('button', { name: 'Quitar selección' }).tap();
  await expect(page.getByTestId('action-bar')).toBeHidden();
});

test('cuadrícula, detalles con versiones y búsqueda', async () => {
  await page.getByRole('button', { name: 'Vista de cuadrícula' }).tap();
  await shot(page, 'drive-grid');
  await expectTouchFriendly(page, 'cuadrícula');
  await page.getByRole('button', { name: 'Vista de lista' }).tap();
  await item(page, 'notas.txt')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await page.getByTestId('context-menu').getByRole('menuitem', { name: 'Detalles' }).tap();
  await expect(page.getByTestId('details-panel')).toBeVisible();
  await shot(page, 'details');
  await expectNoHorizontalScroll(page, 'detalles');
  await page
    .getByTestId('details-panel')
    .getByRole('button', { name: /Cerrar/ })
    .first()
    .tap();
  // Recarga antes de buscar: justo tras el alta, el índice local no se llena hasta recargar
  // (comportamiento previo a este change, también en escritorio; search.spec recarga igual).
  await page.reload();
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await page.getByRole('combobox', { name: 'Buscar' }).tap();
  await page.keyboard.type('notas');
  await expect(page.getByTestId('search-suggestion')).toHaveCount(1, { timeout: 30_000 });
  await shot(page, 'search-suggestions');
  await expectNoHorizontalScroll(page, 'sugerencias');
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/search/);
  await expect(item(page, 'notas.txt')).toBeVisible({ timeout: 30_000 });
  await shot(page, 'search');
  await expectTouchFriendly(page, 'búsqueda');
  // Cambiar un filtro sustituye la entrada del historial: la vista previa abierta sigue ahí. Volver
  // atrás sí la cierra.
  await item(page, 'notas.txt').tap();
  await expect(page.getByTestId('preview')).toContainText('Hola desde el móvil');
  const entry = () => page.evaluate(() => (history.state as { key: string }).key);
  const before = await entry();
  // Desde el código: la vista previa tapa los filtros.
  const press = (e: HTMLElement) => e.click();
  await page.getByTestId('chip-modified').evaluate(press);
  await page
    .getByRole('button', { name: 'Hoy', includeHidden: true })
    .evaluate(press as (e: HTMLElement | SVGElement) => void);
  await expect.poll(entry).not.toBe(before);
  await expect(page.getByTestId('preview')).toContainText('Hola desde el móvil');
  await page.goBack();
  await expect(page.getByTestId('preview')).toBeHidden();
  await page.goForward();
  await expect(item(page, 'notas.txt')).toBeVisible({ timeout: 30_000 });
  await page.getByRole('button', { name: 'Abrir menú' }).tap();
  await page.getByTestId('nav-drive').tap();
});

test('compartir: enlace público y solicitud de archivos', async () => {
  await item(page, 'Viajes')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await page.getByTestId('context-menu').getByRole('menuitem', { name: 'Compartir' }).tap();
  const dialog = page.getByTestId('share-dialog');
  await expect(dialog).toBeVisible();
  await shot(page, 'share');
  await expectTouchFriendly(page, 'compartir');
  await dialog.getByTestId('link-create').tap();
  await expect(dialog.getByTestId('link-item')).toHaveCount(1);
  await expect(dialog.getByTestId('request-section')).toBeVisible();
  await shot(page, 'share-link');
  await expectNoHorizontalScroll(page, 'compartir con enlace');
  const url = await dialog.getByTestId('link-url').first().inputValue();
  const requests = dialog.getByTestId('request-section');
  await requests.getByTestId('request-title').fill('Fotos del viaje');
  await requests.getByTestId('request-create').tap();
  const requestUrl = await requests.getByTestId('request-url').last().inputValue();
  await shot(page, 'share-request');
  await expectTouchFriendly(page, 'solicitud de archivos');
  await dialog.getByRole('button', { name: 'Hecho' }).tap();
  // Las páginas públicas del enlace y de la solicitud en otro teléfono.
  const visitor = await phone(page.context().browser()!);
  const v = await visitor.newPage();
  await v.goto(url);
  await expect(v.getByTestId('public-link-title')).toContainText('Viajes', { timeout: 30_000 });
  await shot(v, 'public-link');
  await expectTouchFriendly(v, 'enlace público');
  await v.goto(requestUrl);
  await expect(v.getByTestId('public-request-title')).toHaveText('Fotos del viaje', {
    timeout: 30_000,
  });
  await shot(v, 'public-request');
  await expectTouchFriendly(v, 'solicitud pública');
  await visitor.close();
});

test('papelera, ajustes, administración y acerca de en vertical y horizontal', async () => {
  await item(page, 'foto.png')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await page
    .getByTestId('context-menu')
    .getByRole('menuitem', { name: 'Mover a la papelera' })
    .tap();
  await page.getByRole('button', { name: 'Abrir menú' }).tap();
  await page.getByTestId('nav-trash').tap();
  await expect(item(page, 'foto.png')).toBeVisible();
  await shot(page, 'trash');
  await expectTouchFriendly(page, 'papelera');

  const screens: [string, string][] = [
    ['/settings', 'settings'],
    ['/admin', 'admin'],
    ['/about', 'about'],
    ['/welcome', 'welcome'],
  ];
  for (const viewport of [
    { width: 412, height: 915 },
    { width: 360, height: 800 },
    { width: 800, height: 360 },
  ]) {
    await page.setViewportSize(viewport);
    for (const [path, name] of screens) {
      await page.goto(path);
      await expect(page.locator('.fd-main h1, .fd-main h2').first()).toBeVisible({
        timeout: 30_000,
      });
      await page.waitForLoadState('networkidle');
      await shot(page, `${name}-${viewport.width}x${viewport.height}`);
      await expectTouchFriendly(page, `${path} ${viewport.width}×${viewport.height}`);
    }
    await page.goto('/');
    await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
      timeout: 30_000,
    });
    await shot(page, `drive-${viewport.width}x${viewport.height}`);
    await expectTouchFriendly(page, `explorador ${viewport.width}×${viewport.height}`);
  }
  await page.setViewportSize(PHONE.viewport);
  // Menú de la cuenta: en un navegador no aparece «Cuentas» (solo dentro de la app).
  await page.getByRole('button', { name: /^Cuenta de / }).tap();
  await expect(page.getByTestId('account-menu')).toBeVisible();
  await expect(page.getByTestId('native-accounts')).toHaveCount(0);
  await shot(page, 'account-menu');
  await expectTouchFriendly(page, 'menú de la cuenta');
  await page.getByRole('button', { name: /^Cuenta de / }).tap();
});

// --- «Detalles» del elemento tocado ---------------------------------------------------------------

test('«Detalles» muestra el elemento tocado (⋮, pulsación larga, barra de selección), no la carpeta', async () => {
  const panel = page.getByTestId('details-panel');
  const title = panel.locator('#details-title');
  const close = () => panel.getByRole('button', { name: 'Cerrar detalles' }).tap();
  const expectNotas = async (route: string) => {
    await expect(title, route).toHaveText('notas.txt');
    await expect(panel, route).toContainText('Texto');
    // «Hola desde el móvil\n»: 21 bytes en claro.
    await expect(panel, route).toContainText('21 B');
  };
  const pick = () =>
    page.getByTestId('context-menu').getByRole('menuitem', { name: 'Detalles' }).tap();

  // «⋮»: en táctil abre el menú sin seleccionar el elemento.
  await item(page, 'notas.txt')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await pick();
  await expectNotas('«⋮»');
  await expect(page.getByTestId('action-bar')).toBeHidden();
  await shot(page, 'details-from-more');
  await expectNoHorizontalScroll(page, 'detalles desde «⋮»');
  await close();

  // Pulsación larga: selecciona y abre el menú contextual.
  await longPress(page, '[data-testid="drive-item"][data-name="notas.txt"]');
  await pick();
  await expectNotas('pulsación larga');
  await close();

  // «Más acciones» de la barra de selección (sigue seleccionado tras la pulsación larga).
  await expect(page.getByTestId('selection-count')).toHaveText('1 seleccionado');
  await page.getByRole('button', { name: 'Más acciones', exact: true }).tap();
  await pick();
  await expectNotas('barra de selección');
  await close();
  await page.getByRole('button', { name: 'Quitar selección' }).tap();

  // Sin selección, el botón de la barra muestra la carpeta actual.
  await page.getByTestId('details-toggle').tap();
  await expect(title).toHaveText('Mi unidad');
  await expect(panel).toContainText('Carpeta');
  await close();
});

test('«Detalles» fijado desde «⋮» se suelta al cambiar de carpeta o de selección (tableta táctil)', async () => {
  // Tableta grande en horizontal: el panel es una columna junto a la lista y se sigue tocando.
  await page.setViewportSize({ width: 1280, height: 800 });
  const panel = page.getByTestId('details-panel');
  const title = panel.locator('#details-title');
  const fromMore = async (name: string) => {
    await item(page, name)
      .getByRole('button', { name: /Más acciones/ })
      .tap();
    await page.getByTestId('context-menu').getByRole('menuitem', { name: 'Detalles' }).tap();
    await expect(title).toHaveText(name);
  };

  // Sin selección, «⋮» de notas.txt → Detalles; abrir otra carpeta: el panel muestra esa carpeta.
  await fromMore('notas.txt');
  await item(page, 'Viajes').tap();
  await expect(page.getByTestId('current-folder')).toHaveText('Viajes');
  await expect(title).toHaveText('Viajes');
  await page.getByTestId('root-name').tap();
  await expect(page.getByTestId('current-folder')).toHaveText('Mi unidad');
  await expect(title).toHaveText('Mi unidad');

  // Igual, y luego seleccionar otro elemento y quitar la selección: vuelve a la carpeta.
  await fromMore('notas.txt');
  await longPress(page, '[data-testid="drive-item"][data-name="Viajes"]');
  await page.getByTestId('context-menu').press('Escape');
  await expect(page.getByTestId('selection-count')).toHaveText('1 seleccionado');
  await expect(title).toHaveText('Viajes');
  await page.getByRole('button', { name: 'Quitar selección' }).tap();
  await expect(title).toHaveText('Mi unidad');
  await panel.getByRole('button', { name: 'Cerrar detalles' }).tap();
  await page.setViewportSize(PHONE.viewport);
});

/** Desliza el dedo sobre el área principal (eventos táctiles por CDP; el navegador desplaza). */
async function swipe(p: Page, dy: number) {
  const box = (await p.locator('.fd-main').boundingBox())!;
  const x = Math.round(box.x + box.width / 2);
  const from = Math.round(dy > 0 ? box.y + box.height * 0.85 : box.y + box.height * 0.3);
  const to = Math.round(dy > 0 ? box.y + box.height * 0.3 : box.y + box.height * 0.85);
  const cdp = await p.context().newCDPSession(p);
  let last = await p.locator('.fd-main').evaluate((el) => el.scrollTop);
  // Varias pasadas hasta recorrer `dy` (o no poder desplazarse más).
  for (let moved = 0; moved < Math.abs(dy); moved += Math.abs(to - from)) {
    await cdp.send('Input.dispatchTouchEvent', {
      type: 'touchStart',
      touchPoints: [{ x, y: from }],
    });
    for (let i = 1; i <= 10; i++) {
      await cdp.send('Input.dispatchTouchEvent', {
        type: 'touchMove',
        touchPoints: [{ x, y: Math.round(from + ((to - from) * i) / 10) }],
      });
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    const now = await p.locator('.fd-main').evaluate((el) => el.scrollTop);
    if (now === last) break;
    last = now;
  }
  await cdp.detach();
  await p.waitForTimeout(300);
}

/** La pestaña activa del índice queda centrada en su fila (o la fila está en un extremo). */
async function expectActiveTabCentered(p: Page) {
  await expect
    .poll(() =>
      p.evaluate(() => {
        const list = document.querySelector<HTMLElement>('.fd-admin-index__list')!;
        const tab = list.querySelector<HTMLElement>('[aria-current="location"]')!;
        const l = list.getBoundingClientRect();
        const r = tab.getBoundingClientRect();
        const max = list.scrollWidth - list.clientWidth;
        const visible = r.left >= l.left - 1 && r.right <= l.right + 1;
        const centered = Math.abs(r.left + r.width / 2 - (l.left + l.width / 2)) < 8;
        const atEdge = list.scrollLeft <= 1 || list.scrollLeft >= max - 1;
        return visible && (centered || atEdge);
      }),
    )
    .toBe(true);
}

test('índice del panel en el teléfono: pestañas fijas, toque, desplazamiento y enlace profundo', async () => {
  await page.setViewportSize(PHONE.viewport);
  await page.goto('/admin');
  const index = page.getByTestId('admin-index');
  const tab = (slug: string) => page.getByTestId(`admin-index-${slug}`);
  await expect(tab('estado')).toHaveAttribute('aria-current', 'location');
  // Fila de pestañas bajo la barra de la app, a lo ancho.
  const header = (await page.locator('.fd-header').boundingBox())!;
  const bar = (await index.boundingBox())!;
  expect(bar.y).toBeGreaterThanOrEqual(header.y + header.height - 1);
  expect(bar.height).toBeLessThan(80);
  await page.waitForLoadState('networkidle');
  await expectTouchFriendly(page, 'índice del panel');

  // Tocar una pestaña lejana: hash, foco, título visible bajo la fila y pestaña centrada.
  await tab('importar').scrollIntoViewIfNeeded();
  await tab('importar').tap();
  await expect(page).toHaveURL(/\/admin#importar$/);
  await expect(page.locator('#import-title')).toBeFocused();
  await expect(tab('importar')).toHaveAttribute('aria-current', 'location');
  await expect(index).toBeInViewport();
  await expect
    .poll(async () => {
      const t = (await page.locator('#import-title').boundingBox())!;
      const b = (await index.boundingBox())!;
      return t.y >= b.y + b.height && t.y < 915 / 2;
    })
    .toBe(true);
  await expectActiveTabCentered(page);
  await shot(page, 'admin-index-tap');

  // Desplazarse con el dedo hacia arriba: cambia la pestaña activa y se centra.
  const before = await page.locator('.fd-main').evaluate((el) => el.scrollTop);
  await swipe(page, -2500);
  expect(await page.locator('.fd-main').evaluate((el) => el.scrollTop)).toBeLessThan(before - 500);
  await expect(tab('importar')).not.toHaveAttribute('aria-current', 'location');
  await expect(index).toBeInViewport();
  await expectActiveTabCentered(page);
  await swipe(page, 100_000);
  await expect(tab('aviso')).toHaveAttribute('aria-current', 'location');
  await expectActiveTabCentered(page);
  await expectNoHorizontalScroll(page, 'índice del panel al final');

  // Enlace profundo en una carga nueva.
  await page.goto('about:blank');
  await page.goto('/admin#respaldos');
  await expect(tab('respaldos')).toHaveAttribute('aria-current', 'location');
  await page.waitForLoadState('networkidle');
  await expect(page.locator('#backups-title')).toBeInViewport();
  await expectActiveTabCentered(page);
  await shot(page, 'admin-index-deep-link');
  expect(cspProblems).toEqual([]);
});

test('inicio de sesión en el teléfono', async ({ browser }) => {
  const ctx = await phone(browser);
  const p = await ctx.newPage();
  await p.goto('/login');
  await expect(p.getByRole('heading', { name: 'Iniciar sesión' })).toBeVisible();
  await shot(p, 'login');
  await expectTouchFriendly(p, 'inicio de sesión');
  await p.setViewportSize({ width: 800, height: 360 });
  await shot(p, 'login-landscape');
  await expectTouchFriendly(p, 'inicio de sesión horizontal');
  await p.setViewportSize(PHONE.viewport);
  await p.goto('/recover');
  await expect(p.locator('.fd-main h1').first()).toBeVisible();
  await shot(p, 'recover');
  await expectTouchFriendly(p, 'recuperar cuenta');
  await ctx.close();
});

// --- Puente nativo simulado ------------------------------------------------------------------

interface FakeLog {
  sent: { type: string; [k: string]: unknown }[];
  saved: Record<string, { meta: Record<string, unknown>; chunks: string[]; ended: boolean }>;
}

/**
 * `window.fersDriveNative` falso: responde como la app (hello, save.*, incoming.read, cuentas,
 * enlaces externos) y guarda lo que recibe en `window.__fakeNative`. `incoming` = archivos que la
 * app «compartió» (token → base64).
 */
function installFakeNative(incoming: Record<string, string>) {
  const log = { sent: [] as unknown[], saved: {} as Record<string, unknown> };
  (window as unknown as { __fakeNative: unknown }).__fakeNative = log;
  let handles = 0;
  const port = {
    onmessage: null as null | ((e: { data: string }) => void),
    postMessage(raw: string) {
      const msg = JSON.parse(raw) as { id: string; type: string; [k: string]: unknown };
      log.sent.push(msg);
      const reply = (body: Record<string, unknown>) =>
        setTimeout(
          () => port.onmessage?.({ data: JSON.stringify({ v: 1, id: msg.id, ...body }) }),
          5,
        );
      switch (msg.type) {
        case 'hello':
          return reply({
            ok: true,
            result: { appVersion: '1.4.0', platform: 'android', features: ['save', 'incoming'] },
          });
        case 'save.begin': {
          const handle = `h${++handles}`;
          (log.saved as Record<string, unknown>)[handle] = {
            meta: { name: msg.name, mime: msg.mime, size: msg.size, mode: msg.mode },
            chunks: [],
            ended: false,
          };
          return reply({ ok: true, result: { handle } });
        }
        case 'save.chunk':
          (log.saved as Record<string, { chunks: string[] }>)[msg.handle as string]!.chunks.push(
            msg.dataB64 as string,
          );
          return reply({ ok: true });
        case 'save.end':
          (log.saved as Record<string, { ended: boolean }>)[msg.handle as string]!.ended = true;
          return reply({ ok: true, result: { ok: true } });
        case 'incoming.read': {
          const bin = atob(incoming[msg.token as string] ?? '');
          const start = msg.offset as number;
          const part = bin.slice(start, start + (msg.length as number));
          return reply({
            ok: true,
            result: { dataB64: btoa(part), eof: start + part.length >= bin.length },
          });
        }
        case 'accounts.open':
        case 'update.open':
        case 'external.open':
          return reply({ ok: true });
        default:
          return undefined;
      }
    },
  };
  (window as unknown as { fersDriveNative: unknown }).fersDriveNative = port;
  (window as unknown as { __fakeEmit: (data: unknown) => void }).__fakeEmit = (data) =>
    port.onmessage?.({ data: JSON.stringify(data) });
}

const sentOf = (p: Page) =>
  p.evaluate(() => (window as unknown as { __fakeNative: FakeLog }).__fakeNative.sent);

test('app nativa simulada: hello, sesión, cuentas, guardar por trozos y enlaces externos', async ({
  browser,
}) => {
  const ctx = await phone(browser, { userAgent: NATIVE_UA });
  // Archivo «compartido» de 1,3 MB: tres lecturas de 512 KiB.
  const big = Buffer.alloc(1_300_000);
  for (let i = 0; i < big.length; i++) big[i] = (i * 7) & 0xff;
  await ctx.addInitScript(installFakeNative, {
    't-1': Buffer.from('compartido desde otra app\n').toString('base64'),
    't-2': big.toString('base64'),
  });
  const p = await ctx.newPage();
  await login(p);
  // hello al arrancar y la sesión abierta (usuario y servidor; nada más).
  await expect.poll(async () => (await sentOf(p)).map((m) => m.type)).toContain('session.changed');
  const sent = await sentOf(p);
  expect(sent[0]!.type).toBe('hello');
  const session = sent.filter((m) => m.type === 'session.changed').at(-1)!;
  expect(session).toMatchObject({ v: 1, state: 'signed_in', username: 'movil' });
  expect(Object.keys(session).sort()).toEqual([
    'id',
    'serverName',
    'state',
    'type',
    'username',
    'v',
  ]);

  // Versión nueva de la app: botón en la cabecera, sin desbordar, que pide abrir su página.
  await expect(p.getByTestId('native-update')).toHaveCount(0);
  await p.evaluate(() =>
    (window as unknown as { __fakeEmit: (d: unknown) => void }).__fakeEmit({
      v: 1,
      type: 'event',
      event: 'update.available',
      version: '9.9.9',
    }),
  );
  const update = p.getByRole('button', { name: 'Actualización disponible: v9.9.9' });
  await expect(update).toBeVisible();
  await shot(p, 'update-button');
  await expectTouchFriendly(p, 'botón de actualizar');
  await update.tap();
  await expect.poll(async () => (await sentOf(p)).map((m) => m.type)).toContain('update.open');
  await expect(update).toBeVisible();

  // «Cuentas» en el menú de la cuenta → accounts.open.
  await p.getByRole('button', { name: /^Cuenta de / }).tap();
  await p.getByTestId('native-accounts').tap();
  await expect.poll(async () => (await sentOf(p)).map((m) => m.type)).toContain('accounts.open');

  // Descargar: el claro va a la app en trozos (sin descarga del navegador).
  let browserDownload = false;
  p.on('download', () => (browserDownload = true));
  await item(p, 'notas.txt')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await p.getByTestId('context-menu').getByRole('menuitem', { name: 'Descargar' }).tap();
  await expect
    .poll(() =>
      p.evaluate(() =>
        Object.values((window as unknown as { __fakeNative: FakeLog }).__fakeNative.saved).some(
          (s) => s.ended,
        ),
      ),
    )
    .toBe(true);
  const saved = await p.evaluate(
    () => (window as unknown as { __fakeNative: FakeLog }).__fakeNative.saved,
  );
  const first = Object.values(saved)[0]!;
  expect(first.meta).toEqual({ name: 'notas.txt', mime: 'text/plain', size: 21, mode: 'download' });
  expect(Buffer.concat(first.chunks.map((c) => Buffer.from(c, 'base64'))).toString()).toBe(
    'Hola desde el móvil\n',
  );
  expect(browserDownload).toBe(false);
  // «Enviar a otra app…» usa el modo share.
  await item(p, 'notas.txt')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await p.getByTestId('context-menu').getByRole('menuitem', { name: 'Enviar a otra app…' }).tap();
  await expect
    .poll(async () => (await sentOf(p)).filter((m) => m.type === 'save.begin').map((m) => m.mode))
    .toEqual(['download', 'share']);

  // Archivos compartidos con la app: «Subir a…» y subida cifrada por la cola normal.
  await p.evaluate(() =>
    (window as unknown as { __fakeEmit: (d: unknown) => void }).__fakeEmit({
      v: 1,
      type: 'event',
      event: 'incoming.files',
      batch: 'b-1',
      files: [
        { token: 't-1', name: 'compartido.txt', mime: 'text/plain', size: 26 },
        { token: 't-2', name: 'grande.bin', mime: 'application/octet-stream', size: 1_300_000 },
      ],
    }),
  );
  const dialog = p.getByTestId('incoming-dialog');
  await expect(dialog).toContainText('Subir 2 archivos a…');
  await shot(p, 'incoming-dialog');
  await expectTouchFriendly(p, 'subir a…');
  await dialog.getByTestId('move-folder').filter({ hasText: 'Viajes' }).tap();
  await dialog.getByTestId('move-confirm').tap();
  for (const name of ['compartido.txt', 'grande.bin']) {
    await expect(
      p.locator(`[data-testid="upload-task"][data-name="${name}"][data-status="done"]`),
    ).toHaveCount(1, { timeout: 30_000 });
  }
  await expect.poll(async () => (await sentOf(p)).map((m) => m.type)).toContain('incoming.done');
  const after = await sentOf(p);
  expect(after.find((m) => m.type === 'incoming.done')).toMatchObject({ batch: 'b-1' });
  const reads = after.filter((m) => m.type === 'incoming.read' && m.token === 't-2');
  expect(reads.length).toBeGreaterThanOrEqual(3);
  expect(Math.max(...reads.map((m) => m.length as number))).toBeLessThanOrEqual(512 * 1024);
  // Actividad de subida: activa y luego inactiva (el último estado llega aunque se agrupe).
  await expect
    .poll(async () => (await sentOf(p)).filter((m) => m.type === 'upload.activity').at(-1))
    .toMatchObject({ active: false, done: 2, total: 2 });
  const activity = (await sentOf(p)).filter((m) => m.type === 'upload.activity');
  expect(activity[0]).toMatchObject({ active: true });
  // Ningún mensaje lleva claves ni secretos de sesión.
  expect(JSON.stringify(after)).not.toMatch(/sessionSecret|authKey|wrapped|"mk"/);

  // Lo subido se descarga idéntico (por la app).
  await item(p, 'Viajes').tap();
  await expect(item(p, 'grande.bin')).toBeVisible();
  await item(p, 'grande.bin')
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await p.getByTestId('context-menu').getByRole('menuitem', { name: 'Descargar' }).tap();
  await expect
    .poll(() =>
      p.evaluate(
        () =>
          Object.values((window as unknown as { __fakeNative: FakeLog }).__fakeNative.saved).filter(
            (s) => s.ended,
          ).length,
      ),
    )
    .toBe(3);
  const back = Object.values(
    await p.evaluate(() => (window as unknown as { __fakeNative: FakeLog }).__fakeNative.saved),
  ).find((s) => s.meta.name === 'grande.bin')!;
  const bytes = Buffer.concat(back.chunks.map((c) => Buffer.from(c, 'base64')));
  expect(bytes.equals(big)).toBe(true);
  expect(Math.max(...back.chunks.map((c) => Buffer.from(c, 'base64').length))).toBe(512 * 1024);

  // Enlaces a otro origen → external.open (el WebView no sale del servidor).
  await p.goto('/about');
  const external = p.locator('.fd-main a[target="_blank"]').first();
  const href = await external.getAttribute('href');
  await external.tap();
  await expect
    .poll(async () => (await sentOf(p)).filter((m) => m.type === 'external.open').map((m) => m.url))
    .toContain(new URL(href!).href);
  expect(p.url()).toMatch(/\/about/);

  // Cerrar sesión → session.changed signed_out.
  await p.goto('/');
  await p.getByRole('button', { name: /^Cuenta de / }).tap();
  await p.getByRole('button', { name: 'Cerrar sesión' }).tap();
  await expect
    .poll(async () => (await sentOf(p)).filter((m) => m.type === 'session.changed').at(-1))
    .toMatchObject({
      state: 'signed_out',
    });
  await ctx.close();
});

// --- Nombres largos en anchos reales (al final: llena «Mi unidad») -----------------------------

const LONG_FOLDERS = [
  'Documentos_importantes_de_la_familia_escaneados_y_cifrados_2026',
  'Carpeta con un nombre larguísimo para probar la ruta de navegación en el teléfono',
  'SinEspaciosNiGuionesUnNombreDeCarpetaQueNoSePuedePartirPorNingunLado1234567890',
];
const LONG_FILES = [
  'Presupuesto_definitivo_de_la_reforma_de_la_cocina_y_el_baño_versión_final_FINAL_revisada_2026.pdf',
  `${'A'.repeat(120)}.txt`,
  'Fotos de las vacaciones de verano en la costa con toda la familia y los amigos 2026.jpg',
  ...Array.from(
    { length: 20 },
    (_, i) => `archivo-${String(i + 1).padStart(2, '0')}-con-un-nombre-bastante-largo.txt`,
  ),
];
const PHONE_WIDTHS = [320, 360, 375, 384, 390, 393, 412, 430];

/**
 * El explorador en cada estado (lista, cuadrícula, bandeja de subidas desplegada, barra de
 * selección, cajón, menú de la cuenta, búsqueda y ruta de varios niveles) sin scroll horizontal.
 */
/** Pulsación larga sobre el primer elemento: la barra de selección abajo. */
async function selectionBar(p: Page, where: string) {
  await longPress(p, '[data-testid="drive-item"]');
  await p.getByTestId('context-menu').press('Escape');
  await expect(p.getByTestId('action-bar')).toBeVisible();
  await expectNoHorizontalScroll(p, `${where} barra de selección`);
  await p.getByTestId('action-bar').getByRole('button').first().tap();
  await expect(p.getByTestId('action-bar')).toBeHidden();
}

async function sweepExplorer(
  p: Page,
  where: string,
  labels: { list: string; grid: string },
  select = true,
) {
  for (const layout of [labels.grid, labels.list]) {
    await p.getByRole('button', { name: layout }).tap();
    await expectNoHorizontalScroll(p, `${where} ${layout}`);
  }
  if (select) await selectionBar(p, where);
  await p.locator('.fd-pane__menu').tap();
  await expect(p.getByTestId('sidebar')).toBeInViewport();
  await expectNoHorizontalScroll(p, `${where} cajón`);
  await p
    .locator('.fd-drawer-backdrop')
    .tap({ position: { x: p.viewportSize()!.width - 10, y: 400 } });
  await expect(p.getByTestId('sidebar')).not.toBeInViewport();
  await p.getByRole('button', { name: /^(Cuenta de|Account of) / }).tap();
  await expect(p.getByTestId('account-menu')).toBeVisible();
  await expectNoHorizontalScroll(p, `${where} menú de la cuenta`);
  await p.getByRole('button', { name: /^(Cuenta de|Account of) / }).tap();
  await p.getByRole('combobox').tap();
  await p.keyboard.type('archivo');
  await expectNoHorizontalScroll(p, `${where} búsqueda`);
  await p.keyboard.press('Escape');
  await p.getByRole('combobox').blur();
}

test('app nativa simulada: inicio de sesión en la app y entrega única de claves', async ({
  browser,
}) => {
  test.setTimeout(180_000);
  await initCrypto();
  const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64url');
  const un64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));
  const ctx = await phone(browser, { userAgent: NATIVE_UA });
  // Lo que hace la app: iniciar sesión fuera de la página (las cookies van al mismo contexto) y
  // sellar la MK para la clave que manda el worker.
  let mk = new Uint8Array();
  let userId = '';
  let origin = E2E_BASE_URL;
  const signIn = async () => {
    const post = async (path: string, data: unknown) => {
      const r = await ctx.request.post(path, { data, headers: { 'x-fd-csrf': '1' } });
      expect(r.status(), path).toBe(200);
      return r.json();
    };
    const { kdf } = await post('/api/auth/prelogin', { username: 'movil' });
    const keys = await derivePasswordKeys(PASSWORD, { ...kdf, salt: un64(kdf.salt) });
    await post('/api/auth/login', {
      username: 'movil',
      authKey: b64(keys.authKey),
      remember: false,
    });
    await post('/api/auth/totp', { code: await freshCode() });
    const mine = await (await ctx.request.get('/api/me/keys')).json();
    userId = mine.userId;
    mk = await unwrapMasterKey(keys.kekPw, un64(mine.wrappedMkPw), { userId, kind: 'pw' });
  };
  await ctx.exposeFunction('__sealForWeb', async (nonce: string, pk: string) =>
    b64(await sealAppHandoff(un64(pk), { nonce: un64(nonce), origin, userId }, mk)),
  );
  await ctx.addInitScript(installFakeNative, {});
  await ctx.addInitScript(() => {
    const w = window as unknown as {
      fersDriveNative: { postMessage: (raw: string) => void };
      __fakeNative: { sent: unknown[] };
      __fakeEmit: (d: unknown) => void;
      __sealForWeb: (nonce: string, pk: string) => Promise<string>;
    };
    const base = w.fersDriveNative.postMessage;
    w.fersDriveNative.postMessage = (raw) => {
      const msg = JSON.parse(raw) as { id: string; type: string; nonce: string; pk: string };
      const ok = (result: unknown) => w.__fakeEmit({ v: 1, id: msg.id, ok: true, result });
      if (msg.type === 'hello') {
        w.__fakeNative.sent.push(msg);
        const features = ['save', 'incoming', 'native-login'];
        setTimeout(() => ok({ appVersion: '1.4.0', platform: 'android', features }), 5);
      } else if (msg.type.startsWith('login.')) {
        w.__fakeNative.sent.push(msg);
        if (msg.type === 'login.claim') {
          void w.__sealForWeb(msg.nonce, msg.pk).then((sealed) => ok({ sealed }));
        } else setTimeout(() => ok({}), 5);
      } else base(raw);
    };
  });
  const p = await ctx.newPage();
  const emit = (event: string, fields = {}) =>
    p.evaluate((d) => (window as unknown as { __fakeEmit: (d: unknown) => void }).__fakeEmit(d), {
      v: 1,
      type: 'event',
      event,
      ...fields,
    });
  const last = async (type: string) => (await sentOf(p)).filter((m) => m.type === type).at(-1);

  // La página pide la pantalla de la app; el formulario web sigue a mano.
  await p.goto('/');
  await expect(p.getByTestId('native-login')).toBeVisible();
  await expect.poll(() => last('login.open')).toMatchObject({ expired: false });
  await expect(p.getByLabel('Contraseña')).toHaveCount(0);
  await shot(p, 'native-login');
  await expectTouchFriendly(p, 'inicio de sesión en la app');
  await expectNoHorizontalScroll(p, 'inicio de sesión en la app');
  await emit('login.dismissed');
  await expect(p.getByLabel('Contraseña')).toBeVisible();

  // Caja de otro origen: la web la rechaza y no queda media sesión.
  await p.reload();
  await expect.poll(() => last('login.open')).toBeTruthy();
  await signIn();
  expect((await ctx.request.get('/api/me')).status()).toBe(200);
  origin = 'https://otro.example.com';
  await emit('login.completed', { nonce: b64(randomBytes(32)), remember: false });
  await expect.poll(() => last('login.finish')).toMatchObject({ ok: false });
  await expect(p.getByRole('alert')).toBeVisible();
  expect((await ctx.request.get('/api/me')).status()).toBe(401);

  // La buena: abre el explorador sin contraseña, y la recarga conserva la sesión.
  origin = E2E_BASE_URL;
  await signIn();
  const nonce = b64(randomBytes(32));
  await emit('login.completed', { nonce, remember: false });
  await expect(p.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await expect.poll(() => last('login.finish')).toMatchObject({ nonce, ok: true });
  expect((await sentOf(p)).filter((m) => m.type === 'login.claim')).toHaveLength(2);
  await p.reload();
  await expect(p.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  expect(await last('login.open')).toBeUndefined();
  await ctx.close();
});

test('app nativa simulada: alta y recuperación en la app, con el formulario web de reserva', async ({
  browser,
}) => {
  test.setTimeout(120_000);
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Crear invitación' }).tap();
  const inviteUrl = await page.getByTestId('one-time-link').inputValue();
  const token = inviteUrl.split('#')[1]!;
  const ctx = await phone(browser, { userAgent: NATIVE_UA });
  await ctx.addInitScript(installFakeNative, {});
  await ctx.addInitScript(() => {
    const w = window as unknown as {
      fersDriveNative: { postMessage: (raw: string) => void };
      __fakeNative: { sent: unknown[] };
      __fakeEmit: (d: unknown) => void;
    };
    const base = w.fersDriveNative.postMessage;
    w.fersDriveNative.postMessage = (raw) => {
      const msg = JSON.parse(raw) as { id: string; type: string };
      const result =
        msg.type === 'hello'
          ? {
              appVersion: '1.4.0',
              platform: 'android',
              features: ['save', 'native-login', 'native-account'],
            }
          : {};
      if (msg.type === 'hello' || msg.type === 'account.open') {
        w.__fakeNative.sent.push(msg);
        setTimeout(() => w.__fakeEmit({ v: 1, id: msg.id, ok: true, result }), 5);
      } else base(raw);
    };
  });
  const p = await ctx.newPage();
  const opened = async () => (await sentOf(p)).filter((m) => m.type === 'account.open').at(-1);
  const dismiss = () =>
    p.evaluate(() =>
      (window as unknown as { __fakeEmit: (d: unknown) => void }).__fakeEmit({
        v: 1,
        type: 'event',
        event: 'login.dismissed',
      }),
    );

  // El token llega a la app y sale de la barra de direcciones; la página no pide la contraseña.
  await p.goto(inviteUrl);
  await expect.poll(opened).toMatchObject({ mode: 'invite', token });
  await expect(p.getByTestId('native-login')).toBeVisible();
  expect(p.url()).not.toContain(token);
  await expect(p.getByLabel('Contraseña', { exact: true })).toHaveCount(0);
  await shot(p, 'native-invite');
  await expectTouchFriendly(p, 'alta en la app');
  await expectNoHorizontalScroll(p, 'alta en la app');
  // De vuelta al formulario, el enlace sigue sirviendo.
  await dismiss();
  await expect(p.getByLabel('Nombre de usuario')).toBeVisible();
  await expect(p.getByLabel('Contraseña', { exact: true })).toBeVisible();

  await p.goto('/recover');
  await expect.poll(opened).toMatchObject({ mode: 'recover' });
  expect(await opened()).not.toHaveProperty('token');
  await dismiss();
  await expect(p.getByLabel('Clave de recuperación')).toBeVisible();

  // Un enlace mal copiado no llega a la app.
  await p.goto('/setup#corto');
  await expect(p.getByRole('alert')).toContainText('no es válido');
  expect(await opened()).toBeUndefined();
  await ctx.close();
});

test('app nativa simulada: el botón de actualizar cabe sin sesión en teléfonos estrechos', async ({
  browser,
}) => {
  const ctx = await phone(browser, { userAgent: NATIVE_UA });
  await ctx.addInitScript(installFakeNative, {});
  const p = await ctx.newPage();
  for (const width of [320, 360, 393, 412]) {
    await p.setViewportSize({ width, height: 800 });
    await p.goto('/login');
    await expect.poll(async () => (await sentOf(p)).map((m) => m.type)).toContain('hello');
    await p.evaluate(() =>
      (window as unknown as { __fakeEmit: (d: unknown) => void }).__fakeEmit({
        v: 1,
        type: 'event',
        event: 'update.available',
        version: '9.9.9',
      }),
    );
    await expect(p.getByTestId('native-update')).toBeInViewport({ ratio: 1 });
    await shot(p, `update-login-${width}`);
    // El logo no se aplasta para hacer sitio.
    expect((await p.locator('.fd-brand > *').first().boundingBox())!.width).toBe(36);
    await expectNoHorizontalScroll(p, `actualizar sin sesión a ${width} px`);
  }
  await ctx.close();
});

test('sin scroll horizontal con nombres largos en anchos reales (es/en, lista y cuadrícula)', async ({
  browser,
}) => {
  test.setTimeout(480_000);
  // (El índice del panel deja la página en /admin.)
  await page.setViewportSize(PHONE.viewport);
  await page.goto('/');
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  await uploadFrom(
    page,
    LONG_FILES.map((name) => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })),
  );
  // La bandeja desplegada con los nombres largos.
  await page.getByTestId('upload-tray').getByRole('button', { name: 'Expandir' }).tap();
  for (const width of PHONE_WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page, `bandeja desplegada ${width}`);
  }
  await page.getByTestId('upload-tray').getByRole('button', { name: COLLAPSE }).tap();
  // Carpetas anidadas de nombre largo: la ruta de navegación con varios niveles.
  await page.setViewportSize(PHONE.viewport);
  for (const folder of LONG_FOLDERS) {
    await page.getByTestId('fab-new').tap();
    await page.getByRole('menuitem', { name: 'Carpeta nueva' }).tap();
    await page.getByTestId('new-folder-dialog').getByLabel('Nombre de la carpeta').fill(folder);
    await page.getByRole('button', { name: 'Crear' }).tap();
    await item(page, folder).tap();
    await expect(page.getByTestId('current-folder')).toHaveText(folder);
  }
  // (La bandeja sigue plegada desde la subida anterior.)
  const chooser = page.waitForEvent('filechooser');
  await page.getByTestId('fab-new').tap();
  await page.getByRole('menuitem', { name: 'Subir archivo' }).tap();
  await (
    await chooser
  ).setFiles([{ name: LONG_FILES[1]!, mimeType: 'text/plain', buffer: Buffer.from('dentro') }]);
  await expect(item(page, LONG_FILES[1]!)).toBeVisible({ timeout: 30_000 });
  for (const width of PHONE_WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    await expectNoHorizontalScroll(page, `ruta de varios niveles ${width}`);
  }
  await page.goto('/');
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  for (const width of PHONE_WIDTHS) {
    await page.setViewportSize({ width, height: 800 });
    await shot(page, `drive-long-${width}`);
    await sweepExplorer(page, `Mi unidad ${width}`, {
      list: 'Vista de lista',
      grid: 'Vista de cuadrícula',
    });
  }
  // Diálogo «Mover a» (hoja inferior) con un nombre largo.
  await page.setViewportSize({ width: 360, height: 800 });
  await item(page, LONG_FOLDERS[0]!)
    .getByRole('button', { name: /Más acciones/ })
    .tap();
  await page.getByTestId('context-menu').getByRole('menuitem', { name: 'Mover a…' }).tap();
  await expect(page.locator('.fd-modal')).toBeVisible();
  await shot(page, 'move-long-360');
  await expectNoHorizontalScroll(page, 'mover a 360');
  await page.keyboard.press('Escape');
  await expect(page.locator('.fd-modal')).toBeHidden();
  // En inglés (textos de otra longitud).
  await page.evaluate(() => localStorage.setItem('fd.language', 'en'));
  await page.reload();
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });
  for (const width of [320, 360, 412]) {
    await page.setViewportSize({ width, height: 800 });
    await sweepExplorer(page, `My Drive ${width}`, { list: 'List layout', grid: 'Grid layout' });
  }
  await page.evaluate(() => localStorage.setItem('fd.language', 'es'));
  await page.reload();
  await page.setViewportSize(PHONE.viewport);
  await expect(page.getByTestId('root-name')).toHaveAttribute('data-decrypted', 'true', {
    timeout: 30_000,
  });

  // Otros teléfonos con su densidad real y recién cargada la página (el viewport de diseño se
  // fija al cargar): Galaxy S9+ (320 px, ×4,5) e iPhone 12 (390 px, ×3) en Chromium.
  for (const name of ['Galaxy S9+', 'iPhone 12'] as const) {
    const { defaultBrowserType: _, ...device } = devices[name];
    const ctx = await browser.newContext({ ...device, locale: 'es-ES' });
    watch(ctx);
    const p = await ctx.newPage();
    await login(p);
    await expectNoHorizontalScroll(p, `${name} recién cargado`);
    // A 320×658 el menú de la pulsación larga no cabe junto al elemento y queda bajo el dedo:
    // soltar no elige ninguna opción y el siguiente toque sí.
    const menu = p.getByTestId('context-menu');
    const finger = await longPress(p, '[data-testid="drive-item"]');
    await p.waitForTimeout(500);
    await expect(menu).toBeVisible();
    await expect(p.getByRole('dialog')).toHaveCount(0);
    if (name === 'Galaxy S9+') {
      const underFinger = await menu.evaluate(
        (el, pt) => el.contains(document.elementFromPoint(pt.x, pt.y)),
        finger,
      );
      expect(underFinger, 'el menú queda bajo el dedo').toBe(true);
    }
    await menu.getByRole('menuitem', { name: 'Mover a…' }).tap();
    await expect(p.getByRole('dialog')).toBeVisible();
    await p.keyboard.press('Escape');
    await p.getByRole('button', { name: 'Quitar selección' }).tap();
    await expect(p.getByTestId('action-bar')).toBeHidden();
    await sweepExplorer(p, name, { list: 'Vista de lista', grid: 'Vista de cuadrícula' }, false);
    await ctx.close();
  }
});

test('sin violaciones de CSP ni Trusted Types', () => {
  expect(cspProblems).toEqual([]);
});
