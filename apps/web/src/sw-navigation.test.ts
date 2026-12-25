import { describe, expect, it, vi } from 'vitest';
import { networkFirstNavigation } from './sw-navigation';

const shell = new Response('shell', { status: 200 });
const request = new Request('https://drive.example/folders/abc');

function withType(res: Response, type: ResponseType): Response {
  Object.defineProperty(res, 'type', { value: type });
  return res;
}

describe('networkFirstNavigation', () => {
  it('sirve la respuesta de la red si es correcta', async () => {
    const net = new Response('index', { status: 200 });
    const handler = networkFirstNavigation(
      async () => net,
      async () => shell,
    );
    expect(await handler({ request })).toBe(net);
  });

  it('devuelve la redirección de la pasarela para que el navegador la siga', async () => {
    const redirect = withType(new Response(null, { status: 200 }), 'opaqueredirect');
    Object.defineProperty(redirect, 'ok', { value: false });
    const fallback = vi.fn(async () => shell);
    const handler = networkFirstNavigation(async () => redirect, fallback);
    expect(await handler({ request })).toBe(redirect);
    expect(fallback).not.toHaveBeenCalled();
  });

  it('usa el shell en caché sin red o con el servidor caído', async () => {
    const offline = networkFirstNavigation(
      async () => {
        throw new TypeError('Failed to fetch');
      },
      async () => shell,
    );
    expect(await offline({ request })).toBe(shell);
    const down = networkFirstNavigation(
      async () => new Response('bad gateway', { status: 502 }),
      async () => shell,
    );
    expect(await down({ request })).toBe(shell);
  });
});
