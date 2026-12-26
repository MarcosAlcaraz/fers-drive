import type { FileVersion } from '@fers-drive/shared';
import { Download, History, Trash2, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { FileIcon } from './icons';
import { estimatePlainSize, formatBytes, formatDateLong, kindOf } from './fileTypes';
import type { DriveStore, FileMeta } from './store';

/**
 * Panel de detalles (derecha): tipo, tamaño, ubicación, propietario, fechas y versiones (descargar,
 * restaurar y eliminar las antiguas, change 07). Todo se descifra en el navegador.
 */
export function DetailsPanel({
  store,
  ids,
  fallbackId,
  label,
  onClose,
  tick,
  meId,
  onDownloadVersion,
  onRestoreVersion,
  onDeleteVersion,
  retention,
}: {
  store: DriveStore;
  ids: readonly string[];
  /** Sin selección: la carpeta actual (o nada en las vistas sin carpeta). */
  fallbackId: string | null;
  label: (id: string) => string;
  onClose: () => void;
  tick: number;
  meId?: string;
  onDownloadVersion?: (nodeId: string, version: FileVersion) => void;
  onRestoreVersion?: (nodeId: string, version: FileVersion) => void;
  onDeleteVersion?: (nodeId: string, version: FileVersion) => void;
  retention?: { count: number; days: number };
}) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const id = ids.length === 1 ? ids[0]! : ids.length === 0 ? fallbackId : null;
  const node = id ? store.nodes.get(id) : undefined;
  // Restaurar cambia la vigente y eliminar cambia `cipherBytes`: ambos recargan la lista.
  const loadKey =
    node && node.type === 'file' ? `${node.id}:${node.currentVersionId}:${node.cipherBytes}` : null;
  const [loaded, setLoaded] = useState<{
    key: string;
    meta?: FileMeta | null;
    versions?: FileVersion[];
  } | null>(null);
  const meta = loaded && loaded.key === loadKey ? (loaded.meta ?? null) : null;
  const versions = loaded && loaded.key === loadKey ? (loaded.versions ?? null) : null;

  useEffect(() => {
    if (!loadKey) return;
    const nodeId = loadKey.split(':')[0]!;
    let cancelled = false;
    const merge = (patch: { meta?: FileMeta | null; versions?: FileVersion[] }) => {
      if (!cancelled)
        setLoaded((prev) => ({ ...(prev?.key === loadKey ? prev : {}), key: loadKey, ...patch }));
    };
    void store.meta(nodeId).then((m) => merge({ meta: m }));
    store.versions(nodeId).then(
      (v) => merge({ versions: v }),
      () => merge({ versions: [] }),
    );
    return () => {
      cancelled = true;
    };
  }, [store, loadKey]);

  const head = (
    <div className="fd-details__head">
      <h2 className="fd-details__title" id="details-title">
        {node ? label(node.id) : t('explorer.details.title')}
      </h2>
      <button
        type="button"
        className="fd-icon-button"
        aria-label={t('explorer.details.close')}
        title={t('explorer.details.close')}
        onClick={onClose}
      >
        <X size={20} aria-hidden="true" />
      </button>
    </div>
  );

  let body;
  if (ids.length > 1) {
    const total = ids.reduce((sum, x) => sum + (store.nodes.get(x)?.cipherBytes ?? 0), 0);
    body = (
      <div className="fd-details__multi">
        <p>{t('explorer.selected', { count: ids.length })}</p>
        <p className="fd-hint">
          {t('explorer.details.storageUsed')}: {formatBytes(total, lang)}
        </p>
      </div>
    );
  } else if (!node) {
    body = <p className="fd-hint">{t('explorer.details.none')}</p>;
  } else {
    void tick;
    const name = label(node.id);
    const kind = kindOf(node.type, store.peekName(node.id) ?? null, meta?.mime);
    const chain = store.ancestry(node.id).chain.slice(1).reverse();
    const location = chain.map((n) => label(n.id)).join(' / ') || '—';
    const rows: [string, string][] = [[t('explorer.details.type'), t(`explorer.kinds.${kind}`)]];
    if (node.type === 'file') {
      rows.push([
        t('explorer.details.size'),
        meta
          ? formatBytes(meta.size, lang)
          : `≈ ${formatBytes(estimatePlainSize(node.cipherBytes), lang)}`,
      ]);
      rows.push([t('explorer.details.storageUsed'), formatBytes(node.cipherBytes, lang)]);
      if (meta?.mime) rows.push([t('explorer.details.mime'), meta.mime]);
    }
    rows.push([t('explorer.details.location'), location]);
    const sender = store.senderOf(node.id);
    if (sender) {
      rows.push([
        t('explorer.details.sender'),
        t('explorer.details.senderValue', { name: sender }),
      ]);
    }
    const role = store.role(node.id);
    rows.push([
      t('explorer.details.owner'),
      role === 'owner' ? t('explorer.me') : (store.ownerOf(node.id)?.username ?? '—'),
    ]);
    rows.push([
      t('share.details.access'),
      role === 'owner'
        ? node.shared
          ? t('share.details.sharedByMe')
          : t('share.details.notShared')
        : t(`share.roles.${role ?? 'reader'}`),
    ]);
    rows.push([t('explorer.details.modified'), formatDateLong(node.updatedAt, lang)]);
    if (meta?.mtime)
      rows.push([
        t('explorer.details.originalDate'),
        formatDateLong(new Date(meta.mtime).toISOString(), lang),
      ]);
    rows.push([t('explorer.details.created'), formatDateLong(node.createdAt, lang)]);
    if (node.trashedAt)
      rows.push([t('explorer.details.trashed'), formatDateLong(node.trashedAt, lang)]);
    rows.push([t('explorer.details.starred'), node.starred ? t('explorer.yes') : t('explorer.no')]);
    body = (
      <>
        <div className="fd-details__preview" aria-hidden="true">
          <FileIcon kind={kind} size={72} />
        </div>
        <p className="fd-visually-hidden">{name}</p>
        <dl className="fd-details__list" data-testid="details-list">
          {rows.map(([k, v]) => (
            <div key={k} className="fd-details__row">
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
        {node.type === 'file' && (
          <section className="fd-details__versions" aria-labelledby="details-versions">
            <h3 id="details-versions">{t('explorer.details.versions')}</h3>
            {versions === null ? (
              <p className="fd-hint">{t('app.loading')}</p>
            ) : (
              <ul className="fd-versions" data-testid="versions-list">
                {versions.map((v, i) => (
                  <li key={v.id} className="fd-versions__item" data-testid="version-item">
                    <div className="fd-versions__info">
                      <span className="fd-versions__date">
                        {formatDateLong(v.createdAt, lang)}
                        {v.current && (
                          <span className="fd-badge">{t('explorer.details.current')}</span>
                        )}
                      </span>
                      <span className="fd-hint">
                        {t('explorer.versions.number', { n: versions.length - i })} ·{' '}
                        {formatBytes(v.cipherSize, lang)} ·{' '}
                        {v.createdBy && v.createdBy === meId
                          ? t('explorer.me')
                          : t('explorer.versions.otherUser')}
                      </span>
                    </div>
                    <span className="fd-versions__actions">
                      {onDownloadVersion && (
                        <button
                          type="button"
                          className="fd-icon-button"
                          aria-label={t('explorer.versions.download')}
                          title={t('explorer.versions.download')}
                          onClick={() => onDownloadVersion(node.id, v)}
                          data-testid="version-download"
                        >
                          <Download size={18} aria-hidden="true" />
                        </button>
                      )}
                      {!v.current &&
                        onRestoreVersion &&
                        !node.trashedAt &&
                        store.canWrite(node.id) && (
                          <button
                            type="button"
                            className="fd-icon-button"
                            aria-label={t('explorer.versions.restore')}
                            title={t('explorer.versions.restore')}
                            onClick={() => onRestoreVersion(node.id, v)}
                            data-testid="version-restore"
                          >
                            <History size={18} aria-hidden="true" />
                          </button>
                        )}
                      {!v.current && onDeleteVersion && role === 'owner' && (
                        <button
                          type="button"
                          className="fd-icon-button"
                          aria-label={t('explorer.versions.delete')}
                          title={t('explorer.versions.delete')}
                          onClick={() => onDeleteVersion(node.id, v)}
                          data-testid="version-delete"
                        >
                          <Trash2 size={18} aria-hidden="true" />
                        </button>
                      )}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            {retention && <p className="fd-hint">{t('explorer.versions.retention', retention)}</p>}
          </section>
        )}
        <p className="fd-hint fd-details__e2e">{t('explorer.details.e2e')}</p>
      </>
    );
  }

  return (
    <aside className="fd-details" aria-labelledby="details-title" data-testid="details-panel">
      {head}
      <div className="fd-details__body">{body}</div>
    </aside>
  );
}
