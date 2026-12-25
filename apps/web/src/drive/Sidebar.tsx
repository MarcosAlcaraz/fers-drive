import { AlertTriangle, Clock, Cloud, HardDrive, Plus, Star, Trash, Users } from 'lucide-react';
import { type DragEvent, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NavLink } from 'react-router';
import { NODE_DRAG_TYPE } from './ItemsView';
import { formatBytes } from './fileTypes';

/** `search`: página de resultados (change 12), sin entrada en la barra lateral. */
export type ViewKind = 'drive' | 'recent' | 'starred' | 'shared' | 'trash' | 'search';

export const VIEW_PATHS: Record<ViewKind, string> = {
  drive: '/',
  recent: '/recent',
  starred: '/starred',
  shared: '/shared',
  trash: '/trash',
  search: '/search',
};

const VIEWS: { kind: ViewKind; icon: typeof HardDrive }[] = [
  { kind: 'drive', icon: HardDrive },
  { kind: 'recent', icon: Clock },
  { kind: 'starred', icon: Star },
  { kind: 'shared', icon: Users },
  { kind: 'trash', icon: Trash },
];

/**
 * Barra lateral: «Nuevo», vistas y uso de almacenamiento. «Mi unidad» y «Papelera» aceptan
 * elementos arrastrados (mover a la raíz / a la papelera).
 */
export function Sidebar({
  view,
  open,
  onNew,
  onDropToRoot,
  onDropToTrash,
  usedBytes,
  quotaBytes,
  freeable,
  onNavigate,
}: {
  view: ViewKind;
  open: boolean;
  onNew: (rect: DOMRect) => void;
  onDropToRoot: (ids: string[]) => void;
  onDropToTrash: (ids: string[]) => void;
  usedBytes: number;
  quotaBytes: number | null;
  /** Lo que se puede liberar: papelera y versiones antiguas (para el aviso de cuota llena). */
  freeable?: { trash: number; oldVersions: number };
  onNavigate: () => void;
}) {
  const { t, i18n } = useTranslation();
  const [over, setOver] = useState<ViewKind | null>(null);
  const bar = useRef<HTMLSpanElement>(null);
  const pct = quotaBytes ? Math.min(100, (usedBytes / quotaBytes) * 100) : 0;
  const level =
    quotaBytes === null ? 'ok' : usedBytes >= quotaBytes ? 'full' : pct >= 90 ? 'warn' : 'ok';
  useLayoutEffect(() => {
    if (bar.current) bar.current.style.width = `${pct}%`;
  }, [pct]);

  const dropFor = (kind: ViewKind) => {
    if (kind !== 'drive' && kind !== 'trash') return {};
    return {
      onDragOver: (e: DragEvent) => {
        if (![...e.dataTransfer.types].includes(NODE_DRAG_TYPE)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setOver(kind);
      },
      onDragLeave: () => setOver(null),
      onDrop: (e: DragEvent) => {
        e.preventDefault();
        setOver(null);
        const raw = e.dataTransfer.getData(NODE_DRAG_TYPE);
        if (!raw) return;
        const ids = (JSON.parse(raw) as unknown[]).filter(
          (x): x is string => typeof x === 'string',
        );
        if (kind === 'drive') onDropToRoot(ids);
        else onDropToTrash(ids);
      },
    };
  };

  return (
    <aside
      className={`fd-sidebar${open ? ' fd-sidebar--open' : ''}`}
      aria-label={t('explorer.sidebar')}
      data-testid="sidebar"
    >
      <button
        type="button"
        className="fd-new"
        aria-haspopup="menu"
        onClick={(e) => onNew(e.currentTarget.getBoundingClientRect())}
        data-testid="new-button"
      >
        <Plus size={24} aria-hidden="true" />
        {t('explorer.new')}
      </button>
      <nav aria-label={t('explorer.views')}>
        <ul className="fd-sidebar__nav">
          {VIEWS.map(({ kind, icon: Icon }) => (
            <li key={kind}>
              <NavLink
                to={VIEW_PATHS[kind]}
                className={`fd-sidebar__link${view === kind ? ' fd-sidebar__link--active' : ''}${over === kind ? ' fd-sidebar__link--drop' : ''}`}
                aria-current={view === kind ? 'page' : undefined}
                onClick={onNavigate}
                data-testid={`nav-${kind}`}
                {...dropFor(kind)}
              >
                <Icon size={20} aria-hidden="true" />
                {t(`explorer.viewNames.${kind}`)}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <div className={`fd-storage fd-storage--${level}`} data-testid="storage-usage">
        <div className="fd-storage__title">
          <Cloud size={20} aria-hidden="true" />
          {t('explorer.storage.title')}
        </div>
        <div
          className={`fd-storage__bar${quotaBytes ? '' : ' fd-storage__bar--unlimited'}`}
          role="meter"
          aria-label={t('explorer.storage.title')}
          aria-valuemin={0}
          aria-valuemax={quotaBytes ?? usedBytes}
          aria-valuenow={usedBytes}
          aria-valuetext={formatBytes(usedBytes, i18n.language)}
        >
          <span ref={bar} className="fd-storage__fill" />
        </div>
        <p className="fd-storage__text">
          {quotaBytes
            ? t('explorer.storage.usedOf', {
                used: formatBytes(usedBytes, i18n.language),
                total: formatBytes(quotaBytes, i18n.language),
              })
            : t('explorer.storage.used', { used: formatBytes(usedBytes, i18n.language) })}
        </p>
        {level !== 'ok' && (
          <div
            className="fd-storage__alert"
            role={level === 'full' ? 'alert' : 'status'}
            data-testid={level === 'full' ? 'quota-full' : 'quota-warn'}
          >
            <AlertTriangle size={18} aria-hidden="true" className="fd-storage__icon" />
            <div>
              <p>{level === 'full' ? t('explorer.storage.full') : t('explorer.storage.almost')}</p>
              <p className="fd-storage__free-hint">
                {t('explorer.storage.freeHint', {
                  trash: formatBytes(freeable?.trash ?? 0, i18n.language),
                  versions: formatBytes(freeable?.oldVersions ?? 0, i18n.language),
                })}
              </p>
              <NavLink to={VIEW_PATHS.trash} onClick={onNavigate} className="fd-storage__link">
                {t('explorer.storage.openTrash')}
              </NavLink>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}
