/**
 * Datos locales del dispositivo cifrados con K_local (change 12): el índice de nombres y la
 * actividad reciente. En IndexedDB solo hay sobres opacos (`fd/v1/local`, ligados a la cuenta y al
 * uso); el cifrado lo hace el worker con la MK, que nunca sale de él. Nada de esto viaja al
 * servidor. Sin IndexedDB (pruebas, navegación privada estricta) no se persiste nada.
 *
 * Solo se guarda si al entrar se marcó «Recordar este dispositivo»: en un equipo compartido
 * (sin marcar) todo vive en memoria y, al cerrar sesión, se borra lo que hubiera de esa cuenta.
 * Lo que queda en un dispositivo recordado: un registro por cuenta y uso, con clave
 * `userId:uso` (delata qué cuentas usaron el navegador) y tamaño aproximado (relleno Padmé).
 * Ajustes ofrece borrarlo todo.
 */
import type { LocalPurpose } from '../crypto/protocol';
import { getCrypto } from '../crypto/instance';

const DB_NAME = 'fd-local';
const STORE = 'records';
const KEEP_PREFIX = 'fd.local.keep.';
const LAST_USER = 'fd.local.last';

/** Códigos del worker que indican un sobre que no abre (otra MK, datos dañados), no un fallo
 * pasajero (`locked`, red…): solo entonces se borra el registro. */
const UNREADABLE = new Set([
  'decrypt_failed',
  'invalid_envelope',
  'unsupported_envelope',
  'context_mismatch',
  'invalid_metadata',
]);

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

/** Política de la cuenta en este dispositivo, fijada al entrar («Recordar este dispositivo»). */
export function setLocalDataKept(userId: string, keep: boolean): void {
  const s = storage();
  if (!s) return;
  try {
    if (keep) s.setItem(KEEP_PREFIX + userId, '1');
    else s.removeItem(KEEP_PREFIX + userId);
    s.setItem(LAST_USER, userId);
  } catch {
    // Sin almacenamiento: no se persiste nada (localVault devuelve null).
  }
}

export function isLocalDataKept(userId: string): boolean {
  return storage()?.getItem(KEEP_PREFIX + userId) === '1';
}

/** Al cerrar sesión: si la cuenta no recordaba el dispositivo, se borra lo suyo. */
export async function forgetLocalDataIfNotKept(): Promise<void> {
  const userId = storage()?.getItem(LAST_USER);
  if (!userId || isLocalDataKept(userId)) return;
  await clearLocalData(userId).catch(() => undefined);
}

/** Borra los datos locales de una cuenta, o de todas (Ajustes: «Borrar datos de este dispositivo»). */
export async function clearLocalData(userId?: string): Promise<void> {
  if (typeof indexedDB === 'undefined') return;
  if (userId) {
    await run('readwrite', (s) => s.delete(IDBKeyRange.bound(`${userId}:`, `${userId}:\uffff`)));
    return;
  }
  await run('readwrite', (s) => s.clear());
  const s = storage();
  if (s) {
    for (const key of Object.keys(s)) if (key.startsWith(KEEP_PREFIX)) s.removeItem(key);
  }
}

export interface LocalVault {
  load(purpose: LocalPurpose): Promise<unknown>;
  save(purpose: LocalPurpose, value: unknown): Promise<void>;
  remove(purpose: LocalPurpose): Promise<void>;
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => req.result.createObjectStore(STORE);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('indexedDB open failed'));
  });
}

async function run<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest<T>) {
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

/** Almacén de la cuenta `userId`, o null si el navegador no tiene IndexedDB. */
export function localVault(userId: string): LocalVault | null {
  if (typeof indexedDB === 'undefined' || !isLocalDataKept(userId)) return null;
  const key = (purpose: LocalPurpose) => `${userId}:${purpose}`;
  return {
    async load(purpose) {
      const record = await run(
        'readonly',
        (s) => s.get(key(purpose)) as IDBRequest<{ v: 1; envelope: Uint8Array } | undefined>,
      );
      if (!record || record.v !== 1 || !(record.envelope instanceof Uint8Array)) return null;
      try {
        return (await getCrypto().call('decryptLocal', { purpose, envelope: record.envelope }))
          .value;
      } catch (error) {
        // Otra MK (contraseña restablecida por el admin) o datos dañados: se rehace. Un fallo
        // pasajero (worker bloqueado, cerrando sesión) no borra nada.
        const code = (error as { code?: unknown }).code;
        if (typeof code === 'string' && UNREADABLE.has(code)) {
          await run('readwrite', (s) => s.delete(key(purpose))).catch(() => undefined);
        }
        return null;
      }
    },
    async save(purpose, value) {
      // Si se borraron los datos del dispositivo durante la sesión, no se vuelve a escribir.
      if (!isLocalDataKept(userId)) return;
      const { envelope } = await getCrypto().call('encryptLocal', { purpose, value });
      await run('readwrite', (s) => s.put({ v: 1, envelope }, key(purpose)));
    },
    async remove(purpose) {
      await run('readwrite', (s) => s.delete(key(purpose)));
    },
  };
}

/** Versión en memoria (pruebas): guarda el valor tal cual. */
export function memoryVault(): LocalVault & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    async load(purpose) {
      return data.get(purpose) ?? null;
    },
    async save(purpose, value) {
      data.set(purpose, structuredClone(value));
    },
    async remove(purpose) {
      data.delete(purpose);
    },
  };
}
