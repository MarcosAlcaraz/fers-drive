/**
 * DriveStore para la búsqueda (change 12): nombres por lotes con las mismas reglas de camino de
 * claves que `key()`, papelera en una pasada y destacados compartidos.
 */
import { type SyncNode, toBase64Url } from '@fers-drive/shared';
import { describe, expect, it, vi } from 'vitest';

const ops: { op: string; args: Record<string, unknown> }[] = [];
const dec = (b: unknown) => new TextDecoder().decode(b as Uint8Array);

vi.mock('../crypto/instance', () => ({
  getCrypto: () => ({
    call: vi.fn(async (op: string, args: Record<string, unknown>) => {
      ops.push({ op, args });
      if (op === 'openRootKey') return { nk: 'nk-root' };
      if (op === 'unwrapNodeKey') {
        if (dec(args.wrapped) === 'roto') throw new Error('bad');
        return { nk: `nk-${String(args.childId)}` };
      }
      if (op === 'decryptNodeName') return { name: `nombre:${dec(args.encMeta)}` };
      if (op === 'decryptChildNames') {
        const children = args.children as { encMeta: Uint8Array }[];
        return {
          names: children.map((c) =>
            dec(c.encMeta) === 'ilegible' ? null : { name: `nombre:${dec(c.encMeta)}` },
          ),
        };
      }
      throw new Error(op);
    }),
  }),
}));

const { DriveStore } = await import('./store');

const enc = (s: string) => toBase64Url(new TextEncoder().encode(s));
const node = (id: string, parentId: string | null, extra: Partial<SyncNode> = {}): SyncNode => ({
  id,
  parentId,
  type: 'folder',
  encMeta: enc(id),
  wrappedKey: enc(`wk-${id}`),
  wrapKind: parentId ? 'parent' : 'master',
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
  ...extra,
});

describe('DriveStore.decryptNames', () => {
  it('agrupa los hijos por carpeta en una llamada y rellena las cachés', async () => {
    const store = new DriveStore();
    store.rootId = 'r';
    for (const n of [
      node('r', null),
      node('a', 'r'),
      node('b', 'r'),
      node('c', 'a'),
      node('x', 'a', { encMeta: enc('ilegible') }),
    ]) {
      store.nodes.set(n.id, n);
    }
    ops.length = 0;
    const names = await store.decryptNames(['r', 'a', 'b', 'c', 'x']);
    expect(Object.fromEntries(names)).toEqual({
      r: 'nombre:r',
      a: 'nombre:a',
      b: 'nombre:b',
      c: 'nombre:c',
      x: null,
    });
    const batches = ops.filter((o) => o.op === 'decryptChildNames');
    expect(batches.map((o) => o.args.parentId).sort()).toEqual(['a', 'r']);
    expect(store.peekName('c')).toBe('nombre:c');
    expect(store.peekName('x')).toBeNull();
    // Ya en caché: no vuelve al worker.
    ops.length = 0;
    await store.decryptNames(['a', 'c']);
    expect(ops).toEqual([]);
  });

  it('sin clave del padre, sus hijos quedan ilegibles (no se inventa otro camino)', async () => {
    const store = new DriveStore();
    store.rootId = 'r';
    for (const n of [
      node('r', null),
      node('p', 'r', { wrappedKey: enc('roto') }),
      node('h', 'p'),
    ]) {
      store.nodes.set(n.id, n);
    }
    const names = await store.decryptNames(['h']);
    expect(names.get('h')).toBeNull();
  });

  it('archivos de solicitudes y raíces ajenas van por el camino individual', async () => {
    const store = new DriveStore();
    store.rootId = 'r';
    for (const n of [
      node('r', null),
      node('s', 'r', { type: 'file', wrapKind: 'sealed_request', wrapRef: null }),
      node('otra', null),
    ]) {
      store.nodes.set(n.id, n);
    }
    ops.length = 0;
    const names = await store.decryptNames(['s', 'otra']);
    // Sin solicitud conocida ni grant: ilegibles, como con `name()`.
    expect(names.get('s')).toBeNull();
    expect(names.get('otra')).toBeNull();
    expect(ops.some((o) => o.op === 'decryptChildNames')).toBe(false);
  });
});

describe('DriveStore.trashedSet', () => {
  it('coincide con isTrashed, también con ciclos', () => {
    const store = new DriveStore();
    for (const n of [
      node('r', null),
      node('a', 'r', { trashedAt: '2026-12-24T00:00:00Z' }),
      node('b', 'a'),
      node('c', 'b'),
      node('d', 'r'),
      node('x', 'y'),
      node('y', 'x'),
    ]) {
      store.nodes.set(n.id, n);
    }
    const set = store.trashedSet();
    for (const id of store.nodes.keys()) expect(set.has(id)).toBe(store.isTrashed(id));
    expect([...set].sort()).toEqual(['a', 'b', 'c', 'x', 'y']);
  });
});

describe('DriveStore.starred', () => {
  it('incluye la raíz de un grant recibido destacada', () => {
    const store = new DriveStore();
    store.nodes.set('r', node('r', null, { starred: true }));
    store.nodes.set('own', node('own', 'r', { starred: true }));
    store.nodes.set('g', node('g', null, { starred: true }));
    (store as unknown as { foreign: Set<string> }).foreign.add('g');
    expect(
      store
        .starred()
        .map((n) => n.id)
        .sort(),
    ).toEqual(['g', 'own']);
  });
});
