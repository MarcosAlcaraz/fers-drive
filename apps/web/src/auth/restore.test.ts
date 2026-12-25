import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import type * as ApiModuleNs from '../api';
import { CryptoWorkerError } from '../crypto/rpc';

type ApiModule = typeof ApiModuleNs;
const calls: string[] = [];
const api = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const worker = vi.hoisted(() => ({ call: vi.fn() }));

vi.mock('../api', async (orig) => ({ ...(await orig<ApiModule>()), ...api }));
vi.mock('../crypto/instance', () => ({ getCrypto: () => worker }));

const { restore } = await import('./flows');

const ME = { id: 'u', username: 'ana', role: 'user', totpEnabled: false };

describe('restore() en la recarga', () => {
  beforeEach(() => {
    calls.length = 0;
    api.get.mockReset().mockResolvedValue(ME);
    api.post.mockReset().mockImplementation(async (path: string) => {
      calls.push(path);
      return { sessionSecret: 'AAAA', userId: 'u' };
    });
    worker.call.mockReset().mockImplementation(async (op: string) => {
      calls.push(op);
      return {};
    });
  });

  it('desbloquea con la sesión y el registro del dispositivo', async () => {
    expect(await restore()).toEqual(ME);
    expect(calls).toEqual(['/api/session/unlock', 'restoreSession']);
  });

  it('un error de red no borra la sesión ni el dispositivo', async () => {
    api.post.mockRejectedValueOnce(new ApiError(0, 'network'));
    await expect(restore()).rejects.toMatchObject({ code: 'network' });
    expect(calls).not.toContain('forgetDevice');
    expect(calls).not.toContain('/api/auth/logout');
  });

  it('un 5xx del desbloqueo tampoco borra nada', async () => {
    api.post.mockRejectedValueOnce(new ApiError(500, 'internal'));
    await expect(restore()).rejects.toBeInstanceOf(ApiError);
    expect(calls).not.toContain('forgetDevice');
  });

  it('401 borra el registro del dispositivo', async () => {
    api.post.mockRejectedValueOnce(new ApiError(401, 'unauthorized'));
    expect(await restore()).toBeNull();
    expect(calls).toContain('forgetDevice');
    expect(calls).not.toContain('/api/auth/logout');
  });

  it('sin registro en el dispositivo: logout y vuelta al login', async () => {
    worker.call.mockImplementation(async (op: string) => {
      calls.push(op);
      if (op === 'restoreSession') throw new CryptoWorkerError('no_device_session', 'x');
      return {};
    });
    expect(await restore()).toBeNull();
    expect(calls).toContain('/api/auth/logout');
    expect(calls).toContain('forgetDevice');
  });

  it('otro fallo del worker se propaga sin borrar', async () => {
    worker.call.mockImplementation(async (op: string) => {
      calls.push(op);
      if (op === 'restoreSession') throw new CryptoWorkerError('terminated', 'x');
      return {};
    });
    await expect(restore()).rejects.toMatchObject({ code: 'terminated' });
    expect(calls).not.toContain('forgetDevice');
  });
});
