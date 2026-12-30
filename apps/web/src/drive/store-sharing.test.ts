/**
 * DriveStore frente a un servidor malicioso (revisión de seguridad del PR #12): grants de dueños
 * no aceptados, `parentId` de la raíz recibida, planes de rotación manipulados y rotaciones
 * pendientes que no pidió esta cuenta.
 */
import { type PublicIdentity, type SyncNode, toBase64Url } from '@fers-drive/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as apiModule from '../api';
import type { UnreadableItem } from './store';

const routes = new Map<string, unknown>();
/** Respuestas a POST por ruta exacta (por defecto `{}`). */
const posts = new Map<string, (body: unknown) => unknown>();
const bodies = new Map<string, unknown>();
const calls: string[] = [];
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
      posts.get(`${method} ${path}`)?.(body);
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
      if (op === 'resignGrant') return { signature: new Uint8Array([5]) };
      if (op === 'openRootKey' || op === 'unwrapNodeKey' || op === 'openGrant')
        return { nk: `nk-${op}` };
      if (op === 'rewrapNodeKey') return { wrappedKey: new Uint8Array([9, 9]) };
      if (op === 'createChildNode')
        return { nk: 'nk-new', encMeta: new Uint8Array([1]), wrappedKey: new Uint8Array([2]) };
      if (op === 'releaseKey') return {};
      throw new Error(op);
    }),
  }),
}));

const { DriveStore } = await import('./store');

/** Sobre de la NK de un nodo de prueba (el que pone `node()`). */
const wk = (id: string) => toBase64Url(new TextEncoder().encode(id));
/** Sobre que devuelve `rewrapNodeKey` en el mock. */
const moved = toBase64Url(new Uint8Array([9, 9]));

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

