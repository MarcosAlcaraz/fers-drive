/**
 * Regresión de la revisión del PR #20 (D-032): los suelos de epoch valen para toda la cadena y con
 * la NK en caché (M1), restaurar a la raíz no saca una NK revertida de debajo de su suelo (M1), y
 * otra pestaña con el llavero ya cargado ve el suelo nuevo (M2: marcas locales y relectura del
 * llavero). Son las PoC del revisor con la expectativa invertida: fallaban en 48cdf94.
 */
import { type OwnerFileRequest, type SyncNode, toBase64Url } from '@fers-drive/shared';
import { describe, expect, it, vi } from 'vitest';
import type * as apiModule from '../api';

const routes = new Map<string, unknown>();
const bodies = new Map<string, unknown>();
const calls: string[] = [];
const prefs = { version: 0, encPrefs: null as string | null };
const ops: { op: string; args: Record<string, unknown> }[] = [];
/** Servidor malicioso: hace fallar `adopt` siempre (y acepta cualquier escritura). */
/** Lo que «guarda» el servidor al confirmar una rotación (cambia lo que sirve `/api/sync`). */
let rotationApplies: (() => void) | null = null;
let evilPrefsDown = false;
/** Servidor malicioso: sirve una copia antigua del llavero. */
let stalePrefs: { version: number; encPrefs: string | null } | null = null;
const evil: { failAdopt: boolean; adoptReply?: (id: string) => unknown } = { failAdopt: false };

vi.mock('../api', async (orig) => {
  const real = await orig<typeof apiModule>();
  return {
    ...real,
    get: vi.fn(async (path: string) => {
      calls.push(`GET ${path}`);
      if (path === '/api/me/prefs') {
        if (evilPrefsDown) throw new real.ApiError(503, 'unavailable');
        return { ...(stalePrefs ?? prefs) };
      }
      for (const [prefix, value] of routes) if (path.startsWith(prefix)) return value;
      throw new real.ApiError(404, 'not_found');
    }),
    api: vi.fn(async (method: string, path: string, body?: { encPrefs: string }) => {
      calls.push(`${method} ${path}`);
      bodies.set(`${method} ${path}`, body);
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
      if (path.endsWith('/adopt')) {
        if (evil.failAdopt) throw new Error('500');
        if (evil.adoptReply) return evil.adoptReply(path.split('/')[3]!);
        const id = path.split('/')[3]!;
        return {
          ...sealed(id, 'mia'),
          wrapKind: 'parent',
          wrapRef: null,
          keyEpoch: 1,
          wrappedKey: toBase64Url(new Uint8Array([7])),
        };
      }
      if (path.endsWith('/restore') && !(body as { parentId?: string })?.parentId) {
        throw new real.ApiError(409, 'parent_unavailable');
      }
      if (path.endsWith('/rotation')) {
        rotationApplies?.();
        return { quarantined: 0, dropped: 0 };
      }
      return {};
    }),
  };
});

