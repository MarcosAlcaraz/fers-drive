import type { MaintenanceMessage } from '@fers-drive/shared';
import { useTranslation } from 'react-i18next';

/** Texto del modo «solo admin» en el idioma actual, o el genérico. */
export function useMaintenanceText(): (message: MaintenanceMessage | null) => string {
  const { t, i18n } = useTranslation();
  return (message) => {
    const own = i18n.language.startsWith('en') ? message?.en : message?.es;
    return own?.trim() || t('maintenance.default');
  };
}

/** Pantalla para quien no es admin mientras la instancia está cerrada (change 15). */
export function MaintenanceScreen({
  message,
  onLogout,
}: {
  message: MaintenanceMessage | null;
  onLogout?: () => void;
}) {
  const { t } = useTranslation();
  const text = useMaintenanceText();
  return (
    <section className="fd-card fd-auth" role="alert" data-testid="maintenance">
      <h1>{t('maintenance.title')}</h1>
      <p className="fd-notice-text">{text(message)}</p>
      <div className="fd-actions">
        {onLogout && (
          <button type="button" className="fd-button fd-button--text" onClick={onLogout}>
            {t('nav.logout')}
          </button>
        )}
        <button type="button" className="fd-button" onClick={() => window.location.reload()}>
          {t('maintenance.retry')}
        </button>
      </div>
    </section>
  );
}
