import { useEffect, useEffectEvent, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useAuth } from '../auth/AuthContext';
import * as flows from '../auth/flows';
import { ErrorAlert, Spinner, useErrorMessage } from '../components/Form';
import {
  claimNativeLogin,
  confirmNativeLogin,
  nativeBridge,
  type NativeAccess,
  openNativeAccess,
  rejectNativeLogin,
} from './bridge';

/**
 * Inicio de sesión, alta, configuración o recuperación dentro de la app Android: las contraseñas y la
 * clave de recuperación se escriben en la pantalla nativa, que tapa esta. Aquí solo se pide que la
 * muestre y se reciben las claves selladas, una vez, cuando termina. `onForm` vuelve al formulario
 * web y `onAccepted` se llama con la cuenta ya abierta, antes de cargarla en la interfaz.
 */
export function NativeLogin({
  access,
  title,
  onForm,
  onAccepted,
}: {
  access: NativeAccess;
  title: string;
  onForm: () => void;
  onAccepted?: () => void;
}) {
  const { t } = useTranslation();
  const auth = useAuth();
  const errorMessage = useErrorMessage();
  const login = access.mode === 'login';
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = useEffectEvent(() => {
    // Rechazada o sin respuesta: el formulario web siempre queda disponible.
    openNativeAccess(access).catch(onForm);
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
        done: () => {
          onAccepted?.();
          return auth.refresh();
        },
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
      <h1 id="login-title">{title}</h1>
      <p>{t(login ? 'native.login.explain' : 'native.account.explain')}</p>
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
            onClick={() => openNativeAccess(access).catch(onForm)}
          >
            {t(login ? 'native.login.open' : 'native.account.open')}
          </button>
        </div>
      )}
    </section>
  );
}
