/**
 * Panel de uso y límites (change 14): métricas por usuario (solo contadores, sin nombres de
 * archivos), gráfica de las últimas 24 h en SVG propio, acciones rápidas y la política de límites
 * (por defecto, global, anónimos y overrides por usuario), todo aplicado en caliente.
 */
import {
  type AdminLimits,
  type AdminMetrics,
  type AdminUserMetrics,
  type AnonLimits,
  type GlobalLimits,
  type LimitsPolicyRequest,
  MBPS,
  type MetricsWindow,
  type UsageCounters,
  type UsageSeries,
  type UserLimitKey,
  type UserLimits,
  type UserLimitsOverride,
  USER_LIMIT_KEYS,
} from '@fers-drive/shared';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api, get, post } from '../api';
import { useAuth } from '../auth/AuthContext';
import { ErrorAlert, useErrorMessage } from '../components/Form';
import { formatBytes } from '../drive/fileTypes';

const REFRESH_MS = 15_000;
const BANDWIDTH_KEYS = new Set<string>([
  'uploadBytesPerSec',
  'downloadBytesPerSec',
  'perLinkBytesPerSec',
  'perOwnerBytesPerSec',
  'totalBytesPerSec',
]);

const isBandwidth = (key: string) => BANDWIDTH_KEYS.has(key);

/** Valor de un límite para mostrar: Mbps para anchos de banda, número para el resto. */
export function formatLimit(key: string, value: number | null, lng: string, unlimited: string) {
  if (value === null) return unlimited;
  if (isBandwidth(key)) {
    return `${(value / MBPS).toLocaleString(lng, { maximumFractionDigits: 1 })} Mbps`;
  }
  return value.toLocaleString(lng);
}

