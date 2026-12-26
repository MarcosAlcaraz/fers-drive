import { useSyncExternalStore } from 'react';
import { type NativeHello, nativeCapabilities, subscribeNative } from './bridge';

/** Capacidades de la app nativa (null en un navegador normal o hasta que responde `hello`). */
export function useNative(): NativeHello | null {
  return useSyncExternalStore(subscribeNative, nativeCapabilities, () => null);
}
