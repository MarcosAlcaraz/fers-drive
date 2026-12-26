import type {
  AdminStorage,
  AdminUser,
  Invitation,
  AdminNotice,
  Notice,
  NoticeRetention,
  QuotaMode,
  StoragePolicy,
} from '@fers-drive/shared';
import { POLICY_GRACE_HOURS, policyIsStricter } from '@fers-drive/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { AdminIndex } from '../admin/AdminIndex';
import { BackupsAdmin } from '../admin/Backups';
import { PoolHealth } from '../admin/Pool';
import { ImportAdmin } from '../admin/Import';
import { UsageAdmin } from '../admin/Usage';
import { StatusAdmin } from '../admin/Status';
import { AdminSignalsProvider } from '../admin/signals';
import { api, get, post } from '../api';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Field, Spinner, useErrorMessage } from '../components/Form';

/** Enlace que se muestra una sola vez, con botón de copiar. */
function OneTimeLink({ url, label, onClose }: { url: string; label: string; onClose: () => void }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="fd-onetime" role="status">
      <p>{label}</p>
      <div className="fd-copy">
        <input
          className="fd-input"
          readOnly
          value={url}
          aria-label={label}
          data-testid="one-time-link"
          onFocus={(e) => e.target.select()}
        />
        <button
          type="button"
          className="fd-button fd-button--tonal"
          onClick={() => {
            void navigator.clipboard?.writeText(url).then(() => setCopied(true));
          }}
        >
          {copied ? t('admin.copied') : t('admin.copy')}
        </button>
        <button type="button" className="fd-button fd-button--text" onClick={onClose}>
          {t('admin.close')}
        </button>
      </div>
      <p className="fd-hint">{t('admin.oneTimeHint')}</p>
    </div>
  );
}

const formatDate = (iso: string | null, lng: string) =>
  iso ? new Date(iso).toLocaleString(lng, { dateStyle: 'medium', timeStyle: 'short' }) : '—';

