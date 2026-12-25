import type { SyncNode } from '@fers-drive/shared';
import { describe, expect, it } from 'vitest';
import { DriveStore } from './store';

const node = (id: string, parentId: string | null, trashed = false): SyncNode => ({
  id,
  parentId,
  type: 'folder',
  encMeta: '',
  wrappedKey: id,
  wrapKind: parentId ? 'parent' : 'master',
  keyEpoch: 0,
  currentVersionId: null,
  cipherBytes: 0,
  starred: false,
  shared: false,
  trashedBy: null,
  trashedAt: trashed ? '2026-12-24T00:00:00Z' : null,
  createdAt: '',
  updatedAt: '',
  changeSeq: 1,
});

describe('DriveStore: recorridos de padres', () => {
  it('cadena normal hasta la raíz', () => {
    const store = new DriveStore();
    for (const n of [node('r', null), node('a', 'r'), node('b', 'a', true), node('c', 'b')]) {
      store.nodes.set(n.id, n);
    }
    expect(store.ancestry('c')).toMatchObject({ cycle: false });
    expect(store.ancestry('c').chain.map((n) => n.id)).toEqual(['c', 'b', 'a', 'r']);
    expect(store.isTrashed('c')).toBe(true);
    expect(store.isTrashed('a')).toBe(false);
    expect(store.moveTargets('a').map((n) => n.id)).toEqual([]);
  });

  it('un ciclo de padres (servidor malicioso) no cuelga el cliente', async () => {
    const store = new DriveStore();
    for (const n of [node('r', null), node('x', 'y'), node('y', 'x'), node('a', 'r')]) {
      store.nodes.set(n.id, n);
    }
    expect(store.ancestry('x').cycle).toBe(true);
    expect(store.isTrashed('x')).toBe(true);
    expect(store.moveTargets('a').map((n) => n.id)).not.toContain('x');
    await expect(store.key('x')).rejects.toThrow(/cycle/);
  });
});

describe('DriveStore.walk: rutas para el zip', () => {
  it('desambigua nombres repetidos dentro de cada carpeta («x (1).ext»)', async () => {
    const store = new DriveStore();
    const file = (id: string, parentId: string): SyncNode => ({
      ...node(id, parentId),
      type: 'file',
      currentVersionId: `v-${id}`,
    });
    const names: Record<string, string> = {
      d: 'docs',
      d2: 'docs',
      f1: 'a.txt',
      f2: 'a.txt',
      f3: 'a.txt',
      g1: 'a.txt',
    };
    for (const n of [
      node('r', null),
      node('d', 'r'),
      node('d2', 'r'),
      file('f1', 'd'),
      file('f2', 'd'),
      file('f3', 'd'),
      file('g1', 'd2'),
    ]) {
      store.nodes.set(n.id, n);
    }
    store.name = (id: string) => Promise.resolve(names[id] ?? null);
    const paths = (await store.walk('r', 'zip')).map((e) => e.path);
    expect(paths).toEqual([
      'zip/docs',
      'zip/docs/a.txt',
      'zip/docs/a (1).txt',
      'zip/docs/a (2).txt',
      'zip/docs (1)',
      'zip/docs (1)/a.txt',
    ]);
    expect(new Set(paths).size).toBe(paths.length);
  });
});
