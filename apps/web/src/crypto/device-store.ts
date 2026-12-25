/**
 * Almacén del dispositivo para el desbloqueo en recarga (docs/criptografia.md §2.3). Guarda en
 * IndexedDB la `deviceKey` (AES-GCM no extraíble) y la doble envoltura de MK‖sk. Vive en el worker
 * de cripto; las pruebas usan la versión en memoria.
 */
export interface DeviceRecord {
  v: 1;
  userId: string;
  keyVersion: number;
  deviceKey: CryptoKey;
  /** XChaCha(sessionSecret, iv ‖ AES-GCM(deviceKey, MK ‖ sk_enc ‖ sk_sign)). */
  sealed: Uint8Array;
}

export interface DeviceStore {
  get(): Promise<DeviceRecord | null>;
  put(record: DeviceRecord): Promise<void>;
  clear(): Promise<void>;
}

const DB_NAME = 'fd-device';
const STORE = 'session';
const KEY = 'current';

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexedDB open failed'));
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req.result);
      tx.onerror = () => reject(tx.error ?? new Error('indexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('indexedDB transaction aborted'));
    });
  } finally {
    db.close();
  }
}

export function indexedDbDeviceStore(): DeviceStore {
  return {
    async get() {
      const value = await run(
        'readonly',
        (s) => s.get(KEY) as IDBRequest<DeviceRecord | undefined>,
      );
      return value && value.v === 1 ? value : null;
    },
    async put(record) {
      await run('readwrite', (s) => s.put(record, KEY));
    },
    async clear() {
      await run('readwrite', (s) => s.delete(KEY));
    },
  };
}

export function memoryDeviceStore(): DeviceStore & { record: DeviceRecord | null } {
  return {
    record: null,
    async get() {
      return this.record;
    },
    async put(record) {
      this.record = record;
    },
    async clear() {
      this.record = null;
    },
  };
}
