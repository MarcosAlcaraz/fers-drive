/**
 * Transferencias por el puente nativo (change 21, docs/puente-nativo.md):
 * - guardar: el claro descifrado en el navegador viaja a la app en trozos de 512 KiB, en orden y
 *   cada uno confirmado (`save.begin` → `save.chunk`… → `save.end`, o `save.abort`);
 * - recibir: un archivo compartido con la app se lee por rangos (`incoming.read`) para subirlo
 *   cifrado por la cola normal de subidas.
 * Solo se llama tras una acción explícita del usuario (descargar, abrir, compartir o subir).
 */
import type { RemoteFile } from '../transfer/uploader';
import {
  type IncomingFile,
  NATIVE_CHUNK_BYTES,
  NativeError,
  type NativeSaveMode,
  ackSchema,
  cleanIncomingName,
  fromBase64,
  incomingReadSchema,
  nativeBridge,
  saveBeginSchema,
  saveEndSchema,
  toBase64,
} from './bridge';

const MIME = /^[A-Za-z0-9!#$&^_.+-]{1,127}\/[A-Za-z0-9!#$&^_.+-]{1,127}$/;

/** Tipo MIME sin parámetros (`text/plain; charset=…` → `text/plain`) o el genérico. */
export function cleanMime(mime: string): string {
  const base = mime.split(';')[0]!.trim();
  return MIME.test(base) ? base.toLowerCase() : 'application/octet-stream';
}

/** ¿Se puede guardar por la app nativa? */
export function nativeSaveAvailable(): boolean {
  return nativeBridge() !== null;
}

/**
 * Envía un stream en claro a la app. Si el usuario cancela en la app, `save.begin` falla con
 * `cancelled`; cualquier fallo posterior manda `save.abort` y cancela el stream.
 */
export async function nativeSave(
  file: { name: string; mime: string; size: number },
  stream: ReadableStream<Uint8Array>,
  mode: NativeSaveMode,
): Promise<void> {
  const bridge = nativeBridge();
  if (!bridge) throw new NativeError('unavailable');
  let handle: string;
  try {
    ({ handle } = await bridge.request(
      'save.begin',
      { name: file.name, mime: cleanMime(file.mime), size: file.size, mode },
      saveBeginSchema,
      {
        timeoutMs: bridge.longTimeoutMs,
        // Caducó esperando (p. ej. un diálogo de permisos) y el `handle` llegó después: se libera.
        onLate: (result) => {
          const late = saveBeginSchema.safeParse(result);
          if (late.success) bridge.notify('save.abort', { handle: late.data.handle });
        },
      },
    ));
  } catch (error) {
    await stream.cancel().catch(() => undefined);
    throw error;
  }
  const reader = stream.getReader();
  let seq = 0;
  const buf = new Uint8Array(NATIVE_CHUNK_BYTES);
  let fill = 0;
  const send = async (bytes: Uint8Array) => {
    await bridge.request('save.chunk', { handle, seq: seq++, dataB64: toBase64(bytes) }, ackSchema);
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      let off = 0;
      while (off < value.length) {
        const n = Math.min(NATIVE_CHUNK_BYTES - fill, value.length - off);
        buf.set(value.subarray(off, off + n), fill);
        fill += n;
        off += n;
        if (fill === NATIVE_CHUNK_BYTES) {
          await send(buf);
          fill = 0;
        }
      }
    }
    if (fill > 0) await send(buf.subarray(0, fill));
    buf.fill(0);
    await bridge.request('save.end', { handle }, saveEndSchema);
  } catch (error) {
    buf.fill(0);
    await reader.cancel().catch(() => undefined);
    bridge.notify('save.abort', { handle });
    throw error;
  }
}

/**
 * Archivo compartido con la app como fuente de subida: se lee por rangos al cifrar cada grupo de
 * trozos, sin cargarlo entero en memoria.
 */
export function incomingSource(file: IncomingFile, receivedAt = Date.now()): RemoteFile {
  return {
    remote: true,
    name: cleanIncomingName(file.name),
    size: file.size,
    type: file.mime.length <= 255 ? file.mime : '',
    lastModified: receivedAt,
    readRange: (start, end) => readIncoming(file.token, start, end),
  };
}

/**
 * Las lecturas de archivos compartidos van de una en una: cada grupo de trozos se lee seguido, así
 * la app puede leer en secuencia sin reabrir el archivo en cada pieza aunque haya dos subidas a la
 * vez.
 */
let readQueue: Promise<unknown> = Promise.resolve();

function readIncoming(token: string, start: number, end: number): Promise<Blob> {
  const run = readQueue.then(() => readRange(token, start, end));
  readQueue = run.catch(() => undefined);
  return run;
}

async function readRange(token: string, start: number, end: number): Promise<Blob> {
  const bridge = nativeBridge();
  if (!bridge) throw new NativeError('unavailable');
  const parts: Blob[] = [];
  let pos = start;
  while (pos < end) {
    const length = Math.min(NATIVE_CHUNK_BYTES, end - pos);
    const { dataB64, eof } = await bridge.request(
      'incoming.read',
      { token, offset: pos, length },
      incomingReadSchema,
      { timeoutMs: bridge.longTimeoutMs },
    );
    const bytes = fromBase64(dataB64);
    if (bytes.length > length) throw new NativeError('invalid_message');
    if (bytes.length === 0 && !eof) throw new NativeError('invalid_message');
    parts.push(new Blob([bytes as Uint8Array<ArrayBuffer>]));
    pos += bytes.length;
    // El archivo terminó antes de lo anunciado: cambió durante la subida.
    if (eof && pos < end) throw Object.assign(new Error('file_changed'), { code: 'file_changed' });
  }
  return new Blob(parts);
}
