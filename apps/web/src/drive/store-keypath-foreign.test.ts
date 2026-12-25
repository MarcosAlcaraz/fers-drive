/**
 * Regresión de la auditoría global (D-032) con árboles recibidos: un nodo de un grant ajeno que el
 * servidor vuelve a servir como propio (HIGH-1, ataque B), el dueño del grant en la caché (LOW-2) y
 * el suelo de epoch de cada grant en el destinatario (MEDIUM-1). La primera es la PoC del auditor
 * con la expectativa invertida: fallaba en e6a67cc.
 */
import { type PublicIdentity, type SyncNode, toBase64Url } from '@fers-drive/shared';
import { describe, expect, it, vi } from 'vitest';
import type * as apiModule from '../api';

const routes = new Map<string, unknown>();
/** Respuestas a POST por ruta exacta (por defecto `{}`). */
const posts = new Map<string, (body: unknown) => unknown>();
const bodies = new Map<string, unknown>();
const calls: string[] = [];
const ops: { op: string; args: Record<string, unknown> }[] = [];
const prefs = { version: 0, encPrefs: null as string | null };

vi.mock('../api', async (orig) => {
  const real = await orig<typeof apiModule>();
  return {
    ...real,
    get: vi.fn(async (path: string) => {
      calls.push(`GET ${path}`);
      if (path === '/api/me/prefs') return { ...prefs };
      for (const [prefix, value] of routes) if (path.startsWith(prefix)) return value;
      throw new real.ApiError(404, 'not_found');
    }),
    api: vi.fn(async (method: string, path: string, body?: { encPrefs: string }) => {
      calls.push(`${method} ${path}`);
      if (path === '/api/me/prefs' && body) {
        prefs.version++;
        prefs.encPrefs = body.encPrefs;
        return { version: prefs.version };
      }
      return {};
    }),
    post: vi.fn(async (path: string, body?: unknown) => {
      calls.push(`POST ${path}`);
      bodies.set(path, body);
      const handler = posts.get(path);
      return handler ? handler(body) : {};
    }),
  };
});

const rotateSubtree = vi.fn();
vi.mock('../crypto/instance', () => ({
  getCrypto: () => ({
    call: vi.fn(async (op: string, args: Record<string, unknown>) => {
      if (op === 'accountStatus') return { userId: 'yo', identity: true };
      if (op === 'verifyContact') return { fingerprint: `fp-${String(args.userId)}` };
      if (op === 'encryptPrefs')
        return {
          encPrefs: new TextEncoder().encode(JSON.stringify({ c: args.counter, p: args.prefs })),
        };
      if (op === 'decryptPrefs') {
        const v = JSON.parse(new TextDecoder().decode(args.encPrefs as Uint8Array));
        return { counter: v.c, prefs: v.p };
      }
      if (op === 'rotateSubtree') return rotateSubtree(args);
      ops.push({ op, args });
      if (op === 'unwrapNodeKey')
        return { nk: `nk-unwrap-${String(args.childId)}-via-${String(args.parentId)}` };
      if (op === 'openRootKey') return { nk: 'nk-openRootKey' };
      if (op === 'openGrant')
        return {
          nk: `nk-grant-${String(args.grantId)}-${String(args.epoch)}-${Array.from(args.ownerPkSign as Uint8Array).join('.')}`,
        };
      if (op === 'decryptNodeName') return { name: `nombre-de-${String(args.nk)}` };
      if (op === 'rewrapNodeKey') return { wrappedKey: new Uint8Array([9, 9]) };
      if (op === 'createChildNode')
        return { nk: 'nk-new', encMeta: new Uint8Array([1]), wrappedKey: new Uint8Array([2]) };
      if (op === 'releaseKey') return {};
      throw new Error(op);
    }),
  }),
}));

const { DriveStore } = await import('./store');

const node = (id: string, parentId: string | null): SyncNode => ({
  id,
  parentId,
  type: 'folder',
  encMeta: '',
  wrappedKey: toBase64Url(new TextEncoder().encode(id)),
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
});

const alicia: PublicIdentity = {
  id: 'alicia',
  username: 'alicia',
  keyVersion: 1,
  pkSign: 'AAAA',
  pkEnc: 'BBBB',
  pkSig: 'CCCC',
};

function setup() {
  routes.clear();
  posts.clear();
  bodies.clear();
  calls.length = 0;
  prefs.version = 0;
  prefs.encPrefs = null;
  localStorage.clear();
  rotateSubtree.mockReset();
  routes.set('/api/me/keys', { root: { id: 'r' } });
  routes.set('/api/sync', {
    nodes: [node('r', null), node('mia', 'r')],
    tombstones: [],
    nextSince: 1,
    hasMore: false,
  });
  routes.set('/api/shares/received/g1/nodes', {
    // El servidor cuelga la raíz recibida de MI carpeta «mia».
    nodes: [node('f', 'mia'), node('f2', 'f')],
    hasMore: false,
  });
  routes.set('/api/shares/received', [
    {
      id: 'g1',
      role: 'editor',
      keyEpoch: 0,
      sealedKey: 'AAAA',
      signature: 'AAAA',
      owner: alicia,
      node: node('f', 'mia'),
      createdAt: '',
      nested: false,
    },
  ]);
  routes.set('/api/rotations/pending', { nodeIds: [] });
  return new DriveStore();
}

