import { describe, expect, it } from 'vitest';
import { Recorder, mbps, percentile, summarize } from '../src/stats.js';

describe('estadísticas del generador de carga', () => {
  it('percentiles por rango más cercano', () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(xs, 50)).toBe(50);
    expect(percentile(xs, 95)).toBe(95);
    expect(percentile(xs, 99)).toBe(99);
    expect(percentile([], 95)).toBe(0);
    expect(summarize([3, 1, 2])).toMatchObject({ count: 3, p50: 2, max: 3 });
  });

  it('agrupa estados con su código y calcula el rendimiento', () => {
    const rec = new Recorder();
    rec.add('PUT /x', { ms: 10, status: 200, bytes: 1_000_000 });
    rec.add('PUT /x', { ms: 30, status: 429, code: 'upload_concurrency', bytes: 0 });
    rec.endedAt = rec.startedAt + 1000;
    const s = rec.summary()['PUT /x']!;
    expect(s.statuses).toEqual({ '200': 1, '429 upload_concurrency': 1 });
    expect(s.ok).toBe(1);
    expect(s.bytesPerSec).toBe(1_000_000);
    expect(mbps(s.bytesPerSec)).toBe(8);
  });
});
