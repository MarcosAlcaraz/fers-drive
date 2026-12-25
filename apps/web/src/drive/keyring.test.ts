import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicIdentity } from '@fers-drive/shared';
import type * as apiModule from '../api';
import { ApiError } from '../api';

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

const identity = (pkSign: string, pkEnc = 'AAAA'): PublicIdentity => ({
  id: '0190a1b2-c3d4-7e5f-8a9b-0000000000b2',
  username: 'beto',
  keyVersion: 1,
  pkSign,
  pkEnc,
  pkSig: 'AAAA',
});

describe('Keyring (TOFU)', () => {
  beforeEach(() => {
    server.version = 0;
    server.encPrefs = null;
    server.conflicts = 0;
    localStorage.clear();
  });

  it('fija la primera vez, reconoce las mismas claves y avisa si cambian', async () => {
    const ring = new Keyring();
    const first = await ring.check(identity('BBBB'));
    expect(first.status).toBe('new');
    await ring.pin(identity('BBBB'), first.fingerprint, false);
    expect((await ring.check(identity('BBBB'))).status).toBe('pinned');
    await ring.setVerified(identity('BBBB').id, true);
    expect((await ring.check(identity('BBBB'))).status).toBe('verified');

    // Otra pestaña (u otro dispositivo) lee el llavero guardado.
    const other = new Keyring();
    const changed = await other.check(identity('CCCC'));
    expect(changed).toMatchObject({ status: 'changed', previous: first.fingerprint });
    // Aceptar la clave nueva la fija sin «verificada».
    await other.pin(identity('CCCC'), changed.fingerprint, false);
    expect((await other.check(identity('CCCC'))).status).toBe('pinned');
  });

  it('servidor malicioso: rechaza un llavero borrado o más antiguo (anti-reversión)', async () => {
    const ring = new Keyring();
    await ring.pin(identity('BBBB'), 'fp1', false);
    const old = server.encPrefs;
    await ring.pin(identity('CCCC'), 'fp2', false);
    // El servidor devuelve la versión anterior (sin el cambio de claves) …
    server.encPrefs = old;
    await expect(new Keyring().load()).rejects.toMatchObject({ code: 'keyring_rollback' });
    // … o hace como si nunca hubiera existido.
    server.encPrefs = null;
    await expect(new Keyring().load()).rejects.toMatchObject({ code: 'keyring_rollback' });
  });

  it('servidor malicioso: rechaza un llavero bifurcado (mismo contador, otro contenido)', async () => {
    const ring = new Keyring();
    await ring.pin(identity('BBBB'), 'fp1', false);
    const real = server.encPrefs;
    // El servidor fabrica otra versión con el mismo contador (p. ej. la de otro dispositivo que
    // escribió en paralelo sobre la misma base) y la sirve a este.
    server.encPrefs = b64(enc({ c: 1, p: { v: 3, contacts: {}, rotations: {}, grants: {} } }));
    await expect(new Keyring().load()).rejects.toMatchObject({ code: 'keyring_fork' });
    // El mismo blob que vio este dispositivo sí se acepta.
    server.encPrefs = real;
    await expect(new Keyring().load()).resolves.toBeUndefined();
  });

  it('un dispositivo sin referencia (nuevo) acepta el llavero que le den (documentado)', async () => {
    server.encPrefs = b64(enc({ c: 5, p: { v: 3, contacts: {}, rotations: {}, grants: {} } }));
    await expect(new Keyring().load()).resolves.toBeUndefined();
    expect(localStorage.getItem('fd.prefsCounter.yo')).toMatch(/^5:[0-9a-f]{64}$/);
  });

  it('anota los grants propios y los olvida', async () => {
    const ring = new Keyring();
    await ring.recordGrants({ s1: { nodeId: 'n1', granteeId: 'u1' } });
    expect(await new Keyring().grants()).toEqual({ s1: { nodeId: 'n1', granteeId: 'u1' } });
    await ring.forgetGrants(['s1']);
    expect(await new Keyring().grants()).toEqual({});
  });

  it('un nombre ya conocido con otro id se trata como claves cambiadas', async () => {
    const ring = new Keyring();
    await ring.pin(identity('BBBB'), 'fp-beto', true);
    const impostor = { ...identity('ZZZZ'), id: '0190a1b2-c3d4-7e5f-8a9b-0000000000ff' };
    expect(await ring.check(impostor)).toMatchObject({
      status: 'changed',
      previous: 'fp-beto',
      usernameReused: true,
    });
  });

  it('anota y borra las rotaciones comprometidas con los grants revocados', async () => {
    const ring = new Keyring();
    await ring.recordIntent('nodo-1', 'revoke', 'grant-1');
    await ring.recordIntent('nodo-1', 'revoke', 'grant-2');
    expect(await new Keyring().revokedShareIds()).toEqual(['grant-1', 'grant-2']);
    await ring.clearIntents(['nodo-1']);
    expect(await new Keyring().intents()).toEqual({});
  });

  it('propaga una firma de claves no válida', async () => {
    const ring = new Keyring();
    await expect(ring.check({ ...identity('BBBB'), id: 'malo' })).rejects.toMatchObject({
      code: 'invalid_signature',
    });
  });

  it('reintenta ante un conflicto de versión y se rinde tras tres', async () => {
    const ring = new Keyring();
    server.conflicts = 1;
    await ring.pin(identity('BBBB'), 'fp', false);
    expect(server.encPrefs).not.toBeNull();
    server.conflicts = 5;
    await expect(ring.pin(identity('DDDD'), 'fp2', false)).rejects.toBeInstanceOf(ApiError);
  });
});
