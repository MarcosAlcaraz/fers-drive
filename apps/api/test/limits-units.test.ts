import {
  DEFAULT_LIMITS_POLICY,
  MBPS,
  UNLIMITED_USER_LIMITS,
  effectiveUserLimits,
  limitsPolicySchema,
  userLimitsOverrideSchema,
} from '@fers-drive/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FairBandwidth, FairSemaphore, TokenBucket, burstFor } from '../src/limits/bucket.js';
import { UsageMetrics } from '../src/limits/metrics.js';
import type { Database } from '../src/db/client.js';

describe('cubeta de fichas', () => {
  it('deja pasar la ráfaga y después espera según la tasa', () => {
    let now = 0;
    const b = new TokenBucket(() => now);
    const rate = 1_000_000; // 1 MB/s → ráfaga de 500 kB
    expect(burstFor(rate)).toBe(500_000);
    expect(b.reserve(500_000, rate)).toBe(0);
    // Sin fichas: 100 kB más deben esperar 100 ms.
    expect(b.reserve(100_000, rate)).toBeCloseTo(100, 5);
    // La deuda se acumula: el siguiente espera más (orden de llegada).
    expect(b.reserve(100_000, rate)).toBeCloseTo(200, 5);
    now = 200;
    expect(b.reserve(0, rate)).toBe(0);
    expect(b.idle(rate)).toBe(false);
    now = 10_000;
    expect(b.idle(rate)).toBe(true);
  });

  it('aplica en el acto un cambio de tasa (en caliente)', () => {
    const now = 0;
    const b = new TokenBucket(() => now);
    b.reserve(burstFor(1_000_000), 1_000_000);
    expect(b.reserve(1_000_000, 1_000_000)).toBeCloseTo(1000, 5);
    // A 10 MB/s, la misma deuda se paga 10 veces antes.
    const b2 = new TokenBucket(() => now);
    b2.reserve(burstFor(10_000_000), 10_000_000);
    expect(b2.reserve(1_000_000, 10_000_000)).toBeCloseTo(100, 5);
  });

  it('el ritmo medido se ajusta a la tasa', () => {
    let now = 0;
    const b = new TokenBucket(() => now);
    const rate = 2_000_000;
    let sent = 0;
    // Simula un emisor que respeta las esperas durante 10 s con trozos de 64 KiB.
    while (now < 10_000) {
      const wait = b.reserve(65_536, rate);
      now += wait;
      sent += 65_536;
    }
    const measured = sent / (now / 1000);
    expect(measured).toBeGreaterThan(rate * 0.95);
    expect(measured).toBeLessThan(rate * 1.1);
  });
});

describe('ancho de banda compartido con turnos justos', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reparte por sujeto y no por número de transferencias', async () => {
    vi.useFakeTimers({ now: 0 });
    const fair = new FairBandwidth(() => 1_000_000, Date.now);
    const got = new Map<string, number>();
    let running = true;
    const stream = async (subject: string) => {
      while (running) {
        await fair.take(subject, 50_000);
        got.set(subject, (got.get(subject) ?? 0) + 50_000);
      }
    };
    // ana con 4 transferencias, beto con 1.
    for (let i = 0; i < 4; i++) void stream('ana');
    void stream('beto');
    await vi.advanceTimersByTimeAsync(20_000);
    running = false;
    await vi.advanceTimersByTimeAsync(2_000);
    const ana = got.get('ana')!;
    const beto = got.get('beto')!;
    // Cada uno ≈ la mitad de 1 MB/s (la ráfaga inicial se reparte por orden de llegada).
    expect(Math.abs(ana - beto) / (ana + beto)).toBeLessThan(0.1);
    expect(ana + beto).toBeLessThan(1_000_000 * 22 + 600_000);
  });

  it('sin límite (o al quitarlo en caliente) libera a los que esperan', async () => {
    vi.useFakeTimers({ now: 0 });
    let rate: number | null = 100_000;
    const fair = new FairBandwidth(() => rate, Date.now);
    await fair.take('ana', 300_000); // ráfaga 256 KiB → deuda
    let done = false;
    void fair.take('ana', 300_000).then(() => (done = true));
    await vi.advanceTimersByTimeAsync(10);
    expect(done).toBe(false);
    rate = null;
    await vi.advanceTimersByTimeAsync(3000);
    expect(done).toBe(true);
    expect(fair.waiting).toBe(0);
  });

  it('una espera cancelada sale de la cola', async () => {
    vi.useFakeTimers({ now: 0 });
    const fair = new FairBandwidth(() => 100_000, Date.now);
    await fair.take('ana', 400_000);
    const controller = new AbortController();
    const p = fair.take('ana', 10, controller.signal);
    controller.abort(new Error('bye'));
    await expect(p).rejects.toThrow('bye');
    expect(fair.waiting).toBe(0);
  });
});

