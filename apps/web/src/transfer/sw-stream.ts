/**
 * Streaming en el Service Worker (`/_stream/<id>`), docs/criptografia.md §2.12.
 *
 * - `fd-stream-media`: `{id, versionId, blobId, content, commit, cipherSize, realSize, mime}`. Las
 *   claves son `CryptoKey` no extraíbles derivadas de la CVK de ese archivo (el SW nunca ve la CVK).
 *   Las peticiones con `Range` se responden 206 en claro: el SW pide al servidor solo los trozos
 *   cifrados necesarios, verifica la cabecera (blobId y compromiso) y descifra.
 * - `fd-stream-download`: `{id, name, size, stream}` con un `ReadableStream` en claro transferido
 *   desde la página; se sirve una sola vez como descarga.
 * - `fd-stream-close`: olvida un stream. Los inactivos más de 10 minutos se olvidan solos.
 *
 * Las respuestas son siempre de tipo audio/video (o octet-stream en descargas) con `nosniff`, CSP
 * `sandbox` y sin caché: un archivo nunca se interpreta como documento del origen.
 */
import {
  type ContentKeys,
  type VerifiedHeader,
  HEADER_BYTES,
  decryptRange,
  idToBytes,
  planRange,
  plainSizeFromCipherSize,
  verifyHeader,
} from '@fers-drive/crypto';

