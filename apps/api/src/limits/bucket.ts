/**
 * Primitivas del limitador (change 14): cubeta de fichas con deuda, cola justa por sujeto para un
 * ancho de banda compartido y semáforo justo para las transferencias simultáneas.
 *
 * Todo vive en memoria del proceso (despliegue de un solo proceso, como el resto de límites). Las
 * tasas no se guardan en las estructuras: se leen en cada uso con una función, de modo que un
 * cambio de la política se aplica a las transferencias en curso sin reiniciarlas.
 */

/** Ráfaga de la cubeta: medio segundo de la tasa, con un mínimo de 256 KiB. */
export function burstFor(rate: number): number {
  return Math.max(256 * 1024, rate / 2);
}

/**
 * Cubeta de fichas con deuda: `reserve` consume ya y dice cuánto esperar. Varias transferencias del
 * mismo sujeto se reparten la tasa en orden de llegada (la segunda ve la deuda de la primera).
 */
export class TokenBucket {
  private tokens: number | null = null;
  private last = 0;
  /** Última tasa usada: la purga decide con ella si la cubeta está llena. */
  rate = 0;

  constructor(private readonly clock: () => number = Date.now) {}

  /** Consume `bytes` a `rate` B/s y devuelve los ms de espera (0 = pasa ya). */
  reserve(bytes: number, rate: number): number {
    const now = this.clock();
    const burst = burstFor(rate);
    this.rate = rate;
    if (this.tokens === null) this.tokens = burst;
    else this.tokens = Math.min(burst, this.tokens + ((now - this.last) * rate) / 1000);
    this.last = now;
    this.tokens -= bytes;
    return this.tokens >= 0 ? 0 : (-this.tokens / rate) * 1000;
  }

  /** Lleno y sin deuda a `rate` (por defecto, la última usada): se puede olvidar. */
  idle(rate: number = this.rate): boolean {
    if (this.tokens === null || rate <= 0) return true;
    const now = this.clock();
    return this.tokens + ((now - this.last) * rate) / 1000 >= burstFor(rate);
  }
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason ?? new Error('aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal?.aborted) onAbort();
    else signal?.addEventListener('abort', onAbort, { once: true });
  });
}

interface Waiter {
  subject: string;
  amount: number;
  resolve: () => void;
  reject: (error: unknown) => void;
  cleanup: () => void;
}

/**
 * Colas por sujeto atendidas por turnos (round robin): cada sujeto con algo esperando recibe una
 * porción por vuelta, tenga una transferencia o diez. Base de la cola justa de ancho de banda y del
 * semáforo de transferencias.
 */
class RoundRobin {
  private readonly queues = new Map<string, Waiter[]>();
  private ring: string[] = [];
  private cursor = 0;
  size = 0;

  push(w: Waiter): void {
    let q = this.queues.get(w.subject);
    if (!q) {
      q = [];
      this.queues.set(w.subject, q);
      // Un sujeto que vuelve a la cola entra al final de la vuelta en curso (justo antes del
      // cursor): no se cuela delante de los que ya esperan.
      if (this.cursor >= this.ring.length) this.cursor = 0;
      this.ring.splice(this.cursor, 0, w.subject);
      this.cursor++;
    }
    q.push(w);
    this.size++;
  }

  remove(w: Waiter): boolean {
    const q = this.queues.get(w.subject);
    const i = q?.indexOf(w) ?? -1;
    if (!q || i < 0) return false;
    q.splice(i, 1);
    this.size--;
    if (q.length === 0) this.drop(w.subject);
    return true;
  }

  private drop(subject: string): void {
    this.queues.delete(subject);
    const i = this.ring.indexOf(subject);
    if (i >= 0) {
      this.ring.splice(i, 1);
      if (i < this.cursor) this.cursor--;
    }
  }

  /** Siguiente esperador por turnos cuyo sujeto cumpla `eligible`, o null. */
  nextWhere(eligible: (subject: string) => boolean): Waiter | null {
    for (let tries = this.ring.length; tries > 0; tries--) {
      if (this.cursor >= this.ring.length) this.cursor = 0;
      const subject = this.ring[this.cursor]!;
      if (eligible(subject)) return this.next();
      this.cursor++;
    }
    return null;
  }

  /** Esperando de un sujeto. */
  count(subject: string): number {
    return this.queues.get(subject)?.length ?? 0;
  }

  /** Siguiente esperador por turnos, o null. */
  next(): Waiter | null {
    if (this.size === 0) return null;
    if (this.cursor >= this.ring.length) this.cursor = 0;
    const subject = this.ring[this.cursor]!;
    const q = this.queues.get(subject)!;
    const w = q.shift()!;
    this.size--;
    if (q.length === 0) this.drop(subject);
    else this.cursor++;
    return w;
  }

