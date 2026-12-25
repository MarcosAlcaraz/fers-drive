import {
  useCallback,
  useId,
  useLayoutEffect,
  useRef,
  type InputHTMLAttributes,
  type ReactNode,
} from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError } from '../api';

export function Field({
  label,
  hint,
  error,
  ...input
}: InputHTMLAttributes<HTMLInputElement> & {
  label: string;
  hint?: ReactNode;
  error?: string | null;
}) {
  const id = useId();
  const hintId = `${id}-hint`;
  const errorId = `${id}-error`;
  const describedBy = [hint ? hintId : null, error ? errorId : null].filter(Boolean).join(' ');
  return (
    <div className="fd-form-field">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        className="fd-input"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy || undefined}
        {...input}
      />
      {hint && (
        <div id={hintId} className="fd-hint">
          {hint}
        </div>
      )}
      {error && (
        <div id={errorId} className="fd-field-error">
          {error}
        </div>
      )}
    </div>
  );
}

/**
 * Mensaje legible para un error de la API o del worker.
 *
 * La función devuelta es estable (misma identidad en todos los renders, también al cambiar de
 * idioma: lee la `t` vigente al llamarla). Los efectos de carga la usan como dependencia; si
 * cambiara en cada render, cada respuesta provocaría otra petición (bucle de recargas).
 */
export function useErrorMessage(): (error: unknown) => string {
  const { t } = useTranslation();
  const tRef = useRef(t);
  useLayoutEffect(() => {
    tRef.current = t;
  }, [t]);
  return useCallback((error: unknown): string => {
    const t = tRef.current;
    if (error instanceof ApiError) {
      // Límites del servidor (change 14): todos los 429 traen la espera sugerida.
      if (error.status === 429 && error.retryAfter && error.retryAfter >= 120) {
        // Bloqueos largos por intentos fallidos (change 15): en minutos.
        return t('errors.rate_limited_long', { minutes: Math.ceil(error.retryAfter / 60) });
      }
      if (error.status === 429 && error.retryAfter) {
        return t(`errors.${error.code}_for`, {
          seconds: error.retryAfter,
          defaultValue: t('errors.rate_limited_for', { seconds: error.retryAfter }),
        });
      }
      // Cuota de otro propietario (carpeta compartida): el servidor no manda sus cifras.
      if (error.code === 'quota_exceeded' && typeof error.data?.quotaBytes !== 'number') {
        return t('errors.quota_exceeded_owner');
      }
      return t(`errors.${error.code}`, { defaultValue: t('errors.generic') });
    }
    const code = (error as { code?: string } | null)?.code;
    if (code) return t(`errors.${code}`, { defaultValue: t('errors.generic') });
    return t('errors.generic');
  }, []);
}

export function ErrorAlert({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="fd-alert" role="alert">
      {message}
    </p>
  );
}

export function Spinner({ label }: { label: string }) {
  return (
    <p className="fd-progress" role="status" aria-live="polite">
      <span className="fd-spinner" aria-hidden="true" />
      {label}
    </p>
  );
}
