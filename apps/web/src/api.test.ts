import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ApiError,
  BUSY_RETRIES,
  GATEWAY_REDIRECT,
  get,
  post,
  setGatewayRedirectHandler,
} from './api';

function opaqueRedirect(): Response {
  const res = new Response(null, { status: 200 });
  Object.defineProperty(res, 'type', { value: 'opaqueredirect' });
  Object.defineProperty(res, 'status', { value: 0 });
  Object.defineProperty(res, 'ok', { value: false });
  return res;
}

afterEach(() => {
  vi.unstubAllGlobals();
  setGatewayRedirectHandler(null);
  sessionStorage.clear();
});

describe('api ante una pasarela de acceso (Cloudflare Access)', () => {
  it('pide las rutas sin seguir redirecciones', async () => {
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    await get('/api/me');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/me',
      expect.objectContaining({ redirect: 'manual', credentials: 'same-origin' }),
    );
  });

  it('una redirección opaca avisa (recarga) y falla con gateway_redirect', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => opaqueRedirect()),
    );
    const onRedirect = vi.fn();
    setGatewayRedirectHandler(onRedirect);
    await expect(post('/api/nodes', {})).rejects.toMatchObject({
      status: 0,
      code: GATEWAY_REDIRECT,
    });
    expect(onRedirect).toHaveBeenCalledTimes(1);
  });

  it('la recarga por defecto no entra en bucle', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => opaqueRedirect()),
    );
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    await expect(get('/api/me')).rejects.toBeInstanceOf(ApiError);
    await expect(get('/api/me')).rejects.toBeInstanceOf(ApiError);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('los errores de la API siguen igual', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => Response.json({ error: 'not_found' }, { status: 404 })),
    );
    const onRedirect = vi.fn();
    setGatewayRedirectHandler(onRedirect);
    await expect(get('/api/x')).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(onRedirect).not.toHaveBeenCalled();
  });
});

describe('api ante un servidor ocupado (D-033)', () => {
  it('reintenta un 503 server_busy con retryAfter y devuelve la respuesta', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi
        .fn()
        .mockResolvedValueOnce(
          Response.json({ error: 'server_busy', retryAfter: 2, phase: 'pre' }, { status: 503 }),
        )
        .mockResolvedValueOnce(Response.json({ ok: true }));
      vi.stubGlobal('fetch', fetchMock);
      const pending = post('/api/nodes/x/rotation', { a: 1 });
      await vi.advanceTimersByTimeAsync(3100);
      await expect(pending).resolves.toEqual({ ok: true });
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(fetchMock.mock.calls[1]![1]).toMatchObject({ body: '{"a":1}' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('se rinde tras unos pocos intentos y no reintenta otros errores', async () => {
    vi.useFakeTimers();
    try {
      const busy = vi.fn(async () =>
        Response.json({ error: 'server_busy', retryAfter: 1, phase: 'pre' }, { status: 503 }),
      );
      vi.stubGlobal('fetch', busy);
      const pending = post('/api/nodes', {});
      const settled = expect(pending).rejects.toMatchObject({ status: 503, code: 'server_busy' });
      await vi.advanceTimersByTimeAsync(10_000);
      await settled;
      expect(busy).toHaveBeenCalledTimes(BUSY_RETRIES + 1);
      const other = vi.fn(async () => Response.json({ error: 'too_large' }, { status: 413 }));
      vi.stubGlobal('fetch', other);
      await expect(post('/api/nodes', {})).rejects.toMatchObject({ status: 413 });
      expect(other).toHaveBeenCalledTimes(1);
      // El turno de Argon2 (sin `phase`) tampoco: llega tras Turnstile y tras contar el intento.
      const argon = vi.fn(async () =>
        Response.json({ error: 'server_busy', retryAfter: 1 }, { status: 503 }),
      );
      vi.stubGlobal('fetch', argon);
      await expect(post('/api/auth/login', {})).rejects.toMatchObject({ status: 503 });
      expect(argon).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
