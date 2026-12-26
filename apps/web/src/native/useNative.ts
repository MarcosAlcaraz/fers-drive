import { useSyncExternalStore } from 'react';
import { type NativeHello, nativeCapabilities, nativeUpdate, subscribeNative } from './bridge';

/** Capacidades de la app nativa (null en un navegador normal o hasta que responde `hello`). */
export function useNative(): NativeHello | null {
  return useSyncExternalStore(subscribeNative, nativeCapabilities, () => null);
}

/** Versión nueva de la app Android, o null si no hay (o no se está en la app). */
export function useNativeUpdate(): string | null {
  return useSyncExternalStore(subscribeNative, nativeUpdate, () => null);
}
