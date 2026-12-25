import type { FastifyInstance, FastifyRequest } from 'fastify';

export interface SecurityHeaderOptions {
  hstsMaxAge: number;
  /** Con Turnstile, la web incrusta `/turnstile.html` en un iframe con sandbox. */
  turnstile: boolean;
  /**
   * Origen dedicado del widget (change 15, `FD_TURNSTILE_ORIGIN`). Con él, el documento del widget
   * solo se sirve en ese origen (según `Host`) y la app solo puede enmarcar ese origen.
   */
  turnstileOrigin?: string | null;
  /** Origen público de la app (`FD_PUBLIC_URL`): único que puede enmarcar el origen dedicado. */
  publicOrigin?: string | null;
}

/** Archivos que se sirven en el origen dedicado de Turnstile; nada más responde allí. */
export const TURNSTILE_FILES = new Set(['/turnstile.html', '/turnstile.js', '/turnstile.css']);

/**
 * Política de permisos: la app no usa sensores, cámara, micrófono, pagos ni dispositivos. Solo
 * nombres que los navegadores reconocen (uno desconocido deja avisos en la consola).
 */
export const PERMISSIONS_POLICY = [
  'accelerometer=()',
  'camera=()',
  'display-capture=()',
  'fullscreen=(self)',
  'geolocation=()',
  'gyroscope=()',
  'hid=()',
  'idle-detection=()',
  'magnetometer=()',
  'microphone=()',
  'midi=()',
  'payment=()',
  'screen-wake-lock=()',
  'serial=()',
  'usb=()',
  'xr-spatial-tracking=()',
].join(', ');

/**
 * CSP estricta de docs/criptografia.md §5. Excepciones, todas mínimas:
 * - `manifest-src 'self'`: el manifest de la PWA (con `default-src 'none'` quedaría bloqueado).
 * - `trusted-types default`: la web define una política `default` que solo admite URL de scripts
 *   del propio origen (worker de cripto y service worker); `createHTML`/`createScript` no existen,
 *   así que cualquier `innerHTML` o `eval` sigue bloqueado.
 * - `frame-src`: solo con Turnstile; el origen dedicado si está configurado (change 15) o `'self'`
 *   (documento propio en el mismo origen, modo de compatibilidad).
 */
export function contentSecurityPolicy(
  opts: Pick<SecurityHeaderOptions, 'turnstile' | 'turnstileOrigin'>,
): string {
  const frameSrc = !opts.turnstile
    ? null
    : opts.turnstileOrigin
      ? `frame-src ${opts.turnstileOrigin}`
      : "frame-src 'self'";
  return [
    "default-src 'none'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self'",
    "connect-src 'self'",
    "img-src 'self' blob: data:",
    "media-src 'self' blob:",
    "style-src 'self'",
    "manifest-src 'self'",
    frameSrc,
    "object-src 'none'",
    "base-uri 'none'",
    "frame-ancestors 'none'",
    "form-action 'self'",
    "require-trusted-types-for 'script'",
    'trusted-types default',
  ]
    .filter(Boolean)
    .join('; ');
}

/**
 * CSP del documento de Turnstile (`/turnstile.html`): solo puede cargar el script propio y el de
 * Cloudflare y sus iframes, y solo conectar con Cloudflare. `frame-ancestors` es el origen de la
 * app: `'self'` en el modo de compatibilidad o el origen público en el modo dedicado.
 */
export function turnstileFrameCsp(frameAncestors: string): string {
  return [
    "default-src 'none'",
    "script-src 'self' https://challenges.cloudflare.com",
    'frame-src https://challenges.cloudflare.com',
    'connect-src https://challenges.cloudflare.com',
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self'",
    "base-uri 'none'",
    "form-action 'none'",
    `frame-ancestors ${frameAncestors}`,
  ].join('; ');
}

/** CSP del documento de Turnstile en el modo de compatibilidad (mismo origen). */
export const TURNSTILE_FRAME_CSP = turnstileFrameCsp("'self'");

