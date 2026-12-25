import { CryptoClient } from './rpc';

export { CryptoClient, CryptoWorkerError } from './rpc';
export type { CryptoOps, KeyHandle } from './protocol';

/** Arranca el worker de cripto (módulo ES) y devuelve un cliente tipado. */
export function createCryptoWorker(): CryptoClient {
  const worker = new Worker(new URL('./worker.ts', import.meta.url), {
    type: 'module',
    name: 'fd-crypto',
  });
  return new CryptoClient(worker);
}
