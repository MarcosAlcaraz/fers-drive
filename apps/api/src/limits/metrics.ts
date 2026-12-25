import type { UsageCounters } from '@fers-drive/shared';
import { and, gte, inArray, lt, sql } from 'drizzle-orm';
import type { Database } from '../db/client.js';
import { usageMetrics, users } from '../db/schema.js';

/** Sujeto de las métricas del tráfico anónimo (enlaces y solicitudes), todo junto. */
export const ANON_SUBJECT = 'anon';
/** Retención de los agregados por hora. */
export const METRICS_RETENTION_DAYS = 35;

const MINUTE = 60_000;
const HOUR = 3600_000;

export type CounterField = keyof UsageCounters;

export const zeroCounters = (): UsageCounters => ({
  bytesUp: 0,
  bytesDown: 0,
  requests: 0,
  limited: 0,
});

function add(into: UsageCounters, from: UsageCounters): UsageCounters {
  into.bytesUp += from.bytesUp;
  into.bytesDown += from.bytesDown;
  into.requests += from.requests;
  into.limited += from.limited;
  return into;
}

const floorTo = (t: number, step: number) => Math.floor(t / step) * step;

interface MinuteRing {
  stamps: number[];
  counters: UsageCounters[];
}

export interface WindowSet {
  hour: UsageCounters;
  day: UsageCounters;
  month: UsageCounters;
}

/**
 * Métricas de uso por usuario: solo contadores (bytes, peticiones, 429) y la hora del último
 * acceso; nunca rutas, ids de nodos, nombres ni IP.
 *
 * - Última hora: anillo de 60 minutos en memoria por sujeto.
 * - Día y 30 días: agregados por hora en `usage_metrics`, que se escriben cada minuto sumando lo
 *   acumulado (una fila por sujeto y hora) y se purgan a los 35 días. Lo aún no escrito se suma al
 *   consultar, así que las ventanas no esperan a la escritura.
 * Las ventanas «día» y «30 días» son las 24 horas / 30 días naturales que acaban en la hora en curso.
 */
export class UsageMetrics {
  private readonly minutes = new Map<string, MinuteRing>();
  private pending = new Map<string, { subject: string; hour: number; c: UsageCounters }>();
  private readonly lastActive = new Map<string, number>();
  private readonly dirtyActive = new Set<string>();
  /** Totales desde el arranque (para `/metrics`). */
  readonly totals = zeroCounters();
  private lastPrune = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private flushing: Promise<void> | null = null;

  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  start(intervalMs = MINUTE): void {
    if (intervalMs <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.flush().catch(() => undefined), intervalMs);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush().catch(() => undefined);
  }

  record(subject: string, field: CounterField, n = 1): void {
    if (n <= 0) return;
    const now = this.now();
    const minute = floorTo(now, MINUTE);
    let ring = this.minutes.get(subject);
    if (!ring) {
      ring = { stamps: new Array<number>(60).fill(0), counters: [] };
      for (let i = 0; i < 60; i++) ring.counters.push(zeroCounters());
      this.minutes.set(subject, ring);
    }
    const slot = (minute / MINUTE) % 60;
    if (ring.stamps[slot] !== minute) {
      ring.stamps[slot] = minute;
      ring.counters[slot] = zeroCounters();
    }
    ring.counters[slot]![field] += n;
    const hour = floorTo(now, HOUR);
    const key = `${subject}|${hour}`;
    let p = this.pending.get(key);
    if (!p) {
      p = { subject, hour, c: zeroCounters() };
      this.pending.set(key, p);
    }
    p.c[field] += n;
    this.totals[field] += n;
  }

  /** Marca actividad de un usuario (se escribe en `users.last_active_at` en el siguiente volcado). */
  touch(userId: string): void {
    this.lastActive.set(userId, this.now());
    this.dirtyActive.add(userId);
  }

  lastActiveOf(userId: string): number | undefined {
    return this.lastActive.get(userId);
  }

  /** Últimos 60 minutos de un sujeto (en memoria). */
  lastHour(subject: string): UsageCounters {
    const out = zeroCounters();
    const ring = this.minutes.get(subject);
    if (!ring) return out;
    const from = floorTo(this.now(), MINUTE) - 59 * MINUTE;
    for (let i = 0; i < 60; i++) if (ring.stamps[i]! >= from) add(out, ring.counters[i]!);
    return out;
  }

  /** Escribe lo acumulado (sumando a las filas por hora) y purga lo que pasa de la retención. */
  flush(): Promise<void> {
    if (this.flushing) return this.flushing;
    this.flushing = this.doFlush().finally(() => {
      this.flushing = null;
    });
    return this.flushing;
  }

