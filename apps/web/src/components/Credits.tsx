import { ATTRIBUTION } from '@fers-drive/shared';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router';

/**
 * Créditos obligatorios (AGPLv3 §7(b), ver LICENSE-ADDITIONAL-TERMS.md). Usa la constante del
 * código, nunca la marca configurable: renombrar la instancia no los cambia ni los oculta.
 */
export function Credits() {
  const { t } = useTranslation();
  const vars = { software: ATTRIBUTION.software, author: ATTRIBUTION.author };
  return (
    <footer className="fd-credits" data-testid="credits">
      <a
        href={ATTRIBUTION.url}
        target="_blank"
        rel="noopener noreferrer"
        title={t('credits.linkTitle', vars)}
      >
        {t('credits.madeWith', vars)} · {t('credits.by', vars)}
      </a>
      {' · '}
      <Link to="/about" data-testid="about-link">
        {t('credits.about')}
      </Link>
      {' · '}
      {/* AGPLv3 §13: el código fuente, a un clic desde cualquier página. */}
      <Link to="/about#source" data-testid="source-link">
        {t('credits.source')}
      </Link>
    </footer>
  );
}
