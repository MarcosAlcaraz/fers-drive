import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig, devices } from '@playwright/test';

// E2E against the production layout: the built API serves the built web (one process), as in the
// Docker image. Run `pnpm build` first; PostgreSQL must be reachable (`pnpm db:up`).
// The API log goes to e2e-logs/api.log: the canary test greps it for secrets.
const isCI = Boolean(process.env.CI);
const port = process.env.FD_E2E_PORT ?? '3999';
export const E2E_BASE_URL = `http://127.0.0.1:${port}`;

/**
 * Fuente de importación del e2e (change 17): fuera del repositorio (el directorio de la app no
 * puede ser fuente). La crea vacía `e2e/reset-storage.mjs`; la prueba la llena.
 */
export const E2E_IMPORT_DIR = join(tmpdir(), `fd-e2e-import-${port}`);

/**
 * «Disco nuevo» del pool (change 18): un directorio fuera del repositorio que se ofrece como ruta
 * montada (`FD_STORAGE_MOUNTS`). Lo vacía `e2e/reset-storage.mjs`.
 */
export const E2E_POOL_DIR = join(tmpdir(), `fd-e2e-disk2-${port}`);

/**
 * Raíz de discos (change 20, D-039): un directorio con un subdirectorio vacío (`disco9`) en el mismo
 * sistema de archivos, es decir, un disco «sin montar». Lo prepara `e2e/reset-storage.mjs`.
 */
export const E2E_DISKS_DIR = join(tmpdir(), `fd-e2e-disks-${port}`);

/** Development-only values (public in the repository; never use them in production). */
export const E2E_ENV = {
  FD_HOST: '127.0.0.1',
  FD_PORT: port,
  FD_LOG_LEVEL: 'info',
  FD_WEB_DIST: 'apps/web/dist',
  FD_DATABASE_URL:
    process.env.FD_DATABASE_URL ?? 'postgres://fersdrive:fersdrive_dev@127.0.0.1:55440/fersdrive',
  FD_SERVER_SECRET: 'e2e-only-server-secret-not-for-production-0000',
  FD_TOTP_ENC_KEY: '1111111111111111111111111111111111111111111111111111111111111111',
  FD_PUBLIC_URL: E2E_BASE_URL,
  FD_COOKIE_SECURE: 'false',
  // Blobs cifrados de las pruebas (relativo a la raíz del repo; e2e-logs/ está en .gitignore).
  FD_STORAGE_ROOT: 'e2e-logs/storage',
  FD_STORAGE_MIN_FREE_GB: '0',
  // Loopback como proxy de confianza: sin `X-Forwarded-For` todo sigue llegando de 127.0.0.1; una
  // prueba que lo envía (import.spec) tiene sus propios límites por IP (los enlaces de alta, 30 por
  // hora y por IP, se agotan con toda la batería desde la misma IP).
  FD_TRUST_PROXY: '127.0.0.1',
  FD_IMPORT_ROOTS: `e2e=${E2E_IMPORT_DIR}`,
  FD_E2E_IMPORT_DIR: E2E_IMPORT_DIR,
  FD_STORAGE_MOUNTS: `disco2=${E2E_POOL_DIR}`,
  FD_E2E_POOL_DIR: E2E_POOL_DIR,
  FD_DISKS_ROOT: E2E_DISKS_DIR,
  FD_E2E_DISKS_DIR: E2E_DISKS_DIR,
};

/**
 * Second server with Cloudflare Turnstile enabled, using Cloudflare's public *test* keys (they
 * always pass and work on any hostname). Needs outbound access to challenges.cloudflare.com;
 * set FD_E2E_TURNSTILE=0 to skip it offline.
 */
export const E2E_TURNSTILE = process.env.FD_E2E_TURNSTILE !== '0';
const turnstilePort = String(Number(port) - 1);
export const E2E_TURNSTILE_URL = `http://127.0.0.1:${turnstilePort}`;
const TURNSTILE_ENV = {
  ...E2E_ENV,
  FD_PORT: turnstilePort,
  FD_PUBLIC_URL: E2E_TURNSTILE_URL,
  FD_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  FD_TURNSTILE_SECRET: '1x0000000000000000000000000000000AA',
};

/**
 * Third server (change 15): Turnstile served from a dedicated origin. The app is opened at
 * 127.0.0.1 and the widget document at `localhost` (same process and port, another origin), as
 * `drive.` and `turnstile-drive.` would be in production. Same test keys and network needs.
 */
