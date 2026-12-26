import type {
  ImportBrowseResponse,
  ImportJob,
  ImportScanResponse,
  ImportSourceInfo,
} from '@fers-drive/shared';
import { fromBase64Url } from '@fers-drive/shared';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ApiError, get, post } from '../api';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Field, Spinner, useErrorMessage } from '../components/Form';
import { getCrypto } from '../crypto/instance';
import { driveSession } from '../drive/session';

const GB = 1_000_000_000;
const MB = 1_000_000;

function formatSize(bytes: number, lng: string): string {
  if (bytes >= GB) return `${(bytes / GB).toLocaleString(lng, { maximumFractionDigits: 2 })} GB`;
  if (bytes >= MB) return `${(bytes / MB).toLocaleString(lng, { maximumFractionDigits: 1 })} MB`;
  return `${bytes.toLocaleString(lng)} B`;
}

const joinPath = (base: string, name: string) => (base ? `${base}/${name}` : name);

/** Reautenticación (contraseña + TOTP) que desbloquea la importación 15 minutos. */
function UnlockForm({ onUnlocked }: { onUnlocked: () => void }) {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="fd-form"
      data-testid="import-unlock"
      onSubmit={(e) => {
        e.preventDefault();
        setBusy(true);
        setError(null);
        void (async () => {
          try {
            const authKey = await flows.reauthKey(password);
            await post('/api/admin/import/unlock', { authKey, totpCode: code });
            setPassword('');
            setCode('');
            onUnlocked();
          } catch (err) {
            setError(errorMessage(err));
          } finally {
            setBusy(false);
          }
        })();
      }}
    >
      <p className="fd-hint">{t('admin.import.unlockHint')}</p>
      <Field
        label={t('admin.reset.password')}
        type="password"
        autoComplete="current-password"
        value={password}
        onChange={(e) => setPassword(e.target.value)}
        required
      />
      <Field
        label={t('totp.code')}
        inputMode="numeric"
        autoComplete="one-time-code"
        maxLength={6}
        value={code}
        onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
        required
      />
      <ErrorAlert message={error} />
      {busy && <Spinner label={t('settings.working')} />}
      <div className="fd-actions">
        <button
          type="submit"
          className="fd-button"
          disabled={busy || !password || code.length !== 6}
        >
          {t('admin.import.unlock')}
        </button>
      </div>
    </form>
  );
}