/** Comprueba si la petición va al origen dedicado de Turnstile (por la cabecera `Host`). */
export function turnstileHostMatcher(
  turnstileOrigin: string | null | undefined,
): (request: FastifyRequest) => boolean {
  if (!turnstileOrigin) return () => false;
  const host = normalizeHost(new URL(turnstileOrigin).host);
  // `Host` crudo (no `X-Forwarded-Host`): el proxy (cloudflared) conserva el del cliente.
  return (request) => normalizeHost(request.headers.host ?? '') === host;
}

/**
 * Host comparable: minúsculas, sin el punto final del FQDN y sin el puerto por defecto (`:443`,
 * `:80`), que el navegador omite pero un cliente puede mandar.
 */
export function normalizeHost(raw: string): string {
  let host = raw.trim().toLowerCase();
  let port = '';
  const v6 = /^(\[[^\]]*\])(?::(\d+))?$/.exec(host);
  const named = /^([^:]*)(?::(\d+))?$/.exec(host);
  if (v6) {
    host = v6[1]!;
    port = v6[2] ?? '';
  } else if (named) {
    host = named[1]!;
    port = named[2] ?? '';
  }
  if (host.endsWith('.')) host = host.slice(0, -1);
  return port && port !== '443' && port !== '80' ? `${host}:${port}` : host;
}

export function registerSecurityHeaders(app: FastifyInstance, opts: SecurityHeaderOptions): void {
  const csp = contentSecurityPolicy(opts);
  const dedicated = Boolean(opts.turnstile && opts.turnstileOrigin);
  const isTurnstileHost = turnstileHostMatcher(dedicated ? opts.turnstileOrigin : null);
  const dedicatedFrameCsp = turnstileFrameCsp(opts.publicOrigin ?? "'none'");
  app.addHook('onSend', async (request, reply, payload) => {
    // Patrón de la ruta encontrada (la URL cruda puede ir codificada: `/%61pi/…` es `/api/…`, M1);
    // sin ruta propia (404 o la página de la app), la URL cruda.
    const raw = request.url.split('?')[0] ?? '';
    const route = request.routeOptions.url;
    const path = route && route !== '/*' ? route : raw;
    if (isTurnstileHost(request)) {
      // Origen dedicado: lo enmarca solo el origen de la app (sin X-Frame-Options, que no admite
      // una lista de orígenes; `frame-ancestors` lo sustituye en todos los navegadores actuales).
      reply.header('content-security-policy', dedicatedFrameCsp);
      reply.removeHeader('x-frame-options');
    } else if (opts.turnstile && !dedicated && path === '/turnstile.html') {
      reply.header('content-security-policy', TURNSTILE_FRAME_CSP);
      reply.header('x-frame-options', 'SAMEORIGIN');
    } else {
      reply.header('content-security-policy', csp);
      reply.header('x-frame-options', 'DENY');
    }
    reply.header('referrer-policy', 'no-referrer');
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cross-origin-opener-policy', 'same-origin');
    // Los recursos del documento de Turnstile (`/turnstile.js`, `/turnstile.css`) los pide su
    // propio documento, del mismo origen que ellos en los dos modos: CORP same-origin vale.
    reply.header('cross-origin-resource-policy', 'same-origin');
    reply.header('permissions-policy', PERMISSIONS_POLICY);
    reply.header('origin-agent-cluster', '?1');
    reply.header('x-permitted-cross-domain-policies', 'none');
    reply.header('x-dns-prefetch-control', 'off');
    reply.removeHeader('x-powered-by');
    reply.removeHeader('server');
    if (opts.hstsMaxAge > 0) {
      reply.header('strict-transport-security', `max-age=${opts.hstsMaxAge}; includeSubDomains`);
    }
    if (
      (path.startsWith('/api/') || raw.startsWith('/api/')) &&
      !reply.hasHeader('cache-control')
    ) {
      reply.header('cache-control', 'no-store');
    }
    return payload;
  });
}
