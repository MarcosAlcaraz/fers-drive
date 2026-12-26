import { useEffect, useEffectEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Spinner, useErrorMessage } from '../components/Form';
import {
  claimNativeLogin,
  confirmNativeLogin,
  nativeBridge,
  openNativeLogin,
  rejectNativeLogin,
} from './bridge';

/**
 * Inicio de sesión dentro de la app Android: la contraseña se escribe en la pantalla nativa, que
 * tapa esta. Aquí solo se pide que la muestre y se reciben las claves selladas, una vez, cuando
 * termina. `onForm` vuelve al formulario web.
 */
export function NativeLogin({ onForm }: { onForm: () => void }) {
  const { t } = useTranslation();
  const auth = useAuth();
  const errorMessage = useErrorMessage();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = useEffectEvent(() => {
    // Rechazada o sin respuesta: el formulario web siempre queda disponible.
    openNativeLogin(auth.expired).catch(onForm);
  });

  const accept = useEffectEvent(async (nonce: string, remember: boolean) => {
    setBusy(true);
    setError(null);
    try {
      await flows.acceptNativeLogin({
        nonce,
        remember,
        claim: (pk) => claimNativeLogin(nonce, pk),
        confirm: () => confirmNativeLogin(nonce),
        done: auth.refresh,
      });
    } catch (e) {
      rejectNativeLogin(nonce);
      setError(errorMessage(e));
      setBusy(false);
    }
  });

  useEffect(() => {
    const bridge = nativeBridge();
    if (!bridge) return;
    const offs = [
      bridge.on('login.completed', ({ nonce, remember }) => void accept(nonce, remember)),
      bridge.on('login.dismissed', onForm),
    ];
    open();
    return () => offs.forEach((off) => off());
  }, [onForm]);

  return (
    <section className="fd-card fd-auth" aria-labelledby="login-title" data-testid="native-login">
      <h1 id="login-title">{t('login.title')}</h1>
      <p>{t('native.login.explain')}</p>
      <ErrorAlert message={error} />
      {busy ? (
        <Spinner label={t('native.login.opening')} />
      ) : (
        <div className="fd-actions">
          <button type="button" className="fd-button fd-button--text" onClick={onForm}>
            {t('native.login.useForm')}
          </button>
          <button
            type="button"
            className="fd-button"
            onClick={() => openNativeLogin(auth.expired).catch(onForm)}
          >
            {t('native.login.open')}
          </button>
        </div>
      )}
    </section>
  );
}
