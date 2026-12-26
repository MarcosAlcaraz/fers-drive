import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../i18n';
import type { MediaSource_ } from '../transfer/sw-bridge';
import { MAX_REOPENS, type MediaFailure, MediaView } from './MediaView';

let n = 0;
const source = (mime = 'video/mp4', via: 'sw' | 'blob' = 'sw') =>
  ({ url: `/_stream/${n++}`, mime, via, versionId: 'v1', close: vi.fn() }) satisfies MediaSource_;

/** Lo que el Service Worker respondería a la comprobación de bytes. */
function readable(ok: boolean) {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () =>
      ok ? new Response(new Uint8Array(1), { status: 206 }) : new Response('', { status: 404 }),
    ),
  );
}

const media = () => screen.getByTestId<HTMLVideoElement>('media-element');

function setup(first: MediaSource_, reopen = vi.fn(async (_v: string) => source(first.mime))) {
  const onFail = vi.fn<(f: MediaFailure) => void>();
  const view = render(<MediaView source={first} reopen={reopen} onFail={onFail} />);
  return { ...view, reopen, onFail };
}

/** Fallo del elemento y todo lo que desencadena. */
async function failOnce() {
  await act(async () => {
    fireEvent.error(media());
    await new Promise((r) => setTimeout(r, 0));
  });
}

let plays: ReturnType<typeof vi.fn>;
beforeEach(() => {
  plays = vi.fn(async () => undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockImplementation(plays as () => Promise<void>);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('reproductor del visor', () => {
  it('formato no admitido: los bytes llegan pero no se decodifican', async () => {
    readable(true);
    const { reopen, onFail } = setup(source());
    await failOnce();
    expect(onFail).toHaveBeenCalledExactlyOnceWith({ reason: 'unsupported' });
    expect(reopen).not.toHaveBeenCalled();
  });

  it('stream olvidado: reabre la misma versión y sigue en el mismo punto y velocidad', async () => {
    const { reopen, onFail } = setup(source());
    fireEvent.loadedMetadata(media());
    expect(plays).toHaveBeenCalledTimes(1);
    media().currentTime = 42;
    media().playbackRate = 1.5;
    fireEvent.rateChange(media());
    fireEvent.timeUpdate(media());
    const before = media().getAttribute('src');
    readable(false);
    await failOnce();
    expect(reopen).toHaveBeenCalledExactlyOnceWith('v1');
    expect(media().getAttribute('src')).not.toBe(before);
    // Un `src` nuevo empieza de cero: esos eventos no pisan la posición guardada.
    media().currentTime = 0;
    media().playbackRate = 1;
    fireEvent.timeUpdate(media());
    fireEvent.loadedMetadata(media());
    expect(media().currentTime).toBe(42);
    expect(media().playbackRate).toBe(1.5);
    expect(plays).toHaveBeenCalledTimes(2);
    expect(onFail).not.toHaveBeenCalled();
  });

  it('en pausa, reabrir no arranca la reproducción', async () => {
    setup(source());
    fireEvent.loadedMetadata(media());
    fireEvent.pause(media());
    readable(false);
    await failOnce();
    fireEvent.loadedMetadata(media());
    expect(plays).toHaveBeenCalledTimes(1);
  });

  it('no reintenta en bucle si no avanza, y cierra los streams reabiertos', async () => {
    readable(false);
    const opened: ReturnType<typeof source>[] = [];
    const reopen = vi.fn(async () => {
      const s = source();
      opened.push(s);
      return s;
    });
    const { onFail, unmount } = setup(source(), reopen);
    for (let i = 0; i <= MAX_REOPENS; i++) await failOnce();
    expect(reopen).toHaveBeenCalledTimes(MAX_REOPENS);
    expect(onFail).toHaveBeenCalledTimes(1);
    expect(onFail.mock.calls[0]![0].reason).toBe('error');
    unmount();
    expect(opened.every((s) => s.close.mock.calls.length > 0)).toBe(true);
  });

  it('acceso revocado: el error de reabrir se muestra sin reintentar', async () => {
    readable(false);
    const denied = new Error('not_found');
    const reopen = vi.fn(async (): Promise<ReturnType<typeof source>> => {
      throw denied;
    });
    const { onFail } = setup(source(), reopen);
    fireEvent.loadedMetadata(media());
    await failOnce();
    expect(reopen).toHaveBeenCalledTimes(1);
    expect(onFail).toHaveBeenCalledExactlyOnceWith({ reason: 'error', error: denied });
  });

  it('cerrar el visor mientras reabre no deja claves en el Service Worker', async () => {
    readable(false);
    let finish!: (s: ReturnType<typeof source>) => void;
    const reopen = vi.fn(() => new Promise<ReturnType<typeof source>>((r) => (finish = r)));
    const { unmount } = setup(source(), reopen);
    fireEvent.loadedMetadata(media());
    fireEvent.error(media());
    await waitFor(() => expect(reopen).toHaveBeenCalled());
    unmount();
    const late = source();
    await act(async () => finish(late));
    expect(late.close).toHaveBeenCalledTimes(1);
  });

  it('saltar no cuenta como avance: un stream que falla tras cada salto no se reabre sin fin', async () => {
    readable(false);
    const { reopen, onFail } = setup(source());
    for (let i = 0; i <= MAX_REOPENS; i++) {
      fireEvent.loadedMetadata(media());
      media().currentTime = 100 * (i + 1);
      fireEvent.seeking(media());
      fireEvent.timeUpdate(media());
      await failOnce();
    }
    expect(reopen).toHaveBeenCalledTimes(MAX_REOPENS);
    expect(onFail).toHaveBeenCalledTimes(1);
  });

  it('al reabrir se cierra el stream anterior, también el primero', async () => {
    readable(false);
    const first = source();
    setup(first);
    await failOnce();
    expect(first.close).toHaveBeenCalledTimes(1);
  });

  it('si la app se bloquea mientras reabre o carga, no arranca al terminar', async () => {
    const w = window as unknown as { fdMediaHold?: boolean };
    try {
      readable(false);
      setup(source());
      fireEvent.loadedMetadata(media());
      await failOnce();
      w.fdMediaHold = true;
      window.dispatchEvent(new Event('fdMediaHold'));
      // Desbloquear no lo reanuda solo.
      w.fdMediaHold = false;
      fireEvent.loadedMetadata(media());
      expect(plays).toHaveBeenCalledTimes(1);
      cleanup();
      w.fdMediaHold = true;
      setup(source());
      fireEvent.loadedMetadata(media());
      expect(plays).toHaveBeenCalledTimes(1);
    } finally {
      delete w.fdMediaHold;
    }
  });

  it('avisa si solo hay sonido', () => {
    setup(source());
    fireEvent.loadedMetadata(media());
    expect(screen.queryByTestId('media-sound-only')).toBeNull();
    fireEvent.loadedData(media()); // jsdom: videoWidth = 0
    expect(screen.getByTestId('media-sound-only')).toBeTruthy();
  });

  it('el audio no avisa de falta de imagen', () => {
    setup(source('audio/wav'));
    fireEvent.loadedMetadata(media());
    fireEvent.loadedData(media());
    expect(screen.queryByTestId('media-sound-only')).toBeNull();
  });
});
