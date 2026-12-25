/**
 * Página pública de un enlace (`/s/:id#secreto`, change 11): sin sesión. El secreto se lee del
 * fragmento (que el navegador nunca envía) y todo se descifra aquí. Carpeta: lista navegable,
 * descarga individual, zip y vista previa (imágenes y texto, como en el explorador).
 */
import type { PublicLinkInfo } from '@fers-drive/shared';
import { Download, Eye, File, Folder, Lock } from 'lucide-react';
import { type FormEvent, useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useParams } from 'react-router';
import { ApiError } from '../api';
import { Spinner, useErrorMessage } from '../components/Form';
import { Preview } from '../drive/Preview';
import { formatBytes } from '../drive/fileTypes';
import { LinkStore } from '../public/link-store';
import { Thumb } from '../previews/Thumb';
import { ThumbnailService } from '../previews/thumbs';
import { kindOf } from '../drive/fileTypes';
import { downloadFile, downloadZip } from '../transfer/download';

type Phase =
  | { kind: 'loading' }
  | { kind: 'password'; info: PublicLinkInfo; wrong: boolean }
  | { kind: 'open' }
  | { kind: 'error'; message: string };

function linkErrorKey(e: unknown): string | null {
  if (e instanceof ApiError) {
    if (e.code === 'link_expired') return 'publicLink.expired';
    if (e.code === 'link_exhausted') return 'publicLink.exhausted';
    if (e.code === 'not_found') return 'publicLink.notFound';
  }
  return null;
}

