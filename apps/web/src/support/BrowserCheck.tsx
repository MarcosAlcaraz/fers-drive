import { type ReactNode, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type BrowserSupport, checkBrowser } from './browser';

const DISMISS_KEY = 'fd-browser-warning-dismissed';

/**
 * Avisa si el navegador no sirve (bloquea la app, salvo «Acerca de») o si le falta algo que
 * empeora la experiencia (aviso que se puede cerrar durante la sesión del navegador).
 */
export function BrowserCheck({
  check = checkBrowser,
  allowBlocked = false,
  children,
}: {
  check?: () => Promise<BrowserSupport>;
  /** Mostrar el contenido aunque falte algo crítico (páginas informativas). */
  allowBlocked?: boolean;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const [support, setSupport] = useState<BrowserSupport | null>(null);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return sessionStorage.getItem(DISMISS_KEY) === '1';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    let cancelled = false;
    check()
      .then((result) => {
        if (!cancelled) setSupport(result);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [check]);

  if (support && support.critical.length > 0 && !allowBlocked) {
    return (
      <section className="fd-card fd-auth" role="alert" data-testid="browser-blocked">
        <h1>{t('browser.blockedTitle')}</h1>
        <p>{t('browser.blockedExplain')}</p>
        <ul>
          {support.critical.map((f) => (
            <li key={f}>{t(`browser.critical.${f}`)}</li>
          ))}
        </ul>
        <p className="fd-hint">{t('browser.blockedHint')}</p>
      </section>
    );
  }
  return (
    <>
      {support && support.warnings.length > 0 && !dismissed && (
        <div className="fd-notice fd-floating-notice" role="status" data-testid="browser-warning">
          <ul className="fd-banner__list">
            {support.warnings.map((f) => (
              <li key={f}>{t(`browser.warning.${f}`)}</li>
            ))}
          </ul>
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => {
              setDismissed(true);
              try {
                sessionStorage.setItem(DISMISS_KEY, '1');
              } catch {
                // sin sessionStorage: solo en memoria
              }
            }}
          >
            {t('browser.dismiss')}
          </button>
        </div>
      )}
      {children}
    </>
  );
}
