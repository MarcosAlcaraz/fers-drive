/**
 * Descargas (change 05, docs/criptografia.md §2.12). El worker pide el blob cifrado por rangos,
 * verifica la cabecera y descifra; aquí se monta un `ReadableStream` en claro que va a un destino:
 * File System Access (Chromium), un stream servido por el Service Worker, o un Blob (≤ 1 GB); dentro
 * de la app nativa (change 21), la propia app por el puente (`native/transfer.ts`).
 * Varios archivos o una carpeta → zip generado en el navegador en streaming (`client-zip`).
 */
import { makeZip, predictLength } from 'client-zip';
import { type FileVersion, fromBase64Url } from '@fers-drive/shared';
import { getCrypto } from '../crypto/instance';
import type { BlobSource, KeyHandle, VersionInfo } from '../crypto/protocol';
import { keepBothName, safeName } from '../drive/naming';
import { NativeError, type NativeSaveMode } from '../native/bridge';
import { nativeSave, nativeSaveAvailable } from '../native/transfer';
import { swDownload, swAvailable, supportsTransferableStreams } from './sw-bridge';

/** Lectura de claro por petición: 4 trozos de 1 MiB. */
const READ_BYTES = 4 * 2 ** 20;
/** Tope del destino Blob (todo en memoria). */
export const BLOB_LIMIT = 1024 ** 3;

export interface OpenedFile {
  name: string;
  size: number;
  meta: VersionInfo;
  versionId: string;
  blobId: string;
  cipherSize: number;
  cvk: KeyHandle;
  /**
   * Stream en claro (se puede pedir una vez). Al terminar, fallar o cancelar libera las claves.
   * `onError` avisa de un fallo aunque el stream lo consuma otro (el Service Worker).
   */
  stream(onError?: (error: unknown) => void): PlainStream;
  close(): Promise<void>;
}

/**
 * Lo que necesita una descarga: el árbol con sus NK y nombres (`DriveStore`, o el de un enlace
 * público, change 11) y de dónde salen los blobs.
 */
export interface FileSource {
  readonly nodes: ReadonlyMap<
    string,
    {
      id: string;
      type: 'folder' | 'file';
      keyEpoch: number;
      parentId: string | null;
      cipherBytes: number;
    }
  >;
  key(id: string): Promise<KeyHandle>;
  name(id: string): Promise<string | null>;
  currentVersion(id: string, versionId?: string): Promise<FileVersion>;
  walk(
    folderId: string,
    prefix?: string,
  ): Promise<{ node: { id: string; type: 'folder' | 'file' }; path: string }[]>;
  /** Blobs de un enlace público; si no, `/api/blobs/:id` con la sesión. */
  readonly blobSource?: BlobSource;
}

/** Abre la versión vigente (o `versionId`) de un archivo: CVK y metadatos en el worker. */
export async function openFile(
  store: FileSource,
  nodeId: string,
  versionId?: string,
): Promise<OpenedFile> {
  if (store.nodes.get(nodeId)?.type !== 'file') throw new Error('not a file');
  const version = await store.currentVersion(nodeId, versionId);
  // Después de `currentVersion`, que puede sincronizar.
  const node = store.nodes.get(nodeId);
  if (node?.type !== 'file') throw new Error('not a file');
  const c = getCrypto();
  const { cvk, meta } = await c.call('openVersion', {
    nk: await store.key(nodeId),
    nodeId,
    versionId: version.id,
    blobId: version.blobId,
    epoch: node.keyEpoch,
    wrappedCvk: fromBase64Url(version.wrappedCvk),
    encVmeta: fromBase64Url(version.encVmeta),
  });
  const name = (await store.name(nodeId)) ?? nodeId;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await c.call('releaseKey', { handle: cvk }).catch(() => undefined);
  };
  return {
    name,
    size: meta.size,
    meta,
    versionId: version.id,
    blobId: version.blobId,
    cipherSize: version.cipherSize,
    cvk,
    close,
    stream: (onError) =>
      plainStream(
        cvk,
        version.id,
        version.blobId,
        version.cipherSize,
        meta.size,
        close,
        onError,
        store.blobSource,
      ),
  };
}

/** Stream en claro; `ready` se cumple cuando la cabecera está verificada (o falla con su error). */
export type PlainStream = ReadableStream<Uint8Array> & { ready: Promise<void> };