const turnstileOriginPort = String(Number(port) - 2);
export const E2E_TURNSTILE_ORIGIN_APP = `http://127.0.0.1:${turnstileOriginPort}`;
export const E2E_TURNSTILE_ORIGIN = `http://localhost:${turnstileOriginPort}`;
const TURNSTILE_ORIGIN_ENV = {
  ...TURNSTILE_ENV,
  FD_PORT: turnstileOriginPort,
  FD_PUBLIC_URL: E2E_TURNSTILE_ORIGIN_APP,
  FD_TURNSTILE_ORIGIN: E2E_TURNSTILE_ORIGIN,
};

export default defineConfig({
  testDir: './e2e',
  outputDir: './test-results',
  fullyParallel: true,
  forbidOnly: isCI,
  retries: isCI ? 1 : 0,
  timeout: 120_000,
  reporter: isCI ? [['list'], ['html', { open: 'never' }]] : 'list',
  use: {
    baseURL: E2E_BASE_URL,
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
  },
  projects: [
    {
      name: 'chromium',
      testIgnore:
        /(explorer|sharing|links|previews|search|limits|apertura|import|load-smoke|pool|mobile)\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    // El explorador reinicia la base de datos con su propio admin: después del resto.
    {
      name: 'explorer',
      testMatch: /explorer\.spec\.ts/,
      dependencies: ['chromium'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Compartir entre dos personas (change 10): también reinicia la base, después del explorador.
    {
      name: 'sharing',
      testMatch: /sharing\.spec\.ts/,
      dependencies: ['explorer'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Enlaces públicos y solicitudes (change 11): reinicia la base, después de compartir.
    {
      name: 'links',
      testMatch: /links\.spec\.ts/,
      dependencies: ['sharing'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Vistas previas y miniaturas (change 13): reinicia la base, después de los enlaces.
    {
      name: 'previews',
      testMatch: /previews\.spec\.ts/,
      dependencies: ['links'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Búsqueda, Recientes y Destacados (change 12): reinicia la base, después de las vistas previas.
    {
      name: 'search',
      testMatch: /search\.spec\.ts/,
      dependencies: ['previews'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Límites de uso y métricas (change 14): reinicia la base, después de la búsqueda.
    {
      name: 'limits',
      testMatch: /limits\.spec\.ts/,
      dependencies: ['search'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Apertura a testers (change 15): reinicia la base, después de los límites.
    {
      name: 'apertura',
      testMatch: /apertura\.spec\.ts/,
      dependencies: ['limits'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Importación desde una ruta montada (change 17): reinicia la base, después de la apertura.
    {
      name: 'imports',
      testMatch: /import\.spec\.ts/,
      dependencies: ['apertura'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Prueba de carga a escala mínima (change 16): reinicia la base, después de la importación.
    {
      name: 'load',
      testMatch: /load-smoke\.spec\.ts/,
      dependencies: ['imports'],
    },
    // Pool de destinos y migración (change 18): retira el destino inicial; el último.
    {
      name: 'pool',
      testMatch: /pool\.spec\.ts/,
      dependencies: ['load'],
      use: { ...devices['Desktop Chrome'] },
    },
    // Web en el móvil y puente nativo simulado (change 21): teléfono táctil; reinicia la base.
    {
      name: 'mobile',
      testMatch: /mobile\.spec\.ts/,
      dependencies: ['pool'],
      use: { ...devices['Pixel 7'] },
    },
  ],
  webServer: [
    {
      // Almacenamiento limpio en cada arranque (ver e2e/reset-storage.mjs).
      command:
        'mkdir -p e2e-logs && node e2e/reset-storage.mjs && node apps/api/dist/server.js > e2e-logs/api.log 2>&1',
      url: `${E2E_BASE_URL}/api/health`,
      reuseExistingServer: !isCI,
      timeout: 60_000,
      env: E2E_ENV,
    },
    ...(E2E_TURNSTILE
      ? [
          {
            command:
              'mkdir -p e2e-logs && node apps/api/dist/server.js > e2e-logs/api-turnstile.log 2>&1',
            url: `${E2E_TURNSTILE_URL}/api/health`,
            reuseExistingServer: !isCI,
            timeout: 60_000,
            env: TURNSTILE_ENV,
          },
          {
            command:
              'mkdir -p e2e-logs && node apps/api/dist/server.js > e2e-logs/api-turnstile-origin.log 2>&1',
            url: `${E2E_TURNSTILE_ORIGIN_APP}/api/health`,
            reuseExistingServer: !isCI,
            timeout: 60_000,
            env: TURNSTILE_ORIGIN_ENV,
          },
        ]
      : []),
  ],
});
