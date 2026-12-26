import { useCallback, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link, useNavigate } from 'react-router';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Field, Spinner, useErrorMessage } from '../components/Form';
import { NewPasswordFields } from '../components/PasswordFields';
import { RecoveryKeyStep } from '../components/RecoveryKeyStep';
import { Turnstile } from '../components/Turnstile';
import { useAuthConfig, useInstance } from '../instance';
import { NativeLogin } from '../native/NativeLogin';
import { NATIVE_ACCOUNT } from '../native/bridge';
import { useNative } from '../native/useNative';
import type { KeyHandle } from '../crypto/protocol';

/** Dentro de la app Android que tiene pantalla propia, se usa esa; si no, el formulario. */
export function RecoverPage() {
  const { t } = useTranslation();
  const native = useNative();
  const [form, setForm] = useState(false);
  const showForm = useCallback(() => setForm(true), []);
  if (native?.features.includes(NATIVE_ACCOUNT) && !form) {
    return (
      <NativeLogin access={{ mode: 'recover' }} title={t('recover.title')} onForm={showForm} />
    );
  }
  return <RecoverForm />;
}

/**
 * Recuperación con la clave (§2.5): la RK se valida en el navegador, abre la MK, se elige una
 * contraseña nueva y se genera una RK nueva (la anterior ya se ha tecleado en este dispositivo).
 */
function RecoverForm() {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const auth = useAuth();
  const instance = useInstance();
  const config = useAuthConfig();
  const errorMessage = useErrorMessage();
  const [step, setStep] = useState<'start' | 'password' | 'newkey' | 'finishing'>('start');
  const [username, setUsername] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [code, setCode] = useState('');
  const [needTotp, setNeedTotp] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [start, setStart] = useState<flows.RecoveryStart | null>(null);
  const [password, setPassword] = useState<string | null>(null);
  const [newKey, setNewKey] = useState<{ rk: KeyHandle; recoveryKey: string } | null>(null);
  const [turnstile, setTurnstile] = useState<string | null>(null);
  const [turnstileKey, setTurnstileKey] = useState(0);
  const onToken = useCallback((value: string | null) => setTurnstile(value), []);
  const onPassword = useCallback((value: string | null) => setPassword(value), []);
  const needsTurnstile = Boolean(config?.turnstileSiteKey);

  async function submitStart() {
    setBusy(true);
    setError(null);
    try {
      const result = await flows.startRecovery({
        username: username.trim().toLowerCase(),
        recoveryKey,
        totpCode: needTotp ? code : undefined,
        turnstile: turnstile ?? undefined,
      });
      setRecoveryKey('');
      setStart(result);
      setStep('password');
    } catch (e) {
      if ((e as { code?: string }).code === 'totp_required') setNeedTotp(true);
      else setError(errorMessage(e));
      setTurnstileKey((k) => k + 1);
      setTurnstile(null);
    } finally {
      setBusy(false);
    }
  }

  async function choosePassword() {
    setNewKey(await flows.newRecoveryKey());
    setStep('newkey');
  }

  async function finish() {
    if (!start || !password || !newKey) return;
    setStep('finishing');
    setError(null);
    try {
      await flows.finishRecovery({ start, password, newRk: newKey.rk });
      await auth.refresh();
      navigate('/', { replace: true });
    } catch (e) {
      setError(errorMessage(e));
      setStep('newkey');
    }
  }

  return (
    <section className="fd-card fd-auth fd-auth--wide" aria-labelledby="recover-title">
      <h1 id="recover-title">{t('recover.title')}</h1>
      {step === 'start' && (
        <form
          className="fd-form"
          onSubmit={(e) => {
            e.preventDefault();
            void submitStart();
          }}
        >
          <p>{t('recover.explain')}</p>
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
            label={t('recover.key')}
            autoComplete="off"
            spellCheck={false}
            value={recoveryKey}
            placeholder="FDRK-XXXX-XXXX-…"
            onChange={(e) => setRecoveryKey(e.target.value)}
            required
          />
          {needTotp && (
            <Field
              label={t('totp.code')}
              inputMode="numeric"
              autoComplete="one-time-code"
              maxLength={6}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, ''))}
              hint={t('recover.totpHint')}
              required
              autoFocus
            />
          )}
          <Turnstile
            action="recover"
            key={turnstileKey}
            siteKey={config?.turnstileSiteKey ?? null}
            origin={config?.turnstileOrigin ?? null}
            onToken={onToken}
          />
          <ErrorAlert message={error} />
          {busy && <Spinner label={t('recover.checking')} />}
          <div className="fd-actions">
            <Link to="/login" className="fd-link">
              {t('recover.back')}
            </Link>
            <button
              type="submit"
              className="fd-button"
              disabled={busy || (needsTurnstile && !turnstile)}
            >
              {t('recover.continue')}
            </button>
          </div>
        </form>
      )}
      {step === 'password' && (
        <form
          className="fd-form"
          onSubmit={(e) => {
            e.preventDefault();
            void choosePassword();
          }}
        >
          <p>{t('recover.newPassword')}</p>
          <NewPasswordFields userInputs={[username, instance.brand.name]} onChange={onPassword} />
          <div className="fd-actions">
            <button type="submit" className="fd-button" disabled={!password}>
              {t('register.continue')}
            </button>
          </div>
        </form>
      )}
      {(step === 'newkey' || step === 'finishing') && newKey && (
        <>
          <h2>{t('recovery.newTitle')}</h2>
          <RecoveryKeyStep
            recoveryKey={newKey.recoveryKey}
            username={username.trim().toLowerCase()}
            appName={instance.brand.name}
            onConfirmed={() => void finish()}
            confirmLabel={t('recover.finish')}
          />
          <ErrorAlert message={error} />
          {step === 'finishing' && <Spinner label={t('register.submitting')} />}
        </>
      )}
    </section>
  );
}
