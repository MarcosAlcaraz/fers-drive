/**
 * Verificación opcional de Cloudflare Turnstile. Solo se usa si `FD_TURNSTILE_SITE_KEY` y
 * `FD_TURNSTILE_SECRET` están configurados; si no, el captcha queda desactivado (desarrollo e
 * instalaciones sin Cloudflare).
 */
export const TURNSTILE_VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Acción de cada flujo (change 15, L2): el widget la fija al pintarse y el servidor exige la misma,
 * así que un token de un formulario no sirve en otro.
 */
export type TurnstileAction = 'login' | 'register' | 'setup' | 'recover' | 'request';

/**
 * Claves secretas de prueba públicas de Cloudflare: siempre aceptan y devuelven un hostname y una
 * acción ficticios, así que con ellas no se comprueban (solo E2E y desarrollo).
 */
const TEST_SECRET_RE = /^[123]x0{31}AA$/;

/**
 * Motivo de un rechazo, para el registro (nunca incluye el token): `missing`, `http_<status>`,
 * `network`, `action_mismatch`, `hostname_mismatch` o los `error-codes` de Cloudflare.
 */
export type TurnstileFailure = (reason: string) => void;

export interface TurnstileVerifier {
  readonly enabled: boolean;
  verify(
    token: string | undefined,
    ip: string,
    action: TurnstileAction,
    onFailure?: TurnstileFailure,
  ): Promise<boolean>;
}

export interface TurnstileVerifyOptions {
  /** Hostname donde se pinta el widget; si se da, siteverify debe devolver el mismo. */
  hostname?: string | null;
  timeoutMs?: number;
}

export function createTurnstileVerifier(
  secret: string | null,
  fetchImpl: FetchLike = fetch,
  opts: TurnstileVerifyOptions = {},
): TurnstileVerifier {
  if (!secret) return { enabled: false, verify: async () => true };
  const timeoutMs = opts.timeoutMs ?? 5000;
  const strict = !TEST_SECRET_RE.test(secret);
  const hostname = opts.hostname?.toLowerCase() ?? null;
  return {
    enabled: true,
    async verify(token, ip, action, onFailure) {
      const fail = (reason: string): false => {
        onFailure?.(reason);
        return false;
      };
      if (!token || token.length > 4096) return fail('missing');
      const body = new URLSearchParams({ secret, response: token, remoteip: ip });
      try {
        const res = await fetchImpl(TURNSTILE_VERIFY_URL, {
          method: 'POST',
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) return fail(`http_${res.status}`);
        const data = (await res.json()) as {
          success?: unknown;
          hostname?: unknown;
          action?: unknown;
          'error-codes'?: unknown;
        };
        if (data.success !== true) {
          const codes = Array.isArray(data['error-codes'])
            ? data['error-codes']
                .filter((c): c is string => typeof c === 'string' && /^[a-z0-9_-]{1,64}$/.test(c))
                .slice(0, 4)
            : [];
          return fail(codes.length ? codes.join(',') : 'rejected');
        }
        if (!strict) return true;
        if (data.action !== action) return fail('action_mismatch');
        if (hostname !== null) {
          const got = typeof data.hostname === 'string' ? data.hostname.toLowerCase() : '';
          if (got !== hostname) return fail('hostname_mismatch');
        }
        return true;
      } catch {
        // Timeout o error de red: se falla cerrado (el usuario puede reintentar).
        return fail('network');
      }
    },
  };
}
