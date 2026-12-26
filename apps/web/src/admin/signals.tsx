import type { AdminBackups, AdminStatus } from '@fers-drive/shared';
import { type ReactNode, createContext, useCallback, useContext, useEffect, useState } from 'react';

/**
 * Señales del panel para el índice de secciones (change 23, D-042): cada sección publica aquí lo
 * que ya ha cargado y el índice lo lee. Así los puntos rojo/ámbar no hacen peticiones propias ni
 * duplican los bucles de recarga de `StatusAdmin` y `BackupsAdmin`.
 */
export type SignalLevel = 'error' | 'warn' | null;
export type SignalKey = 'status' | 'backups';
export type AdminSignals = Record<SignalKey, SignalLevel>;

const EMPTY: AdminSignals = { status: null, backups: null };

type Report = (key: SignalKey, level: SignalLevel) => void;

// Dos contextos: quien publica (las secciones) no se vuelve a pintar cuando cambian las señales.
const SignalsContext = createContext<AdminSignals>(EMPTY);
const ReportContext = createContext<Report | null>(null);

export function AdminSignalsProvider({ children }: { children: ReactNode }) {
  const [signals, setSignals] = useState<AdminSignals>(EMPTY);
  const report = useCallback((key: SignalKey, level: SignalLevel) => {
    setSignals((s) => (s[key] === level ? s : { ...s, [key]: level }));
  }, []);
  return (
    <ReportContext.Provider value={report}>
      <SignalsContext.Provider value={signals}>{children}</SignalsContext.Provider>
    </ReportContext.Provider>
  );
}

export function useAdminSignals(): AdminSignals {
  return useContext(SignalsContext);
}

/** Publica el nivel de una sección (sin proveedor, p. ej. en pruebas aisladas, no hace nada). */
export function useReportSignal(key: SignalKey, level: SignalLevel) {
  const report = useContext(ReportContext);
  useEffect(() => {
    report?.(key, level);
  }, [report, key, level]);
}

/** Rojo con alguna comprobación de error; ámbar con avisos; nada si todo está bien o sin datos. */
export function statusLevel(status: AdminStatus | null): SignalLevel {
  if (!status) return null;
  if (status.checks.some((c) => c.severity === 'error')) return 'error';
  return status.checks.length > 0 ? 'warn' : null;
}

/** Rojo si el último respaldo terminado falló; ámbar si no hay ningún destino activo. */
export function backupsLevel(data: AdminBackups | null): SignalLevel {
  if (!data) return null;
  if (data.alerts.includes('last_failed')) return 'error';
  return data.alerts.includes('no_destination') ? 'warn' : null;
}