const rotateSubtree = vi.fn();
vi.mock('../crypto/instance', () => ({
  getCrypto: () => ({
    call: vi.fn(async (op: string, args: Record<string, unknown>) => {
      ops.push({ op, args });
      if (op === 'accountStatus') return { userId: 'yo', identity: true };
      if (op === 'encryptPrefs')
        return {
          encPrefs: new TextEncoder().encode(JSON.stringify({ c: args.counter, p: args.prefs })),
        };
      if (op === 'decryptPrefs') {
        const v = JSON.parse(new TextDecoder().decode(args.encPrefs as Uint8Array));
        return { counter: v.c, prefs: v.p };
      }
      if (op === 'openRootKey') return { nk: 'nk-root' };
      if (op === 'unwrapNodeKey') return { nk: `nk-${String(args.childId)}@${String(args.epoch)}` };
      if (op === 'openRequestOwner') return { req: 'req-handle', fragment: 'frag', title: 't' };
      if (op === 'openSealedRequestNode') return { nk: 'nk-sealed' };
      if (op === 'rekeySealedFile') {
        const versions = args.versions as { id: string }[];
        return {
          keyEpoch: (args.keyEpoch as number) + 1,
          wrappedKey: new Uint8Array([7]),
          encMeta: new Uint8Array([8]),
          versions: versions.map((v) => ({ id: v.id, wrappedCvk: new Uint8Array([9]) })),
        };
      }
      if (op === 'openLinkOwnerCopy') return { fragment: 'f'.repeat(43) };
      if (op === 'relinkCredentials')
        return {
          wrappedNk: new Uint8Array([1]),
          ownerCopy: new Uint8Array([2]),
          linkAuth: new Uint8Array([3]),
          password: null,
        };
      if (op === 'rotateSubtree') return rotateSubtree(args);
      if (op === 'releaseKey') return {};
      if (op === 'rewrapNodeKey') return { wrappedKey: new Uint8Array([4, 4]) };
      if (op === 'encryptNodeName') return { encMeta: new Uint8Array([5]) };
      if (op === 'decryptNodeName') return { name: 'inyectado.pdf' };
      if (op === 'createChildNode')
        return { nk: 'nk-new', encMeta: new Uint8Array([5]), wrappedKey: new Uint8Array([6]) };
      throw new Error(op);
    }),
  }),
}));

const { DriveStore } = await import('./store');

const b64 = (s: string) => toBase64Url(new TextEncoder().encode(s));

function folderNode(id: string, parentId: string | null, keyEpoch = 0): SyncNode {
  return {
    id,
    parentId,
    type: 'folder',
    encMeta: b64('m'),
    wrappedKey: b64(id),
    wrapKind: parentId ? 'parent' : 'master',
    keyEpoch,
    currentVersionId: null,
    cipherBytes: 0,
    starred: false,
    shared: false,
    trashedBy: null,
    trashedAt: null,
    createdAt: '',
    updatedAt: '',
    changeSeq: 1,
  };
}

function sealed(id: string, parentId: string, extra: Partial<SyncNode> = {}): SyncNode {
  return {
    ...folderNode(id, parentId),
    type: 'file',
    wrapKind: 'sealed_request',
    wrapRef: 'R1',
    currentVersionId: `${id}-v1`,
    ...extra,
  };
}

const request = (id: string, keyEpoch = 0): OwnerFileRequest => ({
  id,
  folderId: 'mia',
  keyEpoch,
  pkReq: b64('pk'),
  ownerKey: b64(`ok-${id}`),
  encTitle: b64('t'),
  askName: false,
  expiresAt: '2099-01-01T00:00:00.000Z',
  maxFiles: 10,
  maxBytes: 10_000_000,
  usedFiles: 0,
  usedBytes: 0,
  closedAt: null,
  createdAt: '',
  pending: 1,
});

function setup(nodes: SyncNode[], requests: OwnerFileRequest[] = [request('R1')]) {
  routes.clear();
  bodies.clear();
  calls.length = 0;
  ops.length = 0;
  evil.failAdopt = false;
  evil.adoptReply = undefined;
  rotationApplies = null;
  evilPrefsDown = false;
  stalePrefs = null;
  prefs.version = 0;
  prefs.encPrefs = null;
  localStorage.clear();
  rotateSubtree.mockReset();
  routes.set('/api/me/keys', { root: { id: 'r' } });
  routes.set('/api/sync', {
    nodes: [folderNode('r', null), folderNode('mia', 'r'), ...nodes],
    tombstones: [],
    nextSince: 1,
    hasMore: false,
  });
  routes.set('/api/shares/received', []);
  routes.set('/api/requests', requests);
  routes.set('/api/rotations/pending', { nodeIds: [] });
  return new DriveStore();
}

function serve(nodes: SyncNode[], seq = 2) {
  routes.set('/api/sync', { nodes, tombstones: [], nextSince: seq, hasMore: false });
}

const rotated = () => ({
  ...folderNode('mia', 'r', 1),
  wrappedKey: toBase64Url(new Uint8Array([1, 1])),
});

