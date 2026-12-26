import type { AccessModeState, AdminStatus, SecurityLock } from '@fers-drive/shared';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, get } from '../api';
import { ErrorAlert, useErrorMessage } from '../components/Form';
import { formatBytes } from '../drive/fileTypes';
import { resetAuthConfig } from '../instance';
import { statusLevel, useReportSignal } from './signals';

function uptime(sec: number, t: (k: string, v?: Record<string, unknown>) => string): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return t('admin.status.uptimeDays', { d, h });
  if (h > 0) return t('admin.status.uptimeHours', { h, m });
  return t('admin.status.uptimeMinutes', { m });
}

/** Interruptor del modo «solo admin» con su mensaje (change 15). */
function AccessModeControl({
  state,
  onChanged,
}: {
  state: AccessModeState;
  onChanged: () => void;
}) {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const [es, setEs] = useState(state.message?.es ?? '');
  const [en, setEn] = useState(state.message?.en ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const closed = state.mode === 'admin_only';

  async function set(mode: AccessModeState['mode']) {
    if (mode === 'admin_only' && !window.confirm(t('admin.access.confirm'))) return;
    setBusy(true);
    setError(null);
    try {
      await api('PUT', '/api/admin/access-mode', {
        mode,
        message: es.trim() || en.trim() ? { es: es.trim(), en: en.trim() } : null,
      });
      resetAuthConfig();
      onChanged();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="fd-access" data-testid="access-mode" data-mode={state.mode}>
      <h3>{t('admin.access.title')}</h3>
      <p>
        {closed ? t('admin.access.closed') : t('admin.access.open')}{' '}
        <span className="fd-hint">{t('admin.access.explain')}</span>
      </p>
      <label className="fd-form-field">
        <span>{t('admin.access.messageEs')}</span>
        <textarea
          className="fd-input"
          rows={2}
          maxLength={500}
          value={es}
          onChange={(e) => setEs(e.target.value)}
        />
      </label>
      <label className="fd-form-field">
        <span>{t('admin.access.messageEn')}</span>
        <textarea
          className="fd-input"
          rows={2}
          maxLength={500}
          value={en}
          onChange={(e) => setEn(e.target.value)}
        />
      </label>
      <ErrorAlert message={error} />
      <div className="fd-actions fd-actions--start">
        {closed ? (
          <button
            type="button"
            className="fd-button"
            disabled={busy}
            onClick={() => void set('open')}
          >
            {t('admin.access.reopen')}
          </button>
        ) : (
          <button
            type="button"
            className="fd-button fd-button--danger"
            disabled={busy}
            onClick={() => void set('admin_only')}
          >
            {t('admin.access.close')}
          </button>
        )}
      </div>
    </div>
  );
}

/**
 * Estado de la instancia y seguridad (change 15): versión, tiempo en marcha, espacio, último
 * respaldo, comprobaciones antes de abrir a testers, modo «solo admin» y bloqueos vigentes.
 */
export function StatusAdmin() {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [status, setStatus] = useState<AdminStatus | null>(null);
  const [locks, setLocks] = useState<SecurityLock[]>([]);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    get<AdminStatus>('/api/admin/status').then(setStatus, (e) => setError(errorMessage(e)));
    get<SecurityLock[]>('/api/admin/security/locks').then(setLocks, () => undefined);
  }, [errorMessage]);
  useEffect(load, [load]);
  // El índice del panel muestra el punto rojo/ámbar con estos mismos datos (sin otra petición).
  useReportSignal('status', statusLevel(status));
  const date = (iso: string | null) =>
    iso
      ? new Date(iso).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' })
      : '—';

  return (
    <section className="fd-card" aria-labelledby="status-title" data-testid="admin-status">
      <div className="fd-section-head">
        <h2 id="status-title" tabIndex={-1}>
          {t('admin.status.title')}
        </h2>
        <button type="button" className="fd-button fd-button--text" onClick={load}>
          {t('admin.usage.refresh')}
        </button>
      </div>
      <ErrorAlert message={error} />
      {status && (
        <>
          <dl className="fd-status-grid">
            <dt>{t('admin.status.version')}</dt>
            <dd data-testid="status-version">{status.version}</dd>
            <dt>{t('admin.status.uptime')}</dt>
            <dd>{uptime(status.uptimeSec, (k, v) => t(k, v ?? {}))}</dd>
            <dt>{t('admin.status.storage')}</dt>
            <dd>
              {status.storage.targets.map((target) => (
                <div key={target.name}>
                  {target.name}:{' '}
                  {target.available && target.freeBytes !== null && target.totalBytes !== null
                    ? t('admin.status.free', {
                        free: formatBytes(target.freeBytes, i18n.language),
                        total: formatBytes(target.totalBytes, i18n.language),
                      })
                    : t('admin.status.unavailable')}
                </div>
              ))}
              <div className="fd-hint">
                {t('admin.status.used', {
                  used: formatBytes(status.storage.usedBytes, i18n.language),
                })}
              </div>
            </dd>
            <dt>{t('admin.status.backup')}</dt>
            <dd>
              {status.backup
                ? t('admin.status.backupLast', {
                    last: date(status.backup.lastSuccessAt),
                    next: date(status.backup.nextRunAt),
                  })
                : '—'}
            </dd>
            <dt>{t('admin.status.users')}</dt>
            <dd>
              {t('admin.status.usersValue', {
                active: status.users.active,
                disabled: status.users.disabled,
              })}
            </dd>
            <dt>{t('admin.status.turnstile')}</dt>
            <dd>{t(`admin.status.turnstileMode.${status.security.turnstile}`)}</dd>
          </dl>

          <h3>{t('admin.status.checksTitle')}</h3>
          {status.checks.length === 0 ? (
            <p className="fd-success" data-testid="status-ready">
              {t('admin.status.ready')}
            </p>
          ) : (
            <ul className="fd-checks" data-testid="status-checks">
              {status.checks.map((c) => (
                <li key={c.id} data-check={c.id} data-severity={c.severity}>
                  <span
                    className="fd-badge"
                    data-status={c.severity === 'error' ? 'revoked' : 'expired'}
                  >
                    {t(`admin.status.severity.${c.severity}`)}
                  </span>{' '}
                  {t(`admin.status.checks.${c.id}`)}
                </li>
              ))}
            </ul>
          )}

          <AccessModeControl
            key={`${status.accessMode.mode}-${status.accessMode.since ?? ''}`}
            state={status.accessMode}
            onChanged={load}
          />
        </>
      )}

      <h3>{t('admin.locks.title')}</h3>
      <p className="fd-hint">{t('admin.locks.explain')}</p>
      {locks.length === 0 ? (
        <p className="fd-hint" data-testid="locks-empty">
          {t('admin.locks.empty')}
        </p>
      ) : (
        <table className="fd-table" data-testid="locks-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.locks.what')}</th>
              <th scope="col">{t('admin.locks.until')}</th>
              <th scope="col">{t('admin.locks.strikes')}</th>
              <th scope="col">
                <span className="fd-visually-hidden">{t('admin.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {locks.map((lock) => (
              <tr key={lock.id}>
                <td>
                  {t(`admin.locks.kind.${lock.kind}`, {
                    username: lock.username ?? '—',
                    ip: lock.ip ?? '—',
                  })}
                </td>
                <td>{date(lock.until)}</td>
                <td>{lock.strikes}</td>
                <td className="fd-table__actions">
                  <button
                    type="button"
                    className="fd-button fd-button--text"
                    onClick={() =>
                      void api('DELETE', `/api/admin/security/locks/${lock.id}`).then(load, (e) =>
                        setError(errorMessage(e)),
                      )
                    }
                  >
                    {t('admin.locks.clear')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
