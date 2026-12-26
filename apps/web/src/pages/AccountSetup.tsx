import { type LinkInfo, USERNAME_RE } from '@fers-drive/shared';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router';
import { post } from '../api';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Field, Spinner, useErrorMessage } from '../components/Form';
import { NewPasswordFields } from '../components/PasswordFields';
import { RecoveryKeyStep } from '../components/RecoveryKeyStep';
import { TotpSetup } from '../components/TotpSetup';
import { Turnstile } from '../components/Turnstile';
import { useAuthConfig, useInstance } from '../instance';
import { NativeLogin } from '../native/NativeLogin';
import { NATIVE_ACCOUNT } from '../native/bridge';
import { useNative } from '../native/useNative';

const LINK_TOKEN = /^[A-Za-z0-9_-]{43}$/;

type Step = 'checking' | 'invalid' | 'form' | 'preparing' | 'recovery' | 'totp' | 'submitting';

/** Lee el token del fragmento y lo quita de la barra de direcciones (no llega al servidor). */
function takeToken(): string {
  const token = location.hash.slice(1);
  if (token) history.replaceState(history.state, '', location.pathname);
  return token;
}

/** Primeros pasos tras un alta (change 15): lo lee la redirección de las páginas públicas. */
function welcomeAfterRegister() {
  try {
    sessionStorage.setItem('fd-after-register', '/welcome');
  } catch {
    // sin sessionStorage: va a Mi unidad
  }
}

/**
 * Dentro de la app Android que tiene pantalla propia, se usa esa; si no, el formulario. El token se
 * lee aquí para que siga disponible si hay que volver al formulario.
 */
export function AccountSetupPage({ mode }: { mode: 'invite' | 'setup' }) {
  const { t } = useTranslation();
  const instance = useInstance();
  const native = useNative();
  const [token] = useState(takeToken);
  const [form, setForm] = useState(false);
  const showForm = useCallback(() => setForm(true), []);
  // Un enlace mal copiado lo explica el formulario.
  if (native?.features.includes(NATIVE_ACCOUNT) && LINK_TOKEN.test(token) && !form) {
    return (
      <NativeLogin
        access={{ mode, token }}
        title={
          mode === 'invite' ? t('register.title', { name: instance.brand.name }) : t('setup.title')
        }
        onForm={showForm}
        onAccepted={mode === 'invite' ? welcomeAfterRegister : undefined}
      />
    );
  }
  return <AccountSetupForm mode={mode} token={token} />;
}

/**
 * Alta por invitación (`/invite#token`) o configuración de una cuenta `pending_setup`
 * (`/setup#token`, admin inicial o cuenta reiniciada). Flujo de §2.1: nada se envía al servidor
 * hasta que el usuario confirma su clave de recuperación (y, el admin, su TOTP).
 */
