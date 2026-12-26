// Primero: antes de que se construya ningún esquema de zod (ver schema-jit.ts).
import './schema-jit';
import { installTrustedTypesPolicy } from './trusted-types';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { I18nextProvider } from 'react-i18next';
import { BrowserRouter } from 'react-router';
import { App } from './App';
import { initNativeBridge } from './native/bridge';
import { createI18n } from './i18n';
import { applyTheme, readThemePreference } from './theme';
import './styles/tokens.css';
import './styles/app.css';
import './styles/explorer.css';
import './styles/admin.css';
import './styles/mobile.css';

// Antes de crear workers o registrar el service worker (sumideros de Trusted Types).
installTrustedTypesPolicy();
applyTheme(readThemePreference());
// Dentro de la app Android (change 21): saluda a la app; en un navegador no hace nada.
void initNativeBridge();
const i18n = createI18n();

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  // Registro propio (en lugar del script inyectado por vite-plugin-pwa) para que pase por la
  // política de Trusted Types. Solo cachea el shell; la API nunca.
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => undefined);
  });
}

const root = document.getElementById('root');
if (!root) throw new Error('#root not found');

createRoot(root).render(
  <StrictMode>
    <I18nextProvider i18n={i18n}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </I18nextProvider>
  </StrictMode>,
);
