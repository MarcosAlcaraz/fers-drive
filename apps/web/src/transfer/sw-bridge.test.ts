import { expect, it, vi } from 'vitest';
import type { DriveStore } from '../drive/store';

const file = vi.hoisted(() => ({ pulled: 0, cancelled: false }));

vi.mock('./download', () => ({
  clickLink: () => undefined,
  openFile: () =>
    Promise.resolve({
      name: 'v.mp4',
      size: 1000,
      meta: { mime: 'video/mp4' },
      versionId: 'v1',
      close: () => Promise.resolve(),
      stream: () =>
        new ReadableStream<Uint8Array>({
          async pull(controller) {
            await new Promise((r) => setTimeout(r, 1));
            file.pulled++;
            controller.enqueue(new Uint8Array(1));
          },
          cancel() {
            file.cancelled = true;
          },
        }),
    }),
}));

const { openMedia } = await import('./sw-bridge');

it('sin Service Worker, cerrar el visor deja de bajar el vídeo', async () => {
  const abort = new AbortController();
  const opening = openMedia({} as DriveStore, 'f', undefined, abort.signal);
  const failed = expect(opening).rejects.toMatchObject({ name: 'AbortError' });
  await vi.waitFor(() => expect(file.pulled).toBeGreaterThan(2));
  abort.abort();
  await failed;
  await vi.waitFor(() => expect(file.cancelled).toBe(true));
  const { pulled } = file;
  await new Promise((r) => setTimeout(r, 30));
  // Como mucho, el trozo que ya venía en camino.
  expect(file.pulled).toBeLessThanOrEqual(pulled + 1);
});