function AccountSetupForm({ mode, token }: { mode: 'invite' | 'setup'; token: string }) {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const auth = useAuth();
  const instance = useInstance();
  const config = useAuthConfig();
  const errorMessage = useErrorMessage();
  const [link, setLink] = useState<LinkInfo | null>(null);
  const [step, setStep] = useState<Step>(token ? 'checking' : 'invalid');
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState<string | null>(null);
  const [accepted, setAccepted] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [prepared, setPrepared] = useState<flows.PreparedAccount | null>(null);
  const [totp, setTotp] = useState<{ secret: string; uri: string } | null>(null);
  const [turnstile, setTurnstile] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  const account = useRef<Awaited<ReturnType<typeof flows.buildAccount>> | null>(null);
  const onToken = useCallback((value: string | null) => setTurnstile(value), []);
  const onPassword = useCallback((value: string | null) => setPassword(value), []);

  useEffect(() => {
    if (!token) return;
    post<LinkInfo>('/api/auth/link', { token }, { anonymous: true })
      .then((info) => {
        if (info.kind !== mode) throw new Error('wrong kind');
        setLink(info);
        if (info.username) setUsername(info.username);
        setStep('form');
      })
      .catch(() => setStep('invalid'));
  }, [token, mode]);

  // Si se abandona a medias, las claves preparadas en el worker se liberan.
  useEffect(() => () => void flows.discardPrepared(prepared), [prepared]);

  const usernameValid = USERNAME_RE.test(username.trim().toLowerCase());
  const needsTurnstile = Boolean(config?.turnstileSiteKey);
  // Mientras no ha cargado la configuración no se sabe si hace falta Turnstile: se espera.
  const turnstilePending = (config === null || needsTurnstile) && !turnstile;
  // Si la comprobación no termina (fallo interactivo, navegador estricto), se ofrece reiniciarla
  // sin recargar: recargar perdería el enlace y la clave de recuperación ya preparada.
  // Ronda del widget (turnstileKey) en la que se agotó la espera; se compara para no tener que
  // reiniciar el estado dentro del efecto.
  const [stuckRound, setStuckRound] = useState<number | null>(null);
  const waiting = needsTurnstile && !turnstile && step === 'recovery';
  useEffect(() => {
    if (!waiting) return;
    const round = turnstileKey;
    const id = setTimeout(() => setStuckRound(round), 15_000);
    return () => clearTimeout(id);
  }, [waiting, turnstileKey]);
  const turnstileStuck = waiting && stuckRound === turnstileKey;
  const retryTurnstile = useCallback(() => {
    setTurnstile(null);
    setTurnstileKey((k) => k + 1);
  }, []);
  const turnstileRetry = turnstileStuck ? (
    <div className="fd-actions fd-actions--start">
      <button type="button" className="fd-button fd-button--tonal" onClick={retryTurnstile}>
        {t('turnstile.retry')}
      </button>
    </div>
  ) : null;

  async function prepare() {
    if (!password) return;
    setStep('preparing');
    setError(null);
    try {
      setPrepared(await flows.prepareAccount(password));
      setPassword(null);
      setStep('recovery');
    } catch (e) {
      setError(errorMessage(e));
      setStep('form');
    }
  }

  async function afterRecovery() {
    if (!link) return;
    setError(null);
    try {
      if (!account.current) {
        if (!prepared) return;
        account.current = await flows.buildAccount({
          link,
          prepared,
          rootName: t('home.rootName'),
        });
        setPrepared(null); // ya consumido por el worker
      }
      if (link.totpRequired) {
        setTotp(await post('/api/auth/setup/totp', { token }, { anonymous: true }));
        setStep('totp');
        return;
      }
      await submit();
    } catch (e) {
      setError(errorMessage(e));
    }
  }

  async function submit(totpCode?: string) {
    if (!link || !account.current) return;
    setStep('submitting');
    setError(null);
    try {
      await flows.submitAccount({
        token,
        link,
        username: username.trim().toLowerCase(),
        userId: account.current.userId,
        material: account.current.material,
        totpCode,
        turnstile: turnstile ?? undefined,
      });
      if (mode === 'invite') welcomeAfterRegister();
      await auth.refresh();
      navigate(mode === 'invite' ? '/welcome' : '/', { replace: true });
    } catch (e) {
      setError(errorMessage(e));
      setTurnstileKey((k) => k + 1);
      setTurnstile(null);
      setStep(totpCode ? 'totp' : 'recovery');
    }
  }

  const title =
    mode === 'invite' ? t('register.title', { name: instance.brand.name }) : t('setup.title');

  if (step === 'checking') {
    return (
      <section className="fd-card fd-auth">
        <Spinner label={t('app.loading')} />
      </section>
    );
  }
  if (step === 'invalid' || !link) {
    return (
      <section className="fd-card fd-auth" aria-labelledby="setup-title">
        <h1 id="setup-title">{title}</h1>
        <p role="alert">{t('register.invalidLink')}</p>
      </section>
    );
  }

  const notice = i18n.language.startsWith('en') ? link.notice.en : link.notice.es;
  const steps = link.totpRequired ? 3 : 2;
  const current = step === 'form' || step === 'preparing' ? 1 : step === 'recovery' ? 2 : steps;

  return (
    <section className="fd-card fd-auth fd-auth--wide" aria-labelledby="setup-title">
      <h1 id="setup-title">{title}</h1>
      <p className="fd-steps">{t('register.step', { current, total: steps })}</p>

      {(step === 'form' || step === 'preparing') && (
        <form
          className="fd-form"
          onSubmit={(e) => {
            e.preventDefault();
            void prepare();
          }}
        >
          {mode === 'invite' ? (
            <Field
              label={t('fields.username')}
              autoComplete="username"
              autoCapitalize="none"
              spellCheck={false}
              value={username}
              onChange={(e) => setUsername(e.target.value)}
              hint={t('register.usernameHint')}
              error={username && !usernameValid ? t('register.usernameInvalid') : null}
              required
              autoFocus
            />
          ) : (
            <p>
              {t('setup.forUser')} <strong data-testid="setup-username">{username}</strong>
            </p>
          )}
          <NewPasswordFields
            userInputs={[username, instance.brand.name]}
            onChange={onPassword}
            labelKey="fields.password"
          />
          <section className="fd-notice-box" aria-labelledby="notice-title">
            <h2 id="notice-title">{t('register.noticeTitle')}</h2>
            <div className="fd-notice-text">{notice}</div>
          </section>
          <label className="fd-check">
            <input
              type="checkbox"
              checked={accepted}
              onChange={(e) => setAccepted(e.target.checked)}
              required
            />
            {t('register.accept')}
          </label>
          <ErrorAlert message={error} />
          {step === 'preparing' && <Spinner label={t('register.preparing')} />}
          <div className="fd-actions">
            <button
              type="submit"
              className="fd-button"
              disabled={step === 'preparing' || !password || !accepted || !usernameValid}
            >
              {t('register.continue')}
            </button>
          </div>
        </form>
      )}

      {step === 'recovery' && prepared && (
        <>
          <h2>{t('recovery.title')}</h2>
          <RecoveryKeyStep
            recoveryKey={prepared.recoveryKey}
            username={username.trim().toLowerCase()}
            appName={instance.brand.name}
            onConfirmed={() => void afterRecovery()}
            blocked={!link.totpRequired && turnstilePending}
          >
            {!link.totpRequired && (
              <Turnstile
                action={mode === 'invite' ? 'register' : 'setup'}
                key={turnstileKey}
                siteKey={config?.turnstileSiteKey ?? null}
                origin={config?.turnstileOrigin ?? null}
                onToken={onToken}
              />
            )}
            {!link.totpRequired && needsTurnstile && !turnstile && (
              <p className="fd-hint">{t('turnstile.wait')}</p>
            )}
            {!link.totpRequired && turnstileRetry}
          </RecoveryKeyStep>
          <ErrorAlert message={error} />
        </>
      )}

      {step === 'recovery' && !prepared && account.current && (
        <>
          {!link.totpRequired && (
            <Turnstile
              action={mode === 'invite' ? 'register' : 'setup'}
              key={turnstileKey}
              siteKey={config?.turnstileSiteKey ?? null}
              origin={config?.turnstileOrigin ?? null}
              onToken={onToken}
            />
          )}
          {!link.totpRequired && needsTurnstile && !turnstile && (
            <p className="fd-hint">{t('turnstile.wait')}</p>
          )}
          {!link.totpRequired && turnstileRetry}
          <ErrorAlert message={error} />
          <div className="fd-actions">
            <button
              type="button"
              className="fd-button"
              disabled={!link.totpRequired && turnstilePending}
              onClick={() => void afterRecovery()}
            >
              {t('register.retry')}
            </button>
          </div>
        </>
      )}

      {(step === 'totp' || (step === 'submitting' && totp)) && totp && (
        <>
          <h2>{t('totp.setupTitle')}</h2>
          <TotpSetup
            secret={totp.secret}
            uri={totp.uri}
            busy={step === 'submitting' || (needsTurnstile && !turnstile)}
            error={error}
            onSubmit={(code) => void submit(code)}
            submitLabel={t('setup.finish')}
          />
          <Turnstile
            action={mode === 'invite' ? 'register' : 'setup'}
            key={turnstileKey}
            siteKey={config?.turnstileSiteKey ?? null}
            origin={config?.turnstileOrigin ?? null}
            onToken={onToken}
          />
        </>
      )}

      {step === 'submitting' && <Spinner label={t('register.submitting')} />}
    </section>
  );
}
