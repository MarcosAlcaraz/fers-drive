import { createCryptoWorker, type CryptoClient } from './client';

let client: CryptoClient | null = null;

/** Un único worker de cripto por pestaña (§2.3), creado al primer uso. */
export function getCrypto(): CryptoClient {
  client ??= createCryptoWorker();
  return client;
}