function plainStream(
  cvk: KeyHandle,
  versionId: string,
  blobId: string,
  cipherSize: number,
  size: number,
  onDone: () => Promise<void>,
  onError?: (error: unknown) => void,
  source?: BlobSource,
): PlainStream {
  const c = getCrypto();
  let ready!: { resolve: () => void; reject: (e: unknown) => void };
  const readyPromise = new Promise<void>((resolve, reject) => (ready = { resolve, reject }));
  readyPromise.catch(() => undefined);
  let download: string | null = null;
  let pos = 0;
  const finish = async () => {
    if (download) await c.call('closeDownload', { download }).catch(() => undefined);
    download = null;
    await onDone();
  };
  const stream = new ReadableStream<Uint8Array>(
    {
      async start() {
        // Verifica la cabecera (blobId y compromiso) antes de entregar nada. Si falla, la CVK
        // no se queda en el worker.
        try {
          ({ download } = await c.call('openDownload', {
            cvk,
            versionId,
            blobId,
            cipherSize,
            realSize: size,
            ...(source ? { source } : {}),
          }));
          ready.resolve();
        } catch (error) {
          await finish();
          ready.reject(error);
          onError?.(error);
          throw error;
        }
      },
      async pull(controller) {
        try {
          if (pos >= size) {
            await finish();
            controller.close();
            return;
          }
          const end = Math.min(size, pos + READ_BYTES) - 1;
          const { data } = await c.call('readDownload', { download: download!, start: pos, end });
          pos = end + 1;
          controller.enqueue(data);
        } catch (error) {
          await finish();
          onError?.(error);
          controller.error(error);
        }
      },
      async cancel() {
        await finish();
      },
    },
    { highWaterMark: 1 },
  );
  return Object.assign(stream, { ready: readyPromise });
}

export type SaveMode = 'fsa' | 'sw' | 'blob' | 'native';
export type { NativeSaveMode };

interface SavePickerWindow {
  showSaveFilePicker?: (opts: { suggestedName: string }) => Promise<{
    createWritable(): Promise<WritableStream<Uint8Array>>;
  }>;
}

/**
 * Destino según el navegador: la app nativa si la web corre dentro de ella; si no, File System
 * Access si existe; si no, el Service Worker (si controla la página y admite streams
 * transferibles); si no, Blob. `localStorage['fd.saveMode']` lo fuerza (pruebas y diagnóstico).
 */
export function pickSaveMode(): SaveMode {
  const forced = globalThis.localStorage?.getItem('fd.saveMode');
  if (forced === 'fsa' || forced === 'sw' || forced === 'blob') return forced;
  if (nativeSaveAvailable()) return 'native';
  if (typeof (window as SavePickerWindow).showSaveFilePicker === 'function') return 'fsa';
  if (swAvailable() && supportsTransferableStreams()) return 'sw';
  return 'blob';
}

export class SaveError extends Error {
  constructor(readonly code: 'too_large_for_browser' | 'save_cancelled') {
    super(code);
    this.name = 'SaveError';
  }
}

export interface SaveOptions {
  /** Tipo MIME (para la app nativa). */
  mime?: string;
  /** En la app nativa: guardar en Descargas, abrir con otra app o compartir. */
  nativeMode?: NativeSaveMode;
}

/** Guarda un stream en claro como archivo descargado. */
export async function saveStream(
  name: string,
  size: number | null,
  makeStream: () => ReadableStream<Uint8Array>,
  mode: SaveMode = pickSaveMode(),
  opts: SaveOptions = {},
): Promise<SaveMode> {
  if (mode === 'native') {
    const stream = makeStream();
    // Como con el Service Worker: nada llega a la app si la cabecera no se verifica.
    if ('ready' in stream) await (stream as PlainStream).ready;
    try {
      await nativeSave(
        { name, mime: opts.mime ?? 'application/octet-stream', size: size ?? 0 },
        stream,
        opts.nativeMode ?? 'download',
      );
    } catch (error) {
      if (error instanceof NativeError && error.code === 'cancelled') {
        throw new SaveError('save_cancelled');
      }
      throw error;
    }
    return mode;
  }
  if (mode === 'fsa') {
    let handle;
    try {
      handle = await (window as SavePickerWindow).showSaveFilePicker!({ suggestedName: name });
    } catch {
      throw new SaveError('save_cancelled');
    }
    await makeStream().pipeTo(await handle.createWritable());
    return mode;
  }
  if (mode === 'sw') {
    const stream = makeStream();
    // Un archivo cuya cabecera no se verifica no llega a lanzar la descarga.
    if ('ready' in stream) await (stream as PlainStream).ready;
    await swDownload(name, size, stream);
    return mode;
  }
  if (size !== null && size > BLOB_LIMIT) throw new SaveError('too_large_for_browser');
  const blob = await new Response(makeStream()).blob();
  if (blob.size > BLOB_LIMIT) throw new SaveError('too_large_for_browser');
  const url = URL.createObjectURL(blob);
  try {
    clickLink(url, name);
  } finally {
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  }
  return mode;
}

