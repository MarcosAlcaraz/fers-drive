// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api';
import { DriveStore } from '../drive/store';
import { UploadManager } from './uploader';

const cryptoCalls: string[] = [];
vi.mock('../crypto/instance', () => ({
  getCrypto: () => ({
    call: vi.fn(async (op: string) => {
      cryptoCalls.push(op);
      if (op === 'openVersion') return { cvk: 'cvk', meta: { size: 3 } };
      return {};
    }),
  }),
}));

interface Internals {
  jobs: Record<string, unknown>[];
  createWithRetry<T>(nodeId: string, versionId: string, fn: () => Promise<T>): Promise<unknown>;
  create(job: Record<string, unknown>): Promise<void>;
  process(job: Record<string, unknown>): Promise<void>;
}

function manager() {
  // Concurrencia 0: nada se procesa, solo se prueba la lógica de estado.
  const m = new UploadManager(new DriveStore(), { concurrency: 0 });
  return { m, internals: m as unknown as Internals };
}

function restoredJob(over: Record<string, unknown> = {}) {
  return {
    id: 'job',
    name: 'informe (1).txt',
    srcName: 'informe.txt',
    size: 3,
    sent: 0,
    status: 'needs_file',
    error: null,
    resumed: true,
    waiting: false,
    file: null,
    target: { kind: 'new', parentId: 'p', name: 'informe (1).txt' },
    upload: { id: 'u1', nodeId: 'n1', versionId: 'v1', kind: 'file' },
    cvk: null,
    mtime: 1000,
    abort: null,
    replaces: null,
    ...over,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('UploadManager: reanudar', () => {
  it('compara con el nombre del archivo de origen, no con el del nodo («x (1).ext»)', () => {
    const { m, internals } = manager();
    internals.jobs.push(restoredJob());
    const file = new File(['abc'], 'informe.txt', { lastModified: 1000 });
    expect(m.provideFile('job', file)).toBe('resumed');
    expect(internals.jobs[0]!.upload).toMatchObject({ id: 'u1' });
  });

  it('otro archivo (nombre, tamaño o fecha distintos) va como versión nueva del mismo nodo', () => {
    for (const file of [
      new File(['abc'], 'otro.txt', { lastModified: 1000 }),
      new File(['abcd'], 'informe.txt', { lastModified: 1000 }),
      new File(['abc'], 'informe.txt', { lastModified: 2000 }),
    ]) {
      const { m, internals } = manager();
      internals.jobs.push(restoredJob());
      expect(m.provideFile('job', file)).toBe('new_version');
      expect(internals.jobs[0]).toMatchObject({
        upload: null,
        replaces: 'u1',
        target: { kind: 'version', nodeId: 'n1' },
      });
    }
  });

  it('subidas antiguas sin nombre de origen se comparan con el nombre del nodo', () => {
    const { m, internals } = manager();
    internals.jobs.push(restoredJob({ srcName: null, name: 'informe.txt' }));
    expect(m.provideFile('job', new File(['abc'], 'informe.txt', { lastModified: 1000 }))).toBe(
      'resumed',
    );
  });
});

describe('UploadManager: alta con respuesta perdida', () => {
  it('un 409 en el reintento adopta la subida que ya existe con ese nodo y versión', async () => {
    const { internals } = manager();
    const existing = { id: 'u9', nodeId: 'n9', versionId: 'v9' };
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(JSON.stringify([{ id: 'other', nodeId: 'x', versionId: 'y' }, existing]), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          }),
      ),
    );
    let calls = 0;
    const res = await internals.createWithRetry('n9', 'v9', () => {
      calls++;
      return Promise.reject(
        calls === 1 ? new ApiError(0, 'network') : new ApiError(409, 'conflict'),
      );
    });
    expect(calls).toBe(2);
    expect(res).toEqual({ upload: existing });
  });

  it('un 409 al primer intento no se adopta (es un conflicto de verdad)', async () => {
    const { internals } = manager();
    await expect(
      internals.createWithRetry('n9', 'v9', () => Promise.reject(new ApiError(409, 'conflict'))),
    ).rejects.toMatchObject({ code: 'conflict' });
  });
});

