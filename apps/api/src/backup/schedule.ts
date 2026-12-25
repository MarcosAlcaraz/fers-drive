import type { BackupSchedule } from '@fers-drive/shared';

/**
 * Programación de respaldos (change 08): cálculo puro, sin temporizadores ni disco.
 *
 * - `daily`: una vez al día a la hora local `HH:MM` de la zona IANA configurada. Si el proceso no
 *   estaba en marcha a esa hora, se recupera solo dentro de `DAILY_GRACE_MS` (no se despiertan
 *   discos a deshoras).
 * - `interval`: cada N horas desde el inicio del último respaldo (de cualquier origen).
 * - `manual`: nunca automáticamente.
 */

/** Margen para lanzar un respaldo diario perdido (p. ej. el servidor se reinició a esa hora). */
export const DAILY_GRACE_MS = 60 * 60_000;

interface LocalParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timeZone: string): Intl.DateTimeFormat {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    });
    formatters.set(timeZone, f);
  }
  return f;
}

/** Fecha y hora de pared de `ms` en `timeZone`. */
export function localParts(ms: number, timeZone: string): LocalParts & { second: number } {
  const parts: Record<string, number> = {};
  for (const p of formatter(timeZone).formatToParts(new Date(ms))) {
    if (p.type !== 'literal') parts[p.type] = Number(p.value);
  }
  return {
    year: parts.year!,
    month: parts.month!,
    day: parts.day!,
    hour: parts.hour! % 24,
    minute: parts.minute!,
    second: parts.second!,
  };
}

/** Desfase de `timeZone` respecto a UTC en `ms` (milisegundos, positivo al este). */
export function tzOffset(ms: number, timeZone: string): number {
  const p = localParts(ms, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/**
 * Instante UTC de una hora de pared en `timeZone`. En un salto de horario (hora inexistente) cae
 * en la hora siguiente válida; en una hora repetida, en la primera.
 */
export function zonedToUtc(p: LocalParts, timeZone: string): number {
  const wall = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  const first = wall - tzOffset(wall, timeZone);
  const second = wall - tzOffset(first, timeZone);
  if (first === second) return first;
  // Dos candidatos (cambio de horario): el que reproduce la hora pedida y es más temprano.
  const matches = [first, second].filter((t) => {
    const q = localParts(t, timeZone);
    return q.hour === p.hour && q.minute === p.minute;
  });
  return matches.length > 0 ? Math.min(...matches) : Math.max(first, second);
}

function parseTime(time: string): { hour: number; minute: number } {
  const [h, m] = time.split(':').map(Number);
  return { hour: h!, minute: m! };
}

/** Día civil anterior/siguiente (aritmética de calendario en UTC, sin zona). */
function shiftDay(p: { year: number; month: number; day: number }, days: number) {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + days));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

/** Última ocurrencia (≤ `now`) de la hora diaria `time` en `timeZone`. */
export function latestDailyOccurrence(now: number, time: string, timeZone: string): number {
  const { hour, minute } = parseTime(time);
  const today = localParts(now, timeZone);
  for (const offset of [0, -1, -2]) {
    const day = shiftDay(today, offset);
    const at = zonedToUtc({ ...day, hour, minute }, timeZone);
    if (at <= now) return at;
  }
  // Inalcanzable con zonas reales (desfase < 1 día).
  throw new Error('no daily occurrence found');
}

/** Siguiente ocurrencia (> `now`) de la hora diaria `time` en `timeZone`. */
export function nextDailyOccurrence(now: number, time: string, timeZone: string): number {
  const { hour, minute } = parseTime(time);
  const today = localParts(now, timeZone);
  for (const offset of [0, 1, 2]) {
    const day = shiftDay(today, offset);
    const at = zonedToUtc({ ...day, hour, minute }, timeZone);
    if (at > now) return at;
  }
  throw new Error('no daily occurrence found');
}

export interface ScheduleState {
  /** Inicio del último respaldo programado (daily) o de cualquier origen (interval). */
  lastStart: number | null;
}

/** ¿Toca lanzar un respaldo ahora? */
export function isDue(
  schedule: BackupSchedule,
  timeZone: string,
  now: number,
  state: ScheduleState,
): boolean {
  switch (schedule.mode) {
    case 'manual':
      return false;
    case 'interval':
      return state.lastStart === null || now - state.lastStart >= schedule.hours * 3600_000;
    case 'daily': {
      const occurrence = latestDailyOccurrence(now, schedule.time, timeZone);
      if (now - occurrence >= DAILY_GRACE_MS) return false;
      return state.lastStart === null || state.lastStart < occurrence;
    }
  }
}

/** Próximo respaldo automático previsto (null en modo manual). */
export function nextRunAt(
  schedule: BackupSchedule,
  timeZone: string,
  now: number,
  state: ScheduleState,
): number | null {
  switch (schedule.mode) {
    case 'manual':
      return null;
    case 'interval':
      return state.lastStart === null
        ? now
        : Math.max(now, state.lastStart + schedule.hours * 3600_000);
    case 'daily':
      return isDue(schedule, timeZone, now, state)
        ? now
        : nextDailyOccurrence(now, schedule.time, timeZone);
  }
}

/**
 * Plazo tras el que la falta de un respaldo correcto es una alerta: dos periodos (48 h en diario).
 * null en manual (no hay expectativa).
 */
export function staleAfterMs(schedule: BackupSchedule): number | null {
  switch (schedule.mode) {
    case 'manual':
      return null;
    case 'interval':
      return 2 * schedule.hours * 3600_000;
    case 'daily':
      return 48 * 3600_000;
  }
}