describe('DriveStore y un servidor malicioso', () => {
  beforeEach(() => setup());

  it('un dueño nuevo no se fija solo: su grant queda pendiente y no se abre', async () => {
    const store = setup();
    await store.sync();
    expect(store.pendingShares().map((s) => s.id)).toEqual(['g1']);
    expect(store.nodes.has('f')).toBe(false);
    expect(calls.some((c) => c.startsWith('GET /api/shares/received/g1/nodes'))).toBe(false);
    expect(calls.some((c) => c === 'PUT /api/me/prefs')).toBe(false);
    // Al aceptarlo (tras comparar la huella) se abre.
    await store.acceptOwner(store.pendingShares()[0]!);
    expect(store.nodes.has('f')).toBe(true);
    expect(store.sharedRoots().map((n) => n.id)).toEqual(['f']);
  });

  it('M1: la raíz recibida no cuelga de una carpeta propia ni se mezcla con lo mío', async () => {
    const store = setup();
    await store.sync();
    await store.acceptOwner(store.pendingShares()[0]!);
    expect(store.nodes.get('f')!.parentId).toBeNull();
    expect(store.children('mia').map((n) => n.id)).toEqual([]);
    expect(store.children('f').map((n) => n.id)).toEqual(['f2']);
    // Un nodo recibido «suelto» nunca se abre con la MK.
    store.nodes.set('suelto', node('suelto', null));
    (store as unknown as { foreign: Set<string> }).foreign.add('suelto');
    await expect(store.key('suelto')).rejects.toThrow(/no key path/);
  });

  it('A1: un plan con otra raíz o con un destinatario desconocido no se rota', async () => {
    const store = setup();
    await store.sync();
    routes.set('/api/nodes/mia/rotation', {
      rootId: 'otra',
      parentId: 'r',
      nodes: [],
      versions: [],
      shares: [],
    });
    await expect(store.rotate('mia')).rejects.toMatchObject({ code: 'rotation_stale' });
    routes.set('/api/nodes/mia/rotation', {
      rootId: 'mia',
      parentId: 'r',
      nodes: [{ id: 'mia', parentId: 'r', keyEpoch: 0, wrappedKey: wk('mia'), encMeta: 'AA' }],
      versions: [],
      shares: [
        {
          id: 's1',
          nodeId: 'mia',
          role: 'editor',
          keyEpoch: 0,
          granteeKeyVersion: 1,
          sealedKey: 'AA',
          signature: 'AA',
          grantee: { ...alicia, id: 'mallory', username: 'mallory' },
        },
      ],
    });
    await expect(store.rotate('mia')).rejects.toMatchObject({ code: 'contact_unknown' });
    expect(rotateSubtree).not.toHaveBeenCalled();
  });

  it('cambiar el rol: la firma vigente va al worker y un sobre de otra epoch no se firma', async () => {
    const store = setup();
    await store.sync();
    await store.keyring.pin(alicia, 'fp-alicia', false);
    const share = {
      id: 's1',
      nodeId: 'mia',
      role: 'reader' as const,
      keyEpoch: 0,
      granteeKeyVersion: 1,
      sealedKey: 'AA',
      signature: 'BB',
      grantee: alicia,
      createdAt: '',
    };
    await store.changeRole(share, 'editor');
    expect(calls).toContain('PATCH /api/shares/s1');
    calls.length = 0;
    await expect(store.changeRole({ ...share, keyEpoch: 1 }, 'editor')).rejects.toMatchObject({
      code: 'rotation_stale',
    });
    // Otra pestaña rotó la carpeta: el diálogo trae ya la epoch nueva y se sincroniza al vuelo.
    routes.set('/api/sync', {
      nodes: [{ ...node('mia', 'r'), keyEpoch: 1 }],
      tombstones: [],
      nextSince: 2,
      hasMore: false,
    });
    await store.changeRole({ ...share, keyEpoch: 1 }, 'editor');
    expect(calls).toContain('PATCH /api/shares/s1');
    // Quitado por esta cuenta y servido otra vez por el servidor: no se firma.
    calls.length = 0;
    await store.keyring.recordIntent('mia', 'revoke', 's1');
    await expect(store.changeRole({ ...share, keyEpoch: 1 }, 'editor')).rejects.toMatchObject({
      code: 'not_found',
    });
    expect(calls).not.toContain('PATCH /api/shares/s1');
    expect(calls.some((c) => c.endsWith('/mia/rotation'))).toBe(false);
  });

  it('A1: una rotación pendiente que no pidió esta cuenta no se hace sola', async () => {
    const store = setup();
    await store.sync();
    routes.set('/api/rotations/pending', { nodeIds: ['mia'] });
    await store.sync();
    expect(await store.runPendingRotations()).toMatchObject({ done: 0, unconfirmed: ['mia'] });
    expect(calls.some((c) => /\/api\/nodes\/.*\/rotation/.test(c))).toBe(false);
    // Y mientras tanto no se escribe ahí con la NK antigua (Baja 4).
    await expect(store.createFolder('mia', 'x')).rejects.toMatchObject({
      code: 'rotation_pending_owner',
    });
    expect(calls).not.toContain('POST /api/nodes');
  });

  it('Media 1: una intención sobre algo que el servidor ya no muestra se conserva hasta descartarla', async () => {
    const store = setup();
    await store.sync();
    await store.keyring.recordIntent('desaparecida', 'revoke', 's9');
    const r = await store.runPendingRotations();
    expect(r.missing).toEqual(['desaparecida']);
    expect(Object.keys(await store.keyring.intents())).toEqual(['desaparecida']);
    // Sigue ahí en la siguiente vuelta; solo el dueño la descarta.
    expect((await store.runPendingRotations()).missing).toEqual(['desaparecida']);
    expect(await store.keyring.revokedShareIds()).toEqual(['s9']);
    await store.discardIntent('desaparecida');
    expect(await store.missingRotations()).toEqual([]);
  });

  it('Baja 4: un fallo no corta las demás rotaciones pendientes; se resumen', async () => {
    const store = setup();
    routes.set('/api/sync', {
      nodes: [node('r', null), node('a', 'r'), node('b', 'r')],
      tombstones: [],
      nextSince: 1,
      hasMore: false,
    });
    await store.sync();
    await store.keyring.recordIntent('a', 'revoke');
    await store.keyring.recordIntent('b', 'revoke');
    // «a» tiene un plan con otra raíz (falla); «b» se rota bien.
    routes.set('/api/nodes/a/rotation', {
      rootId: 'zz',
      parentId: 'r',
      nodes: [],
      versions: [],
      shares: [],
    });
    routes.set('/api/nodes/b/rotation', {
      rootId: 'b',
      parentId: 'r',
      nodes: [{ id: 'b', parentId: 'r', keyEpoch: 0, wrappedKey: wk('b'), encMeta: 'AA' }],
      versions: [],
      shares: [],
    });
    rotateSubtree.mockResolvedValue(rotated([{ id: 'b', parentId: 'r', keyEpoch: 0 }]));
    posts.set('/api/nodes/b/rotation', () => {
      applied([node('r', null), node('a', 'r')], [{ id: 'b', parentId: 'r', keyEpoch: 1 }]);
      return { quarantined: 0, dropped: 0 };
    });
    const r = await store.runPendingRotations();
    expect(r.done).toBe(1);
    expect(r.failed).toEqual([{ id: 'a', code: 'rotation_stale' }]);
    expect(Object.keys(await store.keyring.intents())).toEqual(['a']);
  });

  it('Media 2: un 200 sin aplicar la rotación no borra la intención ni deja escribir', async () => {
    const store = setup();
    await store.sync();
    await store.keyring.recordIntent('mia', 'revoke', 's1');
    routes.set('/api/nodes/mia/rotation', {
      rootId: 'mia',
      parentId: 'r',
      nodes: [{ id: 'mia', parentId: 'r', keyEpoch: 0, wrappedKey: wk('mia'), encMeta: 'AA' }],
      versions: [],
      shares: [],
    });
    rotateSubtree.mockResolvedValue(rotated([{ id: 'mia', parentId: 'r', keyEpoch: 0 }]));
    // El servidor responde 200 pero no guarda nada (epoch 0 y el sobre viejo).
    posts.set('/api/nodes/mia/rotation', () => ({ quarantined: 0, dropped: 0 }));
    await expect(store.rotate('mia')).rejects.toMatchObject({ code: 'rotation_unverified' });
    expect(Object.keys(await store.keyring.intents())).toEqual(['mia']);
    // Escribir dentro reintenta la rotación primero; como sigue sin aplicarse, no se escribe.
    await expect(store.createFolder('mia', 'nueva')).rejects.toMatchObject({
      code: 'rotation_unverified',
    });
    expect(calls).not.toContain('POST /api/nodes');
    // Si el servidor la aplica de verdad, la intención se va y se puede escribir.
    posts.set('/api/nodes/mia/rotation', () => {
      applied([node('r', null)], [{ id: 'mia', parentId: 'r', keyEpoch: 1 }]);
      return { quarantined: 0, dropped: 0 };
    });
    await store.createFolder('mia', 'nueva');
    expect(calls).toContain('POST /api/nodes');
    expect(await store.keyring.intents()).toEqual({});
  });

  it('Media 3: mover fuera de una carpeta compartida rota aunque el servidor no lo pida', async () => {
    const store = setup();
    routes.set('/api/sync', {
      nodes: [node('r', null), node('mia', 'r'), node('sub', 'mia'), node('otra', 'r')],
      tombstones: [],
      nextSince: 1,
      hasMore: false,
    });
    await store.sync();
    await store.keyring.recordGrants({ s1: { nodeId: 'mia', granteeId: 'alicia' } });
    routes.set('/api/nodes/sub/rotation', {
      rootId: 'sub',
      parentId: 'otra',
      nodes: [{ id: 'sub', parentId: 'otra', keyEpoch: 0, wrappedKey: moved, encMeta: 'AA' }],
      versions: [],
      shares: [],
    });
    // El servidor aplica el movimiento: `sub` cuelga de «otra» con el sobre re-envuelto.
    posts.set('PATCH /api/nodes/sub', () =>
      routes.set('/api/sync', {
        nodes: [
          node('r', null),
          node('mia', 'r'),
          { ...node('sub', 'otra'), wrappedKey: moved },
          node('otra', 'r'),
        ],
        tombstones: [],
        nextSince: 2,
        hasMore: false,
      }),
    );
    rotateSubtree.mockResolvedValue(rotated([{ id: 'sub', parentId: 'otra', keyEpoch: 0 }]));
    posts.set('/api/nodes/sub/rotation', () => {
      applied(
        [node('r', null), node('mia', 'r'), node('otra', 'r')],
        [{ id: 'sub', parentId: 'otra', keyEpoch: 1 }],
      );
      return { quarantined: 0, dropped: 0 };
    });
    calls.length = 0;
    await store.move('sub', 'otra');
    const patch = calls.indexOf('PATCH /api/nodes/sub');
    // La intención queda anotada (PUT del llavero) antes del PATCH, y la rotación después.
    expect(calls.slice(0, patch)).toContain('PUT /api/me/prefs');
    expect(calls.slice(patch)).toContain('POST /api/nodes/sub/rotation');
    expect(await store.keyring.intents()).toEqual({});
    // Mover dentro del mismo alcance no rota.
    calls.length = 0;
    routes.set('/api/sync', {
      nodes: [node('r', null), node('mia', 'r'), node('sub2', 'mia'), node('hija', 'mia')],
      tombstones: [],
      nextSince: 2,
      hasMore: false,
    });
    await store.sync();
    await store.move('sub2', 'hija');
    expect(calls.some((c) => /\/api\/nodes\/.*\/rotation/.test(c))).toBe(false);
  });

  it('Media 4: la raíz de un grant nunca cuelga de un nodo de otro grant; el dueño es el del grant propio', async () => {
    const store = setup();
    const beto: PublicIdentity = { ...alicia, id: 'beto', username: 'beto', pkSign: 'DDDD' };
    routes.set('/api/shares/received/g1/nodes', { nodes: [node('f', null)], hasMore: false });
    // g2 (de beto) cuelga su raíz de «f», que solo llegó en g1 (de alicia).
    routes.set('/api/shares/received/g2/nodes', {
      nodes: [node('h', 'f'), node('h2', 'h')],
      hasMore: false,
    });
    const grant = (id: string, owner: PublicIdentity, root: SyncNode) => ({
      id,
      role: 'reader',
      keyEpoch: 0,
      sealedKey: 'AAAA',
      signature: 'AAAA',
      owner,
      node: root,
      createdAt: '',
      nested: false,
    });
    // (El mock busca por prefijo en orden de inserción: la lista va después de los árboles.)
    routes.delete('/api/shares/received');
    routes.set('/api/shares/received', [
      grant('g1', alicia, node('f', null)),
      grant('g2', beto, node('h', 'f')),
    ]);
    await store.sync();
    await store.keyring.pin(alicia, 'fp-alicia', false);
    await store.keyring.pin(beto, 'fp-beto', false);
    await store.sync();
    expect(store.nodes.get('h')!.parentId).toBeNull();
    expect(store.nodes.get('h2')!.parentId).toBe('h');
    expect(store.children('f')).toEqual([]);
    expect(
      store
        .sharedRoots()
        .map((n) => n.id)
        .sort(),
    ).toEqual(['f', 'h']);
    expect(store.ownerOf('h2')?.id).toBe('beto');
    expect(store.ownerOf('f')?.id).toBe('alicia');
  });

  it('Baja 2/3: lo ilegible va a cuarentena (papelera) y los grants descartados dicen por qué', async () => {
    const store = setup();
    routes.set('/api/sync', {
      nodes: [node('r', null), node('mia', 'r'), node('arch', 'mia'), node('rota', 'mia')],
      tombstones: [],
      nextSince: 1,
      hasMore: false,
    });
    await store.sync();
    await store.keyring.pin({ ...alicia }, 'fp-alicia', false);
    routes.set('/api/nodes/mia/rotation', {
      rootId: 'mia',
      parentId: 'r',
      nodes: ['mia', 'arch', 'rota'].map((id) => ({
        id,
        parentId: id === 'mia' ? 'r' : 'mia',
        keyEpoch: 0,
        wrappedKey: wk(id),
        encMeta: 'AA',
      })),
      versions: [{ id: 'v1', nodeId: 'arch', wrappedCvk: 'AA' }],
      shares: [
        {
          id: 's1',
          nodeId: 'mia',
          role: 'editor',
          keyEpoch: 0,
          granteeKeyVersion: 1,
          sealedKey: 'AA',
          signature: 'AA',
          grantee: alicia,
        },
        {
          id: 's2',
          nodeId: 'rota',
          role: 'reader',
          keyEpoch: 0,
          granteeKeyVersion: 1,
          sealedKey: 'AA',
          signature: 'AA',
          grantee: alicia,
        },
      ],
    });
    rotateSubtree.mockResolvedValue({
      ...rotated([
        { id: 'mia', parentId: 'r', keyEpoch: 0 },
        { id: 'arch', parentId: 'mia', keyEpoch: 0 },
      ]),
      dropped: [
        { id: 's1', reason: 'signature' },
        { id: 's2', reason: 'undecryptable' },
      ],
      undecryptable: { nodes: ['rota'], versions: ['v1'], names: [] },
    });
    const accepted = await blocked(store);
    expect(accepted).toEqual([
      { ...unnamed, id: 'rota', path: [null], apart: true },
      { ...unnamed, id: 'arch', path: [null], apart: true },
    ]);
    expect(calls).not.toContain('POST /api/nodes/mia/rotation');
    posts.set('/api/nodes/mia/rotation', () => {
      applied([node('r', null)], [{ id: 'mia', parentId: 'r', keyEpoch: 1 }]);
      return { quarantined: 2, dropped: 1 };
    });
    const r = await store.rotate('mia', { accepted });
    const body = bodies.get('/api/nodes/mia/rotation') as {
      nodes: { id: string }[];
      quarantine: { id: string; wrappedKey?: string }[];
      dropShares: string[];
      versions: unknown[];
    };
    // El archivo legible se re-envuelve para mi raíz con su NK antigua; la carpeta ilegible no.
    expect(body.quarantine).toEqual([{ id: 'rota' }, { id: 'arch', wrappedKey: 'CQk' }]);
    expect(body.nodes.map((n) => n.id)).toEqual(['mia']);
    expect(body.versions).toEqual([]);
    expect(body.dropShares).toEqual(['s1']);
    expect(r.quarantined).toBe(2);
    expect(r.dropped).toEqual([
      { shareId: 's1', reason: 'signature', username: 'alicia', nodeId: 'mia' },
      { shareId: 's2', reason: 'quarantined', username: 'alicia', nodeId: 'rota' },
    ]);
  });
});

