/**
 * Rendimiento y memoria del cifrado en streaming (solo Node). Tamaño por defecto 256 MiB;
 * FD_PERF_MIB permite medir más (p. ej. 4096). Comprueba que la memoria no crece con el tamaño.
 */
import { describe, expect, it } from 'vitest';
import { createDecryptStream, createEncryptStream, deriveContentKeys } from '../src/file.js';
import { generateKey } from '../src/keys.js';
import { IDS } from './helpers.js';

interface NodeProcess {
  env: Record<string, string | undefined>;
  memoryUsage(): { rss: number; heapUsed: number; arrayBuffers: number; external: number };
}
const proc = (globalThis as unknown as { process: NodeProcess }).process;
const gc = (globalThis as { gc?: () => void }).gc;
const MIB = 1024 * 1024;
const SIZE_MIB = Number(proc.env.FD_PERF_MIB ?? 256);

function source(totalBytes: number, piece = MIB): ReadableStream<Uint8Array> {
  let sent = 0;
  const block = new Uint8Array(piece);
  for (let i = 0; i < piece; i++) block[i] = (i * 31) & 0xff;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      if (sent >= totalBytes) return controller.close();
      const n = Math.min(piece, totalBytes - sent);
      const out = block.slice(0, n);
      out[0] = sent / piece; // varía el contenido
      controller.enqueue(out);
      sent += n;
    },
  });
}

describe('streaming de archivos grandes', () => {
  it(`cifra y descifra ${SIZE_MIB} MiB con memoria acotada`, async () => {
    const keys = await deriveContentKeys(generateKey(), IDS.blob);
    const total = SIZE_MIB * MIB;
    gc?.();
    const base = proc.memoryUsage();
    let peak = 0;
    let received = 0;
    const started = performance.now();
    const reader = source(total)
      .pipeThrough(createEncryptStream(keys))
      .pipeThrough(createDecryptStream(keys, { expectedPlainSize: total }))
      .getReader();
    let next = 16 * MIB;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received >= next) {
        next += 16 * MIB;
        gc?.();
        const m = proc.memoryUsage();
        peak = Math.max(peak, m.heapUsed + m.arrayBuffers - (base.heapUsed + base.arrayBuffers));
      }
    }
    const seconds = (performance.now() - started) / 1000;
    expect(received).toBe(total);
    console.info(
      `[perf] ${SIZE_MIB} MiB cifrar+descifrar en ${seconds.toFixed(2)} s ` +
        `(${(SIZE_MIB / seconds).toFixed(0)} MiB/s); pico de memoria +${(peak / MIB).toFixed(1)} MiB` +
        (gc ? '' : ' (sin --expose-gc)'),
    );
    expect(peak).toBeLessThan(96 * MIB);
  }, 600_000);
});
