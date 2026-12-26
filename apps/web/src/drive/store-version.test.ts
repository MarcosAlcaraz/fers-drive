import type { FileVersion, SyncNode } from '@fers-drive/shared';
import type * as ApiModule from '../api';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** Servidor falso: qué versión da por vigente y cuál dice el árbol en la siguiente sincronización. */
const server = { current: 'v1', tree: 'v1', syncs: 0, copies: [] as Record<string, unknown>[] };
/** Sincronizaciones reales en curso (`/api/sync`), para la prueba de concurrencia. */
const pages: { since: string; reply: (since: number) => void }[] = [];
let epochs: unknown[] = [];
let onCopy: () => void = () => undefined;

vi.mock('../api', async (original) => {
  const api = await original<typeof ApiModule>();
  return {
    ...api,
    get: (path: string) => {
      if (path.endsWith('/versions')) {
        return Promise.resolve([
          { id: server.current, current: true, blobId: 'b', wrappedCvk: 'AA', encVmeta: 'AA' },
        ]);
      }
      if (path.startsWith('/api/sync')) {
        return new Promise((resolve) =>
          pages.push({
            since: new URL(path, 'http://x').searchParams.get('since')!,
            reply: (nextSince) => resolve({ nodes: [], tombstones: [], nextSince, hasMore: false }),
          }),
        );
      }
      return Promise.reject(new api.ApiError(404, 'not_found'));
    },
    post: (_path: string, body: Record<string, unknown>) => {
      server.copies.push(body);
      onCopy();
      if (body.sourceVersionId !== server.current) {
        return Promise.reject(new api.ApiError(409, 'version_changed'));
      }
      return Promise.resolve({ ...file('copy'), currentVersionId: body.versionId });
    },
  };
});

vi.mock('../crypto/instance', () => ({
  getCrypto: () => ({
    call: (method: string, args: Record<string, unknown>) => {
      if (method === 'unwrapContentKey') epochs.push(args.epoch);
      if (method === 'unwrapContentKey') return Promise.resolve({ cvk: `cvk-${args.versionId}` });
      if (method === 'createChildNode') {
        return Promise.resolve({
          nk: 'nk',
          encMeta: new Uint8Array(1),
          wrappedKey: new Uint8Array(1),
        });
      }
      return Promise.resolve({ wrappedCvk: new Uint8Array(1) });
    },
  }),
}));

const { DriveStore } = await import('./store');

const file = (id: string): SyncNode =>
  ({
    id,
    parentId: 'r',
    type: 'file',
    encMeta: '',
    wrappedKey: id,
    wrapKind: 'parent',
    keyEpoch: 0,
    currentVersionId: 'v1',
    trashedAt: null,
  }) as unknown as SyncNode;

function makeStore() {
  const store = new DriveStore();
  store.nodes.set('f', file('f'));
  store.key = () => Promise.resolve('nk' as never);
  store.sync = () => {
    server.syncs++;
    store.nodes.set('f', { ...file('f'), currentVersionId: server.tree });
    return Promise.resolve();
  };
  Object.assign(store, {
    ensureWritable: () => Promise.resolve(),
    assertAccepted: () => undefined,
    scopeOf: () => undefined,
  });
  return store;
}

beforeEach(() => {
  Object.assign(server, { current: 'v1', tree: 'v1', syncs: 0, copies: [] });
  onCopy = () => undefined;
  pages.length = 0;
  epochs = [];
});

describe('sincronizaciones a la vez', () => {
  it('van de una en una y las que esperan comparten la siguiente', async () => {
    const store = new DriveStore();
    store.rootId = 'r';
    store.syncShared = () => Promise.resolve();
    const first = store.sync();
    const rest = [store.sync(), store.sync(), store.sync()];
    await vi.waitFor(() => expect(pages).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 20));
    expect(pages).toHaveLength(1);
    pages[0]!.reply(5);
    await first;
    await vi.waitFor(() => expect(pages).toHaveLength(2));
    expect(pages[1]!.since).toBe('5');
    pages[1]!.reply(9);
    await Promise.all(rest);
    expect(pages).toHaveLength(2);
  });
});

describe('versión vigente', () => {
  const id = (v: Promise<FileVersion>) => v.then((x) => x.id);

  it('la del árbol, sin sincronizar de más', async () => {
    expect(await id(makeStore().currentVersion('f'))).toBe('v1');
    expect(server.syncs).toBe(0);
  });

  it('otro dispositivo la acaba de cambiar: sincroniza y la abre', async () => {
    Object.assign(server, { current: 'v2', tree: 'v2' });
    expect(await id(makeStore().currentVersion('f'))).toBe('v2');
    expect(server.syncs).toBe(1);
  });

  it('una antigua presentada como vigente no se abre', async () => {
    Object.assign(server, { current: 'v0', tree: 'v1' });
    await expect(makeStore().currentVersion('f')).rejects.toMatchObject({
      code: 'version_changed',
    });
    expect(server.syncs).toBe(1);
  });

  it('una concreta del historial se abre aunque no sea la vigente', async () => {
    server.current = 'v0';
    expect(await id(makeStore().currentVersion('f', 'v0'))).toBe('v0');
  });
});

describe('copiar', () => {
  it('dice de qué versión es la clave y repite si cambió entre medias', async () => {
    onCopy = () => Object.assign(server, { current: 'v2', tree: 'v2' });
    await makeStore().copy('f', 'r', 'copia');
    expect(server.copies.map((c) => c.sourceVersionId)).toEqual(['v1', 'v2']);
    // Ids nuevos en cada intento.
    expect(server.copies[0]!.versionId).not.toBe(server.copies[1]!.versionId);
  });

  it('con la epoch de después de sincronizar', async () => {
    Object.assign(server, { current: 'v2', tree: 'v2' });
    const store = makeStore();
    store.sync = () => {
      store.nodes.set('f', { ...file('f'), currentVersionId: 'v2', keyEpoch: 3 });
      return Promise.resolve();
    };
    await store.copy('f', 'r', 'copia');
    expect(epochs).toEqual([3]);
  });

  it('si no para de cambiar, falla sin insistir', async () => {
    let n = 1;
    onCopy = () => {
      n++;
      Object.assign(server, { current: `v${n}`, tree: `v${n}` });
    };
    await expect(makeStore().copy('f', 'r', 'copia')).rejects.toMatchObject({
      code: 'version_changed',
    });
    expect(server.copies).toHaveLength(2);
  });
});
