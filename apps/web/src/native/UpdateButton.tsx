import { Download } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { openUpdate } from './bridge';
import { useNativeUpdate } from './useNative';

/**
 * Botón de la cabecera cuando la app Android anuncia una versión nueva: abre la página de la
 * versión en el navegador. Sigue visible hasta instalarla; en un navegador normal no existe.
 */
export function UpdateButton() {
  const { t } = useTranslation();
  const version = useNativeUpdate();
  if (!version) return null;
  const label = t('native.update', { version });
  return (
    <button
      type="button"
      className="fd-update"
      aria-label={label}
      title={label}
      onClick={() => void openUpdate().catch(() => undefined)}
      data-testid="native-update"
    >
      <Download size={20} aria-hidden="true" />
      <span className="fd-update__dot" aria-hidden="true" />
    </button>
  );
}