/** El dueño rota «mia» (revoca a alguien): suelo epochs[mia] = 1 en el llavero y en este navegador. */
async function rotateMia(store: InstanceType<typeof DriveStore>) {
  routes.set('/api/nodes/mia/rotation', {
    rootId: 'mia',
    parentId: 'r',
    nodes: [{ id: 'mia', parentId: 'r', keyEpoch: 0, wrappedKey: b64('mia'), encMeta: b64('m') }],
    versions: [],
    shares: [],
  });
  rotateSubtree.mockResolvedValue({
    nodes: [
      {
        id: 'mia',
        parentId: 'r',
        keyEpoch: 0,
        wrappedKey: new Uint8Array([1, 1]),
        encMeta: new Uint8Array([2]),
      },
    ],
    versions: [],
    shares: [],
    dropped: [],
    undecryptable: { nodes: [], versions: [], names: [] },
  });
  rotationApplies = () => serve([folderNode('r', null), rotated()], 3);
  await store.rotate('mia');
  expect(store.keyring.epochFloor('mia')).toBe(1);
}

const trashedSub = () => ({
  ...folderNode('sub', 'mia', 0),
  trashedAt: '2026-01-01T00:00:00.000Z',
});

describe('M1: restaurar a la raíz no saca una NK revertida de debajo de su suelo', () => {
  it('con el llavero caído, la marca local de este navegador ya bloquea la NK de antes de rotar', async () => {
    const store = setup([], []);
    await store.sync();
    await rotateMia(store);
    // Recarga: el servidor sirve el árbol de antes de la rotación y hace fallar /api/me/prefs.
    evilPrefsDown = true;
    const reloaded = new DriveStore();
    serve([folderNode('r', null), folderNode('mia', 'r', 0), trashedSub()], 10);
    await reloaded.sync();
    expect(reloaded.keyringError).not.toBeNull();
    await expect(reloaded.key('sub')).rejects.toMatchObject({ code: 'key_rollback' });
    evilPrefsDown = false;
    ops.length = 0;
    await expect(reloaded.restore('sub')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(ops.some((o) => o.op === 'rewrapNodeKey')).toBe(false);
  });

  it('sin marca local (otro navegador), se lee sin guardar en caché y restaurar comprueba el suelo', async () => {
    const store = setup([], []);
    await store.sync();
    await rotateMia(store);
    for (const k of Object.keys(localStorage))
      if (k.startsWith('fd.epochs.')) localStorage.removeItem(k);
    evilPrefsDown = true;
    const reloaded = new DriveStore();
    serve([folderNode('r', null), folderNode('mia', 'r', 0), trashedSub()], 10);
    await reloaded.sync();
    // Sin llavero no se conoce el suelo: se puede leer, pero la NK no se guarda en caché.
    await expect(reloaded.key('sub')).resolves.toBe('nk-sub@0');
    ops.length = 0;
    await expect(reloaded.key('sub')).resolves.toBe('nk-sub@0');
    expect(ops.filter((o) => o.op === 'unwrapNodeKey').length).toBeGreaterThan(0);
    // Ni se escribe: sin llavero no hay suelos.
    await expect(reloaded.createFolder('sub', 'x')).rejects.toBeTruthy();
    // El llavero vuelve: restaurar a la raíz comprueba toda la cadena antes de re-envolver.
    evilPrefsDown = false;
    ops.length = 0;
    await expect(reloaded.restore('sub')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(ops.some((o) => o.op === 'rewrapNodeKey')).toBe(false);
    // Y con el llavero cargado, la cadena se comprueba aunque la NK esté en caché.
    await expect(reloaded.key('sub')).rejects.toMatchObject({ code: 'key_rollback' });
    await expect(reloaded.createFolder('sub', 'secreto')).rejects.toMatchObject({
      code: 'key_rollback',
    });
    expect(ops.some((o) => o.op === 'createChildNode')).toBe(false);
  });

  it('mover tampoco re-envuelve una NK revertida', async () => {
    const store = setup([], []);
    await store.sync();
    await rotateMia(store);
    serve([folderNode('r', null), folderNode('mia', 'r', 0), folderNode('sub', 'mia', 0)], 10);
    await store.sync();
    ops.length = 0;
    await expect(store.move('sub', 'r')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(ops.some((o) => o.op === 'rewrapNodeKey')).toBe(false);
  });
});

describe('rotar una carpeta no revive la clave antigua de una de dentro', () => {
  it('una subcarpeta del plan por debajo de su suelo detiene la rotación', async () => {
    const store = setup([], []);
    await store.sync();
    await rotateMia(store);
    serve([folderNode('r', null), folderNode('top', 'r'), { ...rotated(), parentId: 'top' }], 4);
    await store.sync();
    rotateSubtree.mockClear();
    routes.set('/api/nodes/top/rotation', {
      rootId: 'top',
      parentId: 'r',
      nodes: [
        { id: 'top', parentId: 'r', keyEpoch: 0, wrappedKey: b64('top'), encMeta: b64('m') },
        { id: 'mia', parentId: 'top', keyEpoch: 0, wrappedKey: b64('mia'), encMeta: b64('m') },
      ],
      versions: [],
      shares: [],
    });
    await expect(store.rotate('top')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(rotateSubtree).not.toHaveBeenCalled();
  });
});

describe('M2: otra pestaña con el llavero ya cargado ve el suelo', () => {
  it('T2 cargó el llavero antes de que T1 rotara; el servidor revierte para T2 y T2 no escribe', async () => {
    const t1 = setup([], []);
    await t1.sync();
    const t2 = new DriveStore();
    await t2.sync(); // carga el llavero (sin suelos todavía)
    await rotateMia(t1);
    await t2.sync();
    await expect(t2.key('mia')).resolves.toBe('nk-mia@1');
    // El servidor le sirve a T2 el árbol revertido.
    serve([folderNode('r', null), folderNode('mia', 'r', 0)], 20);
    await t2.sync();
    ops.length = 0;
    await expect(t2.createFolder('mia', 'nuevo')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(ops.some((o) => o.op === 'createChildNode')).toBe(false);
  });

  it('T2 nunca abrió la epoch nueva: relee el llavero (versión anunciada) y ve el suelo', async () => {
    const t1 = setup([], []);
    await t1.sync();
    const t2 = new DriveStore();
    await t2.sync();
    await rotateMia(t1);
    // Otro dispositivo: sin las marcas locales de T1.
    for (const k of Object.keys(localStorage))
      if (k.startsWith('fd.epochs.')) localStorage.removeItem(k);
    t2.epochMarks.forget(['mia'], []);
    serve([folderNode('r', null), folderNode('mia', 'r', 0)], 20);
    routes.set('/api/sync', {
      ...(routes.get('/api/sync') as object),
      prefsVersion: prefs.version,
    });
    await t2.sync();
    expect(t2.keyring.epochFloor('mia')).toBe(1);
    await expect(t2.createFolder('mia', 'nuevo')).rejects.toMatchObject({ code: 'key_rollback' });
  });

  it('si además le sirve un llavero antiguo, la relectura falla (contador visto) y no se escribe', async () => {
    const t1 = setup([], []);
    await t1.sync();
    const old = { ...prefs };
    const t2 = new DriveStore();
    await t2.sync();
    await rotateMia(t1);
    t2.epochMarks.forget(['mia'], []);
    for (const k of Object.keys(localStorage))
      if (k.startsWith('fd.epochs.')) localStorage.removeItem(k);
    stalePrefs = old;
    serve([folderNode('r', null), folderNode('mia', 'r', 0)], 20);
    routes.set('/api/sync', { ...(routes.get('/api/sync') as object), prefsVersion: 99 });
    await t2.sync();
    expect(t2.keyringError).toBe('keyring_rollback');
    ops.length = 0;
    await expect(t2.createFolder('mia', 'nuevo')).rejects.toMatchObject({
      code: 'keyring_rollback',
    });
    expect(ops.some((o) => o.op === 'createChildNode')).toBe(false);
  });
});
