import { useEffect, useRef } from 'react';
import { useAuth } from '../auth/AuthContext';
import { reportSession } from './bridge';
import { useNative } from './useNative';

/**
 * Avisa a la app nativa de cada cambio de sesión (entrar, salir, caducar) para que su lista de
 * cuentas muestre el estado. Solo usuario y nombre del servidor: nunca claves, tokens ni archivos.
 */
export function NativeSessionReporter({ serverName }: { serverName: string }) {
  const { status, me } = useAuth();
  const native = useNative();
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (!native) return;
    if (status === 'unlocked' && me) {
      const key = JSON.stringify(['in', me.username, serverName]);
      if (last.current === key) return;
      last.current = key;
      reportSession({ state: 'signed_in', username: me.username, serverName });
    } else if (status === 'anonymous') {
      if (last.current === 'out') return;
      last.current = 'out';
      reportSession({ state: 'signed_out' });
    }
  }, [native, status, me, serverName]);
  return null;
}
