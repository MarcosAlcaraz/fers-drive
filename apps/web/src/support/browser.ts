/**
 * Comprobaciones del navegador (change 15). Críticas: sin ellas la app no puede cifrar
 * (WebCrypto en contexto seguro, Web Workers, WebAssembly para libsodium). Avisos: funciona, pero
 * peor (sin IndexedDB hay que volver a entrar con la contraseña en cada recarga; sin service
 * worker no hay descargas grandes en streaming ni zip; en modo privado el almacenamiento es muy
 * pequeño y se borra al cerrar).
 */
export type CriticalFeature = 'secure_context' | 'webcrypto' | 'worker' | 'wasm';
export type WarningFeature = 'indexeddb' | 'service_worker' | 'private_mode';

export interface BrowserSupport {
  critical: CriticalFeature[];
  warnings: WarningFeature[];
}

/** Por debajo de esta cuota de almacenamiento se asume modo privado (Safari, Firefox, Chrome). */
const PRIVATE_QUOTA_BYTES = 120 * 1024 * 1024;

export interface BrowserEnv {
  isSecureContext?: boolean;
  crypto?: { subtle?: unknown };
  Worker?: unknown;
  WebAssembly?: unknown;
  indexedDB?: IDBFactory;
  navigator?: {
    serviceWorker?: unknown;
    storage?: { estimate?: () => Promise<{ quota?: number }> };
  };
}

function openTestDb(idb: IDBFactory, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), timeoutMs);
    try {
      const req = idb.open('fd-support-check');
      req.onsuccess = () => {
        clearTimeout(timer);
        req.result.close();
        resolve(true);
      };
      req.onerror = () => {
        clearTimeout(timer);
        resolve(false);
      };
    } catch {
      clearTimeout(timer);
      resolve(false);
    }
  });
}

export async function checkBrowser(
  env: BrowserEnv = globalThis as unknown as BrowserEnv,
  timeoutMs = 3000,
): Promise<BrowserSupport> {
  const critical: CriticalFeature[] = [];
  const warnings: WarningFeature[] = [];
  if (env.isSecureContext === false) critical.push('secure_context');
  if (!env.crypto?.subtle) critical.push('webcrypto');
  if (typeof env.Worker !== 'function') critical.push('worker');
  if (typeof env.WebAssembly !== 'object' || env.WebAssembly === null) critical.push('wasm');
  if (!env.indexedDB || !(await openTestDb(env.indexedDB, timeoutMs))) warnings.push('indexeddb');
  if (!env.navigator || !('serviceWorker' in env.navigator)) warnings.push('service_worker');
  try {
    const estimate = await env.navigator?.storage?.estimate?.();
    if (estimate?.quota !== undefined && estimate.quota < PRIVATE_QUOTA_BYTES) {
      warnings.push('private_mode');
    }
  } catch {
    // sin estimación: no se avisa
  }
  return { critical, warnings };
}
