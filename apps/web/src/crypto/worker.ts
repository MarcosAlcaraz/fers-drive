/// <reference lib="webworker" />
/**
 * Web Worker de cripto: carga @fers-drive/crypto (libsodium perezoso) y mantiene las claves en su
 * memoria. Un worker por pestaña (sin SharedWorker).
 */
import type { PortLike } from './protocol';
import { serveCrypto } from './rpc';
import { indexedDbDeviceStore } from './device-store';
import { CryptoService } from './service';

serveCrypto(self as unknown as PortLike, new CryptoService(indexedDbDeviceStore()));
