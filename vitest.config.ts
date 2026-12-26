import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

const alias = {
  '@fers-drive/shared/csp': fileURLToPath(new URL('./packages/shared/src/csp.ts', import.meta.url)),
  '@fers-drive/shared': fileURLToPath(new URL('./packages/shared/src/index.ts', import.meta.url)),
  '@fers-drive/crypto/testing': fileURLToPath(
    new URL('./packages/crypto/src/testing.ts', import.meta.url),
  ),
  '@fers-drive/crypto': fileURLToPath(new URL('./packages/crypto/src/index.ts', import.meta.url)),
};
const frontendSetup = fileURLToPath(new URL('./vitest.setup.frontend.ts', import.meta.url));

// One `vitest run` from the root runs every workspace project. e2e (Playwright) lives in e2e/.
export default defineConfig({
  test: {
    passWithNoTests: false,
    projects: [
      {
        resolve: { alias },
        test: {
          name: 'api',
          root: './apps/api',
          environment: 'node',
          include: ['test/**/*.test.ts'],
          // Los tests de integración comparten la base de datos: un archivo cada vez.
          fileParallelism: false,
          testTimeout: 30_000,
        },
      },
      {
        resolve: { alias },
        test: { name: 'shared', root: './packages/shared', environment: 'node' },
      },
      {
        resolve: { alias },
        test: {
          name: 'load',
          root: './tools/load',
          environment: 'node',
          include: ['test/**/*.test.ts'],
        },
      },
      {
        resolve: { alias },
        test: {
          name: 'crypto',
          root: './packages/crypto',
          environment: 'node',
          include: ['test/**/*.test.ts'],
          // Permite medir la memoria del test de streaming con gc() explícito.
          execArgv: ['--expose-gc'],
          testTimeout: 30_000,
        },
      },
      {
        plugins: [react()],
        resolve: { alias },
        define: {
          __FD_DEFAULT_BRAND_NAME__: JSON.stringify("Fer's Drive"),
          __FD_DEFAULT_BRAND_COLOR__: JSON.stringify('#0b7a6e'),
        },
        test: {
          name: 'web',
          root: './apps/web',
          environment: 'jsdom',
          include: ['src/**/*.test.{ts,tsx}'],
          exclude: ['src/**/*.browser.test.{ts,tsx}'],
          setupFiles: [frontendSetup],
        },
      },
    ],
  },
});