function Invitations() {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [list, setList] = useState<Invitation[]>([]);
  const [created, setCreated] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [quotaGb, setQuotaGb] = useState('');
  const [busy, setBusy] = useState(false);
  const load = useCallback(() => {
    get<Invitation[]>('/api/admin/invitations').then(setList, (e) => setError(errorMessage(e)));
  }, [errorMessage]);
  useEffect(load, [load]);
  const quotaValid = quotaGb.trim() === '' || (Number(quotaGb) >= 0 && Number(quotaGb) <= 1e6);

  async function create() {
    setBusy(true);
    setError(null);
    try {
      const body: { note?: string; quotaBytes?: number } = {};
      if (note.trim()) body.note = note.trim();
      if (quotaGb.trim() !== '') body.quotaBytes = Math.round(Number(quotaGb) * GB);
      const res = await post<{ url: string }>('/api/admin/invitations', body);
      setCreated(res.url);
      setNote('');
      setQuotaGb('');
      load();
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="fd-card" aria-labelledby="inv-title">
      <h2 id="inv-title" tabIndex={-1}>
        {t('admin.invitations.title')}
      </h2>
      <p className="fd-hint">{t('admin.invitations.explain')}</p>
      <form
        className="fd-form fd-form--inline"
        onSubmit={(e) => {
          e.preventDefault();
          void create();
        }}
      >
        <Field
          label={t('admin.invitations.note')}
          value={note}
          maxLength={200}
          onChange={(e) => setNote(e.target.value)}
          hint={t('admin.invitations.noteHint')}
        />
        <Field
          label={t('admin.invitations.quota')}
          type="number"
          min={0}
          step="any"
          inputMode="decimal"
          value={quotaGb}
          onChange={(e) => setQuotaGb(e.target.value)}
          hint={t('admin.invitations.quotaHint')}
          error={quotaValid ? null : t('errors.invalid_request')}
        />
        <div className="fd-actions fd-actions--start">
          <button type="submit" className="fd-button" disabled={busy || !quotaValid}>
            {t('admin.invitations.create')}
          </button>
        </div>
      </form>
      {created && (
        <OneTimeLink
          url={created}
          label={t('admin.invitations.created')}
          onClose={() => setCreated(null)}
        />
      )}
      <ErrorAlert message={error} />
      {list.length === 0 ? (
        <p className="fd-hint">{t('admin.invitations.empty')}</p>
      ) : (
        <table className="fd-table" data-testid="invitations-table">
          <thead>
            <tr>
              <th scope="col">{t('admin.invitations.status')}</th>
              <th scope="col">{t('admin.invitations.note')}</th>
              <th scope="col">{t('admin.invitations.quotaShort')}</th>
              <th scope="col">{t('admin.invitations.created_at')}</th>
              <th scope="col">{t('admin.invitations.expires')}</th>
              <th scope="col">
                <span className="fd-visually-hidden">{t('admin.actions')}</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {list.map((inv) => (
              <tr key={inv.id} data-testid="invitation-row" data-status={inv.status}>
                <td>
                  <span className="fd-badge" data-status={inv.status}>
                    {t(`admin.invitations.${inv.status}`)}
                  </span>
                  {inv.username && (
                    <span className="fd-hint" data-testid="invitation-user">
                      {' '}
                      {t('admin.invitations.usedBy', { username: inv.username })}
                    </span>
                  )}
                </td>
                <td>{inv.note ?? '—'}</td>
                <td>
                  {inv.quotaBytes === null
                    ? t('admin.invitations.quotaDefault')
                    : `${(inv.quotaBytes / GB).toLocaleString(i18n.language)} GB`}
                </td>
                <td>{formatDate(inv.createdAt, i18n.language)}</td>
                <td>
                  {formatDate(inv.status === 'used' ? inv.usedAt : inv.expiresAt, i18n.language)}
                </td>
                <td className="fd-table__actions">
                  {inv.status === 'active' && (
                    <button
                      type="button"
                      className="fd-button fd-button--text"
                      onClick={() =>
                        void api('DELETE', `/api/admin/invitations/${inv.id}`).then(load, (e) =>
                          setError(errorMessage(e)),
                        )
                      }
                    >
                      {t('admin.invitations.revoke')}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

/** Reinicio con doble confirmación: nombre de usuario tecleado + contraseña y TOTP del admin. */
function ResetDialog({
  user,
  onClose,
  onDone,
}: {
  user: AdminUser;
  onClose: () => void;
  onDone: (url: string) => void;
}) {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const ref = useRef<HTMLDialogElement>(null);
  const [confirm, setConfirm] = useState('');
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal?.();
    return () => dialog?.close?.();
  }, []);
  return (
    <dialog ref={ref} className="fd-dialog" aria-labelledby="reset-title" onCancel={onClose}>
      <form
        className="fd-form"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          void (async () => {
            try {
              const authKey = await flows.reauthKey(password);
              const res = await post<{ url: string }>(`/api/admin/users/${user.id}/reset`, {
                confirmUsername: confirm,
                authKey,
                totpCode: code,
              });
              onDone(res.url);
            } catch (err) {
              setError(errorMessage(err));
            } finally {
              setBusy(false);
            }
          })();
        }}
      >
        <h2 id="reset-title">{t('admin.reset.title', { username: user.username })}</h2>
        <p className="fd-alert">{t('admin.reset.warning')}</p>
        <Field
          label={t('admin.reset.typeUsername', { username: user.username })}
          value={confirm}
          autoComplete="off"
          onChange={(e) => setConfirm(e.target.value)}
          required
        />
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
          <button type="button" className="fd-button fd-button--text" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button
            type="submit"
            className="fd-button fd-button--danger"
            disabled={
              busy ||
              confirm.trim().toLowerCase() !== user.username ||
              code.length !== 6 ||
              !password
            }
          >
            {t('admin.reset.submit')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

function Users() {
  const { t, i18n } = useTranslation();
  const { me } = useAuth();
  const errorMessage = useErrorMessage();
  const [list, setList] = useState<AdminUser[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [resetting, setResetting] = useState<AdminUser | null>(null);
  const [setupLink, setSetupLink] = useState<{ username: string; url: string } | null>(null);
  const load = useCallback(() => {
    get<AdminUser[]>('/api/admin/users').then(setList, (e) => setError(errorMessage(e)));
  }, [errorMessage]);
  useEffect(load, [load]);
  const action = (url: string) => void post(url).then(load, (e) => setError(errorMessage(e)));

  return (
    <section className="fd-card" aria-labelledby="users-title">
      <h2 id="users-title" tabIndex={-1}>
        {t('admin.users.title')}
      </h2>
      {setupLink && (
        <OneTimeLink
          url={setupLink.url}
          label={t('admin.reset.done', { username: setupLink.username })}
          onClose={() => setSetupLink(null)}
        />
      )}
      <ErrorAlert message={error} />
      <table className="fd-table">
        <thead>
          <tr>
            <th scope="col">{t('fields.username')}</th>
            <th scope="col">{t('admin.users.role')}</th>
            <th scope="col">{t('admin.users.status')}</th>
            <th scope="col">{t('admin.users.totp')}</th>
            <th scope="col">{t('admin.users.created')}</th>
            <th scope="col">
              <span className="fd-visually-hidden">{t('admin.actions')}</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {list.map((user) => (
            <tr key={user.id} data-username={user.username}>
              <td>{user.username}</td>
              <td>{t(`admin.users.roles.${user.role}`)}</td>
              <td>
                <span className="fd-badge" data-status={user.status}>
                  {t(`admin.users.statuses.${user.status}`)}
                </span>
              </td>
              <td>{user.totpEnabled ? t('admin.users.yes') : t('admin.users.no')}</td>
              <td>{formatDate(user.createdAt, i18n.language)}</td>
              <td className="fd-table__actions">
                {user.id !== me?.id && (
                  <>
                    {user.status === 'active' && (
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => action(`/api/admin/users/${user.id}/disable`)}
                      >
                        {t('admin.users.disable')}
                      </button>
                    )}
                    {user.status === 'disabled' && (
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => action(`/api/admin/users/${user.id}/enable`)}
                      >
                        {t('admin.users.enable')}
                      </button>
                    )}
                    {user.totpEnabled && (
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => action(`/api/admin/users/${user.id}/remove-totp`)}
                      >
                        {t('admin.users.removeTotp')}
                      </button>
                    )}
                    {user.status !== 'pending_setup' && (
                      <button
                        type="button"
                        className="fd-button fd-button--text fd-danger"
                        onClick={() => setResetting(user)}
                      >
                        {t('admin.users.reset')}
                      </button>
                    )}
                  </>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      {resetting && (
        <ResetDialog
          user={resetting}
          onClose={() => setResetting(null)}
          onDone={(url) => {
            setSetupLink({ username: resetting.username, url });
            setResetting(null);
            load();
          }}
        />
      )}
    </section>
  );
}

function NoticeEditor() {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [retention, setRetention] = useState<NoticeRetention | null>(null);
  const [es, setEs] = useState('');
  const [en, setEn] = useState('');
  const [message, setMessage] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    get<AdminNotice>('/api/admin/notice').then(
      (n) => {
        setNotice(n);
        setRetention(n.retention ?? null);
        setEs(n.es);
        setEn(n.en);
      },
      (e) => setError(errorMessage(e)),
    );
  }, [errorMessage]);
  return (
    <section className="fd-card" aria-labelledby="notice-edit-title">
      <h2 id="notice-edit-title" tabIndex={-1}>
        {t('admin.notice.title')}
      </h2>
      <p className="fd-hint">{t('admin.notice.explain', { version: notice?.version ?? 1 })}</p>
      {retention && (
        <p className="fd-hint" data-testid="notice-retention">
          {t('admin.notice.retention', {
            audit: retention.auditLogDays,
            backups:
              retention.backupDbDays === null
                ? t('admin.notice.retentionNoBackups')
                : t(
                    retention.backupConfigured
                      ? 'admin.notice.retentionBackups'
                      : 'admin.notice.retentionBackupsNoDestination',
                    { days: retention.backupDbDays },
                  ),
          })}
        </p>
      )}
      <form
        className="fd-form"
        onSubmit={(e) => {
          e.preventDefault();
          setMessage(null);
          setError(null);
          void api<Notice>('PUT', '/api/admin/notice', { es, en }).then(
            (n) => {
              setNotice(n);
              setMessage(t('admin.notice.saved', { version: n.version }));
            },
            (err) => setError(errorMessage(err)),
          );
        }}
      >
        <label className="fd-form-field">
          <span>{t('admin.notice.es')}</span>
          <textarea
            className="fd-input fd-textarea"
            value={es}
            onChange={(e) => setEs(e.target.value)}
            maxLength={8000}
            required
            lang="es"
          />
        </label>
        <label className="fd-form-field">
          <span>{t('admin.notice.en')}</span>
          <textarea
            className="fd-input fd-textarea"
            value={en}
            onChange={(e) => setEn(e.target.value)}
            maxLength={8000}
            required
            lang="en"
          />
        </label>
        <ErrorAlert message={error} />
        {message && (
          <p className="fd-success" role="status">
            {message}
          </p>
        )}
        <div className="fd-actions">
          <button type="submit" className="fd-button" disabled={!notice}>
            {t('admin.notice.save')}
          </button>
        </div>
      </form>
    </section>
  );
}

const GB = 1e9;
const formatGb = (bytes: number | null, lng: string) =>
  bytes === null ? '—' : `${(bytes / GB).toLocaleString(lng, { maximumFractionDigits: 2 })} GB`;

type StorageUser = AdminStorage['users'][number];

/** Cuota de un usuario editable en línea: la de su rol, sin límite o propia (en GB). */
function QuotaEditor({ user, onSaved }: { user: StorageUser; onSaved: () => void }) {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const [mode, setMode] = useState<QuotaMode>(user.quotaMode);
  const [gb, setGb] = useState(
    user.quotaCustomBytes !== null ? String(user.quotaCustomBytes / GB) : '20',
  );
  const [error, setError] = useState<string | null>(null);
  const dirty =
    mode !== user.quotaMode ||
    (mode === 'custom' && Math.round(Number(gb) * GB) !== user.quotaCustomBytes);
  return (
    <form
      className="fd-quota-editor"
      data-testid="quota-editor"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        api('PUT', `/api/admin/users/${user.id}/quota`, {
          mode,
          ...(mode === 'custom' ? { bytes: Math.round(Number(gb) * GB) } : {}),
        }).then(onSaved, (err) => setError(errorMessage(err)));
      }}
    >
      <select
        className="fd-input"
        aria-label={t('admin.storage.quotaFor', { username: user.username })}
        value={mode}
        onChange={(e) => setMode(e.target.value as QuotaMode)}
      >
        <option value="default">
          {user.role === 'admin'
            ? t('admin.storage.quotaDefaultAdmin')
            : t('admin.storage.quotaDefault')}
        </option>
        <option value="unlimited">{t('admin.storage.quotaUnlimited')}</option>
        <option value="custom">{t('admin.storage.quotaCustom')}</option>
      </select>
      {mode === 'custom' && (
        <input
          className="fd-input fd-quota-editor__gb"
          type="number"
          min="0"
          step="any"
          required
          aria-label={t('admin.storage.quotaGb', { username: user.username })}
          value={gb}
          onChange={(e) => setGb(e.target.value)}
        />
      )}
      {dirty && (
        <button type="submit" className="fd-button fd-button--text">
          {t('admin.storage.saveQuota')}
        </button>
      )}
      {error && (
        <span className="fd-field-error" role="alert">
          {error}
        </span>
      )}
    </form>
  );
}

/** Política: cuota por defecto, retención de versiones y de la papelera. */
/**
 * Confirmación de una política más estricta: explica el efecto (borrado irreversible tras la
 * gracia) y pide la contraseña y el TOTP del admin, como el reinicio de cuenta.
 */
function StricterPolicyDialog({
  changes,
  onClose,
  onConfirm,
}: {
  changes: string[];
  onClose: () => void;
  onConfirm: (reauth: { authKey: string; totpCode: string }) => Promise<void>;
}) {
  const { t } = useTranslation();
  const errorMessage = useErrorMessage();
  const ref = useRef<HTMLDialogElement>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (dialog && !dialog.open) dialog.showModal?.();
    return () => dialog?.close?.();
  }, []);
  return (
    <dialog
      ref={ref}
      className="fd-dialog"
      aria-labelledby="stricter-title"
      data-testid="stricter-policy-dialog"
      onCancel={onClose}
    >
      <form
        className="fd-form"
        onSubmit={(e) => {
          e.preventDefault();
          setBusy(true);
          setError(null);
          void (async () => {
            try {
              const authKey = await flows.reauthKey(password);
              await onConfirm({ authKey, totpCode: code });
            } catch (err) {
              setError(errorMessage(err));
            } finally {
              setBusy(false);
            }
          })();
        }}
      >
        <h2 id="stricter-title">{t('admin.storage.stricterTitle')}</h2>
        <p className="fd-alert">
          {t('admin.storage.stricterWarning', { hours: POLICY_GRACE_HOURS })}
        </p>
        <p>{t('admin.storage.stricterChanges')}</p>
        <ul>
          {changes.map((c) => (
            <li key={c}>{c}</li>
          ))}
        </ul>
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
          <button type="button" className="fd-button fd-button--text" onClick={onClose}>
            {t('admin.cancel')}
          </button>
          <button
            type="submit"
            className="fd-button fd-button--danger"
            disabled={busy || code.length !== 6 || !password}
          >
            {t('admin.storage.stricterSubmit')}
          </button>
        </div>
      </form>
    </dialog>
  );
}

export function PolicyForm({
  policy,
  graceUntil,
  onSaved,
}: {
  policy: StoragePolicy;
  graceUntil: string | null;
  onSaved: () => void;
}) {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [quotaMode, setQuotaMode] = useState<'unlimited' | 'limited'>(
    policy.defaultQuotaBytes === null ? 'unlimited' : 'limited',
  );
  const [quotaGb, setQuotaGb] = useState(
    policy.defaultQuotaBytes === null ? '20' : String(policy.defaultQuotaBytes / GB),
  );
  const [keepCount, setKeepCount] = useState(String(policy.versionKeepCount));
  const [keepDays, setKeepDays] = useState(String(policy.versionKeepDays));
  const [trashDays, setTrashDays] = useState(String(policy.trashRetentionDays));
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [confirming, setConfirming] = useState<StoragePolicy | null>(null);

  const save = async (next: StoragePolicy, reauth?: { authKey: string; totpCode: string }) => {
    await api('PUT', '/api/admin/storage/policy', { ...next, ...reauth });
    setConfirming(null);
    setSaved(true);
    onSaved();
  };
  const stricterChanges = (next: StoragePolicy): string[] => {
    const out: string[] = [];
    const line = (key: string, from: number, to: number) =>
      out.push(`${t(`admin.storage.${key}`)}: ${from} → ${to}`);
    if (next.versionKeepCount < policy.versionKeepCount) {
      line('versionKeepCount', policy.versionKeepCount, next.versionKeepCount);
    }
    if (next.versionKeepDays < policy.versionKeepDays) {
      line('versionKeepDays', policy.versionKeepDays, next.versionKeepDays);
    }
    if (next.trashRetentionDays < policy.trashRetentionDays) {
      line('trashRetentionDays', policy.trashRetentionDays, next.trashRetentionDays);
    }
    return out;
  };

  return (
    <>
      <form
        className="fd-form"
        data-testid="policy-form"
        onSubmit={(e) => {
          e.preventDefault();
          setError(null);
          setSaved(false);
          const next: StoragePolicy = {
            defaultQuotaBytes: quotaMode === 'unlimited' ? null : Math.round(Number(quotaGb) * GB),
            versionKeepCount: Number(keepCount),
            versionKeepDays: Number(keepDays),
            trashRetentionDays: Number(trashDays),
          };
          if (policyIsStricter(policy, next)) {
            setConfirming(next);
            return;
          }
          save(next).catch((err: unknown) => setError(errorMessage(err)));
        }}
      >
        <h3>{t('admin.storage.policy')}</h3>
        <div className="fd-form-field">
          <label htmlFor="policy-quota-mode">{t('admin.storage.defaultQuotaMode')}</label>
          <select
            id="policy-quota-mode"
            className="fd-input"
            value={quotaMode}
            onChange={(e) => setQuotaMode(e.target.value as 'unlimited' | 'limited')}
          >
            <option value="limited">{t('admin.storage.defaultQuotaLimited')}</option>
            <option value="unlimited">{t('admin.storage.quotaUnlimited')}</option>
          </select>
        </div>
        {quotaMode === 'limited' && (
          <Field
            label={t('admin.storage.defaultQuota')}
            hint={t('admin.storage.defaultQuotaHint')}
            type="number"
            min="0.001"
            step="any"
            required
            value={quotaGb}
            onChange={(e) => setQuotaGb(e.target.value)}
          />
        )}
        <Field
          label={t('admin.storage.versionKeepCount')}
          type="number"
          min="1"
          max="1000"
          step="1"
          required
          value={keepCount}
          onChange={(e) => setKeepCount(e.target.value)}
        />
        <Field
          label={t('admin.storage.versionKeepDays')}
          type="number"
          min="0"
          max="3650"
          step="1"
          required
          value={keepDays}
          onChange={(e) => setKeepDays(e.target.value)}
        />
        <Field
          label={t('admin.storage.trashRetentionDays')}
          type="number"
          min="1"
          max="3650"
          step="1"
          required
          value={trashDays}
          onChange={(e) => setTrashDays(e.target.value)}
        />
        <p className="fd-hint">{t('admin.storage.policyHint')}</p>
        {graceUntil && (
          <p className="fd-hint" data-testid="policy-grace" role="status">
            {t('admin.storage.graceUntil', {
              date: new Date(graceUntil).toLocaleString(i18n.language),
            })}
          </p>
        )}
        <ErrorAlert message={error} />
        <div className="fd-actions fd-actions--start">
          <button type="submit" className="fd-button fd-button--tonal">
            {t('admin.storage.savePolicy')}
          </button>
          {saved && <span role="status">{t('admin.storage.saved')}</span>}
        </div>
      </form>
      {confirming && (
        <StricterPolicyDialog
          changes={stricterChanges(confirming)}
          onClose={() => setConfirming(null)}
          onConfirm={(reauth) => save(confirming, reauth)}
        />
      )}
    </>
  );
}

/** Almacenamiento: destinos, espacio, límites y uso por usuario (sin nombres de archivos). */
function StorageAdmin() {
  const { t, i18n } = useTranslation();
  const errorMessage = useErrorMessage();
  const [data, setData] = useState<AdminStorage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const { me } = useAuth();
  const [maxGb, setMaxGb] = useState('');
  const [minFreeGb, setMinFreeGb] = useState('');
  const [name, setName] = useState('');
  const [path, setPath] = useState('');
  const load = useCallback(() => {
    get<AdminStorage>('/api/admin/storage').then(
      (res) => {
        setData(res);
        // El panel se refresca solo mientras corre un trabajo: no pisar lo que se esté editando.
        setMaxGb((v) => (v === '' ? String(res.limits.maxBytes / GB) : v));
        setMinFreeGb((v) => (v === '' ? String(res.limits.minFreeBytes / GB) : v));
      },
      (e) => setError(errorMessage(e)),
    );
  }, [errorMessage]);
  useEffect(load, [load]);
  const lng = i18n.language;

  return (
    <section className="fd-card" aria-labelledby="storage-title" data-testid="admin-storage">
      <h2 id="storage-title" tabIndex={-1}>
        {t('admin.storage.title')}
      </h2>
      <p className="fd-hint">{t('admin.storage.explain')}</p>
      <ErrorAlert message={error} />
      {data && (
        <>
          <p>
            {t('admin.storage.used')}:{' '}
            <strong data-testid="storage-used">
              {formatGb(data.usedBytes, lng)} / {formatGb(data.limits.maxBytes, lng)}
            </strong>
          </p>
          <PoolHealth data={data} onChanged={load} />
          <form
            className="fd-form"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              post('/api/admin/storage/targets', {
                name: name.trim(),
                rootPath: path.trim(),
                poolMember: false,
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
            <h3>{t('admin.storage.addTarget')}</h3>
            <p className="fd-hint">{t('admin.storage.addHint')}</p>
            <p className="fd-hint">{t('admin.pool.addIsolatedHint')}</p>
            <Field
              label={t('admin.storage.name')}
              value={name}
              maxLength={64}
              required
              onChange={(e) => setName(e.target.value)}
            />
            <Field
              label={t('admin.storage.path')}
              value={path}
              maxLength={4096}
              required
              onChange={(e) => setPath(e.target.value)}
            />
            <div className="fd-actions fd-actions--start">
              <button type="submit" className="fd-button fd-button--tonal">
                {t('admin.storage.addTarget')}
              </button>
            </div>
          </form>
          <form
            className="fd-form"
            onSubmit={(e) => {
              e.preventDefault();
              setError(null);
              setSaved(false);
              api('PUT', '/api/admin/storage/limits', {
                maxBytes: Math.round(Number(maxGb) * GB),
                minFreeBytes: Math.round(Number(minFreeGb) * GB),
              }).then(
                () => {
                  setSaved(true);
                  load();
                },
                (err) => setError(errorMessage(err)),
              );
            }}
          >
            <h3>{t('admin.storage.limits')}</h3>
            <Field
              label={t('admin.storage.maxBytes')}
              type="number"
              min="0.001"
              step="any"
              value={maxGb}
              required
              onChange={(e) => setMaxGb(e.target.value)}
            />
            <Field
              label={t('admin.storage.minFree')}
              type="number"
              min="0"
              step="any"
              value={minFreeGb}
              required
              onChange={(e) => setMinFreeGb(e.target.value)}
            />
            <div className="fd-actions fd-actions--start">
              <button type="submit" className="fd-button fd-button--tonal">
                {t('admin.storage.saveLimits')}
              </button>
              {saved && <span role="status">{t('admin.storage.saved')}</span>}
            </div>
          </form>
          <PolicyForm
            key={JSON.stringify(data.policy)}
            policy={data.policy}
            graceUntil={data.policyGraceUntil}
            onSaved={load}
          />
          <h3>{t('admin.storage.users')}</h3>
          <table className="fd-table">
            <thead>
              <tr>
                <th scope="col">{t('admin.storage.user')}</th>
                <th scope="col">{t('admin.storage.used')}</th>
                <th scope="col">{t('admin.storage.quota')}</th>
                <th scope="col">{t('admin.storage.nodes')}</th>
                <th scope="col">{t('admin.storage.pending')}</th>
              </tr>
            </thead>
            <tbody>
              {data.users.map((u) => (
                <tr key={u.id} data-storage-user={u.username}>
                  <td>{u.username}</td>
                  <td data-testid="storage-user-used">
                    {formatGb(u.usedBytes, lng)}
                    {u.quotaBytes !== null && u.quotaBytes > 0 && (
                      <span className="fd-hint">
                        {' '}
                        ({Math.round((u.usedBytes / u.quotaBytes) * 100)} %)
                      </span>
                    )}
                  </td>
                  <td>
                    <span className="fd-hint" data-testid="storage-user-quota">
                      {u.quotaBytes === null
                        ? t('admin.storage.quotaUnlimited')
                        : formatGb(u.quotaBytes, lng)}
                    </span>
                    <QuotaEditor
                      key={`${u.quotaMode}:${u.quotaCustomBytes}`}
                      user={u}
                      onSaved={load}
                    />
                  </td>
                  <td>{u.nodes}</td>
                  <td>
                    {u.uploads > 0 ? `${u.uploads} · ${formatGb(u.pendingBytes, lng)}` : '—'}
                    {u.uploads > 0 && u.id !== me?.id && (
                      <button
                        type="button"
                        className="fd-button fd-button--text"
                        onClick={() => {
                          if (
                            !window.confirm(
                              t('admin.storage.cancelUploadsConfirm', { username: u.username }),
                            )
                          ) {
                            return;
                          }
                          setNotice(null);
                          post<{ cancelled: number }>(
                            `/api/admin/users/${u.id}/uploads/cancel`,
                          ).then(
                            (res) => {
                              setNotice(
                                t('admin.storage.uploadsCancelled', { count: res.cancelled }),
                              );
                              load();
                            },
                            (e) => setError(errorMessage(e)),
                          );
                        }}
                      >
                        {t('admin.storage.cancelUploads')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {notice && <p role="status">{notice}</p>}
        </>
      )}
    </section>
  );
}

export function AdminPage() {
  const { t } = useTranslation();
  const { me } = useAuth();
  if (me && !me.totpEnabled) {
    return (
      <section className="fd-card">
        <h1>{t('admin.title')}</h1>
        <p role="alert">{t('settings.totp.adminMissing')}</p>
      </section>
    );
  }
  return <AdminPanel />;
}

/** Panel con su índice de secciones (change 23): columna a la izquierda o pestañas en el móvil. */
function AdminPanel() {
  const { t } = useTranslation();
  // Elemento (no ref) para que el índice monte sus observadores cuando ya existe el contenido.
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  return (
    <AdminSignalsProvider>
      <div className="fd-admin">
        <AdminIndex content={content} />
        <div className="fd-stack fd-admin__content" ref={setContent}>
          <h1 className="fd-page-title">{t('admin.title')}</h1>
          <StatusAdmin />
          <Invitations />
          <Users />
          <UsageAdmin />
          <StorageAdmin />
          <BackupsAdmin />
          <ImportAdmin />
          <NoticeEditor />
          <div data-admin-end aria-hidden="true" />
        </div>
      </div>
    </AdminSignalsProvider>
  );
}