/** Explorador de una fuente: carpetas y archivos con tamaños; casillas para elegir. */
function SourceBrowser({
  source,
  selected,
  onToggle,
  onLocked,
}: {
  source: string;
  selected: Set<string>;
  onToggle: (path: string) => void;
  onLocked: () => void;
}) {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [path, setPath] = useState('');
  const [data, setData] = useState<ImportBrowseResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let cancelled = false;
    post<ImportBrowseResponse>('/api/admin/import/browse', { source, path }).then(
      (d) => {
        if (cancelled) return;
        setError(null);
        setData(d);
      },
      (e: unknown) => {
        if (cancelled) return;
        if (e instanceof ApiError && e.code === 'import_locked') onLocked();
        setError(errorMessage(e));
      },
    );
    return () => {
      cancelled = true;
    };
  }, [source, path, errorMessage, onLocked]);
  const crumbs = path ? path.split('/') : [];
  return (
    <div data-testid="import-browser">
      <nav className="fd-breadcrumbs" aria-label={t('admin.import.location')}>
        <button type="button" className="fd-button fd-button--text" onClick={() => setPath('')}>
          {source}
        </button>
        {crumbs.map((c, i) => (
          <span key={`${i}:${c}`}>
            {' / '}
            <button
              type="button"
              className="fd-button fd-button--text"
              onClick={() => setPath(crumbs.slice(0, i + 1).join('/'))}
            >
              {c}
            </button>
          </span>
        ))}
      </nav>
      <ErrorAlert message={error} />
      {data && (
        <>
          <p className="fd-hint" data-testid="import-totals">
            {t('admin.import.totals', {
              folders: data.totals.folders,
              files: data.totals.files,
              size: formatSize(data.totals.bytes, i18n.language),
              skipped: data.totals.skipped,
            })}
          </p>
          <table className="fd-table">
            <thead>
              <tr>
                <th scope="col">
                  <span className="fd-visually-hidden">{t('admin.import.select')}</span>
                </th>
                <th scope="col">{t('admin.import.name')}</th>
                <th scope="col">{t('admin.import.size')}</th>
              </tr>
            </thead>
            <tbody>
              {data.entries.map((e) => {
                const full = joinPath(path, e.name);
                return (
                  <tr key={e.name} data-testid="import-entry" data-name={e.name}>
                    <td>
                      {e.type !== 'other' && (
                        <input
                          type="checkbox"
                          aria-label={t('admin.import.selectItem', { name: e.name })}
                          checked={selected.has(full)}
                          onChange={() => onToggle(full)}
                        />
                      )}
                    </td>
                    <td>
                      {e.type === 'folder' ? (
                        <button
                          type="button"
                          className="fd-button fd-button--text"
                          onClick={() => setPath(full)}
                        >
                          {e.name}/
                        </button>
                      ) : (
                        <span>{e.name}</span>
                      )}
                      {e.skip && (
                        <span className="fd-badge" data-status="skipped">
                          {t(`admin.import.skip.${e.skip}`, { defaultValue: e.skip })}
                        </span>
                      )}
                    </td>
                    <td>{e.size !== null ? formatSize(e.size, i18n.language) : '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {data.truncated > 0 && (
            <p className="fd-hint">{t('admin.import.truncated', { count: data.truncated })}</p>
          )}
        </>
      )}
    </div>
  );
}

function JobRow({
  job,
  onChange,
  locked,
  open,
}: {
  job: ImportJob;
  onChange: () => void;
  locked: boolean;
  /** Importación propia aún abierta en el llavero (se puede aceptar o cerrar). */
  open: boolean;
}) {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const errorMessage = useErrorMessage();
  const [error, setError] = useState<string | null>(null);
  const [accepting, setAccepting] = useState<{ done: number; total: number } | null>(null);
  const [report, setReport] = useState<{ path: string; code: string }[] | null>(null);
  const [truncated, setTruncated] = useState(0);
  const percent =
    job.totalBytes > 0 ? Math.min(100, Math.round((job.doneBytes / job.totalBytes) * 100)) : 0;
  const act = (fn: () => Promise<unknown>) =>
    void fn().then(onChange, (e: unknown) => setError(errorMessage(e)));
  return (
    <tr data-testid="import-job" data-status={job.status} data-id={job.id}>
      <td>
        <span className="fd-badge" data-status={job.status}>
          {t(`admin.import.status.${job.status}`)}
        </span>
        {job.errorCode && (
          <span className="fd-hint">
            {' '}
            {t(`admin.import.failure.${job.errorCode}`, { defaultValue: job.errorCode })}
          </span>
        )}
      </td>
      <td>
        <progress max={100} value={percent} aria-label={t('admin.import.progress')} />{' '}
        <span data-testid="import-progress">
          {t('admin.import.counts', {
            done: job.doneFiles,
            total: job.totalFiles,
            size: formatSize(job.doneBytes, i18n.language),
            totalSize: formatSize(job.totalBytes, i18n.language),
            skipped: job.skipped,
            failed: job.failed,
          })}
        </span>
        {job.status === 'failed' && (
          <p className="fd-hint" data-testid="import-expiry">
            {t('admin.import.failedExpiry')}
          </p>
        )}
        {job.pendingNodes > 0 && (
          <p className="fd-hint" data-testid="import-pending">
            {t('admin.import.pending', { count: job.pendingNodes })}
          </p>
        )}
        {/* L4: cerrada (o caducada) con nodos sellados aún en el árbol: ya no se aceptan y
            bloquean rotar sus carpetas aunque estén en la papelera; se borran para siempre. */}
        {!open &&
          me &&
          job.pendingNodes > 0 &&
          job.status !== 'running' &&
          job.status !== 'cancelling' && (
            <div className="fd-alert" role="alert" data-testid="import-leftover">
              <p>{t('admin.import.leftover', { count: job.pendingNodes })}</p>
              <button
                type="button"
                className="fd-button fd-button--danger"
                data-testid="import-purge-leftover"
                onClick={() => {
                  if (
                    !window.confirm(t('admin.import.leftoverConfirm', { count: job.pendingNodes }))
                  )
                    return;
                  act(async () => {
                    const r = await driveSession(me.id).store.purgeLeftoverImports({
                      importId: job.id,
                    });
                    if (r.failed > 0)
                      throw Object.assign(new Error('purge'), { code: 'purge_partial' });
                  });
                }}
              >
                {t('admin.import.leftoverPurge')}
              </button>
            </div>
          )}
        {accepting && (
          <p className="fd-hint" role="status" data-testid="import-accepting">
            {t('admin.import.accepting', accepting)}
          </p>
        )}
        {report && (
          <div data-testid="import-report">
            {report.length === 0 ? (
              <p className="fd-hint">{t('admin.import.reportEmpty')}</p>
            ) : (
              <ul>
                {report.map((r) => (
                  <li key={`${r.path}:${r.code}`}>
                    <code>{r.path}</code> —{' '}
                    {t(`admin.import.skip.${r.code}`, { defaultValue: r.code })}
                  </li>
                ))}
              </ul>
            )}
            {truncated > 0 && (
              <p className="fd-hint">{t('admin.import.reportTruncated', { count: truncated })}</p>
            )}
          </div>
        )}
        <ErrorAlert message={error} />
      </td>
      <td className="fd-table__actions">
        {(job.status === 'running' || job.status === 'cancelling') && (
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() => act(() => post(`/api/admin/imports/${job.id}/cancel`))}
          >
            {t('admin.import.cancel')}
          </button>
        )}
        {job.status === 'failed' && (
          <button
            type="button"
            className="fd-button fd-button--text"
            disabled={locked}
            onClick={() => act(() => post(`/api/admin/imports/${job.id}/resume`))}
          >
            {t('admin.import.resume')}
          </button>
        )}
        {open && me && job.status !== 'running' && job.status !== 'cancelling' && (
          <button
            type="button"
            className="fd-button fd-button--text"
            data-testid="import-close"
            onClick={() => {
              if (!window.confirm(t('admin.import.closeConfirm'))) return;
              act(() => driveSession(me.id).store.closeImport(job.id));
            }}
          >
            {t('admin.import.close')}
          </button>
        )}
        {job.pendingNodes > 0 && open && me && (
          <button
            type="button"
            className="fd-button fd-button--tonal"
            disabled={accepting !== null}
            onClick={() =>
              act(async () => {
                const { store } = driveSession(me.id);
                setAccepting({ done: 0, total: job.pendingNodes });
                try {
                  await store.acceptImport(job.id, (done, total) => setAccepting({ done, total }));
                } finally {
                  setAccepting(null);
                }
              })
            }
          >
            {t('admin.import.accept')}
          </button>
        )}
        {job.encReport && (
          <button
            type="button"
            className="fd-button fd-button--text"
            onClick={() =>
              act(async () => {
                const out = await getCrypto().call('openImportReport', {
                  importId: job.id,
                  sealed: fromBase64Url(job.encReport!),
                });
                setReport(out.errors);
                setTruncated(out.truncated);
              })
            }
          >
            {t('admin.import.report')}
          </button>
        )}
      </td>
    </tr>
  );
}

/** Sección «Importar» del panel (change 17). */
export function ImportAdmin() {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const errorMessage = useErrorMessage();
  const [unlocked, setUnlocked] = useState(false);
  const [sources, setSources] = useState<ImportSourceInfo[] | null>(null);
  const [source, setSource] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [scan, setScan] = useState<ImportScanResponse | null>(null);
  const [jobs, setJobs] = useState<ImportJob[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dest, setDest] = useState<string>('');
  const [folders, setFolders] = useState<{ id: string; name: string }[]>([]);
  const today = useMemo(() => new Date().toISOString().slice(0, 10), []);
  const [rootName, setRootName] = useState(() => t('admin.import.defaultName', { date: today }));

  const meId = me?.id ?? null;
  const [openIds, setOpenIds] = useState<Set<string>>(() => new Set());
  const loadJobs = useCallback(() => {
    get<ImportJob[]>('/api/admin/imports').then(
      async (list) => {
        const jobsList = Array.isArray(list) ? list : [];
        setJobs(jobsList);
        if (!meId) return;
        // Una importación terminada y aceptada entera se cierra en el llavero al verla.
        const { store } = driveSession(meId);
        await store.observeImportJobs(jobsList).catch(() => undefined);
        setOpenIds(await store.openImportIds().catch(() => new Set<string>()));
      },
      () => undefined,
    );
  }, [meId]);
  useEffect(loadJobs, [loadJobs]);
  const active = jobs.some((j) => j.status === 'running' || j.status === 'cancelling');
  useEffect(() => {
    if (!active) return;
    const timer = setInterval(loadJobs, 1500);
    return () => clearInterval(timer);
  }, [active, loadJobs]);

  const lock = useCallback(() => {
    setUnlocked(false);
    setSources(null);
  }, []);

  useEffect(() => {
    if (!unlocked) return;
    get<ImportSourceInfo[]>('/api/admin/import/sources').then(
      (list) => {
        setSources(list);
        const first = list.find((s) => !s.problem);
        setSource((cur) => cur ?? first?.name ?? null);
      },
      (e: unknown) => {
        if (e instanceof ApiError && e.code === 'import_locked') lock();
        setError(errorMessage(e));
      },
    );
  }, [unlocked, errorMessage, lock]);

  // Destinos: «Mi unidad» y sus carpetas propias aceptadas (nombres descifrados aquí).
  useEffect(() => {
    if (!me || !unlocked) return;
    const { store } = driveSession(me.id);
    let cancelled = false;
    void (async () => {
      await store.sync().catch(() => undefined);
      const rootId = store.rootId;
      if (!rootId) return;
      const list = [{ id: rootId, name: t('nav.home') }];
      const children = store
        .children(rootId)
        .filter((n) => n.type === 'folder' && !store.isPendingReceived(n.id));
      const names = await store.decryptNames(children.map((n) => n.id));
      for (const n of children)
        list.push({ id: n.id, name: `${t('nav.home')} / ${names.get(n.id) ?? '…'}` });
      if (!cancelled) {
        setFolders(list);
        setDest((cur) => cur || rootId);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [me, unlocked, t]);

  const toggle = (path: string) => {
    setScan(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const paths = [...selected];
  return (
    <section className="fd-card" aria-labelledby="import-title" data-testid="admin-import">
      <h2 id="import-title" tabIndex={-1}>
        {t('admin.import.title')}
      </h2>
      <p className="fd-hint">{t('admin.import.intro')}</p>
      <ErrorAlert message={error} />
      {!unlocked ? (
        <UnlockForm
          onUnlocked={() => {
            setError(null);
            setUnlocked(true);
          }}
        />
      ) : (
        <>
          {sources && sources.length === 0 && (
            <p className="fd-hint">{t('admin.import.noSources')}</p>
          )}
          {sources && sources.length > 0 && (
            <div className="fd-field">
              <label htmlFor="import-source">{t('admin.import.source')}</label>
              <select
                id="import-source"
                className="fd-input"
                value={source ?? ''}
                onChange={(e) => {
                  setSource(e.target.value);
                  setSelected(new Set());
                  setScan(null);
                }}
              >
                {sources.map((s) => (
                  <option key={s.name} value={s.name} disabled={s.problem !== null}>
                    {s.name}
                    {s.problem
                      ? ` (${t(`admin.import.problem.${s.problem}`, { defaultValue: s.problem })})`
                      : ''}
                  </option>
                ))}
              </select>
              {sources.find((s) => s.name === source)?.writable && (
                <p className="fd-hint">{t('admin.import.writableWarning')}</p>
              )}
            </div>
          )}
          {source && (
            <SourceBrowser source={source} selected={selected} onToggle={toggle} onLocked={lock} />
          )}
          {paths.length > 0 && (
            <div className="fd-stack" data-testid="import-selection">
              <p>{t('admin.import.selected', { count: paths.length })}</p>
              <ul>
                {paths.map((p) => (
                  <li key={p}>
                    <code>{p || '/'}</code>
                  </li>
                ))}
              </ul>
              <button
                type="button"
                className="fd-button fd-button--text"
                onClick={() =>
                  void post<ImportScanResponse>('/api/admin/import/scan', { source, paths }).then(
                    setScan,
                    (e: unknown) => setError(errorMessage(e)),
                  )
                }
              >
                {t('admin.import.scan')}
              </button>
              {scan && (
                <p className="fd-hint" data-testid="import-scan">
                  {t('admin.import.scanResult', {
                    folders: scan.folders,
                    files: scan.files,
                    size: formatSize(scan.bytes, i18n.language),
                    skipped: scan.skipped,
                  })}
                  {scan.truncated && ` ${t('admin.import.scanTruncated')}`}
                  {scan.tooMany && ` ${t('admin.import.tooMany')}`}
                </p>
              )}
              <div className="fd-field">
                <label htmlFor="import-dest">{t('admin.import.destination')}</label>
                <select
                  id="import-dest"
                  className="fd-input"
                  value={dest}
                  onChange={(e) => setDest(e.target.value)}
                >
                  {folders.map((f) => (
                    <option key={f.id} value={f.id}>
                      {f.name}
                    </option>
                  ))}
                </select>
              </div>
              <Field
                label={t('admin.import.rootName')}
                value={rootName}
                maxLength={255}
                onChange={(e) => setRootName(e.target.value)}
              />
              <div className="fd-actions">
                <button
                  type="button"
                  className="fd-button"
                  data-testid="import-start"
                  disabled={busy || active || !dest || !rootName.trim() || !me}
                  onClick={() => {
                    setBusy(true);
                    setError(null);
                    const { store } = driveSession(me!.id);
                    void store
                      .startImport({
                        source: source!,
                        paths,
                        destParentId: dest,
                        rootName: rootName.trim(),
                      })
                      .then(
                        () => {
                          setSelected(new Set());
                          setScan(null);
                          loadJobs();
                        },
                        (e: unknown) => {
                          if (e instanceof ApiError && e.code === 'import_locked') lock();
                          setError(errorMessage(e));
                        },
                      )
                      .finally(() => setBusy(false));
                  }}
                >
                  {t('admin.import.start')}
                </button>
              </div>
            </div>
          )}
        </>
      )}
      <h3>{t('admin.import.jobs')}</h3>
      {jobs.length === 0 ? (
        <p className="fd-hint">{t('admin.import.noJobs')}</p>
      ) : (
        <table className="fd-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.import.statusHeader')}</th>
              <th scope="col">{t('admin.import.progress')}</th>
              <th scope="col">
                <span className="fd-visually-hidden">{t('admin.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {jobs.map((j) => (
              <JobRow
                key={j.id}
                job={j}
                onChange={loadJobs}
                locked={!unlocked}
                open={openIds.has(j.id)}
              />
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