describe('semáforo justo', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('da turnos alternos entre sujetos y respeta la espera máxima', async () => {
    vi.useFakeTimers({ now: 0 });
    let capacity = 1;
    const sem = new FairSemaphore(() => capacity);
    expect(await sem.acquire('ana', 1000)).toBe(true);
    const order: string[] = [];
    const a2 = sem.acquire('ana', 10_000).then((ok) => ok && order.push('ana2'));
    const a3 = sem.acquire('ana', 10_000).then((ok) => ok && order.push('ana3'));
    const b1 = sem.acquire('beto', 10_000).then((ok) => ok && order.push('beto1'));
    expect(sem.waiting).toBe(3);
    sem.release('ana');
    await Promise.resolve();
    sem.release('ana');
    await Promise.resolve();
    sem.release('beto');
    await Promise.all([a2, a3, b1]);
    // beto no espera detrás de todas las de ana.
    expect(order).toEqual(['ana2', 'beto1', 'ana3']);
    // Espera máxima agotada: false.
    const timeout = sem.acquire('carla', 500);
    await vi.advanceTimersByTimeAsync(600);
    expect(await timeout).toBe(false);
    expect(sem.waiting).toBe(0);
    // Subir la capacidad en caliente reparte huecos.
    const waiting = sem.acquire('dani', 10_000);
    capacity = 3;
    sem.drain();
    expect(await waiting).toBe(true);
  });

  it('un sujeto no ocupa más de su parte aunque haya huecos: queda sitio para otro', async () => {
    vi.useFakeTimers({ now: 0 });
    const sem = new FairSemaphore(
      () => 3,
      () => 2,
    );
    expect(await sem.acquire('ana', 1000)).toBe(true);
    expect(await sem.acquire('ana', 1000)).toBe(true);
    // La tercera de ana espera aunque quede un hueco libre…
    let third = false;
    const a3 = sem.acquire('ana', 5000).then((ok) => (third = ok));
    await Promise.resolve();
    expect(third).toBe(false);
    expect(sem.holding('ana')).toBe(2);
    expect(sem.queued('ana')).toBe(1);
    // …y beto, que llega después, pasa ya.
    expect(await sem.acquire('beto', 1000)).toBe(true);
    expect(sem.active).toBe(3);
    // Al soltar una de ana, la tercera de ana entra.
    sem.release('ana');
    await a3;
    expect(third).toBe(true);
    expect(sem.holding('ana')).toBe(2);
  });
});

describe('métricas: ventana de la última hora', () => {
  it('suma solo los 60 últimos minutos y separa sujetos', () => {
    let now = Date.UTC(2026, 11, 24, 10, 0, 0);
    const m = new UsageMetrics({} as Database, () => now);
    m.record('u1', 'bytesUp', 100);
    m.record('u1', 'requests');
    m.record('u2', 'bytesDown', 7);
    now += 30 * 60_000;
    m.record('u1', 'bytesUp', 50);
    m.record('u1', 'limited');
    expect(m.lastHour('u1')).toEqual({ bytesUp: 150, bytesDown: 0, requests: 1, limited: 1 });
    expect(m.lastHour('u2').bytesDown).toBe(7);
    now += 31 * 60_000;
    // El primer minuto ya salió de la ventana.
    expect(m.lastHour('u1')).toEqual({ bytesUp: 50, bytesDown: 0, requests: 0, limited: 1 });
    now += 120 * 60_000;
    expect(m.lastHour('u1')).toEqual({ bytesUp: 0, bytesDown: 0, requests: 0, limited: 0 });
    expect(m.totals.bytesUp).toBe(150);
  });

  it('la serie de 24 h tiene 24 puntos que acaban en la hora en curso', () => {
    const now = Date.UTC(2026, 11, 24, 10, 30, 0);
    const m = new UsageMetrics({} as Database, () => now);
    const points = m.seriesPoints(
      new Map([
        [Date.UTC(2026, 11, 24, 10), { bytesUp: 1, bytesDown: 2, requests: 3, limited: 0 }],
      ]),
    );
    expect(points).toHaveLength(24);
    expect(points[23]).toMatchObject({ hour: '2026-12-24T10:00:00.000Z', bytesDown: 2 });
    expect(points[0]!.hour).toBe('2026-12-23T11:00:00.000Z');
  });
});

describe('política de límites', () => {
  it('admin sin límites salvo override; usuarios con los por defecto', () => {
    const policy = structuredClone(DEFAULT_LIMITS_POLICY);
    const admin = { id: '00000000-0000-4000-8000-000000000001', role: 'admin' as const };
    const user = { id: '00000000-0000-4000-8000-000000000002', role: 'user' as const };
    expect(effectiveUserLimits(policy, admin)).toEqual(UNLIMITED_USER_LIMITS);
    expect(effectiveUserLimits(policy, user)).toEqual(policy.defaults);
    policy.users[admin.id] = { uploadConcurrency: 2 };
    policy.users[user.id] = { uploadBytesPerSec: null, requestsPerMinute: 60 };
    expect(effectiveUserLimits(policy, admin).uploadConcurrency).toBe(2);
    expect(effectiveUserLimits(policy, user)).toMatchObject({
      uploadBytesPerSec: null,
      requestsPerMinute: 60,
      downloadBytesPerSec: 40 * MBPS,
    });
    expect(limitsPolicySchema.safeParse(policy).success).toBe(true);
  });

  it('rechaza valores absurdos y campos desconocidos', () => {
    expect(userLimitsOverrideSchema.safeParse({ uploadConcurrency: 0 }).success).toBe(false);
    expect(userLimitsOverrideSchema.safeParse({ uploadBytesPerSec: 10 }).success).toBe(false);
    expect(userLimitsOverrideSchema.safeParse({ requestsPerMinute: 5 }).success).toBe(false);
    expect(userLimitsOverrideSchema.safeParse({ foo: 1 }).success).toBe(false);
    expect(userLimitsOverrideSchema.safeParse({ uploadConcurrency: null }).success).toBe(true);
  });
});
