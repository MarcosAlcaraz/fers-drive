import {
  ATTRIBUTION,
  UPSTREAM_SOURCE_URL,
  type AboutResponse,
  type Notice,
} from '@fers-drive/shared';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { get } from '../api';
import { useInstance } from '../instance';

const AGPL_URL = 'https://www.gnu.org/licenses/agpl-3.0.html';

/**
 * «Acerca de» (change 15): versión, licencia AGPLv3 con el código fuente si la instancia lo
 * publica, créditos obligatorios (término 7(b)) y el aviso de privacidad vigente. Pública.
 */
export function AboutPage() {
  const { t, i18n } = useTranslation();
  const instance = useInstance();
  const [about, setAbout] = useState<AboutResponse | null>(null);
  const [notice, setNotice] = useState<Notice | null>(null);

  useEffect(() => {
    get<AboutResponse>('/api/about', { anonymous: true }).then(setAbout, () => undefined);
    get<Notice>('/api/notice', { anonymous: true }).then(setNotice, () => undefined);
  }, []);

  // Enlace «Código fuente» del pie (`/about#source`): lleva a la sección cuando ya hay datos.
  useEffect(() => {
    if (about && window.location.hash === '#source') {
      document.getElementById('source')?.scrollIntoView?.({ block: 'center' });
    }
  }, [about]);

  const vars = { software: ATTRIBUTION.software, author: ATTRIBUTION.author };
  // La etiqueta de la versión que dice ejecutar la instancia (`v0.1.0`), o el repositorio entero
  // si la versión no es un semver publicable o aún no se conoce.
  const upstreamUrl = /^\d+\.\d+\.\d+$/.test(about?.version ?? '')
    ? `${UPSTREAM_SOURCE_URL}/tree/v${about!.version}`
    : UPSTREAM_SOURCE_URL;
  return (
    <div className="fd-stack" data-testid="about">
      <h1 className="fd-page-title">{t('about.title', { name: instance.brand.name })}</h1>
      <section className="fd-card" aria-labelledby="about-software">
        <h2 id="about-software">{t('about.software')}</h2>
        <p data-testid="about-credits">
          {t('about.credits', vars)}{' '}
          <a href={ATTRIBUTION.url} target="_blank" rel="noopener noreferrer">
            {ATTRIBUTION.url.replace(/^https:\/\//, '')}
          </a>
        </p>
        <p data-testid="about-version">
          {t('about.version')}: <code>{about?.version ?? '…'}</code>
        </p>
        <p>
          {t('about.license')}{' '}
          <a href={AGPL_URL} target="_blank" rel="noopener noreferrer">
            GNU AGPLv3
          </a>
          . {t('about.attribution')}
        </p>
        {/* AGPLv3 §13: el código de esta instancia (FD_SOURCE_URL) o, si no lo configura, el
            de referencia sin modificar con el aviso para versiones modificadas. */}
        <p id="source" data-testid="about-source">
          {about?.sourceUrl ? (
            <a href={about.sourceUrl} target="_blank" rel="noopener noreferrer">
              {t('about.source')}
            </a>
          ) : (
            <>
              <a href={upstreamUrl} target="_blank" rel="noopener noreferrer">
                {t('about.sourceUpstream', vars)}
              </a>
              . {t('about.sourceModified')}
            </>
          )}
        </p>
      </section>
      <section className="fd-card" aria-labelledby="about-notice">
        <h2 id="about-notice">{t('about.notice')}</h2>
        <div className="fd-notice-text" data-testid="about-notice">
          {notice ? (i18n.language.startsWith('en') ? notice.en : notice.es) : '…'}
        </div>
      </section>
    </div>
  );
}
