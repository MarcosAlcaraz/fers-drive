/**
 * Rotación detenida por elementos que no se pueden descifrar (M3): enseña cada uno, dónde está y qué
 * le pasaría. Lo que acepta el dueño es exactamente esta lista (`DriveStore.rotate`).
 */
import { useTranslation } from 'react-i18next';
import type { UnreadableItem } from './store';

export function RotationBlocked({
  items,
  onAccept,
}: {
  items: readonly UnreadableItem[];
  onAccept: () => void;
}) {
  const { t } = useTranslation();
  const label = (u: UnreadableItem) =>
    u.name ??
    t(u.folder ? 'share.unreadableFolder' : 'share.unreadableItem', { id: u.id.slice(0, 8) });
  const outcome = (u: UnreadableItem) => {
    if (!u.apart) return t('share.unreadableRename', { name: u.rename });
    if (u.inside.length === 0) return t('share.unreadableApart');
    return t('share.unreadableApartWith', { count: u.inside.length });
  };
  return (
    <div className="fd-alert" role="alert" data-testid="rotation-blocked">
      <p>{t('share.rotationBlocked', { count: items.length })}</p>
      <ul className="fd-share__unreadable">
        {items.map((u) => (
          <li key={u.id} data-testid="unreadable-item">
            <strong>{label(u)}</strong>
            <span>
              {t('share.unreadableIn', {
                path: [t('nav.home'), ...u.path.map((p) => p ?? '?')].join(' / '),
              })}
            </span>
            <span>{outcome(u)}</span>
          </li>
        ))}
      </ul>
      <button
        type="button"
        className="fd-button fd-button--danger"
        onClick={onAccept}
        data-testid="rotation-quarantine"
      >
        {t('share.acceptUnreadable')}
      </button>
    </div>
  );
}
