import { describe, expect, it } from 'vitest';
import { type BrowserEnv, checkBrowser } from './browser';

function fakeIdb(ok: boolean): IDBFactory {
  return {
    open: () => {
      const req: { onsuccess?: () => void; onerror?: () => void; result: { close: () => void } } = {
        result: { close: () => undefined },
      };
      setTimeout(() => (ok ? req.onsuccess?.() : req.onerror?.()), 0);
      return req;
    },
  } as unknown as IDBFactory;
}

const good: BrowserEnv = {
  isSecureContext: true,
  crypto: { subtle: {} },
  Worker: function Worker() {},
  WebAssembly: {},
  indexedDB: fakeIdb(true),
  navigator: { serviceWorker: {}, storage: { estimate: async () => ({ quota: 10e9 }) } },
};

describe('checkBrowser', () => {
  it('un navegador actual pasa sin avisos', async () => {
    expect(await checkBrowser(good)).toEqual({ critical: [], warnings: [] });
  });

  it('sin WebCrypto, workers o WebAssembly es crítico', async () => {
    const result = await checkBrowser({
      ...good,
      isSecureContext: false,
      crypto: {},
      Worker: undefined,
      WebAssembly: undefined,
    });
    expect(result.critical).toEqual(['secure_context', 'webcrypto', 'worker', 'wasm']);
  });

  it('IndexedDB rota, sin service worker y cuota de modo privado son avisos', async () => {
    const result = await checkBrowser({
      ...good,
      indexedDB: fakeIdb(false),
      navigator: { storage: { estimate: async () => ({ quota: 50e6 }) } },
    });
    expect(result).toEqual({
      critical: [],
      warnings: ['indexeddb', 'service_worker', 'private_mode'],
    });
  });

  it('IndexedDB que no responde cuenta como rota', async () => {
    const hung = { open: () => ({}) } as unknown as IDBFactory;
    const result = await checkBrowser({ ...good, indexedDB: hung }, 10);
    expect(result.warnings).toEqual(['indexeddb']);
  });
});
