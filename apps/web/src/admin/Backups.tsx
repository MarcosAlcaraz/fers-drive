import type { AdminBackups, BackupConfig, BackupRun } from '@fers-drive/shared';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, get, post } from '../api';
import { ErrorAlert, Field, useErrorMessage } from '../components/Form';
import { backupsLevel, useReportSignal } from './signals';

const GB = 1_000_000_000;
const MB = 1_000_000;

const formatDate = (iso: string | null, lng: string) =>
  iso ? new Date(iso).toLocaleString(lng, { dateStyle: 'medium', timeStyle: 'short' }) : '—';

const formatSize = (bytes: number | null, lng: string) => {
  if (bytes === null) return '—';
  if (bytes >= GB) return `${(bytes / GB).toLocaleString(lng, { maximumFractionDigits: 2 })} GB`;
  return `${(bytes / MB).toLocaleString(lng, { maximumFractionDigits: 1 })} MB`;
};

/** Zonas horarias que conoce el navegador (para el selector); siempre incluye la actual y UTC. */
function timeZones(current: string): string[] {
  const intl = Intl as unknown as { supportedValuesOf?: (key: string) => string[] };
  const list = intl.supportedValuesOf?.('timeZone') ?? [];
  return [...new Set(['UTC', current, ...list])];
}

interface Draft {
  mode: BackupConfig['schedule']['mode'];
  time: string;
  hours: string;
  timezone: string;
  retention: string;
  minFreeGb: string;
  mbps: string;
  concurrency: string;
  verifyCopies: boolean;
  objectTimeoutMin: string;
  runTimeoutHours: string;
}

function toDraft(c: BackupConfig): Draft {
  return {
    mode: c.schedule.mode,
    time: c.schedule.mode === 'daily' ? c.schedule.time : '03:30',
    hours: c.schedule.mode === 'interval' ? String(c.schedule.hours) : '24',
    timezone: c.timezone,
    retention: String(c.dbRetentionDays),
    minFreeGb: String(c.minFreeBytes / GB),
    mbps: String(c.maxBytesPerSecond / MB),
    concurrency: String(c.concurrency),
    verifyCopies: c.verifyCopies,
    objectTimeoutMin: String(c.objectTimeoutSeconds / 60),
    runTimeoutHours: String(c.runTimeoutMinutes / 60),
  };
}

function fromDraft(d: Draft): BackupConfig {
  const schedule: BackupConfig['schedule'] =
    d.mode === 'daily'
      ? { mode: 'daily', time: d.time }
      : d.mode === 'interval'
        ? { mode: 'interval', hours: Math.round(Number(d.hours)) }
        : { mode: 'manual' };
  return {
    schedule,
    timezone: d.timezone,
    dbRetentionDays: Math.round(Number(d.retention)),
    minFreeBytes: Math.round(Number(d.minFreeGb) * GB),
    maxBytesPerSecond: Math.round(Number(d.mbps) * MB),
    concurrency: Math.round(Number(d.concurrency)),
    verifyCopies: d.verifyCopies,
    objectTimeoutSeconds: Math.round(Number(d.objectTimeoutMin) * 60),
    runTimeoutMinutes: Math.round(Number(d.runTimeoutHours) * 60),
  };
}

function RunRow({ run, names, lng }: { run: BackupRun; names: Map<string, string>; lng: string }) {
  const { t } = useTranslation();
  return (
    <tr data-testid="backup-run" data-status={run.status}>
      <td>{formatDate(run.startedAt, lng)}</td>
      <td>{run.destinationId ? (names.get(run.destinationId) ?? '—') : '—'}</td>
      <td>{t(`admin.backups.triggers.${run.trigger}`)}</td>
      <td>
        <span
          className="fd-badge"
          data-status={
            run.status === 'success' ? 'active' : run.status === 'failed' ? 'revoked' : run.status
          }
        >
          {t(`admin.backups.statuses.${run.status}`)}
        </span>
        {run.error && (
          <span className="fd-hint">
            {' '}
            {t(`admin.backups.errors.${run.error}`, { defaultValue: run.error })}
          </span>
        )}
      </td>
      <td>
        {t('admin.backups.copied', {
          copied: run.objectsCopied,
          total: run.objectsTotal,
          size: formatSize(run.bytesCopied, lng),
        })}
        {run.missingObjects > 0 &&
          ` · ${t('admin.backups.missing', { count: run.missingObjects })}`}
      </td>
    </tr>
  );
}

/**
 * Respaldos (change 08): destinos, programación, retención, «Respaldar ahora», historial y
 * alertas. Todo lo que muestra sale de la BD; el disco de respaldo solo se toca al respaldar.
 */
