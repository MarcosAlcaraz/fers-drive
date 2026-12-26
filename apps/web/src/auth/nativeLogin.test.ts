import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import type * as ApiModuleNs from '../api';

type ApiModule = typeof ApiModuleNs;
const calls: string[] = [];
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const worker = vi.hoisted(() => ({ call: vi.fn() }));
vi.mock('../api', async (orig) => ({ ...(await orig<ApiModule>()), ...api }));
vi.mock('../crypto/instance', () => ({ getCrypto: () => worker }));
const { acceptNativeLogin } = await import('./flows');

const KEYS = {
  userId: 'u',
  identityKeyVersion: 1,
  wrappedSkEnc: 'AA',
  wrappedSkSign: 'AA',
  pkEnc: 'AA',
  pkSign: 'AA',
  pkSig: 'AA',
};

describe('acceptNativeLogin()', () => {
  const claim = vi.fn();
  const confirm = vi.fn();
  const done = vi.fn();
  const run = () => acceptNativeLogin({ nonce: 'AAAA', remember: true, claim, confirm, done });
  beforeEach(() => {
    calls.length = 0;
    api.get.mockReset().mockResolvedValue(KEYS);
    api.post.mockReset().mockImplementation(async (path: string) => {
      calls.push(path);
      return { sessionSecret: 'AAAA' };
    });
    worker.call.mockReset().mockImplementation(async (op: string) => {
      calls.push(op);
      return { pk: new Uint8Array(32) };
    });
    claim.mockReset().mockResolvedValue('BBBB');
    confirm.mockReset().mockImplementation(async () => void calls.push('confirm'));
    done.mockReset().mockResolvedValue(undefined);
  });

  it('pide las claves una vez y guarda la sesión del dispositivo', async () => {
    await run();
    expect(claim).toHaveBeenCalledExactlyOnceWith('A'.repeat(43));
    expect(calls).toEqual([
      'beginHandoff',
      'acceptHandoff',
      '/api/session/unlock',
      'persistSession',
      'confirm',
    ]);
    expect(done).toHaveBeenCalledOnce();
  });

  it('si el servidor falla, no llega a pedir las claves', async () => {
    api.get.mockRejectedValue(new ApiError(0, 'network'));
    await expect(run()).rejects.toMatchObject({ code: 'network' });
    expect(claim).not.toHaveBeenCalled();
    expect(calls).toContain('/api/auth/logout');
  });

  it.each([
    ['la app no entrega', () => claim.mockRejectedValue(new Error('no_handoff'))],
    ['la app ya lo había anulado', () => confirm.mockRejectedValue(new Error('no_handoff'))],
    ['la interfaz no carga', () => done.mockRejectedValue(new ApiError(0, 'network'))],
  ])('si %s, no queda media sesión', async (_name, arrange) => {
    arrange();
    await expect(run()).rejects.toThrow();
    expect(calls).toEqual(expect.arrayContaining(['/api/auth/logout', 'wipe', 'forgetDevice']));
  });
});
