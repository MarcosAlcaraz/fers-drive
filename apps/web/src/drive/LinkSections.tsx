/**
 * Secciones «Enlace» y «Solicitar archivos» del diálogo «Compartir» (change 11).
 *
 * Enlace público de solo lectura: el secreto viaja en el fragmento `#` de la URL (nunca llega al
 * servidor); opcionalmente con contraseña, caducidad y tope de descargas. Revocarlo rota el
 * subárbol. Solicitud de archivos (solo carpetas): quien tenga la URL sube archivos cifrados para
 * el dueño, sin cuenta, dentro de los límites que se fijen aquí.
 */
import type { OwnerFileRequest, OwnerLink } from '@fers-drive/shared';
import { Copy, Inbox, Link2, Lock, Trash2, XCircle } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useErrorMessage } from '../components/Form';
import { formatBytes } from './fileTypes';
import type { DriveStore, DroppedGrant, UnreadableItem } from './store';

const DAY = 86400_000;

async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

function UrlBox({ url, testId }: { url: string; testId: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="fd-share__url">
      <input
        className="fd-input"
        readOnly
        value={url}
        aria-label={t('links.url')}
        data-testid={testId}
        onFocus={(e) => e.currentTarget.select()}
      />
      <button
        type="button"
        className="fd-button fd-button--tonal"
        onClick={() => void copyText(url).then(setCopied)}
      >
        <Copy size={16} aria-hidden="true" />
        {copied ? t('links.copied') : t('links.copy')}
      </button>
    </div>
  );
}

