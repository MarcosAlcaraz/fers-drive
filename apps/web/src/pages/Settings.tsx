import type { ActiveSession } from '@fers-drive/shared';
import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { api, get, post } from '../api';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Field, Spinner, useErrorMessage } from '../components/Form';
import { NewPasswordFields } from '../components/PasswordFields';
import { RecoveryKeyStep } from '../components/RecoveryKeyStep';
import { TotpSetup } from '../components/TotpSetup';
import type { KeyHandle } from '../crypto/protocol';
import { clearLocalData, isLocalDataKept } from '../drive/localVault';
import { forgetRollbackReferences } from '../drive/epochMarks';
import { useInstance } from '../instance';

function useAction() {
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const run = async (fn: () => Promise<string | void>) => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const message = await fn();
      if (message) setDone(message);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, done, run };
}

function Done({ message }: { message: string | null }) {
  if (!message) return null;
  return (
    <p className="fd-success" role="status">
      {message}
    </p>
  );
}

function ChangePassword() {
  const { t } = useTranslation();
  const { me } = useAuth();
  const instance = useInstance();
  const [current, setCurrent] = useState('');
  const [next, setNext] = useState<string | null>(null);
  const [formKey, setFormKey] = useState(0);
  const onNext = useCallback((value: string | null) => setNext(value), []);
  const { busy, error, done, run } = useAction();
  return (
    <section className="fd-card" aria-labelledby="pw-title">
      <h2 id="pw-title">{t('settings.password.title')}</h2>
      <form
        key={formKey}
        className="fd-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!next) return;
          void run(async () => {
            await flows.changePassword(current, next);
            setCurrent('');
            setFormKey((k) => k + 1);
            return t('settings.password.done');
          });
        }}
      >
        <Field
          label={t('settings.password.current')}
          type="password"
          autoComplete="current-password"
          value={current}
          onChange={(e) => setCurrent(e.target.value)}
          required
        />
        <NewPasswordFields
          userInputs={[me?.username ?? '', instance.brand.name]}
          onChange={onNext}
        />
        <ErrorAlert message={error} />
        <Done message={done} />
        {busy && <Spinner label={t('settings.working')} />}
        <div className="fd-actions">
          <button type="submit" className="fd-button" disabled={busy || !next || !current}>
            {t('settings.password.submit')}
          </button>
        </div>
      </form>
    </section>
  );
}

function RecoveryKey() {
  const { t } = useTranslation();
  const { me } = useAuth();
  const instance = useInstance();
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState<{ rk: KeyHandle; recoveryKey: string } | null>(null);
  const { busy, error, done, run } = useAction();
  return (
    <section className="fd-card" aria-labelledby="rk-title">
      <h2 id="rk-title">{t('settings.recovery.title')}</h2>
      {!pending ? (
        <form
          className="fd-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => setPending(await flows.newRecoveryKey()));
          }}
        >
          <p>{t('settings.recovery.explain')}</p>
          <Field
            label={t('fields.password')}
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <Done message={done} />
          <div className="fd-actions">
            <button
              type="submit"
              className="fd-button fd-button--tonal"
              disabled={busy || !password}
            >
              {t('settings.recovery.generate')}
            </button>
          </div>
        </form>
      ) : (
        <>
          <RecoveryKeyStep
            recoveryKey={pending.recoveryKey}
            username={me?.username ?? ''}
            appName={instance.brand.name}
            confirmLabel={t('settings.recovery.save')}
            onConfirmed={() =>
              void run(async () => {
                await flows.rotateRecoveryKey(password, pending.rk);
                setPending(null);
                setPassword('');
                return t('settings.recovery.done');
              })
            }
          />
          <ErrorAlert message={error} />
          {busy && <Spinner label={t('settings.working')} />}
        </>
      )}
    </section>
  );
}

function TwoFactor() {
  const { t } = useTranslation();
  const { me, refresh } = useAuth();
  const [setup, setSetup] = useState<{ secret: string; uri: string } | null>(null);
  const [password, setPassword] = useState('');
  const [code, setCode] = useState('');
  const { busy, error, done, run } = useAction();
  if (!me) return null;
  const isAdmin = me.role === 'admin';
  return (
    <section className="fd-card" aria-labelledby="totp-title">
      <h2 id="totp-title">{t('settings.totp.title')}</h2>
      {me.totpEnabled ? (
        isAdmin ? (
          <p>{t('settings.totp.adminRequired')}</p>
        ) : (
          <form
            className="fd-form"
            onSubmit={(e) => {
              e.preventDefault();
              void run(async () => {
                const authKey = await flows.reauthKey(password);
                await post('/api/me/totp/disable', { authKey, code });
                await refresh();
                setPassword('');
                setCode('');
                return t('settings.totp.disabled');
              });
            }}
          >
            <p>{t('settings.totp.enabled')}</p>
            <Field
              label={t('fields.password')}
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
            <Done message={done} />
            <div className="fd-actions">
              <button type="submit" className="fd-button fd-button--danger" disabled={busy}>
                {t('settings.totp.disable')}
              </button>
            </div>
          </form>
        )
      ) : setup ? (
        <TotpSetup
          secret={setup.secret}
          uri={setup.uri}
          busy={busy}
          error={error}
          submitLabel={t('settings.totp.enable')}
          onSubmit={(value) =>
            void run(async () => {
              await post('/api/me/totp/enable', { code: value });
              setSetup(null);
              await refresh();
              return t('settings.totp.enabledDone');
            })
          }
        />
      ) : (
        <form
          className="fd-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => {
              const authKey = await flows.reauthKey(password);
              setSetup(await post('/api/me/totp/begin', { authKey }));
              setPassword('');
            });
          }}
        >
          <p>{isAdmin ? t('settings.totp.adminMissing') : t('settings.totp.optional')}</p>
          <Field
            label={t('fields.password')}
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <Done message={done} />
          <ErrorAlert message={error} />
          <div className="fd-actions fd-actions--start">
            <button type="submit" className="fd-button" disabled={busy}>
              {t('settings.totp.start')}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}