export function BackupsAdmin() {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [data, setData] = useState<AdminBackups | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const lng = i18n.language;

  const load = useCallback(
    (resetDraft = false) => {
      get<AdminBackups>('/api/admin/backups').then(
        (res) => {
          setData(res);
          if (resetDraft) setDraft(toDraft(res.config));
        },
        (e) => setError(errorMessage(e)),
      );
    },
    [errorMessage],
  );
  useEffect(() => load(true), [load]);
  // El índice del panel muestra el punto rojo/ámbar con estos mismos datos (sin otra petición).
  useReportSignal('backups', backupsLevel(data));
  // Mientras hay un respaldo en curso, refresco cada 5 s (solo consulta la BD).
  useEffect(() => {
    if (!data?.running) return;
    const id = setInterval(() => load(), 5000);
    return () => clearInterval(id);
  }, [data?.running, load]);

  const names = new Map((data?.destinations ?? []).map((d) => [d.id, d.name]));
  const set = (patch: Partial<Draft>) => setDraft((d) => (d ? { ...d, ...patch } : d));

  return (
    <section className="fd-card" aria-labelledby="backups-title" data-testid="admin-backups">
      <h2 id="backups-title" tabIndex={-1}>
        {t('admin.backups.title')}
      </h2>
      <p className="fd-hint">{t('admin.backups.explain')}</p>
      <ErrorAlert message={error} />
      {data && (
        <>
          {data.alerts.length > 0 && (
            <ul className="fd-alert" role="alert" data-testid="backup-alerts">
              {data.alerts.map((a) => (
                <li key={a}>{t(`admin.backups.alerts.${a}`)}</li>
              ))}
            </ul>
          )}
          <p>
            {t('admin.backups.lastSuccess')}:{' '}
            <strong data-testid="backup-last-success">{formatDate(data.lastSuccessAt, lng)}</strong>
            {' · '}
            {t('admin.backups.nextRun')}: <strong>{formatDate(data.nextRunAt, lng)}</strong>
          </p>
          <div className="fd-actions fd-actions--start">
            <button
              type="button"
              className="fd-button"
              disabled={data.running || !data.destinations.some((d) => d.enabled)}
              onClick={() => {
                setError(null);
                post('/api/admin/backups/run').then(
                  () => load(),
                  (e) => setError(errorMessage(e)),
                );
              }}
            >
              {data.running ? t('admin.backups.running') : t('admin.backups.runNow')}
            </button>
          </div>

          <h3>{t('admin.backups.destinations')}</h3>
          {data.destinations.length === 0 ? (
            <p className="fd-hint">{t('admin.backups.noDestinations')}</p>
          ) : (
            <table className="fd-table">
              <thead>
                <tr>
                  <th scope="col">{t('admin.backups.name')}</th>
                  <th scope="col">{t('admin.backups.path')}</th>
                  <th scope="col">{t('admin.backups.lastSpace')}</th>
                  <th scope="col">{t('admin.backups.lastSuccess')}</th>
                  <th scope="col">
                    <span className="fd-visually-hidden">{t('admin.backups.actions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.destinations.map((d) => (
                  <tr key={d.id} data-testid="backup-destination">
                    <td>
                      {d.name}{' '}
                      <span className="fd-badge" data-status={d.enabled ? 'active' : 'disabled'}>
                        {d.enabled ? t('admin.backups.enabled') : t('admin.backups.disabled')}
                      </span>
                    </td>
                    <td>
                      <code>{d.rootPath}</code>
                    </td>
                    <td>
                      {formatSize(d.lastFreeBytes, lng)} / {formatSize(d.lastTotalBytes, lng)}
                    </td>
                    <td>{formatDate(d.lastSuccessAt, lng)}</td>
                    <td className="fd-table__actions">
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() =>
                          api('PATCH', `/api/admin/backups/destinations/${d.id}`, {
                            enabled: !d.enabled,
                          }).then(
                            () => load(),
                            (e) => setError(errorMessage(e)),
                          )
                        }
                      >
                        {d.enabled ? t('admin.backups.disable') : t('admin.backups.enable')}
                      </button>
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => {
                          if (!window.confirm(t('admin.backups.removeConfirm', { name: d.name }))) {
                            return;
                          }
                          api('DELETE', `/api/admin/backups/destinations/${d.id}`).then(
                            () => load(),
                            (e) => setError(errorMessage(e)),
                          );
                        }}
                      >
                        {t('admin.backups.remove')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <form
            className="fd-form"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              post('/api/admin/backups/destinations', {
                name: name.trim(),
                rootPath: path.trim(),
              }).then(
                () => {
                  setName('');
                  setPath('');
                  load();
                },
                (err) => setError(errorMessage(err)),
              );
            }}
          >
            <h3>{t('admin.backups.addDestination')}</h3>
            <p className="fd-hint">{t('admin.backups.addHint')}</p>
            <Field
              label={t('admin.backups.name')}
              value={name}
              maxLength={64}
              required
              onChange={(e) => setName(e.target.value)}
            />
            <Field
              label={t('admin.backups.path')}
              value={path}
              maxLength={4096}
              required
              onChange={(e) => setPath(e.target.value)}
            />
            <div className="fd-actions fd-actions--start">
              <button type="submit" className="fd-button fd-button--tonal">
                {t('admin.backups.addDestination')}
              </button>
            </div>
          </form>

          {draft && (
            <form
              className="fd-form"
              onSubmit={(e) => {
                e.preventDefault();
                setError(null);
                setSaved(false);
                api<BackupConfig>('PUT', '/api/admin/backups/config', fromDraft(draft)).then(
                  (config) => {
                    setSaved(true);
                    setDraft(toDraft(config));
                    load();
                  },
                  (err) => setError(errorMessage(err)),
                );
              }}
            >
              <h3>{t('admin.backups.schedule')}</h3>
              <div className="fd-form-field">
                <label htmlFor="backup-mode">{t('admin.backups.frequency')}</label>
                <select
                  id="backup-mode"
                  className="fd-select"
                  value={draft.mode}
                  onChange={(e) => set({ mode: e.target.value as Draft['mode'] })}
                >
                  <option value="daily">{t('admin.backups.modes.daily')}</option>
                  <option value="interval">{t('admin.backups.modes.interval')}</option>
                  <option value="manual">{t('admin.backups.modes.manual')}</option>
                </select>
              </div>
              {draft.mode === 'daily' && (
                <Field
                  label={t('admin.backups.time')}
                  type="time"
                  value={draft.time}
                  required
                  onChange={(e) => set({ time: e.target.value })}
                />
              )}
              {draft.mode === 'interval' && (
                <Field
                  label={t('admin.backups.hours')}
                  type="number"
                  min="1"
                  max="168"
                  value={draft.hours}
                  required
                  onChange={(e) => set({ hours: e.target.value })}
                />
              )}
              <div className="fd-form-field">
                <label htmlFor="backup-tz">{t('admin.backups.timezone')}</label>
                <select
                  id="backup-tz"
                  className="fd-select"
                  value={draft.timezone}
                  onChange={(e) => set({ timezone: e.target.value })}
                >
                  {timeZones(draft.timezone).map((tz) => (
                    <option key={tz} value={tz}>
                      {tz}
                    </option>
                  ))}
                </select>
              </div>
              <Field
                label={t('admin.backups.retention')}
                type="number"
                min="1"
                max="3650"
                value={draft.retention}
                required
                onChange={(e) => set({ retention: e.target.value })}
              />
              <Field
                label={t('admin.backups.minFree')}
                type="number"
                min="0"
                step="any"
                value={draft.minFreeGb}
                required
                onChange={(e) => set({ minFreeGb: e.target.value })}
              />
              <Field
                label={t('admin.backups.bandwidth')}
                hint={t('admin.backups.bandwidthHint')}
                type="number"
                min="0"
                step="any"
                value={draft.mbps}
                required
                onChange={(e) => set({ mbps: e.target.value })}
              />
              <Field
                label={t('admin.backups.concurrency')}
                type="number"
                min="1"
                max="8"
                value={draft.concurrency}
                required
                onChange={(e) => set({ concurrency: e.target.value })}
              />
              <Field
                label={t('admin.backups.objectTimeout')}
                type="number"
                min="1"
                max="1440"
                step="any"
                value={draft.objectTimeoutMin}
                required
                onChange={(e) => set({ objectTimeoutMin: e.target.value })}
              />
              <Field
                label={t('admin.backups.runTimeout')}
                type="number"
                min="0.1"
                max="168"
                step="any"
                value={draft.runTimeoutHours}
                required
                onChange={(e) => set({ runTimeoutHours: e.target.value })}
              />
              <label className="fd-check">
                <input
                  type="checkbox"
                  checked={draft.verifyCopies}
                  onChange={(e) => set({ verifyCopies: e.target.checked })}
                />{' '}
                {t('admin.backups.verifyCopies')}
              </label>
              <div className="fd-actions fd-actions--start">
                <button type="submit" className="fd-button fd-button--tonal">
                  {t('admin.backups.save')}
                </button>
                {saved && <span role="status">{t('admin.backups.saved')}</span>}
              </div>
            </form>
          )}

          <h3>{t('admin.backups.history')}</h3>
          {data.runs.length === 0 ? (
            <p className="fd-hint">{t('admin.backups.noRuns')}</p>
          ) : (
            <table className="fd-table">
              <thead>
                <tr>
                  <th scope="col">{t('admin.backups.started')}</th>
                  <th scope="col">{t('admin.backups.destination')}</th>
                  <th scope="col">{t('admin.backups.trigger')}</th>
                  <th scope="col">{t('admin.backups.result')}</th>
                  <th scope="col">{t('admin.backups.objects')}</th>
                </tr>
              </thead>
              <tbody>
                {data.runs.map((run) => (
                  <RunRow key={run.id} run={run} names={names} lng={lng} />
                ))}
              </tbody>
            </table>
          )}
          <p className="fd-hint">{t('admin.backups.secretsHint')}</p>
        </>
      )}
    </section>
  );
}
