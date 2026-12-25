import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router';
import { post } from '../api';
import { useAuth } from '../auth/AuthContext';

/**
 * Aviso de intentos fallidos de entrar en la cuenta desde el último aviso leído (change 15). Se
 * descarta con «Entendido» (el contador vuelve a cero en el servidor). Flota sobre la página para
 * no mover el explorador (menús y diálogos posicionados) mientras está visible.
 */
export function SecurityNotice() {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const [hidden, setHidden] = useState(false);
  if (!me || hidden || me.failedLogins <= 0) return null;
  const when = me.lastFailedLoginAt
    ? new Date(me.lastFailedLoginAt).toLocaleString(i18n.language, {
        dateStyle: 'medium',
        timeStyle: 'short',
      })
    : '—';
  return (
    <div className="fd-alert fd-floating-notice" role="alert" data-testid="security-notice">
      <p>
        {t('security.failedLogins', { count: me.failedLogins, when })}{' '}
        <NavLink to="/settings">{t('security.review')}</NavLink>
      </p>
      <button
        type="button"
        className="fd-button fd-button--text"
        onClick={() => {
          setHidden(true);
          void post('/api/me/security/ack').catch(() => undefined);
        }}
      >
        {t('security.ack')}
      </button>
    </div>
  );
}
