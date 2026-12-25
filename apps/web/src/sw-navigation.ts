/**
 * Navegaciones del Service Worker: primero la red y, si no hay red o el servidor falla, el shell
 * precacheado. Así una pasarela de acceso delante de la app (Cloudflare Access) puede pedir iniciar
 * sesión: las navegaciones usan `redirect: 'manual'`, su 302 llega como `opaqueredirect` y, devuelto
 * tal cual, el navegador lo sigue hasta la página de login. Con el shell siempre desde la caché, al
 * caducar la sesión de la pasarela la app cargaría pero todas las llamadas a `/api` fallarían.
 */
export function networkFirstNavigation<O extends { request: Request }>(
  fetchImpl: (request: Request) => Promise<Response>,
  fallback: (options: O) => Promise<Response>,
): (options: O) => Promise<Response> {
  return async (options) => {
    try {
      const res = await fetchImpl(options.request);
      if (res.ok || res.type === 'opaqueredirect') return res;
    } catch {
      // sin red: shell en caché
    }
    return fallback(options);
  };
}