export function PublicLinkPage() {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const { id = '' } = useParams();
  const fragment = useMemo(() => window.location.hash.slice(1), []);
  const store = useMemo(() => new LinkStore(id, fragment), [id, fragment]);
  // Miniaturas cifradas del enlace (change 13): se descifran con la CVK; el visitante no genera.
  const thumbs = useMemo(
    () =>
      new ThumbnailService(store, {
        versionOf: (nodeId) => store.nodes.get(nodeId)?.current?.id ?? null,
      }),
    [store],
  );
  useEffect(() => () => thumbs.dispose(), [thumbs]);
  const badUrl = !/^[A-Za-z0-9_-]{43}$/.test(fragment);
  const [phase, setPhase] = useState<Phase>(() =>
    badUrl ? { kind: 'error', message: t('publicLink.badUrl') } : { kind: 'loading' },
  );
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [folder, setFolder] = useState<string>('');
  const [, setTick] = useState(0);
  const [preview, setPreview] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const fail = useCallback(
    (e: unknown) => {
      const key = linkErrorKey(e);
      setPhase({ kind: 'error', message: key ? t(key) : errorMessage(e) });
    },
    [t, errorMessage],
  );

  const openWith = useCallback(
    async (info: PublicLinkInfo, pw?: string) => {
      await store.open(info, pw);
      setFolder(store.rootId);
      setPhase({ kind: 'open' });
      // Nombres en segundo plano (la lista se repinta al llegar).
      void Promise.all([...store.nodes.keys()].map((n) => store.name(n))).then(() =>
        setTick((x) => x + 1),
      );
    },
    [store],
  );

  useEffect(() => {
    if (badUrl) return;
    void LinkStore.info(id)
      .then((info) => {
        if (info.password) setPhase({ kind: 'password', info, wrong: false });
        else return openWith(info);
      })
      .catch(fail);
    // Una vez por enlace (fail/openWith cambian en cada render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, badUrl]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (phase.kind !== 'password' || busy) return;
    setBusy(true);
    void openWith(phase.info, password)
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.code === 'invalid_credentials') {
          setPhase({ ...phase, wrong: true });
        } else if (err instanceof ApiError && err.code === 'rate_limited') {
          setPhase({ ...phase, wrong: false });
          setError(errorMessage(err));
        } else fail(err);
      })
      .finally(() => setBusy(false));
  };

  const run = (fn: () => Promise<unknown>) => {
    setError(null);
    void store
      .fresh()
      .then(fn)
      .catch((e: unknown) => {
        const key = linkErrorKey(e);
        setError(key ? t(key) : errorMessage(e));
      });
  };

  if (phase.kind === 'loading') return <Spinner label={t('publicLink.opening')} />;
  if (phase.kind === 'error') {
    return (
      <section className="fd-card fd-public" data-testid="public-link-error">
        <h1>{t('publicLink.unavailable')}</h1>
        <p className="fd-alert" role="alert">
          {phase.message}
        </p>
      </section>
    );
  }
  if (phase.kind === 'password') {
    return (
      <section className="fd-card fd-auth fd-public">
        <h1>
          <Lock size={20} aria-hidden="true" /> {t('publicLink.passwordTitle')}
        </h1>
        <form onSubmit={submit} className="fd-form">
          <label className="fd-field">
            <span>{t('publicLink.password')}</span>
            <input
              type="password"
              className="fd-input"
              autoComplete="off"
              autoFocus
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              data-testid="public-link-password"
            />
          </label>
          {phase.wrong && (
            <p className="fd-alert" role="alert" data-testid="public-link-wrong">
              {t('publicLink.wrongPassword')}
            </p>
          )}
          {error && (
            <p className="fd-alert" role="alert">
              {error}
            </p>
          )}
          {busy && <Spinner label={t('publicLink.checking')} />}
          <div className="fd-actions">
            <button type="submit" className="fd-button" disabled={busy || !password}>
              {t('publicLink.unlock')}
            </button>
          </div>
        </form>
      </section>
    );
  }

  const isFile = store.rootType === 'file';
  const rootName = store.peekName(store.rootId) ?? '…';
  const items = isFile ? [] : store.children(folder);
  const files = items.filter((n) => n.type === 'file').map((n) => n.id);
  const chain: string[] = [];
  for (let cur: string | null = folder; cur; cur = store.nodes.get(cur)?.parentId ?? null) {
    chain.unshift(cur);
    if (cur === store.rootId) break;
  }
  const size = (n: { cipherBytes: number }) => formatBytes(n.cipherBytes, i18n.language);

  return (
    <section className="fd-card fd-public" data-testid="public-link">
      <h1 className="fd-public__title" data-testid="public-link-title">
        {isFile ? <File size={20} aria-hidden="true" /> : <Folder size={20} aria-hidden="true" />}
        {rootName}
      </h1>
      <p className="fd-hint">{t('publicLink.e2e')}</p>
      {isFile && (
        <div className="fd-public__hero" data-testid="public-hero">
          <Thumb
            thumbs={thumbs}
            id={store.rootId}
            kind={kindOf('file', store.peekName(store.rootId) ?? null)}
            size={96}
            className="fd-thumb-hero"
          />
        </div>
      )}
      {isFile ? (
        <div className="fd-actions">
          <button
            type="button"
            className="fd-button fd-button--tonal"
            onClick={() => setPreview(store.rootId)}
          >
            <Eye size={18} aria-hidden="true" /> {t('publicLink.preview')}
          </button>
          <button
            type="button"
            className="fd-button"
            onClick={() => run(() => downloadFile(store, store.rootId))}
            data-testid="public-download"
          >
            <Download size={18} aria-hidden="true" /> {t('publicLink.download')}
          </button>
        </div>
      ) : (
        <>
          <nav className="fd-public__crumbs" aria-label={t('publicLink.path')}>
            {chain.map((c, i) => (
              <span key={c}>
                {i > 0 && ' / '}
                <button type="button" className="fd-link-button" onClick={() => setFolder(c)}>
                  {store.peekName(c) ?? '…'}
                </button>
              </span>
            ))}
          </nav>
          <div className="fd-actions fd-public__bar">
            <button
              type="button"
              className="fd-button"
              disabled={items.length === 0}
              onClick={() =>
                run(() =>
                  downloadZip(
                    store,
                    items.map((n) => n.id),
                    `${(store.peekName(folder) ?? 'archivos').replace(/[/\\]/g, '_')}.zip`,
                  ),
                )
              }
              data-testid="public-download-zip"
            >
              <Download size={18} aria-hidden="true" /> {t('publicLink.downloadAll')}
            </button>
          </div>
          {items.length === 0 ? (
            <p className="fd-hint">{t('publicLink.empty')}</p>
          ) : (
            <ul className="fd-public__list" data-testid="public-list">
              {items.map((n) => {
                const name = store.peekName(n.id);
                return (
                  <li key={n.id} className="fd-public__item" data-testid="public-item">
                    {n.type === 'folder' ? (
                      <button
                        type="button"
                        className="fd-link-button fd-public__name"
                        onClick={() => setFolder(n.id)}
                      >
                        <Folder size={18} aria-hidden="true" /> {name ?? '…'}
                      </button>
                    ) : (
                      <span className="fd-public__name">
                        <span className="fd-public__thumb">
                          <Thumb
                            thumbs={thumbs}
                            id={n.id}
                            kind={kindOf('file', name ?? null)}
                            size={20}
                          />
                        </span>{' '}
                        {name ?? '…'}
                      </span>
                    )}
                    {n.type === 'file' && <span className="fd-hint">{size(n)}</span>}
                    {n.type === 'file' && (
                      <span className="fd-share__controls">
                        <button
                          type="button"
                          className="fd-icon-button"
                          aria-label={t('publicLink.previewOf', { name })}
                          title={t('publicLink.preview')}
                          onClick={() => setPreview(n.id)}
                        >
                          <Eye size={18} aria-hidden="true" />
                        </button>
                        <button
                          type="button"
                          className="fd-icon-button"
                          aria-label={t('publicLink.downloadOf', { name })}
                          title={t('publicLink.download')}
                          onClick={() => run(() => downloadFile(store, n.id))}
                          data-testid="public-item-download"
                        >
                          <Download size={18} aria-hidden="true" />
                        </button>
                      </span>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </>
      )}
      {error && (
        <p className="fd-alert" role="alert" data-testid="public-link-download-error">
          {error}
        </p>
      )}
      {preview && (
        <Preview
          store={store}
          thumbs={thumbs}
          id={preview}
          siblings={isFile ? [store.rootId] : files}
          onNavigate={setPreview}
          onClose={() => setPreview(null)}
          onDownload={(nid) => run(() => downloadFile(store, nid))}
        />
      )}
    </section>
  );
}
