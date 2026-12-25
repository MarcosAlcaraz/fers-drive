/**
 * Registro de resultados: latencias por operación, códigos de estado y de error, bytes y
 * rendimiento. Guarda todas las muestras (unas decenas de miles por escenario como mucho).
 */

export interface OpSample {
  ms: number;
  status: number;
  code?: string;
  bytes: number;
}

export interface OpSummary {
  count: number;
  ok: number;
  p50: number;
  p90: number;
  p95: number;
  p99: number;
  max: number;
  /** `estado` o `estado código` → veces. */
  statuses: Record<string, number>;
  bytes: number;
  /** Bytes por segundo durante el escenario (bytes / duración total). */
  bytesPerSec: number;
  perSec: number;
}

/** Percentil por rango más cercano sobre una lista ya ordenada (0 si está vacía). */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank - 1))]!;
}

export function summarize(values: readonly number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    count: sorted.length,
    p50: percentile(sorted, 50),
    p90: percentile(sorted, 90),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.length ? sorted[sorted.length - 1]! : 0,
  };
}

const round = (n: number) => Math.round(n * 10) / 10;

export class Recorder {
  private readonly ops = new Map<string, OpSample[]>();
  startedAt = Date.now();
  endedAt: number | null = null;
  /** Hechos sueltos del escenario (p. ej. «bloqueo tras N intentos»). */
  readonly notes: string[] = [];
  /** Valores con nombre (p. ej. «primer 429 en el intento 11»). */
  readonly facts: Record<string, unknown> = {};

  add(op: string, sample: OpSample): void {
    let list = this.ops.get(op);
    if (!list) this.ops.set(op, (list = []));
    list.push(sample);
  }

  /** Descarta lo registrado (p. ej. la preparación) y empieza a medir ahora. */
  reset(): void {
    this.ops.clear();
    this.startedAt = Date.now();
  }

  note(text: string): void {
    this.notes.push(text);
  }

  /** Mide `fn` como una operación sin HTTP propio (p. ej. un flujo entero). */
  async time<T>(op: string, fn: () => Promise<T>): Promise<T> {
    const t0 = performance.now();
    try {
      const out = await fn();
      this.add(op, { ms: performance.now() - t0, status: 200, bytes: 0 });
      return out;
    } catch (error) {
      const status = error instanceof HttpFailure ? error.status : 0;
      const code = error instanceof HttpFailure ? error.code : errorName(error);
      this.add(op, { ms: performance.now() - t0, status, code, bytes: 0 });
      throw error;
    }
  }

  samples(op: string): readonly OpSample[] {
    return this.ops.get(op) ?? [];
  }

  opNames(): string[] {
    return [...this.ops.keys()].sort();
  }

  summary(): Record<string, OpSummary> {
    const seconds = Math.max(0.001, ((this.endedAt ?? Date.now()) - this.startedAt) / 1000);
    const out: Record<string, OpSummary> = {};
    for (const op of this.opNames()) {
      const list = this.ops.get(op)!;
      const s = summarize(list.map((x) => x.ms));
      const statuses: Record<string, number> = {};
      let bytes = 0;
      let ok = 0;
      for (const x of list) {
        const key = x.code ? `${x.status} ${x.code}` : String(x.status);
        statuses[key] = (statuses[key] ?? 0) + 1;
        bytes += x.bytes;
        if (x.status >= 200 && x.status < 400) ok++;
      }
      out[op] = {
        count: s.count,
        ok,
        p50: round(s.p50),
        p90: round(s.p90),
        p95: round(s.p95),
        p99: round(s.p99),
        max: round(s.max),
        statuses,
        bytes,
        bytesPerSec: Math.round(bytes / seconds),
        perSec: round(list.length / seconds),
      };
    }
    return out;
  }
}

/** Respuesta HTTP no esperada (estado y código `{ error }` de la API). */
export class HttpFailure extends Error {
  constructor(
    readonly op: string,
    readonly status: number,
    readonly code: string | undefined,
    readonly retryAfter?: number,
  ) {
    super(`${op}: ${status}${code ? ` ${code}` : ''}`);
    this.name = 'HttpFailure';
  }
}

export function errorName(error: unknown): string {
  if (error instanceof HttpFailure) return error.code ?? String(error.status);
  const e = error as { cause?: { code?: string }; code?: string; name?: string };
  return e?.cause?.code ?? e?.code ?? e?.name ?? 'error';
}

/** Mbps a partir de bytes por segundo. */
export const mbps = (bytesPerSec: number) => round((bytesPerSec * 8) / 1e6);