function Sessions() {
  const { t, i18n } = useTranslation();
  const { logout } = useAuth();
  const navigate = useNavigate();
  const errorMessage = useErrorMessage();
  const { busy, error, run } = useAction();
  const [list, setList] = useState<ActiveSession[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const load = useCallback(() => {
    get<ActiveSession[]>('/api/me/sessions').then(setList, (e) => setLoadError(errorMessage(e)));
  }, [errorMessage]);
  useEffect(load, [load]);
  const date = (iso: string) =>
    new Date(iso).toLocaleString(i18n.language, { dateStyle: 'medium', timeStyle: 'short' });
  return (
    <section className="fd-card" aria-labelledby="sessions-title">
      <h2 id="sessions-title">{t('settings.sessions.title')}</h2>
      <p>{t('settings.sessions.explain')}</p>
      <ErrorAlert message={error ?? loadError} />
      {list && (
        <ul className="fd-session-list" data-testid="session-list">
          {list.map((s) => (
            <li key={s.id} className="fd-session" data-current={s.current || undefined}>
              <div>
                <strong>{s.label ?? t('settings.sessions.unknownDevice')}</strong>
                {s.current && <span className="fd-badge">{t('settings.sessions.current')}</span>}
                <div className="fd-hint">
                  {t('settings.sessions.lastSeen', { date: date(s.lastSeen) })} ·{' '}
                  {t('settings.sessions.started', { date: date(s.createdAt) })}
                  {s.remember ? ` · ${t('settings.sessions.remembered')}` : ''}
                </div>
              </div>
              {!s.current && (
                <button
                  type="button"
                  className="fd-button fd-button--text"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await api('DELETE', `/api/me/sessions/${s.id}`);
                      load();
                    })
                  }
                >
                  {t('settings.sessions.close')}
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      <div className="fd-actions fd-actions--start">
        <button
          type="button"
          className="fd-button fd-button--danger"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await logout(true);
              navigate('/login', { replace: true });
            })
          }
        >
          {t('settings.sessions.logoutAll')}
        </button>
      </div>
    </section>
  );
}

/** Datos locales cifrados de la búsqueda y Recientes (change 12): borrarlos de este navegador. */
function LocalData() {
  const { t } = useTranslation();
  const { me } = useAuth();
  const { busy, error, done, run } = useAction();
  const kept = me ? isLocalDataKept(me.id) : false;
  return (
    <section className="fd-card" aria-labelledby="local-title" data-testid="local-data">
      <h2 id="local-title">{t('settings.localData.title')}</h2>
      <p>{kept ? t('settings.localData.kept') : t('settings.localData.notKept')}</p>
      <ErrorAlert message={error} />
      <Done message={done} />
      <div className="fd-actions fd-actions--start">
        <button
          type="button"
          className="fd-button fd-button--tonal"
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await clearLocalData();
              return t('settings.localData.cleared');
            })
          }
        >
          {t('settings.localData.clear')}
        </button>
        <button
          type="button"
          className="fd-button fd-button--text"
          disabled={busy}
          data-testid="forget-rollback"
          onClick={() => {
            // Solo tras una restauración anunciada por el administrador (D-032): reabre la ventana
            // de reversión de este dispositivo.
            if (!window.confirm(t('settings.localData.forgetRollbackConfirm'))) return;
            void run(async () => {
              forgetRollbackReferences();
              return t('settings.localData.forgotRollback');
            });
          }}
        >
          {t('settings.localData.forgetRollback')}
        </button>
      </div>
    </section>
  );
}

export function SettingsPage() {
  const { t } = useTranslation();
  return (
    <div className="fd-stack">
      <h1 className="fd-page-title">{t('settings.title')}</h1>
      <ChangePassword />
      <TwoFactor />
      <RecoveryKey />
      <Sessions />
      <LocalData />
    </div>
  );
}