describe('UploadManager: cancelar mientras se crea', () => {
  it('la subida creada tras cancelar se borra en el servidor al momento', async () => {
    const { m, internals } = manager();
    const job = restoredJob({ status: 'queued', file: new File(['abc'], 'a.txt'), upload: null });
    internals.jobs.push(job);
    const requests: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method ?? 'GET'} ${url}`);
        return new Response(null, { status: 204 });
      }),
    );
    internals.create = async (j) => {
      // El usuario cancela mientras el alta viaja: `cancel()` aún no ve la subida.
      await m.cancel('job');
      j.upload = { id: 'u5', nodeId: 'n5', versionId: 'v5', kind: 'file' };
    };
    await internals.process(job);
    expect(requests).toEqual(['DELETE /api/uploads/u5']);
    expect(job).toMatchObject({ status: 'cancelled', upload: null });
  });
});

describe('UploadManager: límites del servidor (change 14)', () => {
  interface Retry {
    withRetry<T>(
      signal: AbortSignal | undefined,
      fn: () => Promise<T>,
      job?: Record<string, unknown>,
    ): Promise<T>;
  }

  it('un 429 con Retry-After espera lo indicado sin gastar intentos y marca «esperando turno»', async () => {
    vi.useFakeTimers();
    try {
      const { m, internals } = manager();
      const job = restoredJob({ status: 'uploading', waiting: false });
      internals.jobs.push(job);
      let calls = 0;
      const waitingSeen: boolean[] = [];
      m.subscribe(() => waitingSeen.push(m.snapshot()[0]!.waiting));
      const p = (m as unknown as Retry).withRetry(
        undefined,
        async () => {
          calls++;
          // Diez 429 seguidos (más que MAX_ATTEMPTS) y después bien.
          if (calls <= 10) throw new ApiError(429, 'upload_concurrency', 2);
          return 'ok';
        },
        job,
      );
      for (let i = 0; i < 10; i++) {
        // Antes de los 2 s del Retry-After no reintenta.
        await vi.advanceTimersByTimeAsync(1900);
        expect(calls).toBe(i + 1);
        await vi.advanceTimersByTimeAsync(100);
      }
      await expect(p).resolves.toBe('ok');
      expect(calls).toBe(11);
      expect(waitingSeen).toContain(true);
      expect(job.waiting).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('otros errores transitorios siguen agotando los intentos', async () => {
    vi.useFakeTimers();
    try {
      const { m } = manager();
      let calls = 0;
      const p = (m as unknown as Retry).withRetry(undefined, async () => {
        calls++;
        throw new ApiError(503, 'storage_unavailable');
      });
      const settled = p.catch((e: unknown) => e);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await settled).toBeInstanceOf(ApiError);
      expect(calls).toBe(6);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('UploadManager: subidas recuperadas solo donde se puede escribir (D-032, LOW-3)', () => {
  const node = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    parentId: 'p',
    type: 'file',
    encMeta: 'AA',
    wrappedKey: 'AA',
    wrapKind: 'parent',
    wrapRef: null,
    keyEpoch: 0,
    currentVersionId: null,
    cipherBytes: 0,
    starred: false,
    shared: false,
    trashedBy: null,
    trashedAt: null,
    createdAt: '',
    updatedAt: '',
    changeSeq: 1,
    ...over,
  });
  const upload = (over: Record<string, unknown> = {}) => ({
    id: 'u1',
    kind: 'version',
    nodeId: 'n1',
    versionId: 'v1',
    blobId: 'b1',
    wrappedCvk: 'AA',
    encVmeta: 'AA',
    keyEpoch: 0,
    cipherSize: 10,
    chunkLog2: 20,
    totalChunks: 1,
    received: [],
    createdAt: '',
    expiresAt: '',
    ...over,
  });

  function withNode(over: Record<string, unknown>) {
    const store = new DriveStore();
    store.nodes.set('n1', node('n1', over) as never);
    const m = new UploadManager(store, { concurrency: 0 });
    const requests: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: RequestInit) => {
        requests.push(`${init?.method ?? 'GET'} ${url}`);
        return new Response(JSON.stringify([upload()]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );
    return { store, m, internals: m as unknown as Internals, requests };
  }

  it('no ofrece reanudar en un archivo recibido sin aceptar ni con otra epoch', async () => {
    for (const over of [{ wrapKind: 'sealed_request', wrapRef: 'R1' }, { keyEpoch: 1 }]) {
      const { m, store, requests } = withNode(over);
      // Aunque su NK «abriera» (la del sobre sellado, o la de antes de rotar), no se ofrece.
      const key = vi.spyOn(store, 'key').mockResolvedValue('nk' as never);
      vi.spyOn(store, 'name').mockResolvedValue('informe.txt');
      cryptoCalls.length = 0;
      await m.restore();
      expect(m.snapshot()).toEqual([]);
      expect(key).not.toHaveBeenCalled();
      expect(cryptoCalls).toEqual([]);
      // Nunca se podrá terminar: se cancela en el servidor (revisión del PR #20, L4).
      expect(requests).toEqual(['GET /api/uploads', 'DELETE /api/uploads/u1']);
    }
  });

  it('L4: al cargar, una lista del servidor no lanza rotaciones; lo que no se puede escribir ya se omite', async () => {
    const { m, store, requests } = withNode({});
    const ensure = vi.spyOn(store, 'ensureWritable');
    const rotate = vi.spyOn(store, 'rotate').mockResolvedValue(undefined as never);
    vi.spyOn(store, 'writableNow').mockResolvedValue(false);
    const key = vi.spyOn(store, 'key').mockResolvedValue('nk' as never);
    cryptoCalls.length = 0;
    await m.restore();
    expect(m.snapshot()).toEqual([]);
    expect(ensure).not.toHaveBeenCalled();
    expect(rotate).not.toHaveBeenCalled();
    expect(key).not.toHaveBeenCalled();
    // Se omite sin cancelarla: se ofrecerá cuando se pueda escribir.
    expect(requests).toEqual(['GET /api/uploads']);
  });

  it('reanudar comprueba antes que se puede escribir (no pide la subida ni envía trozos)', async () => {
    const { internals, requests } = withNode({ wrapKind: 'sealed_request', wrapRef: 'R1' });
    const job = restoredJob({
      status: 'uploading',
      file: new File(['abc'], 'informe.txt', { lastModified: 1000 }),
      upload: upload(),
      target: { kind: 'version', nodeId: 'n1' },
    });
    internals.jobs.push(job);
    await internals.process(job);
    expect(job).toMatchObject({ status: 'error', error: 'request_pending' });
    expect(requests).toEqual([]);
  });
});
