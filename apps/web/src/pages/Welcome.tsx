import type { Usage } from '@fers-drive/shared';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';
import { get } from '../api';
import { useAuth } from '../auth/AuthContext';
import { formatBytes } from '../drive/fileTypes';
import { useInstance } from '../instance';

/**
 * Primeros pasos (change 15): qué significa el cifrado de extremo a extremo, por qué la clave de
 * recuperación es la única salida si se olvida la contraseña, la cuota y el TOTP opcional. Se abre
 * tras registrarse y desde el menú de la cuenta.
 */
export function WelcomePage() {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const instance = useInstance();
  const [usage, setUsage] = useState<Usage | null>(null);

  useEffect(() => {
    try {
      sessionStorage.removeItem('fd-after-register');
    } catch {
      // sin sessionStorage
    }
    get<Usage>('/api/me/usage').then(setUsage, () => undefined);
  }, []);

  const quota =
    usage?.quotaBytes != null
      ? t('welcome.quotaValue', {
          quota: formatBytes(usage.quotaBytes, i18n.language),
          used: formatBytes(usage.usedBytes, i18n.language),
        })
      : usage
        ? t('welcome.quotaUnlimited')
        : null;

  return (
    <div className="fd-stack fd-welcome" data-testid="welcome">
      <h1 className="fd-page-title">{t('welcome.title', { name: instance.brand.name })}</h1>
      <section className="fd-card" aria-labelledby="welcome-e2e">
        <h2 id="welcome-e2e">{t('welcome.e2eTitle')}</h2>
        <p>{t('welcome.e2e')}</p>
      </section>
      <section className="fd-card" aria-labelledby="welcome-recovery">
        <h2 id="welcome-recovery">{t('welcome.recoveryTitle')}</h2>
        <p>{t('welcome.recovery')}</p>
        <p className="fd-hint">{t('welcome.recoveryHint')}</p>
      </section>
      <section className="fd-card" aria-labelledby="welcome-quota">
        <h2 id="welcome-quota">{t('welcome.quotaTitle')}</h2>
        <p data-testid="welcome-quota">{quota ?? t('app.loading')}</p>
        <p className="fd-hint">{t('welcome.quotaHint')}</p>
      </section>
      <section className="fd-card" aria-labelledby="welcome-totp">
        <h2 id="welcome-totp">{t('welcome.totpTitle')}</h2>
        {me?.totpEnabled ? (
          <p>{t('welcome.totpOn')}</p>
        ) : (
          <>
            <p>{t('welcome.totpSuggest')}</p>
            <div className="fd-actions fd-actions--start">
              <Link to="/settings" className="fd-button fd-button--tonal">
                {t('welcome.totpAction')}
              </Link>
            </div>
          </>
        )}
      </section>
      <section className="fd-card" aria-labelledby="welcome-test">
        <h2 id="welcome-test">{t('welcome.testTitle')}</h2>
        <p>{t('welcome.test')}</p>
        <p>
          <Link to="/about" className="fd-link">
            {t('welcome.aboutLink')}
          </Link>
        </p>
      </section>
      <div className="fd-actions fd-actions--start">
        <Link to="/" className="fd-button" data-testid="welcome-start">
          {t('welcome.start')}
        </Link>
      </div>
    </div>
  );
}
