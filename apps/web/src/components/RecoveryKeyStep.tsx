import { useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { Field } from './Form';

/** Grupos de la clave sin el prefijo `FDRK`. */
export function recoveryGroups(key: string): string[] {
  return key.split('-').slice(1);
}

/**
 * Normaliza un grupo tecleado como `normalizeRecoveryKey` (packages/crypto/src/recovery.ts):
 * mayúsculas, sin espacios, guiones, guiones bajos ni puntos, y sustituciones de Crockford
 * (O→0, I/L→1). Así quien lee una «O» donde hay un «0» no queda rechazado. Se replica aquí para
 * no arrastrar libsodium al paquete principal; una prueba comprueba que coinciden.
 */
export function normalizeRecoveryGroup(input: string): string {
  return input
    .toUpperCase()
    .replace(/[\s\-_.]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
}

export function emergencyKit(opts: {
  appName: string;
  username: string;
  recoveryKey: string;
  url: string;
  date: string;
  t: (key: string, vars?: Record<string, string>) => string;
}): string {
  const { t } = opts;
  return [
    t('recovery.kit.title', { name: opts.appName }),
    '',
    `${t('recovery.kit.user')}: ${opts.username}`,
    `${t('recovery.kit.url')}: ${opts.url}`,
    `${t('recovery.kit.date')}: ${opts.date}`,
    '',
    `${t('recovery.kit.key')}:`,
    opts.recoveryKey,
    '',
    t('recovery.kit.body1'),
    t('recovery.kit.body2'),
    '',
  ].join('\n');
}

/**
 * Muestra la clave de recuperación una sola vez, permite descargar el «kit de emergencia» y pide
 * teclear un grupo al azar para confirmar que se ha guardado (§2.1 paso 4).
 */
export function RecoveryKeyStep({
  recoveryKey,
  username,
  appName,
  onConfirmed,
  confirmLabel,
  blocked = false,
  children,
}: {
  recoveryKey: string;
  username: string;
  appName: string;
  onConfirmed: () => void;
  confirmLabel?: string;
  /** Algo externo aún no está listo (p. ej. la comprobación de Turnstile): no se puede confirmar. */
  blocked?: boolean;
  /** Contenido que va justo antes del botón de confirmar (p. ej. el widget de Turnstile). */
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const groups = useMemo(() => recoveryGroups(recoveryKey), [recoveryKey]);
  const [index] = useState(() => {
    const r = new Uint32Array(1);
    crypto.getRandomValues(r);
    return r[0]! % groups.length;
  });
  const [saved, setSaved] = useState(false);
  const [typed, setTyped] = useState('');
  const [error, setError] = useState<string | null>(null);
  const downloadRef = useRef<HTMLButtonElement>(null);

  function download() {
    const text = emergencyKit({
      appName,
      username,
      recoveryKey,
      url: location.origin,
      date: new Date().toISOString().slice(0, 10),
      t: (key, vars) => t(key, vars ?? {}),
    });
    const url = URL.createObjectURL(new Blob([text], { type: 'text/plain;charset=utf-8' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${appName.replace(/[^\w.-]+/g, '-')}-recovery-${username}.txt`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  return (
    <form
      className="fd-form"
      onSubmit={(e) => {
        e.preventDefault();
        if (blocked) return;
        if (normalizeRecoveryGroup(typed) !== groups[index]) {
          setError(t('recovery.groupMismatch'));
          return;
        }
        onConfirmed();
      }}
    >
      <p>{t('recovery.explain')}</p>
      <p className="fd-recovery-key" data-testid="recovery-key" aria-label={t('recovery.keyLabel')}>
        {recoveryKey}
      </p>
      <div className="fd-actions fd-actions--start">
        <button
          ref={downloadRef}
          type="button"
          className="fd-button fd-button--tonal"
          onClick={download}
        >
          {t('recovery.download')}
        </button>
      </div>
      <label className="fd-check">
        <input type="checkbox" checked={saved} onChange={(e) => setSaved(e.target.checked)} />
        {t('recovery.saved')}
      </label>
      {saved && (
        <Field
          label={t('recovery.typeGroup', { n: index + 1 })}
          value={typed}
          autoComplete="off"
          spellCheck={false}
          onChange={(e) => {
            setTyped(e.target.value);
            setError(null);
          }}
          error={error}
          required
          maxLength={12}
        />
      )}
      {children}
      <div className="fd-actions">
        <button
          type="submit"
          className="fd-button"
          disabled={blocked || !saved || normalizeRecoveryGroup(typed).length !== 4}
        >
          {confirmLabel ?? t('recovery.confirm')}
        </button>
      </div>
    </form>
  );
}