describe('DriveStore: lo que una rotación no renueva o cambia', () => {
  beforeEach(() => setup());

  const plan = (ids: string[], grantee?: PublicIdentity) => ({
    rootId: 'mia',
    parentId: 'r',
    nodes: ids.map((id) => ({
      id,
      parentId: id === 'mia' ? 'r' : 'mia',
      keyEpoch: 0,
      wrappedKey: wk(id),
      encMeta: 'AA',
    })),
    versions: [],
    shares: grantee
      ? [
          {
            id: 's1',
            nodeId: 'mia',
            role: 'editor',
            keyEpoch: 0,
            granteeKeyVersion: 1,
            sealedKey: 'AA',
            signature: 'AA',
            grantee,
          },
        ]
      : [],
  });

  it('una clave de firma cambiada, con la de cifrado igual, no recibe la clave nueva', async () => {
    const store = setup();
    await store.sync();
    await store.keyring.pin(alicia, 'fp-alicia', true);
    routes.set('/api/nodes/mia/rotation', plan(['mia'], { ...alicia, pkSign: 'DDDD' }));
    // Como el worker: lo excluido sale descartado y lo demás se vuelve a sellar.
    rotateSubtree.mockImplementation((args: { excludeShareIds: string[] }) => {
      const out = args.excludeShareIds.includes('s1');
      return {
        ...rotated([{ id: 'mia', parentId: 'r', keyEpoch: 0 }]),
        shares: out
          ? []
          : [{ id: 's1', sealedKey: new Uint8Array([1]), signature: new Uint8Array([2]) }],
        dropped: out ? [{ id: 's1', reason: 'revoked' }] : [],
      };
    });
    posts.set('/api/nodes/mia/rotation', () => {
      applied([node('r', null)], [{ id: 'mia', parentId: 'r', keyEpoch: 1 }]);
      return { quarantined: 0, dropped: 1 };
    });
    const r = await store.rotate('mia');
    expect(bodies.get('/api/nodes/mia/rotation')).toMatchObject({
      shares: [],
      dropShares: ['s1'],
    });
    expect(r.dropped).toEqual([
      { shareId: 's1', reason: 'identity', username: 'alicia', nodeId: 'mia' },
    ]);
  });

  /** «mia» compartida con alicia, que ya no tiene la clave de firma fijada, y el servidor al rotar. */
  async function lost(store: InstanceType<typeof DriveStore>) {
    await store.sync();
    await store.keyring.pin(alicia, 'fp-alicia', true);
    routes.set('/api/nodes/mia/rotation', plan(['mia'], { ...alicia, pkSign: 'DDDD' }));
    rotateSubtree.mockResolvedValue({
      ...rotated([{ id: 'mia', parentId: 'r', keyEpoch: 0 }]),
      dropped: [{ id: 's1', reason: 'revoked' }],
    });
    posts.set('/api/nodes/mia/rotation', () => {
      applied([node('r', null)], [{ id: 'mia', parentId: 'r', keyEpoch: 1 }]);
      return { quarantined: 0, dropped: 1 };
    });
    await store.keyring.recordIntent('mia', 'move');
  }
  const gone = [{ shareId: 's1', reason: 'identity', username: 'alicia', nodeId: 'mia' }];

  it('una rotación implícita al escribir también avisa de quién perdió el acceso', async () => {
    const store = setup();
    const onDropped = vi.fn();
    store.onDropped(onDropped);
    await lost(store);
    await store.ensureWritable('mia');
    expect(onDropped.mock.calls).toEqual([[gone]]);
  });

  it('mover algo compartido avisa de quién perdió su acceso', async () => {
    const store = setup();
    await lost(store);
    await store.keyring.clearIntents(['mia']);
    await store.keyring.recordGrants({ s0: { nodeId: 'r', granteeId: 'beto' } });
    routes.set('/api/sync', {
      nodes: [node('r', null), node('mia', 'r'), node('otra', null)],
      tombstones: [],
      nextSince: 2,
      hasMore: false,
    });
    await store.sync();
    posts.set('PATCH /api/nodes/mia', () => {
      applied(
        [node('r', null), node('otra', null)],
        [{ id: 'mia', parentId: 'otra', keyEpoch: 0 }],
      );
      const moved = plan(['mia'], { ...alicia, pkSign: 'DDDD' });
      moved.parentId = 'otra';
      moved.nodes[0]!.parentId = 'otra';
      moved.nodes[0]!.wrappedKey = toBase64Url(new TextEncoder().encode('mia@0'));
      routes.set('/api/nodes/mia/rotation', moved);
    });
    posts.set('/api/nodes/mia/rotation', () => {
      applied(
        [node('r', null), node('otra', null)],
        [{ id: 'mia', parentId: 'otra', keyEpoch: 1 }],
      );
      return { quarantined: 0, dropped: 1 };
    });
    rotateSubtree.mockResolvedValue({
      ...rotated([{ id: 'mia', parentId: 'otra', keyEpoch: 0 }]),
      dropped: [{ id: 's1', reason: 'revoked' }],
    });
    vi.spyOn(store, 'key').mockResolvedValue('nk' as never);
    await store.move('mia', 'otra');
    // Quien empieza a escuchar después también se entera.
    const onDropped = vi.fn();
    store.onDropped(onDropped);
    expect(onDropped.mock.calls).toEqual([[gone]]);
  });

  it('si la comprobación falla con la rotación ya aplicada, se avisa igual', async () => {
    const store = setup();
    const onDropped = vi.fn();
    store.onDropped(onDropped);
    await lost(store);
    posts.set('/api/nodes/mia/rotation', () => ({ quarantined: 0, dropped: 1 }));
    await expect(store.rotate('mia')).rejects.toMatchObject({ code: 'rotation_unverified' });
    expect(onDropped.mock.calls).toEqual([[gone]]);
  });

  it('un nombre ilegible se confirma antes de cambiarlo, y solo vale para esa lista', async () => {
    const store = setup();
    routes.set('/api/sync', {
      nodes: [node('r', null), node('mia', 'r'), node('a', 'mia'), node('b', 'mia')],
      tombstones: [],
      nextSince: 1,
      hasMore: false,
    });
    await store.sync();
    const names: Record<string, string> = { mia: 'Proyecto', a: 'Fotos' };
    vi.spyOn(store, 'name').mockImplementation(async (id) => names[id] ?? null);
    routes.set('/api/nodes/mia/rotation', plan(['mia', 'a', 'b']));
    const out = (bad: string[]) => ({
      ...rotated([
        { id: 'mia', parentId: 'r', keyEpoch: 0 },
        { id: 'a', parentId: 'mia', keyEpoch: 0 },
        { id: 'b', parentId: 'mia', keyEpoch: 0 },
      ]),
      undecryptable: {
        nodes: [],
        versions: [],
        names: bad.map((id) => ({ id, name: `recuperado-${id}` })),
      },
    });
    rotateSubtree.mockResolvedValue(out(['b']));
    const accepted = await blocked(store);
    expect(accepted).toEqual([{ ...unnamed, id: 'b', path: ['Proyecto'], rename: 'recuperado-b' }]);
    // El mismo elemento con otra ruta o con otro nombre provisional no es lo que se enseñó.
    names.mia = 'Otro proyecto';
    expect((await blocked(store, accepted))[0]!.path).toEqual(['Otro proyecto']);
    names.mia = 'Proyecto';
    await blocked(store, [{ ...accepted[0]!, rename: 'otro' }]);
    await blocked(store, [{ ...accepted[0]!, name: 'otro' }]);
    // Entre medias deja de leerse otro: lo aceptado no lo cubre.
    rotateSubtree.mockResolvedValue(out(['a', 'b']));
    const again = await blocked(store, accepted);
    expect(again.map((u) => [u.id, u.name])).toEqual([
      ['a', 'Fotos'],
      ['b', null],
    ]);
    expect(calls).not.toContain('POST /api/nodes/mia/rotation');
    posts.set('/api/nodes/mia/rotation', () => {
      applied(
        [node('r', null)],
        [
          { id: 'mia', parentId: 'r', keyEpoch: 1 },
          { id: 'a', parentId: 'mia', keyEpoch: 1 },
          { id: 'b', parentId: 'mia', keyEpoch: 1 },
        ],
      );
      return { quarantined: 0, dropped: 0 };
    });
    await store.rotate('mia', { accepted: again });
    const body = bodies.get('/api/nodes/mia/rotation') as {
      nodes: { id: string }[];
      quarantine: unknown[];
    };
    expect(body.nodes.map((n) => n.id)).toEqual(['mia', 'a', 'b']);
    expect(body.quarantine).toEqual([]);
  });
});

