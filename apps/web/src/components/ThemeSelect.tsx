import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
  THEME_PREFERENCES,
  type ThemePreference,
  applyTheme,
  readThemePreference,
  storeThemePreference,
} from '../theme';

export function ThemeSelect({ showLabel = false }: { showLabel?: boolean } = {}) {
  const { t } = useTranslation();
  const id = useId();
  const [preference, setPreference] = useState<ThemePreference>(readThemePreference);

  useEffect(() => {
    applyTheme(preference);
    if (preference !== 'system' || typeof matchMedia !== 'function') return;
    const query = matchMedia('(prefers-color-scheme: dark)');
    const onChange = () => applyTheme('system');
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [preference]);

  return (
    <div className="fd-field">
      <label htmlFor={id} className={showLabel ? 'fd-field__label' : 'fd-visually-hidden'}>
        {t('theme.label')}
      </label>
      <select
        id={id}
        className="fd-select"
        value={preference}
        onChange={(event) => {
          const next = event.target.value as ThemePreference;
          storeThemePreference(next);
          setPreference(next);
        }}
      >
        {THEME_PREFERENCES.map((value) => (
          <option key={value} value={value}>
            {t(`theme.${value}`)}
          </option>
        ))}
      </select>
    </div>
  );
}
