import { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';

/** Token de Turnstile tal como llega por postMessage (null si caduca o falla). */
export function parseTurnstileMessage(data: unknown): { token: string | null } | null {
  if (typeof data !== 'object' || data === null) return null;
  const msg = data as { type?: unknown; token?: unknown };
  if (msg.type !== 'fd-turnstile') return null;
  if (typeof msg.token === 'string' && msg.token.length > 0 && msg.token.length <= 4096) {
    return { token: msg.token };
  }
  return { token: null };
}

/**
 * Turnstile en un documento propio (`/turnstile.html`, con su CSP que solo admite Cloudflare)
 * dentro de un iframe con `sandbox="allow-scripts allow-same-origin"`.
 *
 * - **Origen dedicado** (change 15, `turnstileOrigin`): el documento vive en otro origen
 *   (p. ej. `https://turnstile-drive.example.com`). `allow-same-origin` le conserva *su* origen,
 *   no el de la app: el script de Cloudflare queda aislado de la página por la política del mismo
 *   origen (no puede leer el DOM, el almacenamiento ni las cookies de la app).
 * - **Compatibilidad** (sin origen dedicado): el documento es del mismo origen que la app;
 *   separado (otro documento y CSP) pero no aislado (design del change 03, §13).
 *
 * Un sandbox de origen opaco (solo `allow-scripts`) no funciona en ningún modo: el iframe anidado
 * de Cloudflare hereda el sandbox, su origen pasa a `null` y su propio script ignora sus mensajes.
 * Solo se acepta el token por postMessage si viene de ese iframe (`source`) y de su origen
 * (`origin`). Si no hay site key, no se muestra.
 */
/** Acción de cada flujo: el servidor exige la misma (un token no sirve en otro formulario). */
export type TurnstileAction = 'login' | 'register' | 'setup' | 'recover' | 'request';

export function Turnstile({
  siteKey,
  origin = null,
  action,
  onToken,
}: {
  siteKey: string | null;
  origin?: string | null;
  action: TurnstileAction;
  onToken: (token: string | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const ref = useRef<HTMLIFrameElement>(null);
  const frameOrigin = origin ?? location.origin;

  useEffect(() => {
    if (!siteKey) return;
    const onMessage = (event: MessageEvent) => {
      if (event.source !== ref.current?.contentWindow) return;
      if (event.origin !== frameOrigin) return;
      const parsed = parseTurnstileMessage(event.data);
      if (parsed) onToken(parsed.token);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [siteKey, onToken, frameOrigin]);

  if (!siteKey) return null;
  const params = new URLSearchParams({
    sitekey: siteKey,
    origin: location.origin,
    action,
    lang: i18n.language,
  });
  return (
    <iframe
      ref={ref}
      className="fd-turnstile"
      title={t('turnstile.title')}
      sandbox="allow-scripts allow-same-origin"
      referrerPolicy="no-referrer"
      data-origin={origin ? 'dedicated' : 'same'}
      src={`${origin ?? ''}/turnstile.html#${params.toString()}`}
    />
  );
}