export const STREAM_PATH = /^\/_stream\/([0-9a-f]{32})$/;
const IDLE_MS = 10 * 60_000;
const MAX_STREAMS = 64;
/** Claro por petición al servidor al servir un rango (2 trozos). */
const PIECE = 2 * 2 ** 20;
const MEDIA_RE = /^(audio|video)\/[a-z0-9.+-]{1,64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

interface MediaEntry {
  kind: 'media';
  versionId: string;
  keys: ContentKeys;
  plainSize: number;
  realSize: number;
  mime: string;
  header: Promise<VerifiedHeader> | null;
  lastUsed: number;
}

interface DownloadEntry {
  kind: 'download';
  name: string;
  size: number | null;
  stream: ReadableStream<Uint8Array>;
  lastUsed: number;
}

type Entry = MediaEntry | DownloadEntry;

export interface StreamHost {
  fetch: typeof fetch;
  now: () => number;
}

const COMMON_HEADERS = {
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'content-security-policy': "default-src 'none'; sandbox",
  'referrer-policy': 'no-referrer',
};

/** Estado del SW: streams registrados y su servicio. Independiente del ámbito para probarlo. */
export class StreamRegistry {
  private readonly entries = new Map<string, Entry>();

  constructor(private readonly host: StreamHost) {}

  get size(): number {
    return this.entries.size;
  }

  private purge(): void {
    const now = this.host.now();
    for (const [id, e] of this.entries) {
      if (now - e.lastUsed > IDLE_MS) {
        if (e.kind === 'download') void e.stream.cancel().catch(() => undefined);
        this.entries.delete(id);
      }
    }
  }

  /** Atiende un mensaje de la página; devuelve false si no es de streaming o no es válido. */
  message(data: unknown): boolean {
    this.purge();
    if (!data || typeof data !== 'object') return false;
    const m = data as Record<string, unknown>;
    if (typeof m.id !== 'string' || !/^[0-9a-f]{32}$/.test(m.id)) return false;
    if (m.type === 'fd-stream-close') {
      const e = this.entries.get(m.id);
      if (e?.kind === 'download') void e.stream.cancel().catch(() => undefined);
      return this.entries.delete(m.id);
    }
    if (this.entries.size >= MAX_STREAMS) return false;
    const now = this.host.now();
    if (m.type === 'fd-stream-media') {
      if (
        typeof m.versionId !== 'string' ||
        !UUID_RE.test(m.versionId) ||
        typeof m.blobId !== 'string' ||
        !UUID_RE.test(m.blobId) ||
        !(m.content instanceof CryptoKey) ||
        !(m.commit instanceof CryptoKey) ||
        !Number.isSafeInteger(m.cipherSize) ||
        !Number.isSafeInteger(m.realSize) ||
        typeof m.mime !== 'string' ||
        !MEDIA_RE.test(m.mime)
      ) {
        return false;
      }
      let plainSize: number;
      try {
        plainSize = plainSizeFromCipherSize(m.cipherSize as number);
      } catch {
        return false;
      }
      const realSize = m.realSize as number;
      if (realSize < 0 || realSize > plainSize) return false;
      this.entries.set(m.id, {
        kind: 'media',
        versionId: m.versionId,
        keys: {
          blobId: idToBytes(m.blobId),
          chunkLog2: 20,
          content: m.content,
          commit: m.commit,
        },
        plainSize,
        realSize,
        mime: m.mime,
        header: null,
        lastUsed: now,
      });
      return true;
    }
    if (m.type === 'fd-stream-download') {
      if (
        !(m.stream instanceof ReadableStream) ||
        typeof m.name !== 'string' ||
        m.name.length > 1024 ||
        !(m.size === null || Number.isSafeInteger(m.size))
      ) {
        return false;
      }
      this.entries.set(m.id, {
        kind: 'download',
        name: m.name,
        size: m.size as number | null,
        stream: m.stream as ReadableStream<Uint8Array>,
        lastUsed: now,
      });
      return true;
    }
    return false;
  }

  /** Respuesta para `/_stream/<id>` (o null si la ruta no es de streaming). */
  async respond(request: Request, origin: string): Promise<Response | null> {
    const url = new URL(request.url);
    if (url.origin !== origin) return null;
    const match = STREAM_PATH.exec(url.pathname);
    if (!match) return null;
    this.purge();
    const entry = this.entries.get(match[1]!);
    if (!entry) return new Response('', { status: 404, headers: COMMON_HEADERS });
    entry.lastUsed = this.host.now();
    if (entry.kind === 'download') {
      this.entries.delete(match[1]!);
      const ascii = entry.name.replace(/[^\x20-\x7e]|["\\]/g, '_');
      const headers: Record<string, string> = {
        ...COMMON_HEADERS,
        'content-type': 'application/octet-stream',
        'content-disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(entry.name)}`,
      };
      if (entry.size !== null) headers['content-length'] = String(entry.size);
      return new Response(entry.stream, { status: 200, headers });
    }
    return this.media(entry, request.headers.get('range'));
  }

  private async media(entry: MediaEntry, rangeHeader: string | null): Promise<Response> {
    const size = entry.realSize;
    const base = {
      ...COMMON_HEADERS,
      'content-type': entry.mime,
      'accept-ranges': 'bytes',
    };
    let start = 0;
    let end = size - 1;
    let partial = false;
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
      if (m && (m[1] || m[2])) {
        if (m[1]) {
          start = Number(m[1]);
          end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
        } else {
          start = Math.max(0, size - Number(m[2]));
        }
        if (start >= size || end < start) {
          return new Response('', {
            status: 416,
            headers: { ...base, 'content-range': `bytes */${size}` },
          });
        }
        partial = true;
      }
    }
    if (size === 0) return new Response(new Uint8Array(0), { status: 200, headers: base });
    entry.header ??= this.fetchRange(entry.versionId, 0, HEADER_BYTES - 1).then((h) =>
      verifyHeader(entry.keys, h),
    );
    entry.header.catch(() => {
      entry.header = null;
    });
    const header = await entry.header;
    let pos = start;
    const body = new ReadableStream<Uint8Array>({
      pull: async (controller) => {
        if (pos > end) {
          controller.close();
          return;
        }
        const last = Math.min(end, pos + PIECE - 1);
        try {
          const plan = planRange(entry.plainSize, pos, last);
          const cipher = await this.fetchRange(entry.versionId, plan.cipherStart, plan.cipherEnd);
          const data = await decryptRange(entry.keys, header, entry.plainSize, plan, cipher, {
            realSize: entry.realSize,
          });
          entry.lastUsed = this.host.now();
          pos = last + 1;
          controller.enqueue(data);
        } catch (error) {
          controller.error(error);
        }
      },
    });
    const headers: Record<string, string> = {
      ...base,
      'content-length': String(end - start + 1),
    };
    if (partial) headers['content-range'] = `bytes ${start}-${end}/${size}`;
    return new Response(body, { status: partial ? 206 : 200, headers });
  }

  private async fetchRange(versionId: string, start: number, end: number): Promise<Uint8Array> {
    const res = await this.host.fetch(`/api/blobs/${versionId}`, {
      headers: { range: `bytes=${start}-${end}` },
      credentials: 'same-origin',
      cache: 'no-store',
    });
    if (res.status !== 206) throw new Error(`blob http ${res.status}`);
    const data = new Uint8Array(await res.arrayBuffer());
    if (data.byteLength !== end - start + 1) throw new Error('truncated');
    return data;
  }
}
