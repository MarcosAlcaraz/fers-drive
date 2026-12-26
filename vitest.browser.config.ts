import { fileURLToPath } from 'node:url';
import { playwright } from '@vitest/browser-playwright';
import { defineConfig } from 'vitest/config';

// Pruebas en navegador real (Vitest browser mode + Playwright): vectores e interoperabilidad de
// @fers-drive/crypto y el worker de cripto de la web. FD_BROWSERS=chromium,firefox,webkit.
const alias = {
  '@fers-drive/shared/csp': fileURLToPath(new URL('./packages/shared/src/csp.ts', import.meta.url)),
  '@fers-drive/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
  '@fers-drive/crypto/testing': fileURLToPath(
    new URL('./packages/crypto/src/testing.ts', import.meta.url),
  ),
  '@fers-drive/crypto': fileURLToPath(new URL('./packages/crypto/src/index.ts', import.meta.url)),
};
const browsers = (process.env.FD_BROWSERS ?? 'chromium')
  .split(',')
  .map((b) => b.trim())
  .filter(Boolean) as ('chromium' | 'firefox' | 'webkit')[];

const browser = () => ({
  enabled: true,
  headless: true,
  provider: playwright(),
  instances: browsers.map((name) => ({ browser: name })),
  screenshotFailures: false,
});

export default defineConfig({
  test: {
    passWithNoTests: false,
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'crypto-browser',
          root: './packages/crypto',
          include: ['test/**/*.test.ts'],
          exclude: ['test/**/*.node.test.ts'],
          testTimeout: 60_000,
          browser: browser(),
        },
      },
      {
        resolve: { alias },
        define: {
          __FD_DEFAULT_BRAND_NAME__: JSON.stringify("Fer's Drive"),
          __FD_DEFAULT_BRAND_COLOR__: JSON.stringify('#0b7a6e'),
        },
        test: {
          name: 'web-browser',
          root: './apps/web',
          // `.tsx`: componentes en un navegador real (p. ej. el índice del panel, change 23).
          include: ['src/**/*.browser.test.{ts,tsx}'],
          testTimeout: 60_000,
          browser: browser(),
        },
      },
    ],
  },
});