export function clickLink(href: string, name?: string): void {
  const a = document.createElement('a');
  a.href = href;
  if (name) a.download = name;
  a.rel = 'noopener';
  a.style.display = 'none';
  document.body.append(a);
  a.click();
  a.remove();
}

export interface DownloadOptions {
  /**
   * Fallo después de lanzar la descarga (modo Service Worker: la página ya no espera al stream).
   * En los demás modos el error llega como rechazo de la promesa.
   */
  onError?: (error: unknown) => void;
  /** En la app nativa: descargar (por defecto), abrir con otra app o compartir. */
  nativeMode?: NativeSaveMode;
}

/** Descarga un archivo descifrándolo en streaming. */
export async function downloadFile(
  store: FileSource,
  nodeId: string,
  opts: DownloadOptions & { versionId?: string } = {},
): Promise<SaveMode> {
  const file = await openFile(store, nodeId, opts.versionId);
  const mode = pickSaveMode();
  try {
    // El stream libera la CVK al terminar (también si falla o se cancela).
    return await saveStream(
      safeName(file.name),
      file.size,
      () => file.stream(mode === 'sw' ? opts.onError : undefined),
      mode,
      { mime: file.meta.mime ?? 'application/octet-stream', nativeMode: opts.nativeMode },
    );
  } catch (error) {
    await file.close();
    throw error;
  }
}

interface ZipItem {
  path: string;
  node: { id: string; type: 'folder' | 'file' };
  size: number;
  lastModified: Date;
}

/**
 * Descarga varios archivos y carpetas en un zip generado en el navegador (en streaming: cada
 * archivo se descifra cuando el zip llega a él). Sin compresión, así el tamaño se conoce antes
 * y el zip pasa de 4 GB (ZIP64) sin problema.
 */
export async function downloadZip(
  store: FileSource,
  nodeIds: string[],
  zipName: string,
  opts: DownloadOptions = {},
): Promise<SaveMode> {
  const mode = pickSaveMode();
  const items: ZipItem[] = [];
  const taken = new Set<string>();
  for (const id of nodeIds) {
    const node = store.nodes.get(id);
    if (!node) continue;
    const raw = safeName((await store.name(id)) ?? id);
    const base = taken.has(raw) ? keepBothName(raw, taken) : raw;
    taken.add(base);
    const entries =
      node.type === 'folder'
        ? [{ node, path: base }, ...(await store.walk(id, base))]
        : [{ node, path: base }];
    for (const e of entries) {
      if (e.node.type === 'folder') {
        items.push({ path: e.path, node: e.node, size: 0, lastModified: new Date() });
        continue;
      }
      const opened = await openFile(store, e.node.id);
      await opened.close();
      items.push({
        path: e.path,
        node: e.node,
        size: opened.size,
        lastModified: new Date(opened.meta.mtime ?? Date.now()),
      });
    }
  }
  const length = Number(
    predictLength(
      items.map((i) =>
        i.node.type === 'folder'
          ? { name: `${i.path}/`, lastModified: i.lastModified }
          : { name: i.path, size: i.size, lastModified: i.lastModified },
      ),
    ),
  );
  async function* entries() {
    try {
      yield* zipEntries();
    } catch (error) {
      if (mode === 'sw') opts.onError?.(error);
      throw error;
    }
  }
  async function* zipEntries() {
    for (const i of items) {
      if (i.node.type === 'folder') {
        yield { name: `${i.path}/`, lastModified: i.lastModified };
        continue;
      }
      const opened = await openFile(store, i.node.id);
      if (opened.size !== i.size) throw new Error('file changed');
      yield { name: i.path, input: opened.stream(), size: i.size, lastModified: i.lastModified };
    }
  }
  return saveStream(zipName, length, () => makeZip(entries(), { length }), mode, {
    mime: 'application/zip',
    nativeMode: opts.nativeMode,
  });
}
