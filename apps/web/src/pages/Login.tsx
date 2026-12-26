import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Field, Spinner, useErrorMessage } from '../components/Form';
import { Turnstile } from '../components/Turnstile';
import { useAuthConfig } from '../instance';
import { NativeLogin } from '../native/NativeLogin';
import { NATIVE_LOGIN } from '../native/bridge';
import { useNative } from '../native/useNative';
import { useMaintenanceText } from '../components/Maintenance';

/** Dentro de la app Android que tiene pantalla propia, se usa esa; si no, el formulario. */
export function LoginPage() {
  const { t } = useTranslation();
  const { expired } = useAuth();
  const native = useNative();
  const [form, setForm] = useState(false);
  const showForm = useCallback(() => setForm(true), []);
  if (native?.features.includes(NATIVE_LOGIN) && !form) {
    return (
      <NativeLogin access={{ mode: 'login', expired }} title={t('login.title')} onForm={showForm} />
    );
  }
  return <LoginForm />;
}

function LoginForm() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const auth = useAuth();
  const config = useAuthConfig();
  const errorMessage = useErrorMessage();
  const maintenanceText = useMaintenanceText();
  const [step, setStep] = useState<'credentials' | 'totp'>('credentials');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [remember, setRemember] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [turnstile, setTurnstile] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  const onToken = useCallback((token: string | null) => setTurnstile(token), []);

  async function done() {
    await auth.refresh();
    navigate('/', { replace: true });
  }

  async function submitCredentials() {
    setBusy(true);
    setError(null);
    try {
      const stage = await flows.login({
        username: username.trim().toLowerCase(),
        password,
        remember,
        turnstile: turnstile ?? undefined,
      });
      setPassword('');
      if (stage === 'pending_totp') setStep('totp');
      else await done();
    } catch (e) {
      setError(errorMessage(e));
      setTurnstileKey((k) => k + 1);
      setTurnstile(null);
    } finally {
      setBusy(false);
    }
  }

  async function submitCode() {
    setBusy(true);
    setError(null);
    try {
      await flows.submitTotp(code);
      await done();
    } catch (e) {
      setError(errorMessage(e));
      if ((e as { code?: string }).code === 'unauthorized') setStep('credentials');
    } finally {
      setBusy(false);
    }
  }

  const needsTurnstile = Boolean(config?.turnstileSiteKey);
  return (
    <section className="fd-card fd-auth" aria-labelledby="login-title">
      <h1 id="login-title">{t('login.title')}</h1>
      {(config?.maintenance?.active || auth.maintenance) && (
        <p className="fd-notice" role="status" data-testid="login-maintenance">
          <strong>{t('maintenance.title')}.</strong>{' '}
          {maintenanceText(config?.maintenance?.message ?? auth.maintenance?.message ?? null)}{' '}
          {t('maintenance.adminOnly')}
        </p>
      )}
      {auth.expired && step === 'credentials' && (
        <p className="fd-notice" role="status">
          {t('login.expired')}
        </p>
      )}
      {step === 'credentials' ? (
        <form
          className="fd-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCredentials();
          }}
        >
          <Field
            label={t('fields.username')}
            autoComplete="username"
            autoCapitalize="none"
            spellCheck={false}
            value={username}
            onChange={(e) => setUsername(e.target.value)}
            required
            autoFocus
          />
          <Field
            label={t('fields.password')}
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
          <label className="fd-check">
            <input
              type="checkbox"
              checked={remember}
              onChange={(e) => setRemember(e.target.checked)}
            />
            {t('login.remember')}
          </label>
          <Turnstile
            action="login"
            key={turnstileKey}
            siteKey={config?.turnstileSiteKey ?? null}
            origin={config?.turnstileOrigin ?? null}
            onToken={onToken}
          />
          <ErrorAlert message={error} />
          {busy && <Spinner label={t('login.working')} />}
          <div className="fd-actions">
            <Link to="/recover" className="fd-link">
              {t('login.forgot')}
            </Link>
            <button
              type="submit"
              className="fd-button"
              disabled={busy || (needsTurnstile && !turnstile)}
            >
              {t('login.submit')}
            </button>
          </div>
        </form>
      ) : (
        <form
          className="fd-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitCode();
          }}
        >
          <p>{t('login.totpExplain')}</p>
          <Field
            label={t('totp.code')}
            inputMode="numeric"
            autoComplete="one-time-code"
            pattern="\d{6}"
            maxLength={6}
            value={code}
            onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
            required
            autoFocus
          />
          <ErrorAlert message={error} />
          {busy && <Spinner label={t('login.working')} />}
          <div className="fd-actions">
            <button type="submit" className="fd-button" disabled={busy || code.length !== 6}>
              {t('login.verify')}
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