  subjects(): number {
    return this.ring.length;
  }
}

/**
 * Ancho de banda compartido con reparto justo entre sujetos. Sin nadie esperando y con fichas, pasa
 * sin temporizador; si no, la petición entra en la cola de su sujeto y se atiende por turnos a
 * medida que la cubeta se recupera. `rate()` null = sin límite (libera todo lo que espera).
 */
export class FairBandwidth {
  private readonly bucket: TokenBucket;
  private readonly rr = new RoundRobin();
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly rate: () => number | null,
    private readonly clock: () => number = Date.now,
  ) {
    this.bucket = new TokenBucket(clock);
  }

  get waiting(): number {
    return this.rr.size;
  }

  /** ms hasta que la cubeta global salde su deuda (0 = sin deuda). */
  debtMs(): number {
    const rate = this.rate();
    return rate === null ? 0 : this.bucket.reserve(0, rate);
  }

  /** Apunta `bytes` sin esperar (deuda que pagan las siguientes transferencias). */
  charge(bytes: number): void {
    const rate = this.rate();
    if (rate !== null) this.bucket.reserve(bytes, rate);
  }

  take(subject: string, bytes: number, signal?: AbortSignal): Promise<void> {
    const rate = this.rate();
    if (rate === null) return Promise.resolve();
    if (this.rr.size === 0 && this.bucket.reserve(0, rate) === 0) {
      this.bucket.reserve(bytes, rate);
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const onAbort = () => {
        if (this.rr.remove(w)) reject(signal!.reason ?? new Error('aborted'));
      };
      const w: Waiter = {
        subject,
        amount: bytes,
        resolve,
        reject,
        cleanup: () => signal?.removeEventListener('abort', onAbort),
      };
      if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
      signal?.addEventListener('abort', onAbort, { once: true });
      this.rr.push(w);
      this.schedule(0);
    });
  }

  private schedule(ms: number): void {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.pump();
    }, ms);
  }

  private pump(): void {
    for (;;) {
      const rate = this.rate();
      const wait = rate === null ? 0 : this.bucket.reserve(0, rate);
      if (wait > 0) {
        if (this.rr.size > 0) this.schedule(Math.ceil(wait));
        return;
      }
      const w = this.rr.next();
      if (!w) return;
      if (rate !== null) this.bucket.reserve(w.amount, rate);
      w.cleanup();
      w.resolve();
    }
  }
}

/**
 * Semáforo con turnos justos por sujeto, espera máxima y reserva: un sujeto no ocupa más de
 * `share()` huecos aunque estén libres, así siempre queda sitio para los demás (no se puede quitar
 * un hueco ya dado, así que la reserva se aplica al darlo).
 */
export class FairSemaphore {
  private readonly rr = new RoundRobin();
  private readonly held = new Map<string, number>();
  active = 0;

  constructor(
    private readonly capacity: () => number,
    private readonly share: () => number = capacity,
  ) {}

  get waiting(): number {
    return this.rr.size;
  }

  /** Huecos que ocupa un sujeto. */
  holding(subject: string): number {
    return this.held.get(subject) ?? 0;
  }

  /** Esperando turno de un sujeto. */
  queued(subject: string): number {
    return this.rr.count(subject);
  }

  /** Espera un hueco como mucho `timeoutMs`; devuelve `false` si no llegó. */
  acquire(subject: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
      const timer = setTimeout(() => {
        if (this.rr.remove(w)) {
          w.cleanup();
          resolve(false);
        }
      }, timeoutMs);
      const onAbort = () => {
        if (this.rr.remove(w)) {
          w.cleanup();
          reject(signal!.reason ?? new Error('aborted'));
        }
      };
      const w: Waiter = {
        subject,
        amount: 1,
        resolve: () => resolve(true),
        reject,
        cleanup: () => {
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
        },
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      // Entra al final de la vuelta y se reparte: si hay hueco y nadie elegible delante, pasa ya.
      this.rr.push(w);
      this.drain();
    });
  }

  release(subject: string): void {
    this.active = Math.max(0, this.active - 1);
    const n = (this.held.get(subject) ?? 1) - 1;
    if (n <= 0) this.held.delete(subject);
    else this.held.set(subject, n);
    this.drain();
  }

  /** Reparte los huecos libres (también tras subir la capacidad en caliente). */
  drain(): void {
    const share = this.share();
    while (this.active < this.capacity()) {
      const w = this.rr.nextWhere((s) => this.holding(s) < share);
      if (!w) return;
      this.active++;
      this.held.set(w.subject, this.holding(w.subject) + 1);
      w.cleanup();
      w.resolve();
    }
  }
}
