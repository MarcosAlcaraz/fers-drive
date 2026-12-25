/**
 * E/S de las fuentes de importación (revisión del PR #18, L3): una sola llamada en vuelo en todo el
 * proceso y, si una se cuelga, la fuente queda `unavailable` sin recibir más llamadas hasta que
 * responda.
 */
import { describe, expect, it } from 'vitest';
import { SourceIo } from '../src/import/source.js';

describe('SourceIo (L3)', () => {
  it('una sola llamada a la vez, en orden', async () => {
    const io = new SourceIo();
    let inFlight = 0;
    let max = 0;
    const order: number[] = [];
    const op = (i: number) => async () => {
      inFlight++;
      max = Math.max(max, inFlight);
      await new Promise((r) => setTimeout(r, 5));
      order.push(i);
      inFlight--;
      return i;
    };
    const out = await Promise.all([0, 1, 2, 3].map((i) => io.run(i % 2 ? 'a' : 'b', op(i))));
    expect(out).toEqual([0, 1, 2, 3]);
    expect(order).toEqual([0, 1, 2, 3]);
    expect(max).toBe(1);
  });

  it('una llamada colgada marca la fuente y no se le hacen más hasta que responda', async () => {
    const io = new SourceIo();
    io.timeoutMs = 30;
    let answer!: () => void;
    const hung = new Promise<string>((r) => (answer = () => r('tarde')));
    await expect(io.run('usb', () => hung)).rejects.toMatchObject({ code: 'unavailable' });
    expect(io.isStuck('usb')).toBe(true);
    // Sin llamar a la fuente colgada.
    let called = false;
    await expect(
      io.run('usb', async () => {
        called = true;
      }),
    ).rejects.toMatchObject({ code: 'unavailable' });
    expect(called).toBe(false);
    // Las demás fuentes siguen (el turno se soltó).
    await expect(io.run('otra', async () => 'ok')).resolves.toBe('ok');
    // Cuando la colgada responde, la fuente vuelve.
    answer();
    await hung;
    await new Promise((r) => setTimeout(r, 0));
    expect(io.isStuck('usb')).toBe(false);
    await expect(io.run('usb', async () => 'de nuevo')).resolves.toBe('de nuevo');
  });

  it('los errores de la llamada se propagan tal cual y sueltan el turno', async () => {
    const io = new SourceIo();
    await expect(
      io.run('usb', () => Promise.reject(Object.assign(new Error('x'), { code: 'EIO' }))),
    ).rejects.toMatchObject({ code: 'EIO' });
    await expect(io.run('usb', async () => 1)).resolves.toBe(1);
  });
});
