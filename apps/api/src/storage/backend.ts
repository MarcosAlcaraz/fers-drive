import type { Readable } from 'node:stream';

/** Rango de bytes inclusivo `[start, end]`. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface ObjectStat {
  size: number;
}

export interface SpaceInfo {
  /** Bytes disponibles para el proceso (statfs `bavail`). */
  free: number;
  total: number;
}

export interface WriteResult {
  bytes: number;
  /** SHA-256 en hex de los bytes escritos en esta llamada. */
  sha256: string;
}

/** Objeto abierto para leer por trozos (cada `read` es una llamada acotada). */
export interface ObjectFile {
  readonly size: number;
  /** Lee hasta `length` bytes desde `position` (menos al final del objeto). */
  read(position: number, length: number): Promise<Buffer>;
  close(): Promise<void>;
}

export type WriteSource = Uint8Array | AsyncIterable<Uint8Array>;

/**
 * Interfaz de un backend de almacenamiento (hoy, disco local). Los objetos se identifican por un
 * UUID generado o validado por el servidor; los temporales, por un id aleatorio del backend.
 * Ninguna operación acepta rutas.
 */
export interface StorageBackend {
  readonly root: string;
  init(): Promise<void>;
  /** Crea un temporal vacío y devuelve su id. */
  createTemp(): Promise<string>;
  /**
   * Escribe en el temporal desde `offset`. Con `sha256`, falla con `integrity` si el resumen de lo
   * escrito no coincide (el rango no debe darse por recibido). Con `maxBytes` (bytes de esta
   * llamada) o `limit` (tamaño total declarado: `offset + bytes ≤ limit`), `too_large` antes de
   * escribir nada fuera de los límites.
   */
  writeAt(
    tempId: string,
    offset: number,
    source: WriteSource,
    opts?: { sha256?: string; maxBytes?: number; limit?: number },
  ): Promise<WriteResult>;
  syncTemp(tempId: string): Promise<void>;
  tempSize(tempId: string): Promise<number>;
  /**
   * fsync + publicación atómica del temporal como objeto definitivo. Falla si ya existe (`exists`)
   * o si el temporal no mide exactamente `expectedSize` (`integrity`).
   */
  commit(tempId: string, objectId: string, expectedSize: number): Promise<void>;
  /**
   * Como `commit`, pero sustituye atómicamente (renombrado encima) el objeto si ya existe: solo
   * para reparar una copia mala con otra ya verificada (D-035).
   */
  commitReplace(tempId: string, objectId: string, expectedSize: number): Promise<void>;
  removeTemp(tempId: string): Promise<void>;
  stat(objectId: string): Promise<ObjectStat | null>;
  /** Abre el objeto para leer (entero o un rango inclusivo dentro del tamaño). */
  openRead(objectId: string, range?: ByteRange): Promise<{ stream: Readable; size: number }>;
  /** Abre el objeto para leer por trozos. */
  openFile(objectId: string): Promise<ObjectFile>;
  /** Subdirectorios de `objects/<prefix>/` (dos cifras hexadecimales cada uno). */
  listObjectDirs(prefix: string): Promise<string[]>;
  /**
   * Ids de los objetos de `objects/<prefix>/<sub>/` (un directorio hoja: pocas entradas): para el
   * barrido de copias huérfanas (D-035).
   */
  listObjects(prefix: string, sub: string): Promise<string[]>;
  /**
   * Copia por reflink (copy-on-write) a un objeto nuevo, si el sistema de archivos lo admite:
   * instantánea. false si no lo admite (el llamador copia por trozos).
   */
  cloneObject(sourceId: string, targetId: string): Promise<boolean>;
  /** Borra el objeto; false si no existía. */
  remove(objectId: string): Promise<boolean>;
  /** Copia física (reflink si se puede) a un objeto nuevo. */
  copy(sourceId: string, targetId: string): Promise<void>;
  space(): Promise<SpaceInfo>;
  /** Borra temporales más antiguos que `olderThanMs`, salvo los de `keep`. */
  sweepTemps(olderThanMs: number, keep?: ReadonlySet<string>, now?: number): Promise<number>;
  readMarker(): Promise<string | null>;
  /** Como `readMarker`, pero sin `init()` (no crea nada en la raíz). */
  probeMarker(): Promise<string | null>;
  writeMarker(targetId: string): Promise<void>;
  /** Opcional (D-039): id que debe tener el marcador para crear directorios en la raíz. */
  expectMarker?(targetId: string): void;
  /** Deshace un alta fallida (marcador y `tmp/` vacío). */
  abandon(): Promise<void>;
  /** Identificador del sistema de archivos de la raíz (destinos con el mismo comparten espacio). */
  device(): Promise<number>;
}
