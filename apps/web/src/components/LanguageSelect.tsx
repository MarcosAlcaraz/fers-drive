import { SUPPORTED_LANGUAGES, isSupportedLanguage } from '@fers-drive/shared';
import { useId } from 'react';
import { useTranslation } from 'react-i18next';

export function LanguageSelect({ showLabel = false }: { showLabel?: boolean } = {}) {
  const { t, i18n } = useTranslation();
  const id = useId();
  return (
    <div className="fd-field">
      <label htmlFor={id} className={showLabel ? 'fd-field__label' : 'fd-visually-hidden'}>
        {t('language.label')}
      </label>
      <select
        id={id}
        className="fd-select"
        value={i18n.resolvedLanguage ?? i18n.language}
        onChange={(event) => {
          if (isSupportedLanguage(event.target.value)) void i18n.changeLanguage(event.target.value);
        }}
      >
        {SUPPORTED_LANGUAGES.map((lng) => (
          <option key={lng} value={lng} lang={lng}>
            {t(`language.${lng}`)}
          </option>
        ))}
      </select>
    </div>
  );
}
