import type { AuthConfig, InstanceInfo } from '@fers-drive/shared';
import { createContext, useContext, useEffect, useState } from 'react';
import { get } from './api';
import { FALLBACK_INSTANCE } from './brand';

export const InstanceContext = createContext<InstanceInfo>(FALLBACK_INSTANCE);
export const useInstance = () => useContext(InstanceContext);

let authConfig: Promise<AuthConfig> | undefined;

/** Olvida la configuración en caché (p. ej. al cambiar el modo «solo admin»). */
export function resetAuthConfig(): void {
  authConfig = undefined;
}

/** Configuración pública de autenticación (Turnstile y modo «solo admin»). */
export function useAuthConfig(): AuthConfig | null {
  const [config, setConfig] = useState<AuthConfig | null>(null);
  useEffect(() => {
    let cancelled = false;
    authConfig ??= get<AuthConfig>('/api/auth/config', { anonymous: true }).catch(() => {
      authConfig = undefined;
      return {
        turnstileSiteKey: null,
        turnstileOrigin: null,
        maintenance: { active: false, message: null },
      };
    });
    void authConfig.then((c) => {
      if (!cancelled) setConfig(c);
    });
    return () => {
      cancelled = true;
    };
  }, []);
  return config;
}
