/**
 * Regresión de la revisión del PR #20 (L1, L2; D-032): las escrituras del llavero van en una cola,
 * así que los suelos de muchos grants abiertos a la vez no se pierden ni le quitan los reintentos a
 * la operación del usuario; y los suelos se pueden olvidar (compactar) antes del tope.
 */
import { describe, expect, it, vi } from 'vitest';
import type * as apiModule from '../api';

// Servidor de prefs y worker simulados: el llavero viaja «cifrado» como JSON en base64url.
const server = { version: 0, encPrefs: null as string | null, conflicts: 0 };
const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
const b64 = (u: Uint8Array) => Buffer.from(u).toString('base64url');

vi.mock('../api', async (orig) => {
  const real = await orig<typeof apiModule>();
  return {
    ...real,
    get: vi.fn(async () => ({ version: server.version, encPrefs: server.encPrefs })),
    api: vi.fn(
      async (_m: string, _p: string, body: { encPrefs: string; expectedVersion: number }) => {
        if (server.conflicts > 0) {
          server.conflicts--;
          server.version++;
          throw new real.ApiError(409, 'conflict');
        }
        if (body.expectedVersion !== server.version) throw new real.ApiError(409, 'conflict');
        server.version++;
        server.encPrefs = body.encPrefs;
        return { version: server.version };
      },
    ),
  };
});

vi.mock('../crypto/instance', () => ({
  getCrypto: () => ({
    call: vi.fn(async (op: string, args: Record<string, unknown>) => {
      if (op === 'verifyContact') {
        if (args.userId === 'malo')
          throw Object.assign(new Error('x'), { code: 'invalid_signature' });
        return {
          fingerprint: `fp-${b64(args.pkSign as Uint8Array)}-${b64(args.pkEnc as Uint8Array)}`,
        };
      }
      if (op === 'accountStatus') return { userId: 'yo', identity: true };
      if (op === 'encryptPrefs') return { encPrefs: enc({ c: args.counter, p: args.prefs }) };
      if (op === 'decryptPrefs') {
        const v = JSON.parse(new TextDecoder().decode(args.encPrefs as Uint8Array));
        return { counter: v.c, prefs: v.p };
      }
      throw new Error(op);
    }),
  }),
}));

const { Keyring } = await import('./keyring');

describe('cola de escrituras del llavero', () => {
  for (const at of [6, 9]) {
    it(`grants rotados abiertos a la vez y una revocación en la posición ${at}: nada se pierde`, async () => {
      server.version = 0;
      server.encPrefs = null;
      server.conflicts = 0;
      localStorage.clear();
      const ring = new Keyring();
      await ring.load();
      const grants = Array.from({ length: 12 }, (_, i) => `g${i}`);
      const tasks: Promise<string>[] = [];
      let userIdx = -1;
      grants.forEach((g, i) => {
        if (i === at) {
          userIdx = tasks.length;
          tasks.push(
            ring.recordIntent('nodo', 'revoke', 'share-1').then(
              () => 'ok',
              (e) => e.code,
            ),
          );
        }
        tasks.push(
          ring.recordGrantEpoch(g, 3).then(
            () => 'ok',
            (e) => e.code,
          ),
        );
      });
      const results = await Promise.all(tasks);
      expect(results[userIdx]).toBe('ok');
      expect(results.every((r) => r === 'ok')).toBe(true);
      const fresh = new Keyring();
      await fresh.load();
      expect(grants.filter((g) => fresh.grantEpochFloor(g) === 3)).toEqual(grants);
      expect(ring.floorWriteError).toBeNull();
    });
  }

  it('un conflicto de otra pestaña se relee y se reintenta sin perder lo anotado', async () => {
    server.version = 0;
    server.encPrefs = null;
    localStorage.clear();
    const ring = new Keyring();
    await ring.load();
    server.conflicts = 2;
    await ring.recordGrantEpoch('g', 2);
    const fresh = new Keyring();
    await fresh.load();
    expect(fresh.grantEpochFloor('g')).toBe(2);
  });

  it('un fallo al anotar un suelo queda visible', async () => {
    server.version = 0;
    server.encPrefs = null;
    localStorage.clear();
    const ring = new Keyring();
    await ring.load();
    server.conflicts = 50;
    await expect(ring.recordGrantEpoch('g', 2)).rejects.toMatchObject({ code: 'conflict' });
    expect(ring.floorWriteError).toBe('conflict');
    server.conflicts = 0;
  });

  it('L2: los suelos de lo purgado o abandonado se olvidan', async () => {
    server.version = 0;
    server.encPrefs = null;
    localStorage.clear();
    const ring = new Keyring();
    await ring.load();
    await ring.recordEpochs({ a: 2, b: 3 });
    await ring.recordGrantEpoch('g', 4);
    await ring.forgetFloors(['a'], ['g']);
    const fresh = new Keyring();
    await fresh.load();
    expect([fresh.epochFloor('a'), fresh.epochFloor('b'), fresh.grantEpochFloor('g')]).toEqual([
      0, 3, 0,
    ]);
    expect(fresh.nearLimit).toBe(false);
  });
});