/** Campo numérico con «sin límite»: Mbps ↔ B/s para anchos de banda. */
function LimitInput({
  name,
  label,
  value,
  onChange,
  allowNull = true,
}: {
  name: string;
  label: string;
  value: number | null;
  onChange: (v: number | null) => void;
  allowNull?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const bw = isBandwidth(name);
  const [text, setText] = useState(
    value === null ? '' : String(bw ? Math.round((value / MBPS) * 10) / 10 : value),
  );
  const unlimited = value === null;
  return (
    <div className="fd-limit-input" data-limit={name}>
      <label htmlFor={id}>
        {label}
        {bw ? ' (Mbps)' : ''}
      </label>
      <div className="fd-limit-input__row">
        <input
          id={id}
          className="fd-input"
          type="number"
          min={bw ? 0.6 : 0}
          step={bw ? 'any' : 1}
          disabled={unlimited}
          required={!unlimited}
          value={unlimited ? '' : text}
          onChange={(e) => {
            setText(e.target.value);
            const n = Number(e.target.value);
            if (e.target.value !== '' && Number.isFinite(n)) {
              onChange(bw ? Math.round(n * MBPS) : Math.round(n));
            }
          }}
        />
        {allowNull && (
          <label className="fd-check">
            <input
              type="checkbox"
              checked={unlimited}
              onChange={(e) => {
                if (e.target.checked) onChange(null);
                else {
                  const n = Number(text) || (bw ? 40 : 100);
                  setText(String(n));
                  onChange(bw ? Math.round(n * MBPS) : Math.round(n));
                }
              }}
            />
            {t('admin.usage.unlimited')}
          </label>
        )}
      </div>
    </div>
  );
}

// --- Gráfica -------------------------------------------------------------------------------------

/** Barras de bytes subidos y bajados por hora (24 h), en SVG propio y accesible. */
export function UsageChart({ series, title }: { series: UsageSeries; title: string }) {
  const { t, i18n } = useTranslation();
  const titleId = useId();
  const W = 480;
  const H = 140;
  const pad = { l: 4, r: 4, t: 8, b: 18 };
  const max = Math.max(1, ...series.flatMap((p) => [p.bytesUp, p.bytesDown]));
  const slot = (W - pad.l - pad.r) / Math.max(1, series.length);
  const bar = Math.max(1, slot / 2 - 1);
  const y = (v: number) => pad.t + (H - pad.t - pad.b) * (1 - v / max);
  const total = series.reduce(
    (acc, p) => ({ up: acc.up + p.bytesUp, down: acc.down + p.bytesDown }),
    { up: 0, down: 0 },
  );
  const hourLabel = (iso: string) =>
    new Date(iso).toLocaleTimeString(i18n.language, { hour: '2-digit', minute: '2-digit' });
  return (
    <figure className="fd-usage-chart" data-testid="usage-chart">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-labelledby={titleId}
        preserveAspectRatio="none"
      >
        <title id={titleId}>
          {t('admin.usage.chartSummary', {
            title,
            up: formatBytes(total.up, i18n.language),
            down: formatBytes(total.down, i18n.language),
          })}
        </title>
        <line
          x1={pad.l}
          x2={W - pad.r}
          y1={H - pad.b}
          y2={H - pad.b}
          className="fd-usage-chart__axis"
        />
        {series.map((p, i) => {
          const x = pad.l + i * slot;
          return (
            <g key={p.hour}>
              <rect
                className="fd-usage-chart__up"
                x={x}
                y={y(p.bytesUp)}
                width={bar}
                height={H - pad.b - y(p.bytesUp)}
              >
                <title>
                  {`${hourLabel(p.hour)} · ${t('admin.usage.up')}: ${formatBytes(p.bytesUp, i18n.language)}`}
                </title>
              </rect>
              <rect
                className="fd-usage-chart__down"
                x={x + bar + 1}
                y={y(p.bytesDown)}
                width={bar}
                height={H - pad.b - y(p.bytesDown)}
              >
                <title>
                  {`${hourLabel(p.hour)} · ${t('admin.usage.down')}: ${formatBytes(p.bytesDown, i18n.language)}`}
                </title>
              </rect>
              {i % 6 === 0 && (
                <text x={x} y={H - 4} className="fd-usage-chart__label">
                  {hourLabel(p.hour)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption className="fd-usage-chart__legend">
        <span className="fd-usage-chart__key fd-usage-chart__key--up" aria-hidden="true" />
        {t('admin.usage.up')} {formatBytes(total.up, i18n.language)}
        <span className="fd-usage-chart__key fd-usage-chart__key--down" aria-hidden="true" />
        {t('admin.usage.down')} {formatBytes(total.down, i18n.language)}
        <span className="fd-hint">
          {' '}
          · {t('admin.usage.peak', { value: formatBytes(max, i18n.language) })}
        </span>
      </figcaption>
    </figure>
  );
}

// --- Límites de un usuario --------------------------------------------------------------------

type OverrideMode = 'default' | 'unlimited' | 'custom';

function UserLimitsDialog({
  user,
  defaults,
  onClose,
  onSaved,
}: {
  user: AdminUserMetrics;
  defaults: UserLimits;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const ref = useRef<HTMLDialogElement>(null);
  const [draft, setDraft] = useState<UserLimitsOverride>(user.override);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal?.();
    return () => dialog?.close?.();
  }, []);
  const roleDefault = (key: UserLimitKey) => (user.role === 'admin' ? null : defaults[key]);
  const mode = (key: UserLimitKey): OverrideMode =>
    !(key in draft) ? 'default' : draft[key] === null ? 'unlimited' : 'custom';
  const setMode = (key: UserLimitKey, m: OverrideMode) => {
    const next = { ...draft };
    if (m === 'default') delete next[key];
    else if (m === 'unlimited') next[key] = null;
    else next[key] = roleDefault(key) ?? (isBandwidth(key) ? 40 * MBPS : 4);
    setDraft(next);
  };
  return (
    <dialog
      ref={ref}
      className="fd-dialog fd-dialog--wide"
      aria-labelledby="user-limits-title"
      data-testid="user-limits-dialog"
      onCancel={onClose}
    >
      <form
        className="fd-form"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          api('PUT', `/api/admin/users/${user.id}/limits`, draft).then(onSaved, (err) =>
            setError(errorMessage(err)),
          );
        }}
      >
        <h2 id="user-limits-title">{t('admin.usage.limitsFor', { username: user.username })}</h2>
        <p className="fd-hint">{t('admin.usage.hotHint')}</p>
        {USER_LIMIT_KEYS.map((key) => (
          <fieldset key={key} className="fd-limit-row" data-limit={key}>
            <legend>{t(`admin.usage.limits.${key}`)}</legend>
            <select
              className="fd-input"
              aria-label={t('admin.usage.modeFor', { limit: t(`admin.usage.limits.${key}`) })}
              value={mode(key)}
              onChange={(e) => setMode(key, e.target.value as OverrideMode)}
            >
              <option value="default">
                {t('admin.usage.modeDefault', {
                  value: formatLimit(
                    key,
                    roleDefault(key),
                    i18n.language,
                    t('admin.usage.unlimited'),
                  ),
                })}
              </option>
              <option value="unlimited">{t('admin.usage.unlimited')}</option>
              <option value="custom">{t('admin.usage.modeCustom')}</option>
            </select>
            {mode(key) === 'custom' && (
              <LimitInput
                name={key}
                label={t('admin.usage.value')}
                value={draft[key] ?? null}
                allowNull={false}
                onChange={(v) => setDraft({ ...draft, [key]: v })}
              />
            )}
          </fieldset>
        ))}
        <ErrorAlert message={error} />
        <div className="fd-actions">
          <button type="button" className="fd-button fd-button--text" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button type="submit" className="fd-button">
            {t('admin.usage.save')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

// --- Tabla y panel de métricas ------------------------------------------------------------------

type SortKey =
  'username' | 'bytesUp' | 'bytesDown' | 'requests' | 'limited' | 'uploads' | 'quota' | 'last';

function sortValue(u: AdminUserMetrics, key: SortKey, w: MetricsWindow): number | string {
  const c: UsageCounters = u.windows[w];
  switch (key) {
    case 'username':
      return u.username;
    case 'bytesUp':
      return c.bytesUp;
    case 'bytesDown':
      return c.bytesDown;
    case 'requests':
      return c.requests;
    case 'limited':
      return c.limited;
    case 'uploads':
      return u.activeUploads;
    case 'quota':
      return u.quotaBytes ? u.usedBytes / u.quotaBytes : u.usedBytes > 0 ? 0 : -1;
    case 'last':
      return u.lastActiveAt ? Date.parse(u.lastActiveAt) : 0;
  }
}

function MetricsPanel({
  metrics,
  limits,
  reload,
}: {
  metrics: AdminMetrics;
  limits: AdminLimits;
  reload: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const errorMessage = useErrorMessage();
  const [win, setWin] = useState<MetricsWindow>('day');
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'bytesUp', desc: true });
  const [chartFor, setChartFor] = useState<string>('all');
  const [editing, setEditing] = useState<AdminUserMetrics | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const rows = useMemo(() => {
    const list = [...metrics.users];
    list.sort((a, b) => {
      const va = sortValue(a, sort.key, win);
      const vb = sortValue(b, sort.key, win);
      const cmp = typeof va === 'string' ? va.localeCompare(vb as string) : va - (vb as number);
      return sort.desc ? -cmp : cmp;
    });
    return list;
  }, [metrics.users, sort, win]);
  const chartUser = metrics.users.find((u) => u.id === chartFor);
  const series = chartUser ? chartUser.series : metrics.global.series;
  const fb = (n: number) => formatBytes(n, i18n.language);
  const action = (url: string, done?: (r: unknown) => void) =>
    void post(url).then(
      (r) => {
        done?.(r);
        reload();
      },
      (e) => setError(errorMessage(e)),
    );
  const header = (key: SortKey, label: string) => (
    <th
      scope="col"
      aria-sort={sort.key === key ? (sort.desc ? 'descending' : 'ascending') : 'none'}
    >
      <button
        type="button"
        className="fd-sort"
        onClick={() => setSort({ key, desc: sort.key === key ? !sort.desc : key !== 'username' })}
      >
        {label}
        {sort.key === key ? (sort.desc ? ' ↓' : ' ↑') : ''}
      </button>
    </th>
  );
  return (
    <>
      <p className="fd-usage-summary" data-testid="usage-summary">
        {t('admin.usage.summary', {
          active: metrics.global.activeTransfers,
          queued: metrics.global.queuedTransfers,
          connections: metrics.global.openConnections,
          maxConnections: metrics.global.maxConnections,
          up: fb(metrics.global.windows.hour.bytesUp),
          down: fb(metrics.global.windows.hour.bytesDown),
          limited: metrics.global.windows.hour.limited,
        })}
      </p>
      <div className="fd-usage-controls">
        <label>
          {t('admin.usage.chartFor')}{' '}
          <select
            className="fd-input"
            value={chartFor}
            onChange={(e) => setChartFor(e.target.value)}
          >
            <option value="all">{t('admin.usage.allServer')}</option>
            {metrics.users.map((u) => (
              <option key={u.id} value={u.id}>
                {u.username}
              </option>
            ))}
          </select>
        </label>
        <label>
          {t('admin.usage.window')}{' '}
          <select
            className="fd-input"
            value={win}
            data-testid="usage-window"
            onChange={(e) => setWin(e.target.value as MetricsWindow)}
          >
            <option value="hour">{t('admin.usage.windows.hour')}</option>
            <option value="day">{t('admin.usage.windows.day')}</option>
            <option value="month">{t('admin.usage.windows.month')}</option>
          </select>
        </label>
      </div>
      <UsageChart series={series} title={chartUser?.username ?? t('admin.usage.allServer')} />
      <ErrorAlert message={error} />
      {note && (
        <p className="fd-hint" role="status">
          {note}
        </p>
      )}
      <div className="fd-table-scroll">
        <table className="fd-table" data-testid="usage-table">
          <thead>
            <tr>
              {header('username', t('fields.username'))}
              {header('bytesUp', t('admin.usage.up'))}
              {header('bytesDown', t('admin.usage.down'))}
              {header('requests', t('admin.usage.requests'))}
              {header('limited', t('admin.usage.limited'))}
              {header('uploads', t('admin.usage.activeUploads'))}
              {header('quota', t('admin.usage.quota'))}
              {header('last', t('admin.usage.lastActive'))}
              <th scope="col">
                <span className="fd-visually-hidden">{t('admin.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((u) => {
              const c = u.windows[win];
              return (
                <tr key={u.id} data-usage-user={u.username} data-testid="usage-row">
                  <td>
                    {u.username}
                    {u.status === 'disabled' && (
                      <span className="fd-badge" data-status="disabled">
                        {t('admin.users.statuses.disabled')}
                      </span>
                    )}
                    {Object.keys(u.override).length > 0 && (
                      <span className="fd-badge" data-testid="override-badge">
                        {t('admin.usage.custom')}
                      </span>
                    )}
                  </td>
                  <td>{fb(c.bytesUp)}</td>
                  <td>{fb(c.bytesDown)}</td>
                  <td>{c.requests.toLocaleString(i18n.language)}</td>
                  <td data-testid="usage-limited">{c.limited.toLocaleString(i18n.language)}</td>
                  <td>{u.activeUploads}</td>
                  <td>
                    {fb(u.usedBytes)}
                    {u.quotaBytes !== null &&
                      ` / ${fb(u.quotaBytes)} (${Math.round((u.usedBytes / u.quotaBytes) * 100)} %)`}
                  </td>
                  <td>
                    {u.lastActiveAt
                      ? new Date(u.lastActiveAt).toLocaleString(i18n.language, {
                          dateStyle: 'short',
                          timeStyle: 'short',
                        })
                      : '—'}
                  </td>
                  <td className="fd-table__actions">
                    <button
                      type="button"
                      className="fd-button fd-button--text"
                      onClick={() => setEditing(u)}
                    >
                      {t('admin.usage.editLimits')}
                    </button>
                    {u.id !== me?.id && u.status === 'active' && (
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => action(`/api/admin/users/${u.id}/disable`)}
                      >
                        {t('admin.users.disable')}
                      </button>
                    )}
                    {u.id !== me?.id && u.status === 'disabled' && (
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => action(`/api/admin/users/${u.id}/enable`)}
                      >
                        {t('admin.users.enable')}
                      </button>
                    )}
                    {u.id !== me?.id && (
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() =>
                          action(`/api/admin/users/${u.id}/uploads/cancel`, (r) =>
                            setNote(
                              t('admin.usage.cancelled', {
                                count: (r as { cancelled: number }).cancelled,
                                username: u.username,
                              }),
                            ),
                          )
                        }
                      >
                        {t('admin.usage.cancelUploads')}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <h3>{t('admin.usage.abuseTitle')}</h3>
      {metrics.abuse.length === 0 ? (
        <p className="fd-hint">{t('admin.usage.abuseEmpty')}</p>
      ) : (
        <ul className="fd-abuse-list" data-testid="abuse-list">
          {metrics.abuse.slice(0, 20).map((e) => (
            <li key={e.id}>
              <time dateTime={e.at}>
                {new Date(e.at).toLocaleString(i18n.language, {
                  dateStyle: 'short',
                  timeStyle: 'short',
                })}
              </time>{' '}
              {t(`admin.usage.abuse.${e.event}`, {
                defaultValue: e.event,
                count: e.count ?? 0,
              })}
              {e.username ? ` · ${e.username}` : ''}
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <UserLimitsDialog
          user={editing}
          defaults={limits.policy.defaults}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      )}
    </>
  );
}

// --- Política (por defecto, global y anónimos) -------------------------------------------------

function PolicyLimitsForm({ limits, onSaved }: { limits: AdminLimits; onSaved: () => void }) {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const initial = (): LimitsPolicyRequest => ({
    defaults: limits.policy.defaults,
    global: limits.policy.global,
    anon: limits.policy.anon,
  });
  const [draft, setDraft] = useState<LimitsPolicyRequest>(initial);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [version, setVersion] = useState(0);
  const setDefault = (key: UserLimitKey, v: number | null) =>
    setDraft({ ...draft, defaults: { ...draft.defaults, [key]: v } });
  const setGlobal = <K extends keyof GlobalLimits>(key: K, v: GlobalLimits[K]) =>
    setDraft({ ...draft, global: { ...draft.global, [key]: v } });
  const setAnon = <K extends keyof AnonLimits>(key: K, v: AnonLimits[K]) =>
    setDraft({ ...draft, anon: { ...draft.anon, [key]: v } });
  return (
    <form
      key={version}
      className="fd-form fd-limits-form"
      data-testid="limits-form"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        setSaved(false);
        api('PUT', '/api/admin/limits', draft).then(
          () => {
            setSaved(true);
            onSaved();
          },
          (err) => setError(errorMessage(err)),
        );
      }}
    >
      <fieldset>
        <legend>{t('admin.usage.defaultsTitle')}</legend>
        <p className="fd-hint">{t('admin.usage.defaultsHint')}</p>
        {USER_LIMIT_KEYS.map((key) => (
          <LimitInput
            key={key}
            name={key}
            label={t(`admin.usage.limits.${key}`)}
            value={draft.defaults[key]}
            onChange={(v) => setDefault(key, v)}
          />
        ))}
      </fieldset>
      <fieldset>
        <legend>{t('admin.usage.globalTitle')}</legend>
        <p className="fd-hint">{t('admin.usage.globalHint')}</p>
        <LimitInput
          name="uploadBytesPerSec"
          label={t('admin.usage.limits.globalUpload')}
          value={draft.global.uploadBytesPerSec}
          onChange={(v) => setGlobal('uploadBytesPerSec', v)}
        />
        <LimitInput
          name="downloadBytesPerSec"
          label={t('admin.usage.limits.globalDownload')}
          value={draft.global.downloadBytesPerSec}
          onChange={(v) => setGlobal('downloadBytesPerSec', v)}
        />
        <LimitInput
          name="maxConcurrentTransfers"
          label={t('admin.usage.limits.globalConcurrent')}
          value={draft.global.maxConcurrentTransfers}
          allowNull={false}
          onChange={(v) => setGlobal('maxConcurrentTransfers', v ?? 1)}
        />
        <LimitInput
          name="queueTimeoutSec"
          label={t('admin.usage.limits.queueTimeoutSec')}
          value={draft.global.queueTimeoutSec}
          allowNull={false}
          onChange={(v) => setGlobal('queueTimeoutSec', v ?? 1)}
        />
        <LimitInput
          name="abuseRateLimitedPerHour"
          label={t('admin.usage.limits.abuseRateLimitedPerHour')}
          value={draft.global.abuseRateLimitedPerHour}
          allowNull={false}
          onChange={(v) => setGlobal('abuseRateLimitedPerHour', v ?? 1)}
        />
      </fieldset>
      <fieldset>
        <legend>{t('admin.usage.anonTitle')}</legend>
        <p className="fd-hint">{t('admin.usage.anonHint')}</p>
        <LimitInput
          name="perLinkBytesPerSec"
          label={t('admin.usage.limits.perLinkBytesPerSec')}
          value={draft.anon.perLinkBytesPerSec}
          onChange={(v) => setAnon('perLinkBytesPerSec', v)}
        />
        <LimitInput
          name="perOwnerBytesPerSec"
          label={t('admin.usage.limits.perOwnerBytesPerSec')}
          value={draft.anon.perOwnerBytesPerSec}
          onChange={(v) => setAnon('perOwnerBytesPerSec', v)}
        />
        <LimitInput
          name="totalBytesPerSec"
          label={t('admin.usage.limits.totalBytesPerSec')}
          value={draft.anon.totalBytesPerSec}
          onChange={(v) => setAnon('totalBytesPerSec', v)}
        />
        <LimitInput
          name="maxConcurrentTransfers"
          label={t('admin.usage.limits.anonConcurrent')}
          value={draft.anon.maxConcurrentTransfers}
          allowNull={false}
          onChange={(v) => setAnon('maxConcurrentTransfers', v ?? 1)}
        />
        <LimitInput
          name="perLinkConcurrentTransfers"
          label={t('admin.usage.limits.perLinkConcurrent')}
          value={draft.anon.perLinkConcurrentTransfers}
          allowNull={false}
          onChange={(v) => setAnon('perLinkConcurrentTransfers', v ?? 1)}
        />
      </fieldset>
      <ErrorAlert message={error} />
      {saved && (
        <p className="fd-hint" role="status">
          {t('admin.usage.saved')}
        </p>
      )}
      <div className="fd-actions">
        <button
          type="button"
          className="fd-button fd-button--text"
          onClick={() => {
            setDraft({ ...limits.initial });
            setVersion(version + 1);
          }}
        >
          {t('admin.usage.resetInitial')}
        </button>
        <button type="submit" className="fd-button">
          {t('admin.usage.save')}
        </button>
      </div>
    </form>
  );
}

export function UsageAdmin() {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const [metrics, setMetrics] = useState<AdminMetrics | null>(null);
  const [limits, setLimits] = useState<AdminLimits | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(() => {
    Promise.all([get<AdminMetrics>('/api/admin/metrics'), get<AdminLimits>('/api/admin/limits')])
      .then(([m, l]) => {
        setMetrics(m);
        setLimits(l);
        setError(null);
      })
      .catch((e: unknown) => setError(errorMessage(e)));
  }, [errorMessage]);
  useEffect(() => {
    load();
    const timer = setInterval(load, REFRESH_MS);
    return () => clearInterval(timer);
  }, [load]);
  return (
    <>
      <section className="fd-card" aria-labelledby="usage-title" data-testid="usage-admin">
        <div className="fd-section-head">
          <h2 id="usage-title" tabIndex={-1}>
            {t('admin.usage.title')}
          </h2>
          <button type="button" className="fd-button fd-button--text" onClick={load}>
            {t('admin.usage.refresh')}
          </button>
        </div>
        <p className="fd-hint">{t('admin.usage.privacy')}</p>
        <ErrorAlert message={error} />
        {metrics && limits && <MetricsPanel metrics={metrics} limits={limits} reload={load} />}
      </section>
      <section className="fd-card" aria-labelledby="limits-title">
        <h2 id="limits-title">{t('admin.usage.limitsTitle')}</h2>
        {limits && (
          <PolicyLimitsForm
            key={JSON.stringify([limits.policy.defaults, limits.policy.global, limits.policy.anon])}
            limits={limits}
            onSaved={load}
          />
        )}
      </section>
    </>
  );
}