export function LinkSection({
  store,
  nodeId,
  onDone,
  onDropped,
  onRotationBlocked,
}: {
  store: DriveStore;
  nodeId: string;
  onDone: (message: string) => void;
  onDropped: (dropped: DroppedGrant[]) => void;
  onRotationBlocked: (items: UnreadableItem[]) => void;
}) {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [links, setLinks] = useState<OwnerLink[] | null>(null);
  const [urls, setUrls] = useState<Record<string, string>>({});
  const [password, setPassword] = useState('');
  const [days, setDays] = useState('0');
  const [maxDownloads, setMaxDownloads] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const reload = useCallback(async () => setLinks(await store.links(nodeId)), [store, nodeId]);
  useEffect(() => {
    void Promise.resolve()
      .then(reload)
      .catch((e: unknown) => setError(errorMessage(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const act = async (key: string, fn: () => Promise<void>) => {
    setBusy(key);
    setError(null);
    try {
      await fn();
    } catch (e) {
      const err = e as { code?: string; unreadable?: UnreadableItem[] };
      if (err.code === 'rotation_blocked' && err.unreadable) {
        onRotationBlocked(err.unreadable);
      } else setError(errorMessage(e));
    } finally {
      await reload().catch(() => undefined);
      setBusy(null);
    }
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    if (busy) return;
    void act('create', async () => {
      const n = Number(days);
      const max = maxDownloads.trim() ? Number(maxDownloads) : null;
      if (max !== null && (!Number.isInteger(max) || max < 1)) {
        throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' });
      }
      const { link, url } = await store.createLink(nodeId, {
        password: password || null,
        expiresAt: n > 0 ? new Date(Date.now() + n * DAY).toISOString() : null,
        maxDownloads: max,
      });
      setUrls((u) => ({ ...u, [link.id]: url }));
      setPassword('');
      onDone(t('links.toast.created'));
    });
  };

  const show = (link: OwnerLink) =>
    void act(`show:${link.id}`, async () => {
      const url = await store.linkUrl(link);
      setUrls((u) => ({ ...u, [link.id]: url }));
    });

  const revoke = (link: OwnerLink) =>
    void act(`revoke:${link.id}`, async () => {
      const r = await store.revokeLink(link);
      onDropped(r.dropped);
      onDone(t('links.toast.revoked'));
    });

  const date = (iso: string) => new Date(iso).toLocaleDateString(i18n.language);

  return (
    <section className="fd-share__section" data-testid="link-section">
      <h3 className="fd-share__heading">
        <Link2 size={18} aria-hidden="true" /> {t('links.title')}
      </h3>
      <p className="fd-hint">{t('links.hint')}</p>
      {links?.map((link) => {
        const ended = linkEnded(link);
        return (
          <div key={link.id} className="fd-share__link" data-testid="link-item">
            <div className="fd-share__row">
              <span className="fd-share__meta">
                {ended && (
                  <span className="fd-badge" data-testid="link-ended">
                    {t(`links.ended.${ended}`)}
                  </span>
                )}
                {link.hasPassword && (
                  <span className="fd-badge">
                    <Lock size={12} aria-hidden="true" /> {t('links.withPassword')}
                  </span>
                )}
                <span className="fd-hint">
                  {link.expiresAt
                    ? t('links.expires', { date: date(link.expiresAt) })
                    : t('links.noExpiry')}
                </span>
                <span className="fd-hint" data-testid="link-downloads">
                  {link.maxDownloads !== null
                    ? t('links.downloadsOf', { count: link.downloadCount, max: link.maxDownloads })
                    : t('links.downloads', { count: link.downloadCount })}
                </span>
              </span>
              <span className="fd-share__controls">
                {!urls[link.id] && (
                  <button
                    type="button"
                    className="fd-button fd-button--text"
                    disabled={busy !== null}
                    onClick={() => show(link)}
                  >
                    {t('links.show')}
                  </button>
                )}
                <button
                  type="button"
                  className="fd-icon-button"
                  aria-label={t('links.revoke')}
                  title={t('links.revoke')}
                  disabled={busy !== null}
                  onClick={() => revoke(link)}
                  data-testid="link-revoke"
                >
                  <Trash2 size={18} aria-hidden="true" />
                </button>
              </span>
            </div>
            {ended && (
              // Caducar o agotarse no rota (§2.8): quien tuvo la URL sigue conociendo la NK.
              <p className="fd-hint" data-testid="link-ended-hint">
                {t('links.endedHint')}{' '}
                <button
                  type="button"
                  className="fd-button fd-button--text"
                  disabled={busy !== null}
                  onClick={() => revoke(link)}
                  data-testid="link-revoke-rotate"
                >
                  {t('links.revokeRotate')}
                </button>
              </p>
            )}
            {urls[link.id] && <UrlBox url={urls[link.id]!} testId="link-url" />}
          </div>
        );
      })}
      <form className="fd-share__form" onSubmit={create}>
        <label className="fd-field">
          <span>{t('links.expiry')}</span>
          <select
            className="fd-select"
            value={days}
            onChange={(e) => setDays(e.target.value)}
            data-testid="link-expiry"
          >
            <option value="0">{t('links.never')}</option>
            <option value="1">{t('links.days', { count: 1 })}</option>
            <option value="7">{t('links.days', { count: 7 })}</option>
            <option value="30">{t('links.days', { count: 30 })}</option>
          </select>
        </label>
        <label className="fd-field">
          <span>{t('links.password')}</span>
          <input
            type="password"
            className="fd-input"
            autoComplete="new-password"
            value={password}
            maxLength={256}
            onChange={(e) => setPassword(e.target.value)}
            data-testid="link-password"
          />
        </label>
        <label className="fd-field">
          <span>{t('links.maxDownloads')}</span>
          <input
            type="number"
            min={1}
            className="fd-input"
            value={maxDownloads}
            onChange={(e) => setMaxDownloads(e.target.value)}
            data-testid="link-max"
          />
        </label>
        <button
          type="submit"
          className="fd-button"
          disabled={busy !== null}
          data-testid="link-create"
        >
          {t('links.create')}
        </button>
      </form>
      {busy?.startsWith('revoke:') && (
        <p className="fd-hint" role="status">
          {t('share.rotating')}
        </p>
      )}
      {error && (
        <p className="fd-alert" role="alert" data-testid="link-error">
          {error}
        </p>
      )}
    </section>
  );
}

/** Enlace que ya no da acceso (caducado o agotado) pero cuyo secreto sigue abriendo la NK. */
function linkEnded(link: OwnerLink): 'expired' | 'exhausted' | null {
  if (link.expiresAt && new Date(link.expiresAt).getTime() <= Date.now()) return 'expired';
  if (link.maxDownloads !== null && link.downloadCount >= link.maxDownloads) return 'exhausted';
  return null;
}

function requestState(r: OwnerFileRequest): 'open' | 'closed' | 'expired' {
  if (r.closedAt) return 'closed';
  if (new Date(r.expiresAt).getTime() <= Date.now()) return 'expired';
  return 'open';
}

function RequestItem({
  store,
  request,
  busy,
  act,
}: {
  store: DriveStore;
  request: OwnerFileRequest;
  busy: string | null;
  act: (key: string, fn: () => Promise<void>) => void;
}) {
  const { t, i18n } = useTranslation();
  const [title, setTitle] = useState<string | null | undefined>(undefined);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    store.requestKey(request).then(
      (r) => !cancelled && setTitle(r.title),
      () => !cancelled && setTitle(null),
    );
    return () => {
      cancelled = true;
    };
  }, [store, request]);
  const state = requestState(request);
  return (
    <div className="fd-share__link" data-testid="request-item" data-state={state}>
      <div className="fd-share__row">
        <span className="fd-share__meta">
          <strong>{title === undefined ? '…' : (title ?? t('drive.unreadable'))}</strong>
          <span className="fd-badge">{t(`requests.state.${state}`)}</span>
          <span className="fd-hint" data-testid="request-received">
            {t('requests.received', { count: request.usedFiles, max: request.maxFiles })}
          </span>
          <span className="fd-hint">
            {t('requests.until', {
              date: new Date(request.expiresAt).toLocaleDateString(i18n.language),
            })}
          </span>
        </span>
        <span className="fd-share__controls">
          {state === 'open' && !url && (
            <button
              type="button"
              className="fd-button fd-button--text"
              disabled={busy !== null}
              onClick={() =>
                act(`show:${request.id}`, async () => setUrl(await store.requestUrl(request)))
              }
            >
              {t('links.show')}
            </button>
          )}
          {state === 'open' && (
            <button
              type="button"
              className="fd-icon-button"
              aria-label={t('requests.close')}
              title={t('requests.close')}
              disabled={busy !== null}
              onClick={() => act(`close:${request.id}`, () => store.closeRequest(request.id))}
              data-testid="request-close"
            >
              <XCircle size={18} aria-hidden="true" />
            </button>
          )}
          <button
            type="button"
            className="fd-icon-button"
            aria-label={t('requests.delete')}
            title={t('requests.delete')}
            disabled={busy !== null}
            onClick={() => act(`delete:${request.id}`, () => store.deleteRequest(request.id))}
            data-testid="request-delete"
          >
            <Trash2 size={18} aria-hidden="true" />
          </button>
        </span>
      </div>
      {url && state === 'open' && <UrlBox url={url} testId="request-url" />}
    </div>
  );
}

export function RequestSection({
  store,
  folderId,
  onDone,
}: {
  store: DriveStore;
  folderId: string;
  onDone: (message: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [, setTick] = useState(0);
  const [title, setTitle] = useState('');
  const [days, setDays] = useState('7');
  const [maxFiles, setMaxFiles] = useState('20');
  const [maxMb, setMaxMb] = useState('1000');
  const [askName, setAskName] = useState(true);
  const [created, setCreated] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => store.subscribe(() => setTick((n) => n + 1)), [store]);

  const act = (key: string, fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(key);
    setError(null);
    void fn()
      .catch((e: unknown) => setError(errorMessage(e)))
      .finally(() => setBusy(null));
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    act('create', async () => {
      const files = Number(maxFiles);
      const bytes = Math.round(Number(maxMb) * 1e6);
      if (!title.trim() || !Number.isInteger(files) || files < 1 || !(bytes >= 1e6)) {
        throw Object.assign(new Error('invalid_request'), { code: 'invalid_request' });
      }
      const { url } = await store.createRequest(folderId, {
        title: title.trim(),
        askName,
        expiresAt: new Date(Date.now() + Number(days) * DAY).toISOString(),
        maxFiles: files,
        maxBytes: bytes,
      });
      setCreated(url);
      setTitle('');
      onDone(t('requests.toast.created'));
    });
  };

  const list = store.requestsFor(folderId);
  const pending = store.pendingReceived().filter((n) => n.parentId === folderId).length;

  return (
    <section className="fd-share__section" data-testid="request-section">
      <h3 className="fd-share__heading">
        <Inbox size={18} aria-hidden="true" /> {t('requests.title')}
      </h3>
      <p className="fd-hint">{t('requests.hint')}</p>
      {pending > 0 && <p className="fd-hint">{t('requests.pending', { count: pending })}</p>}
      {list.map((r) => (
        <RequestItem key={r.id} store={store} request={r} busy={busy} act={act} />
      ))}
      {created && <UrlBox url={created} testId="request-url" />}
      <form className="fd-share__form" onSubmit={create}>
        <label className="fd-field">
          <span>{t('requests.titleLabel')}</span>
          <input
            className="fd-input"
            value={title}
            maxLength={200}
            onChange={(e) => setTitle(e.target.value)}
            data-testid="request-title"
          />
        </label>
        <label className="fd-field">
          <span>{t('links.expiry')}</span>
          <select className="fd-select" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="1">{t('links.days', { count: 1 })}</option>
            <option value="7">{t('links.days', { count: 7 })}</option>
            <option value="30">{t('links.days', { count: 30 })}</option>
            <option value="90">{t('links.days', { count: 90 })}</option>
          </select>
        </label>
        <label className="fd-field">
          <span>{t('requests.maxFiles')}</span>
          <input
            type="number"
            min={1}
            max={1000}
            className="fd-input"
            value={maxFiles}
            onChange={(e) => setMaxFiles(e.target.value)}
            data-testid="request-max-files"
          />
        </label>
        <label className="fd-field">
          <span>
            {t('requests.maxSize', { size: formatBytes(Number(maxMb) * 1e6 || 0, i18n.language) })}
          </span>
          <input
            type="number"
            min={1}
            className="fd-input"
            value={maxMb}
            onChange={(e) => setMaxMb(e.target.value)}
            data-testid="request-max-mb"
          />
        </label>
        <label className="fd-checkbox">
          <input type="checkbox" checked={askName} onChange={(e) => setAskName(e.target.checked)} />
          {t('requests.askName')}
        </label>
        <button
          type="submit"
          className="fd-button"
          disabled={busy !== null}
          data-testid="request-create"
        >
          {t('requests.create')}
        </button>
      </form>
      {error && (
        <p className="fd-alert" role="alert" data-testid="request-error">
          {error}
        </p>
      )}
    </section>
  );
}