/** Lo ilegible de prueba, sin más datos. */
const unnamed = { name: null, folder: true, apart: false, inside: [] as string[], rename: null };

/** Rota «mia» y devuelve lo que la detiene. */
async function blocked(
  store: InstanceType<typeof DriveStore>,
  accepted?: UnreadableItem[],
): Promise<UnreadableItem[]> {
  const error = await store.rotate('mia', { accepted }).then(
    () => null,
    (e: unknown) => e as { code: string; unreadable: UnreadableItem[] },
  );
  expect(error?.code).toBe('rotation_blocked');
  return error!.unreadable;
}

/** Salida de `rotateSubtree` que rota `list` (sobre nuevo = [epoch+1, n]). */
function rotated(list: { id: string; parentId: string; keyEpoch: number }[]) {
  return {
    nodes: list.map((n) => ({
      ...n,
      wrappedKey: new TextEncoder().encode(`${n.id}@${n.keyEpoch + 1}`),
      encMeta: new Uint8Array([1]),
    })),
    versions: [],
    shares: [],
    dropped: [],
    undecryptable: { nodes: [], versions: [], names: [] },
  };
}

/** El servidor guarda la rotación: `/api/sync` devuelve los nodos con la epoch y el sobre nuevos. */
function applied(rest: SyncNode[], list: { id: string; parentId: string; keyEpoch: number }[]) {
  routes.set('/api/sync', {
    nodes: [
      ...rest,
      ...list.map((n) => ({
        ...node(n.id, n.parentId),
        keyEpoch: n.keyEpoch,
        wrappedKey: toBase64Url(new TextEncoder().encode(`${n.id}@${n.keyEpoch}`)),
      })),
    ],
    tombstones: [],
    nextSince: 9,
    hasMore: false,
  });
}
