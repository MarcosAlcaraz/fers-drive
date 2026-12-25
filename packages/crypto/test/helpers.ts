import { type Bytes, concatBytes } from '../src/bytes.js';

/** Lee un ReadableStream completo. */
export async function collect(stream: ReadableStream<Uint8Array>): Promise<Bytes> {
  const parts: Uint8Array[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parts.push(value);
  }
  return concatBytes(...parts);
}

/** Stream que emite `data` en piezas de `pieceSize` bytes. */
export function streamOf(data: Uint8Array, pieceSize = 65536): ReadableStream<Uint8Array> {
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= data.byteLength) {
        controller.close();
        return;
      }
      const end = Math.min(data.byteLength, offset + Math.max(1, pieceSize));
      controller.enqueue(data.slice(offset, end));
      offset = end;
    },
  });
}

export async function pipeBytes(
  data: Uint8Array,
  transform: TransformStream<Uint8Array, Uint8Array>,
  pieceSize?: number,
) {
  return collect(streamOf(data, pieceSize).pipeThrough(transform));
}

/** Contenido determinista (no aleatorio) de `size` bytes. */
export function pattern(size: number, salt = 0): Bytes {
  const out = new Uint8Array(size);
  let x = (0x9e3779b9 ^ salt) >>> 0;
  for (let i = 0; i < size; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  return out;
}

export async function sha256Hex(data: Uint8Array): Promise<string> {
  const d = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', data as Bytes));
  return Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('');
}

export const IDS = {
  user: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b',
  user2: '0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c',
  root: '0190a1b2-c3d4-7e5f-8a9b-000000000001',
  folder: '0190a1b2-c3d4-7e5f-8a9b-000000000002',
  file: '0190a1b2-c3d4-7e5f-8a9b-000000000003',
  version: '0190a1b2-c3d4-7e5f-8a9b-000000000004',
  version2: '0190a1b2-c3d4-7e5f-8a9b-000000000005',
  request: '0190a1b2-c3d4-7e5f-8a9b-000000000006',
  link: '0190a1b2-c3d4-7e5f-8a9b-000000000007',
  grant: '0190a1b2-c3d4-7e5f-8a9b-000000000008',
  import: '0190a1b2-c3d4-7e5f-8a9b-000000000009',
  blob: '0190a1b2-c3d4-4e5f-8a9b-0000000000b1',
  blob2: '0190a1b2-c3d4-4e5f-8a9b-0000000000b2',
} as const;
