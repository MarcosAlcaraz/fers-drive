import { StorageError } from './errors.js';

/** UUID en minúsculas: el único formato aceptado como identificador de objeto en disco. */
export const OBJECT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Temporal: 128 bits aleatorios en hex generados por el servidor. */
export const TEMP_ID_RE = /^[0-9a-f]{32}$/;

export const OBJECTS_DIR = 'objects';
export const TEMP_DIR = 'tmp';
export const MARKER_FILE = '.fers-drive-target';

export function assertObjectId(id: string): void {
  if (typeof id !== 'string' || !OBJECT_ID_RE.test(id)) throw new StorageError('invalid_id');
}

export function assertTempId(id: string): void {
  if (typeof id !== 'string' || !TEMP_ID_RE.test(id)) throw new StorageError('invalid_id');
}

/**
 * Ruta relativa (a la raíz del destino) del objeto: `objects/ab/cd/<id>`, con reparto en dos
 * niveles para no acumular millones de entradas en un directorio. Solo depende del id validado.
 */
export function objectDir(id: string): string[] {
  assertObjectId(id);
  return [OBJECTS_DIR, id.slice(0, 2), id.slice(2, 4)];
}

export function objectRelPath(id: string): string {
  return [...objectDir(id), id].join('/');
}

export function tempName(id: string): string {
  assertTempId(id);
  return `${id}.part`;
}

/** `child` es `parent` o está dentro (con límite de componente, sin falsos positivos /a vs /ab). */
export function isWithin(parent: string, child: string): boolean {
  if (child === parent) return true;
  const base = parent.endsWith('/') ? parent : `${parent}/`;
  return child.startsWith(base);
}

/** Bytes de cabecera que se leen para comprobar una copia (formato v1, §3.2). */
export const HEADER_PROBE_BYTES = 64;
const MAGIC = [0x46, 0x44, 0x52, 0x56]; // "FDRV"

/**
 * Comprobación mínima de una copia sin claves (change 18): magic y `blobId` de la cabecera. Sirve
 * para versiones y derivados (que llevan el `blobId` de su versión). Detecta copias cambiadas o de
 * otro blob; la integridad completa la da el SHA-256 guardado y, en el cliente, el AEAD.
 */
export function headerMatches(header: Uint8Array, blobId: string): boolean {
  if (header.byteLength < HEADER_PROBE_BYTES) return false;
  for (let i = 0; i < 4; i++) if (header[i] !== MAGIC[i]) return false;
  return Buffer.from(header.subarray(8, 24)).toString('hex') === blobId.replace(/-/g, '');
}
