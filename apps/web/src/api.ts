import type { ApiErrorCode, MaintenanceMessage } from '@fers-drive/shared';

/** Error de la API con su código estable (`{ error }`). */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: ApiErrorCode | 'network' | 'internal' | string,
    readonly retryAfter?: number,
    /** Cuerpo de error completo (p. ej. `availableBytes` de `quota_exceeded`). */
    readonly data?: Record<string, unknown>,
  ) {
    super(code);
    this.name = 'ApiError';
  }
}

let onUnauthorized: (() => void) | null = null;
let onMaintenance: ((message: MaintenanceMessage | null) => void) | null = null;

/** Se llama cuando la API responde `503 maintenance` (modo «solo admin», change 15). */
export function setMaintenanceHandler(
  handler: ((message: MaintenanceMessage | null) => void) | null,
): void {
  onMaintenance = handler;
}

/** Se llama cuando una petición autenticada recibe 401 (sesión caducada o revocada). */
export function setUnauthorizedHandler(handler: (() => void) | null): void {
  onUnauthorized = handler;
}

/**
 * Pasarela de acceso delante de la app (p. ej. Cloudflare Access): cuando su sesión caduca,
 * responde a cualquier petición con un 302 hacia su página de login, en otro origen. Las peticiones
 * de la app usan `redirect: 'manual'` (la API nunca redirige), así que ese 302 llega como respuesta
 * `opaqueredirect` en lugar de un error de red opaco (CORS/CSP). Entonces se recarga la página: la
 * navegación va a la red (ver sw-navigation.ts), la pasarela pide iniciar sesión y vuelve aquí.
 */
export const GATEWAY_REDIRECT = 'gateway_redirect';
const GATEWAY_RELOAD_KEY = 'fd-gateway-reload';
/** Sin bucles: como mucho una recarga cada 30 s por esta causa. */
const GATEWAY_RELOAD_COOLDOWN_MS = 30_000;

function reloadForGateway(): void {
  try {
    const last = Number(sessionStorage.getItem(GATEWAY_RELOAD_KEY) ?? 0);
    if (Date.now() - last < GATEWAY_RELOAD_COOLDOWN_MS) return;
    sessionStorage.setItem(GATEWAY_RELOAD_KEY, String(Date.now()));
  } catch {
    // sin sessionStorage: se recarga igualmente
  }
  window.location.reload();
}

let onGatewayRedirect: () => void = reloadForGateway;

/** Sustituye la reacción ante la pasarela (pruebas); `null` restaura la recarga por defecto. */
export function setGatewayRedirectHandler(handler: (() => void) | null): void {
  onGatewayRedirect = handler ?? reloadForGateway;
}

/**
 * Si la respuesta es la redirección de una pasarela de acceso, avisa (recarga) y lanza
 * `ApiError(0, 'gateway_redirect')`. Usar con peticiones hechas con `redirect: 'manual'`.
 */
export function assertNotGatewayRedirect(res: Response): void {
  if (res.type === 'opaqueredirect') {
    onGatewayRedirect();
    throw new ApiError(0, GATEWAY_REDIRECT);
  }
}

/** Segundos de la cabecera `Retry-After` (solo la forma numérica), o `undefined`. */
export function retryAfterOf(res: Response): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw || !/^\d{1,6}$/.test(raw)) return undefined;
  return Number(raw);
}

export interface RequestOptions {
  /** No avisar al manejador de 401 (login, prelogin, enlaces…). */
  anonymous?: boolean;
  /** Cabeceras extra (token de un visitante de enlace o remitente de solicitud, change 11). */
  headers?: Record<string, string>;
}

/**
 * Reintentos ante `503 server_busy` con `phase: 'pre'` (D-033): la guarda de cuerpos lo responde
 * antes de ejecutar nada (presupuesto, una rotación a la vez), así que repetir la petición es seguro.
 * Otros `server_busy` (p. ej. el turno de Argon2, que llega después de Turnstile y de contar el
 * intento) no se repiten. Pocos intentos y esperas cortas: si sigue ocupado, el error llega a la UI.
 */
export const BUSY_RETRIES = 3;
const BUSY_MAX_WAIT_SEC = 10;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export async function api<T = unknown>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  opts: RequestOptions = {},
): Promise<T> {
  const text = body === undefined ? undefined : JSON.stringify(body);
  for (let attempt = 0; ; attempt++) {
    try {
      return await apiOnce<T>(method, path, text, opts);
    } catch (e) {
      const wait =
        e instanceof ApiError && e.code === 'server_busy' && e.data?.phase === 'pre'
          ? e.retryAfter
          : undefined;
      if (wait === undefined || wait > BUSY_MAX_WAIT_SEC || attempt >= BUSY_RETRIES) throw e;
      await sleep(wait * 1000 * (1 + Math.random() / 2));
    }
  }
}

async function apiOnce<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  text: string | undefined,
  opts: RequestOptions,
): Promise<T> {
  const headers: Record<string, string> = { ...opts.headers, accept: 'application/json' };
  if (method !== 'GET') headers['x-fd-csrf'] = '1';
  if (text !== undefined) headers['content-type'] = 'application/json';
  let res: Response;
  try {
    res = await fetch(path, {
      method,
      headers,
      body: text,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
    });
  } catch {
    throw new ApiError(0, 'network');
  }
  assertNotGatewayRedirect(res);
  if (res.status === 204) return undefined as T;
  const data = (await res.json().catch(() => null)) as
    (Record<string, unknown> & { error?: string; retryAfter?: number }) | null;
  if (!res.ok) {
    if (res.status === 401 && !opts.anonymous && data?.error === 'unauthorized') onUnauthorized?.();
    if (res.status === 503 && data?.error === 'maintenance' && !opts.anonymous) {
      onMaintenance?.((data.message as MaintenanceMessage | null | undefined) ?? null);
    }
    throw new ApiError(
      res.status,
      data?.error ?? 'internal',
      data?.retryAfter ?? retryAfterOf(res),
      data ?? undefined,
    );
  }
  return data as T;
}

export const get = <T>(path: string, opts?: RequestOptions) => api<T>('GET', path, undefined, opts);
export const post = <T>(path: string, body: unknown = {}, opts?: RequestOptions) =>
  api<T>('POST', path, body, opts);
