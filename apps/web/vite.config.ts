import { readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import react from '@vitejs/plugin-react';
import { type Plugin, defineConfig } from 'vite';
import { VitePWA } from 'vite-plugin-pwa';
import { DEFAULT_BRAND, brandColorSchema, brandNameSchema } from '@fers-drive/shared';

// The PWA manifest is generated from the default brand. Installers can rebuild with
// FD_BRAND_NAME / FD_BRAND_COLOR; at runtime the web reads the effective brand from /api/instance.
const brandName = brandNameSchema.parse(process.env.FD_BRAND_NAME || DEFAULT_BRAND.name);
const brandColor = brandColorSchema.parse(process.env.FD_BRAND_COLOR || DEFAULT_BRAND.color);

/**
 * Fuentes estándar y decodificadores wasm de pdf.js (change 13) servidos desde el propio origen en
 * `/pdfjs/` (CSP `connect-src 'self'`): se copian al build y se sirven en desarrollo.
 */
function pdfjsAssets(): Plugin {
  const root = dirname(createRequire(import.meta.url).resolve('pdfjs-dist/package.json'));
  const dirs = ['standard_fonts', 'wasm'];
  const files = dirs.flatMap((d) =>
    readdirSync(join(root, d))
      // Sin `quickjs-eval` (scripts de PDF: no se ejecutan) ni los respaldos JS de los wasm.
      .filter(
        (f) => (/\.(pfb|ttf|wasm)$/.test(f) && !f.startsWith('quickjs')) || f.startsWith('LICENSE'),
      )
      .map((f) => ({ rel: `${d}/${f}`, abs: join(root, d, f) })),
  );
  return {
    name: 'fd-pdfjs-assets',
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        const hit = files.find((f) => req.url === `/pdfjs/${f.rel}`);
        if (!hit) return next();
        res.setHeader('content-type', 'application/octet-stream');
        res.end(readFileSync(hit.abs));
      });
    },
    generateBundle() {
      for (const f of files) {
        this.emitFile({ type: 'asset', fileName: `pdfjs/${f.rel}`, source: readFileSync(f.abs) });
      }
    },
  };
}

export default defineConfig({
  resolve: {
    alias: {
      // Antes que '@fers-drive/shared' (gana la primera coincidencia de prefijo).
      '@fers-drive/shared/csp': fileURLToPath(
        new URL('../../packages/shared/src/csp.ts', import.meta.url),
      ),
      '@fers-drive/shared': fileURLToPath(
        new URL('../../packages/shared/src/index.ts', import.meta.url),
      ),
      '@fers-drive/crypto': fileURLToPath(
        new URL('../../packages/crypto/src/index.ts', import.meta.url),
      ),
    },
  },
  define: {
    __FD_DEFAULT_BRAND_NAME__: JSON.stringify(brandName),
    __FD_DEFAULT_BRAND_COLOR__: JSON.stringify(brandColor),
  },
  // El worker de cripto se construye como módulo ES (libsodium se carga de forma perezosa dentro).
  worker: { format: 'es' },
  plugins: [
    react(),
    pdfjsAssets(),
    VitePWA({
      registerType: 'autoUpdate',
      // SW propio (src/sw.ts): shell en caché + streaming `/_stream/` (change 05).
      strategies: 'injectManifest',
      srcDir: 'src',
      filename: 'sw.ts',
      injectManifest: {
        globPatterns: ['**/*.{js,css,html,svg,woff2}'],
        // pdf.js (change 13) se carga solo al abrir un PDF: fuera de la caché del shell.
        // Turnstile necesita red y, con origen dedicado, la app responde 404 a su página: un solo 404
        // en la precarga impide instalar el SW entero.
        globIgnores: ['**/pdf-*.js', '**/pdf.worker*.js', 'pdfjs/**', 'turnstile.*'],
        // Un solo archivo clásico (sin `import`): el SW se registra como script clásico.
        rollupFormat: 'iife',
      },
      // Registro manual en main.tsx (pasa por la política de Trusted Types).
      injectRegister: false,
      includeAssets: ['icon.svg'],
      // `crossorigin="use-credentials"` en <link rel="manifest">: sin cookies, una pasarela de
      // acceso delante (Cloudflare Access) redirigiría el manifest y la PWA no se podría instalar.
      useCredentials: true,
      manifest: {
        name: brandName,
        short_name: brandName,
        description: brandName,
        theme_color: brandColor,
        background_color: '#ffffff',
        display: 'standalone',
        start_url: '/',
        scope: '/',
        icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
      },
    }),
  ],
  server: {
    proxy: { '/api': 'http://127.0.0.1:3000' },
  },
});
