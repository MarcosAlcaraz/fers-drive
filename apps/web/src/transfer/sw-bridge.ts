/**
 * Lado página del Service Worker de streaming (`/_stream/<id>`, ver `sw-stream.ts`).
 * - Vídeo/audio: se registra un stream con las claves derivadas de la CVK de ese archivo
 *   (`CryptoKey` no extraíbles, nunca la CVK) y el `<video>` pide rangos → 206 en claro.
 * - Descargas: se transfiere al SW un `ReadableStream` en claro y se navega a su URL.
 * Si el SW no controla la página, el reproductor cae a un Blob (§2.12, límite de tamaño).
 */
import { getCrypto } from '../crypto/instance';
import { mediaMimeOfName } from '../drive/fileTypes';
import type { DriveStore } from '../drive/store';
import { clickLink, openFile } from './download';

export const STREAM_PREFIX = '/_stream/';
/** Tope del reproductor sin SW (todo el archivo en memoria). */
export const MEDIA_BLOB_LIMIT = 256 * 2 ** 20;

function controller(): ServiceWorker | null {
  return (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) || null;
}

export function swAvailable(): boolean {
  return controller() !== null;
}

let transferable: boolean | null = null;

/** ¿Se pueden transferir `ReadableStream` por postMessage? (Chromium y Firefox sí.) */
export function supportsTransferableStreams(): boolean {
  if (transferable !== null) return transferable;
  try {
    const { port1 } = new MessageChannel();
    const rs = new ReadableStream();
    port1.postMessage(rs, [rs as unknown as Transferable]);
    port1.close();
    transferable = true;
  } catch {
    transferable = false;
  }
  return transferable;
}

function streamId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((x) => x.toString(16).padStart(2, '0')).join('');
}

const registered = new Set<string>();
/** Espera máxima a la confirmación del SW. */
const ACK_MS = 10_000;

/** Envía un mensaje al SW y espera su confirmación (`{ok}`) por un `MessageChannel`. */
function postWithAck(
  sw: ServiceWorker,
  message: Record<string, unknown>,
  transfer: Transferable[] = [],
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const { port1, port2 } = new MessageChannel();
    const timer = setTimeout(() => {
      port1.close();
      reject(Object.assign(new Error('sw_unavailable'), { code: 'sw_unavailable' }));
    }, ACK_MS);
    port1.onmessage = (event: MessageEvent<{ ok?: boolean }>) => {
      clearTimeout(timer);
      port1.close();
      if (event.data?.ok === true) resolve();
      else reject(Object.assign(new Error('sw_rejected'), { code: 'sw_rejected' }));
    };
    sw.postMessage(message, [port2, ...transfer]);
  });
}

function closeStream(id: string): void {
  registered.delete(id);
  controller()?.postMessage({ type: 'fd-stream-close', id });
}

if (typeof window !== 'undefined') {
  // Al cerrar o salir de la página, el SW olvida las claves de sus streams.
  window.addEventListener('pagehide', () => {
    for (const id of [...registered]) closeStream(id);
  });
}

/** Entrega un stream en claro al SW y lanza su descarga como archivo. */
export async function swDownload(
  name: string,
  size: number | null,
  stream: ReadableStream<Uint8Array>,
): Promise<void> {
  const sw = controller();
  if (!sw) throw new Error('no service worker');
  const id = streamId();
  await postWithAck(sw, { type: 'fd-stream-download', id, name, size, stream }, [
    stream as unknown as Transferable,
  ]);
  clickLink(`${STREAM_PREFIX}${id}`);
}

export interface MediaSource_ {
  url: string;
  mime: string;
  via: 'sw' | 'blob';
  /** Versión abierta: al reanudar se pide la misma. */
  versionId: string;
  close(): void;
}

const MEDIA_RE = /^(audio|video)\/[a-z0-9.+-]{1,64}$/;

/** Tipo para el reproductor: solo audio/* o video/* (cualquier otra cosa no se reproduce). */
export function mediaMime(mime: string | undefined): string | null {
  const m = (mime ?? '').toLowerCase();
  return MEDIA_RE.test(m) ? m : null;
}

/** ¿Sigue sirviendo bytes este origen? Distingue un stream olvidado de un formato no admitido. */
export async function mediaReadable(source: MediaSource_): Promise<boolean> {
  if (source.via === 'blob') return true;
  try {
    const res = await fetch(source.url, { headers: { range: 'bytes=0-0' }, cache: 'no-store' });
    return res.status === 206 && (await res.arrayBuffer()).byteLength === 1;
  } catch {
    return false;
  }
}

/** URL reproducible de un archivo de audio o vídeo (versión vigente o `versionId`). */
export async function openMedia(
  store: DriveStore,
  nodeId: string,
  versionId?: string,
  /** Al cancelar, deja de bajar el archivo (sin SW se baja entero antes de reproducir). */
  signal?: AbortSignal,
): Promise<MediaSource_> {
  const file = await openFile(store, nodeId, versionId);
  // Sin tipo útil en los metadatos (algunos sistemas no lo dan al subir), el de la extensión.
  const mime = mediaMime(file.meta.mime) ?? mediaMimeOfName(file.name);
  if (!mime) {
    await file.close();
    throw Object.assign(new Error('not_media'), { code: 'not_media' });
  }
  const sw = controller();
  const forced = globalThis.localStorage?.getItem('fd.mediaMode');
  if (sw && forced !== 'blob') {
    try {
      const keys = await getCrypto().call('exportStreamKeys', {
        cvk: file.cvk,
        blobId: file.blobId,
      });
      const id = streamId();
      await postWithAck(sw, {
        type: 'fd-stream-media',
        id,
        versionId: file.versionId,
        blobId: file.blobId,
        content: keys.content,
        commit: keys.commit,
        cipherSize: file.cipherSize,
        realSize: file.size,
        mime,
      });
      registered.add(id);
      return {
        url: `${STREAM_PREFIX}${id}`,
        mime,
        via: 'sw',
        versionId: file.versionId,
        close: () => closeStream(id),
      };
    } finally {
      await file.close();
    }
  }
  if (file.size > MEDIA_BLOB_LIMIT) {
    await file.close();
    throw Object.assign(new Error('too_large_for_browser'), { code: 'too_large_for_browser' });
  }
  const pass = new TransformStream<Uint8Array, Uint8Array>();
  const [blob] = await Promise.all([
    new Response(pass.readable).blob(),
    file.stream().pipeTo(pass.writable, { signal }),
  ]);
  const url = URL.createObjectURL(new Blob([blob], { type: mime }));
  return {
    url,
    mime,
    via: 'blob',
    versionId: file.versionId,
    close: () => URL.revokeObjectURL(url),
  };
}