const grant = (over: Record<string, unknown> = {}) => ({
  id: 'g1',
  role: 'editor',
  keyEpoch: 0,
  sealedKey: 'AAAA',
  signature: 'AAAA',
  owner: alicia,
  node: node('f', 'mia'),
  createdAt: '',
  nested: false,
  ...over,
});

describe('HIGH-1 (ataque B): un nodo recibido servido como propio no conserva su NK ajena', () => {
  it('una carpeta recibida pasa a colgar de la mía con el mismo sobre: se vuelve a abrir por mi camino', async () => {
    const store = setup();
    await store.sync();
    await store.acceptOwner(store.pendingShares()[0]!);
    expect(store.isForeign('f2')).toBe(true);
    const foreignNk = await store.key('f2');
    expect(foreignNk).toBe('nk-unwrap-f2-via-f');
    expect(await store.name('f2')).toBe('nombre-de-nk-unwrap-f2-via-f');
    // El servidor deja de servir f2 en el grant y lo sirve como MÍO dentro de «mia», mismo sobre.
    routes.set('/api/shares/received/g1/nodes', { nodes: [node('f', 'mia')], hasMore: false });
    routes.set('/api/sync', {
      nodes: [node('r', null), node('mia', 'r'), { ...node('f2', 'mia'), changeSeq: 2 }],
      tombstones: [],
      nextSince: 2,
      hasMore: false,
    });
    await store.sync();
    await store.sync();
    expect(store.isForeign('f2')).toBe(false);
    // L5 (revisión del PR #20): el último nombre conocido se liga al camino; el ajeno no se enseña.
    expect(store.lastName('f2')).toBeUndefined();
    ops.length = 0;
    await store.createFolder('f2', 'nóminas').catch(() => undefined);
    const create = ops.find((o) => o.op === 'createChildNode');
    // La NK ajena en caché no se usa: f2 se abre con la NK de «mia» (en el worker real fallaría).
    expect(create?.args.parent).not.toBe(foreignNk);
    expect(create?.args.scope).toBe('own');
    expect(
      ops.some(
        (o) => o.op === 'unwrapNodeKey' && o.args.childId === 'f2' && o.args.parentId === 'mia',
      ),
    ).toBe(true);
    // Ni el nombre descifrado por el camino ajeno.
    expect(await store.name('f2')).toBe('nombre-de-nk-unwrap-f2-via-mia');
  });

  it('lo creado dentro de lo recibido exige el origen del grant', async () => {
    const store = setup();
    await store.sync();
    await store.acceptOwner(store.pendingShares()[0]!);
    ops.length = 0;
    await store.createFolder('f2', 'nueva');
    expect(ops.find((o) => o.op === 'createChildNode')?.args.scope).toBe('grant:g1');
  });
});

describe('LOW-2: la caché del grant incluye al dueño', () => {
  it('el mismo grant (id, rol, sobre) con otro dueño se vuelve a abrir con sus claves', async () => {
    const store = setup();
    await store.sync();
    await store.acceptOwner(store.pendingShares()[0]!);
    expect(await store.key('f')).toBe('nk-grant-g1-0-0.0.0');
    const mallory = { ...alicia, id: 'mallory', username: 'mallory', pkSign: 'MMMM' };
    routes.set('/api/shares/received', [grant({ owner: mallory })]);
    await store.sync();
    await store.acceptOwner(store.pendingShares()[0]!);
    expect(store.ownerOf('f')?.id).toBe('mallory');
    const opened = ops.filter((o) => o.op === 'openGrant').length;
    expect(await store.key('f')).toBe('nk-grant-g1-0-48.195.12');
    expect(ops.filter((o) => o.op === 'openGrant').length).toBe(opened + 1);
  });
});

describe('MEDIUM-1: el destinatario recuerda la mayor epoch de cada grant', () => {
  it('tras abrir el grant en la epoch 2, el servidor no puede volver a la 1', async () => {
    const store = setup();
    routes.set('/api/shares/received', [
      grant({ keyEpoch: 2, node: { ...node('f', 'mia'), keyEpoch: 2 } }),
    ]);
    routes.set('/api/shares/received/g1/nodes', {
      nodes: [{ ...node('f', 'mia'), keyEpoch: 2 }, node('f2', 'f')],
      hasMore: false,
    });
    await store.sync();
    await store.acceptOwner(store.pendingShares()[0]!);
    await store.key('f');
    await vi.waitFor(() => expect(store.keyring.grantEpochFloor('g1')).toBe(2));
    // Reversión: el sobre sellado de antes de rotar (que conoce el revocado), con la epoch 1.
    routes.set('/api/shares/received', [grant({ keyEpoch: 1, sealedKey: 'BBBB' })]);
    await store.sync();
    await expect(store.key('f')).rejects.toMatchObject({ code: 'key_rollback' });
    await expect(store.key('f2')).rejects.toMatchObject({ code: 'key_rollback' });
    ops.length = 0;
    await expect(store.createFolder('f2', 'x')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(ops.some((o) => o.op === 'createChildNode')).toBe(false);
  });
});