  private async doFlush(): Promise<void> {
    const batch = [...this.pending.values()];
    this.pending = new Map();
    const active = [...this.dirtyActive].map((id) => [id, this.lastActive.get(id)!] as const);
    this.dirtyActive.clear();
    try {
      if (batch.length > 0) {
        await this.db
          .insert(usageMetrics)
          .values(
            batch.map((b) => ({
              subject: b.subject,
              hour: new Date(b.hour),
              bytesUp: b.c.bytesUp,
              bytesDown: b.c.bytesDown,
              requests: b.c.requests,
              limited: b.c.limited,
            })),
          )
          .onConflictDoUpdate({
            target: [usageMetrics.subject, usageMetrics.hour],
            set: {
              bytesUp: sql`${usageMetrics.bytesUp} + excluded.bytes_up`,
              bytesDown: sql`${usageMetrics.bytesDown} + excluded.bytes_down`,
              requests: sql`${usageMetrics.requests} + excluded.requests`,
              limited: sql`${usageMetrics.limited} + excluded.limited`,
            },
          });
      }
    } catch (error) {
      // Se conserva para el siguiente intento.
      for (const b of batch) {
        const key = `${b.subject}|${b.hour}`;
        const p = this.pending.get(key);
        if (p) add(p.c, b.c);
        else this.pending.set(key, b);
      }
      for (const [id] of active) this.dirtyActive.add(id);
      throw error;
    }
    for (const [id, at] of active) {
      await this.db
        .update(users)
        .set({ lastActiveAt: new Date(at) })
        .where(sql`${users.id} = ${id}`);
    }
    const now = this.now();
    if (now - this.lastPrune > HOUR) {
      this.lastPrune = now;
      await this.db
        .delete(usageMetrics)
        .where(lt(usageMetrics.hour, new Date(now - METRICS_RETENTION_DAYS * 86400_000)));
    }
  }

  /**
   * Ventanas (hora, día, 30 días) y serie de 24 h por sujeto. Sin `subjects`, de todos los que
   * tengan datos.
   */
  async report(subjects?: string[]): Promise<{
    windows: Map<string, WindowSet>;
    series: Map<string, Map<number, UsageCounters>>;
  }> {
    const now = this.now();
    const hourNow = floorTo(now, HOUR);
    const dayFrom = hourNow - 23 * HOUR;
    const monthFrom = hourNow - (30 * 24 - 1) * HOUR;
    const filter = subjects ? inArray(usageMetrics.subject, subjects) : undefined;
    const rows = await this.db
      .select()
      .from(usageMetrics)
      .where(and(gte(usageMetrics.hour, new Date(monthFrom)), filter));
    const windows = new Map<string, WindowSet>();
    const series = new Map<string, Map<number, UsageCounters>>();
    const win = (s: string) => {
      let w = windows.get(s);
      if (!w) {
        w = { hour: this.lastHour(s), day: zeroCounters(), month: zeroCounters() };
        windows.set(s, w);
      }
      return w;
    };
    const addRow = (subject: string, hour: number, c: UsageCounters) => {
      if (subjects && !subjects.includes(subject)) return;
      if (hour < monthFrom) return;
      const w = win(subject);
      add(w.month, c);
      if (hour >= dayFrom) {
        add(w.day, c);
        let s = series.get(subject);
        if (!s) series.set(subject, (s = new Map()));
        const point = s.get(hour) ?? zeroCounters();
        s.set(hour, add(point, c));
      }
    };
    for (const r of rows) {
      addRow(r.subject, r.hour.getTime(), {
        bytesUp: Number(r.bytesUp),
        bytesDown: Number(r.bytesDown),
        requests: Number(r.requests),
        limited: Number(r.limited),
      });
    }
    for (const p of this.pending.values()) addRow(p.subject, p.hour, p.c);
    for (const s of subjects ?? []) win(s);
    return { windows, series };
  }

  /** Serie de 24 puntos (de la hora hace 23 h a la hora en curso). */
  seriesPoints(points: Map<number, UsageCounters> | undefined) {
    const hourNow = floorTo(this.now(), HOUR);
    const out = [];
    for (let i = 23; i >= 0; i--) {
      const hour = hourNow - i * HOUR;
      out.push({ hour: new Date(hour).toISOString(), ...(points?.get(hour) ?? zeroCounters()) });
    }
    return out;
  }
}

export function sumCounters(list: Iterable<UsageCounters>): UsageCounters {
  const out = zeroCounters();
  for (const c of list) add(out, c);
  return out;
}

export function sumSeries(list: Iterable<Map<number, UsageCounters>>): Map<number, UsageCounters> {
  const out = new Map<number, UsageCounters>();
  for (const m of list) {
    for (const [h, c] of m) out.set(h, add(out.get(h) ?? zeroCounters(), c));
  }
  return out;
}
