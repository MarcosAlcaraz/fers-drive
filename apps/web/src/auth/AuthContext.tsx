import type { MaintenanceMessage, Me } from '@fers-drive/shared';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { ApiError, get, setMaintenanceHandler, setUnauthorizedHandler } from '../api';
import * as flows from './flows';

export type AuthStatus = 'loading' | 'anonymous' | 'unlocked' | 'error';

interface AuthValue {
  status: AuthStatus;
  me: Me | null;
  /** Tras un login/registro/recuperación completos: carga `me` y marca la sesión desbloqueada. */
  refresh: () => Promise<void>;
  logout: (all?: boolean) => Promise<void>;
  /** Sesión perdida (401): borra claves y registro del dispositivo. */
  expired: boolean;
  /** Modo «solo admin» detectado por un `503 maintenance` (change 15), con su mensaje. */
  maintenance: { message: MaintenanceMessage | null } | null;
}

const AuthCtx = createContext<AuthValue | null>(null);

export function AuthProvider({
  children,
  restore = flows.restore,
}: {
  children: ReactNode;
  restore?: typeof flows.restore;
}) {
  const [status, setStatus] = useState<AuthStatus>('loading');
  const [me, setMe] = useState<Me | null>(null);
  const [expired, setExpired] = useState(false);
  const [maintenance, setMaintenance] = useState<AuthValue['maintenance']>(null);

  useEffect(() => {
    let cancelled = false;
    restore()
      .then((result) => {
        if (cancelled) return;
        setMe(result);
        setStatus(result ? 'unlocked' : 'anonymous');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        // Al cargar con la instancia cerrada (change 15): pantalla de mantenimiento, no de error.
        if (error instanceof ApiError && error.code === 'maintenance') {
          setMaintenance({
            message: (error.data?.message as MaintenanceMessage | null | undefined) ?? null,
          });
        }
        setStatus('error');
      });
    return () => {
      cancelled = true;
    };
  }, [restore]);

  useEffect(() => {
    setUnauthorizedHandler(() => {
      void flows.forgetLocal();
      setMe(null);
      setExpired(true);
      setStatus('anonymous');
    });
    setMaintenanceHandler((message) => setMaintenance({ message }));
    return () => {
      setUnauthorizedHandler(null);
      setMaintenanceHandler(null);
    };
  }, []);

  const refresh = useCallback(async () => {
    const next = await get<Me>('/api/me');
    setMe(next);
    setExpired(false);
    setMaintenance(null);
    setStatus('unlocked');
  }, []);

  const logout = useCallback(async (all = false) => {
    try {
      await flows.logout(all);
    } finally {
      setMe(null);
      setStatus('anonymous');
    }
  }, []);

  const value = useMemo(
    () => ({ status, me, refresh, logout, expired, maintenance }),
    [status, me, refresh, logout, expired, maintenance],
  );
  return <AuthCtx.Provider value={value}>{children}</AuthCtx.Provider>;
}

export function useAuth(): AuthValue {
  const value = useContext(AuthCtx);
  if (!value) throw new Error('useAuth outside AuthProvider');
  return value;
}
