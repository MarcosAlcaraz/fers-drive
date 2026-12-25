/**
 * Regresión de la auditoría global frente a un servidor malicioso (D-032): las cachés de claves,
 * nombres y metadatos se indexan por el camino de claves completo (HIGH-1), `adopt` solo vale con
 * la respuesta exacta, suelos de epoch tras rotar (MEDIUM-1) y plan de rotación comprobado (LOW-1).
 * Las pruebas de HIGH-1 son las PoC del auditor con la expectativa invertida: fallaban en e6a67cc.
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
const evil: { failAdopt: boolean; adoptReply?: (id: string) => unknown } = { failAdopt: false };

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

const version = (id: string) => ({
  id,
  blobId: id,
  wrappedCvk: b64(`cvk-${id}`),
  encVmeta: b64('v'),
  formatVersion: 1,
  contentAlg: 1,
  chunkLog2: 20,
  cipherSize: 100,
  current: true,
  createdAt: '',
  createdBy: null,
});

function setup(nodes: SyncNode[], requests: OwnerFileRequest[] = [request('R1')]) {
  routes.clear();
  bodies.clear();
  calls.length = 0;
  ops.length = 0;
  evil.failAdopt = false;
  evil.adoptReply = undefined;
  rotationApplies = null;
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

const adopted = () =>
  calls.filter((c) => c.startsWith('POST /api/nodes/') && c.endsWith('/adopt')).map((c) => c);

const sealedHandle = 'nk-sealed';
const writesWith = (op: string) =>
  ops.filter((o) => o.op === op).map((o) => o.args.nk ?? o.args.parent);

function serve(nodes: SyncNode[], seq = 2) {
  routes.set('/api/sync', { nodes, tombstones: [], nextSince: seq, hasMore: false });
}

describe('HIGH-1: la caché de NK sigue el camino de claves (PoC de la auditoría)', () => {
  it('adopt «200» con wrapKind=parent y el MISMO sobre sellado: no se acepta ni se cifra con la NK sellada', async () => {
    const store = setup([sealed('x', 'mia')]);
    routes.set('/api/nodes/x/versions', [version('x-v1')]);
    // El servidor responde a adopt «aceptado», pero devuelve el sobre sellado original.
    evil.adoptReply = (id) => ({ ...sealed(id, 'mia'), wrapKind: 'parent', wrapRef: null });
    await store.sync();
    // La web muestra el nombre (abre la NK sellada con sk_req y la guarda en caché).
    await store.name('x');
    await vi.waitFor(() => expect(adopted()).toEqual(['POST /api/nodes/x/adopt']));
    // La respuesta no es lo enviado: no se fusiona; sigue pendiente.
    await vi.waitFor(() => expect(store.isPendingReceived('x')).toBe(true));
    expect(store.nodes.get('x')).toMatchObject({ wrapKind: 'sealed_request' });
    await expect(store.acceptReceived('x')).rejects.toMatchObject({ code: 'adopt_unverified' });
    // Y en la siguiente sincronización lo sirve como «aceptado» con el mismo sobre.
    serve([{ ...sealed('x', 'mia'), wrapKind: 'parent', wrapRef: null, changeSeq: 2 }]);
    await store.sync();
    ops.length = 0;
    await store.rename('x', 'secreto-nuevo.txt');
    // La NK se vuelve a abrir por su camino nuevo (con la de la carpeta, que en el worker real
    // fallaría con un sobre sellado), nunca la sellada en caché.
    expect(writesWith('encryptNodeName')).not.toContain(sealedHandle);
    expect(ops.some((o) => o.op === 'unwrapNodeKey' && o.args.childId === 'x')).toBe(true);
    expect(await store.key('x')).not.toBe(sealedHandle);
    // Lo que cifra va con el origen esperado: el worker rechaza una NK sellada (D-032).
    expect(ops.find((o) => o.op === 'encryptNodeName')?.args.scope).toBe('own');
  });

  it('adopt saboteado; en la siguiente sync el servidor cambia solo wrapKind a parent', async () => {
    const store = setup([sealed('x', 'mia')]);
    routes.set('/api/nodes/x/versions', [version('x-v1')]);
    evil.failAdopt = true;
    await store.sync();
    await store.name('x');
    await store.adoptPending();
    expect(store.isPendingReceived('x')).toBe(true);
    serve([{ ...sealed('x', 'mia'), wrapKind: 'parent', wrapRef: null, changeSeq: 2 }]);
    await store.sync();
    ops.length = 0;
    await store.rename('x', 'otro');
    expect(writesWith('encryptNodeName')).not.toContain(sealedHandle);
    expect(ops.some((o) => o.op === 'unwrapNodeKey' && o.args.childId === 'x')).toBe(true);
  });

  it('variante: además lo convierte en carpeta; lo que se crea dentro no va con la NK sellada', async () => {
    const store = setup([sealed('x', 'mia')]);
    routes.set('/api/nodes/x/versions', [version('x-v1')]);
    evil.failAdopt = true;
    await store.sync();
    await store.name('x');
    serve([
      {
        ...sealed('x', 'mia'),
        type: 'folder',
        currentVersionId: null,
        wrapKind: 'parent',
        wrapRef: null,
        changeSeq: 2,
      },
    ]);
    await store.sync();
    ops.length = 0;
    await store.createFolder('x', 'carpeta-privada').catch(() => undefined);
    const create = ops.find((o) => o.op === 'createChildNode');
    expect(create?.args.parent).not.toBe(sealedHandle);
  });

  it('el nombre en caché tampoco sobrevive a un cambio del camino (búsqueda, D-027)', async () => {
    const store = setup([sealed('x', 'mia')]);
    evil.failAdopt = true;
    await store.sync();
    expect(await store.name('x')).toBe('inyectado.pdf');
    const before = ops.filter((o) => o.op === 'decryptNodeName').length;
    serve([{ ...sealed('x', 'mia'), wrapKind: 'parent', wrapRef: null, changeSeq: 2 }]);
    await store.sync();
    expect(store.peekName('x')).toBeUndefined();
    await store.name('x');
    const again = ops.filter((o) => o.op === 'decryptNodeName');
    expect(again.length).toBe(before + 1);
    expect(again.at(-1)!.args.nk).not.toBe(sealedHandle);
  });

  it('formas de envolver estrictas: `master` solo en mi raíz, `parent` en el resto', async () => {
    const store = setup([
      { ...folderNode('m2', 'mia'), wrapKind: 'master' },
      folderNode('suelta', null),
      { ...folderNode('imp', 'mia'), wrapKind: 'sealed_import' },
    ]);
    await store.sync();
    for (const id of ['m2', 'suelta', 'imp']) {
      await expect(store.key(id)).rejects.toThrow(/no key path/);
    }
    expect(ops.some((o) => o.op === 'unwrapNodeKey' || o.op === 'openRootKey')).toBe(false);
  });

  it('el descriptor cambia con cada campo del camino de claves', async () => {
    const store = setup([sealed('x', 'mia')]);
    await store.sync();
    const base = store.nodes.get('x')!;
    const path0 = store.keyPath('x');
    const variants: Partial<SyncNode>[] = [
      { wrapKind: 'parent' },
      { wrapRef: 'R2' },
      { keyEpoch: 1 },
      { type: 'folder' },
      { parentId: 'r' },
      { wrappedKey: b64('otro') },
    ];
    for (const v of variants) {
      store.nodes.set('x', { ...base, ...v });
      expect(store.keyPath('x')).not.toBe(path0);
    }
    store.nodes.set('x', base);
    // Un cambio en un padre también cambia el camino de sus hijos.
    const child = store.keyPath('mia');
    store.nodes.set('mia', { ...store.nodes.get('mia')!, wrappedKey: b64('mia2') });
    expect(store.keyPath('mia')).not.toBe(child);
  });
});

describe('MEDIUM-1 y LOW-1: suelos de epoch y plan de rotación', () => {
  const plan = (over: Record<string, unknown> = {}) => ({
    rootId: 'mia',
    parentId: 'r',
    nodes: [{ id: 'mia', parentId: 'r', keyEpoch: 0, wrappedKey: b64('mia'), encMeta: b64('m') }],
    versions: [],
    shares: [],
    ...over,
  });
  const rotated = {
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
  };
  const afterRotation = () =>
    serve(
      [
        folderNode('r', null),
        { ...folderNode('mia', 'r', 1), wrappedKey: toBase64Url(new Uint8Array([1, 1])) },
      ],
      3,
    );

  it('tras rotar, el servidor no puede volver a servir el sobre antiguo (epoch menor)', async () => {
    const store = setup([], []);
    await store.sync();
    routes.set('/api/nodes/mia/rotation', plan());
    rotateSubtree.mockResolvedValue(rotated);
    rotationApplies = afterRotation;
    await store.rotate('mia');
    expect(store.keyring.epochFloor('mia')).toBe(1);
    // Reversión: la carpeta vuelve con epoch 0 y el sobre de antes (que conocía el revocado).
    serve([folderNode('r', null), folderNode('mia', 'r', 0)], 4);
    await store.sync();
    await expect(store.key('mia')).rejects.toMatchObject({ code: 'key_rollback' });
    ops.length = 0;
    await expect(store.createFolder('mia', 'x')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(ops.some((o) => o.op === 'createChildNode')).toBe(false);
    // Tampoco lo de dentro (su NK sale de la de la carpeta revertida).
    serve([folderNode('r', null), folderNode('mia', 'r', 0), folderNode('sub', 'mia')], 5);
    await store.sync();
    await expect(store.key('sub')).rejects.toMatchObject({ code: 'key_rollback' });
    expect(await store.name('sub')).toBeNull();
    // Con la epoch vigente vuelve a funcionar.
    afterRotation();
    await store.sync();
    await expect(store.key('mia')).resolves.toBe('nk-mia@1');
  });

  it('la comprobación posterior exige el sobre exacto: otra epoch mayor no vale', async () => {
    const store = setup([], []);
    await store.sync();
    routes.set('/api/nodes/mia/rotation', plan());
    rotateSubtree.mockResolvedValue(rotated);
    // El servidor «guarda» otra cosa con una epoch aún mayor.
    rotationApplies = () =>
      serve(
        [folderNode('r', null), { ...folderNode('mia', 'r', 7), wrappedKey: b64('inventado') }],
        3,
      );
    await expect(store.rotate('mia')).rejects.toMatchObject({ code: 'rotation_unverified' });
    expect(Object.keys(await store.keyring.intents())).toEqual(['mia']);
    expect(store.keyring.epochFloor('mia')).toBe(0);
  });

  it('LOW-1: un plan con otro padre, otro sobre u otra epoch de la raíz no se rota', async () => {
    const store = setup([], []);
    await store.sync();
    const bad = [
      plan({ parentId: 'mia' }),
      plan({
        nodes: [
          { id: 'mia', parentId: 'otra', keyEpoch: 0, wrappedKey: b64('mia'), encMeta: 'AA' },
        ],
      }),
      plan({
        nodes: [{ id: 'mia', parentId: 'r', keyEpoch: 0, wrappedKey: b64('viejo'), encMeta: 'AA' }],
      }),
      plan({
        nodes: [{ id: 'mia', parentId: 'r', keyEpoch: 3, wrappedKey: b64('mia'), encMeta: 'AA' }],
      }),
    ];
    for (const p of bad) {
      routes.set('/api/nodes/mia/rotation', p);
      await expect(store.rotate('mia')).rejects.toMatchObject({ code: 'rotation_stale' });
    }
    expect(rotateSubtree).not.toHaveBeenCalled();
  });
});
