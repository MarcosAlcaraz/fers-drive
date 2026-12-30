/**
 * DriveStore, enlaces y solicitudes frente a un servidor malicioso (revisión de seguridad del
 * PR #13): aceptar con NK nueva y cuarentena de lo raro (A1), copias del dueño de otra epoch (M1)
 * y enlaces o solicitudes borrados que el servidor resucita (M1, B1).
 */
import {
  type OwnerFileRequest,
  type OwnerLink,
  type SyncNode,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as apiModule from '../api';
import { ApiError } from '../api';

const routes = new Map<string, unknown>();
const bodies = new Map<string, unknown>();
const calls: string[] = [];
const prefs = { version: 0, encPrefs: null as string | null };
const ops: { op: string; args: Record<string, unknown> }[] = [];
/** Servidor malicioso: hace fallar `adopt` siempre (y acepta cualquier escritura). */
const evil = { failAdopt: false, onDelete: null as (() => void) | null };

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
      if (method === 'DELETE' && path.startsWith('/api/requests/')) evil.onDelete?.();
      return {};
    }),
    post: vi.fn(async (path: string, body?: unknown) => {
      calls.push(`POST ${path}`);
      bodies.set(path, body);
      if (path.endsWith('/adopt')) {
        if (evil.failAdopt) throw new Error('500');
        const id = path.split('/')[3]!;
        // Lo que se envió (D-032: otra cosa no se acepta).
        return {
          ...sealed(id, 'mia'),
          wrapKind: 'parent',
          wrapRef: null,
          keyEpoch: 1,
          wrappedKey: toBase64Url(new Uint8Array([7])),
        };
      }
      if (path.endsWith('/rotation')) return { quarantined: 0, dropped: 0 };
      if (path.endsWith('/close')) return { ...request('R1'), closedAt: 'x' };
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
      if (op === 'openRootKey' || op === 'unwrapNodeKey') return { nk: `nk-${op}` };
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
      throw new Error(op);
    }),
  }),
}));

const { DriveStore } = await import('./store');
const { GONE_MAX } = await import('./keyring');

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

/** Llavero ya guardado en el servidor (contador 1) con `gone`. */
function seedPrefs(gone: string[]) {
  const p = { v: 3, contacts: {}, rotations: {}, grants: {}, gone };
  prefs.version = 1;
  prefs.encPrefs = toBase64Url(new TextEncoder().encode(JSON.stringify({ c: 1, p })));
}

function setup(nodes: SyncNode[], requests: OwnerFileRequest[] = [request('R1')]) {
  routes.clear();
  bodies.clear();
  calls.length = 0;
  ops.length = 0;
  evil.failAdopt = false;
  evil.onDelete = null;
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

describe('DriveStore: solicitudes y enlaces frente a un servidor malicioso', () => {
  beforeEach(() => setup([]));

  it('A1: aceptar va con NK nueva, enc_meta nuevo y todas las CVK, en una petición', async () => {
    const store = setup([sealed('ok', 'mia')]);
    routes.set('/api/nodes/ok/versions', [version('ok-v1')]);
    await store.sync();
    await vi.waitFor(() => expect(adopted()).toEqual(['POST /api/nodes/ok/adopt']));
    const rekey = ops.find((o) => o.op === 'rekeySealedFile')!;
    expect(rekey.args).toMatchObject({ requestId: 'R1', nodeId: 'ok', parentId: 'mia' });
    expect(ops.some((o) => o.op === 'rewrapNodeKey')).toBe(false);
    expect(bodies.get('/api/nodes/ok/adopt')).toEqual({
      keyEpoch: 0,
      parentKeyEpoch: 0,
      wrappedKey: toBase64Url(new Uint8Array([7])),
      encMeta: toBase64Url(new Uint8Array([8])),
      versions: [{ id: 'ok-v1', wrappedCvk: toBase64Url(new Uint8Array([9])) }],
    });
    // L3 (revisión del PR #20): se guarda el `enc_meta` enviado, no el que devuelve el servidor.
    expect(store.nodes.get('ok')).toMatchObject({
      wrapKind: 'parent',
      keyEpoch: 1,
      encMeta: toBase64Url(new Uint8Array([8])),
    });
  });

  it('A1: cuarentena de lo que una solicitud no crea (carpeta, con hijos, varias versiones)', async () => {
    const store = setup([
      sealed('carpeta', 'mia', { type: 'folder', currentVersionId: null }),
      sealed('padre', 'mia'),
      { ...folderNode('hijo', 'padre'), type: 'file' },
      sealed('dosv', 'mia'),
    ]);
    routes.set('/api/nodes/padre/versions', [version('p1')]);
    routes.set('/api/nodes/dosv/versions', [version('d1'), version('d2')]);
    await store.sync();
    expect(await store.adoptPending()).toBe(0);
    expect(adopted()).toEqual([]);
    expect(ops.some((o) => o.op === 'rekeySealedFile')).toBe(false);
    // Una «carpeta» sellada ni siquiera cuenta como recibida, ni se abre su NK.
    expect(store.pendingReceived().map((n) => n.id)).not.toContain('carpeta');
    await expect(store.key('carpeta')).rejects.toThrow(/no key path/);
  });

  it('B1: una solicitud borrada aquí que el servidor resucita no abre ni acepta nada', async () => {
    const store = setup([sealed('x', 'mia', { wrapRef: 'R2' })], [request('R2')]);
    seedPrefs(['R2']);
    routes.set('/api/nodes/x/versions', [version('x1')]);
    await store.sync();
    expect(await store.adoptPending()).toBe(0);
    await expect(store.requestKey(store.requestsFor('mia')[0]!)).rejects.toMatchObject({
      code: 'forbidden',
    });
    await expect(store.key('x')).rejects.toThrow();
    expect(ops.some((o) => o.op === 'openRequestOwner')).toBe(false);
  });

  it('M1: la sk_req de una solicitud de otra epoch que su carpeta no se abre', async () => {
    const store = setup([], [request('R1', 0)]);
    routes.set('/api/sync', {
      nodes: [folderNode('r', null), folderNode('mia', 'r', 1)],
      tombstones: [],
      nextSince: 1,
      hasMore: false,
    });
    await store.sync();
    await expect(store.requestKey(store.requestsFor('mia')[0]!)).rejects.toMatchObject({
      code: 'stale_key',
    });
    expect(ops.some((o) => o.op === 'openRequestOwner')).toBe(false);
  });

  it('M1: copia del dueño de otra epoch o de un enlace revocado: ni URL ni credenciales', async () => {
    const store = setup([]);
    await store.sync();
    const link: OwnerLink = {
      id: 'L1',
      nodeId: 'mia',
      keyEpoch: 0,
      ownerCopy: b64('copy'),
      hasPassword: false,
      expiresAt: null,
      maxDownloads: null,
      downloadCount: 0,
      createdAt: '',
    };
    expect(await store.linkUrl(link)).toContain('#');
    await store.updateLink(link, { password: 'nueva' });
    const relink = ops.find((o) => o.op === 'relinkCredentials')!;
    expect(relink.args).not.toHaveProperty('ownerEpoch');
    expect(relink.args.epoch).toBe(0);
    await expect(store.linkUrl({ ...link, keyEpoch: 1 })).rejects.toMatchObject({
      code: 'stale_key',
    });
  });

  it('M1: un enlace revocado queda en el llavero para siempre y nunca se re-envuelve', async () => {
    const store = setup([]);
    await store.sync();
    const link: OwnerLink = {
      id: 'L1',
      nodeId: 'mia',
      keyEpoch: 0,
      ownerCopy: b64('copy'),
      hasPassword: false,
      expiresAt: null,
      maxDownloads: null,
      downloadCount: 0,
      createdAt: '',
    };
    routes.set('/api/nodes/mia/rotation', {
      rootId: 'mia',
      parentId: 'r',
      nodes: [{ id: 'mia', parentId: 'r', keyEpoch: 0, wrappedKey: b64('mia'), encMeta: 'AA' }],
      versions: [],
      shares: [],
      links: [{ id: 'L1', nodeId: 'mia', keyEpoch: 0, ownerCopy: 'AA' }],
      requests: [],
    });
    rotateSubtree.mockResolvedValue({
      nodes: [],
      versions: [],
      shares: [],
      dropped: [],
      links: [],
      requests: [],
      droppedLinks: [{ id: 'L1', reason: 'revoked' }],
      droppedRequests: [],
      undecryptable: { nodes: [], versions: [], names: [] },
    });
    await store.revokeLink(link).catch(() => undefined);
    // Aunque se borren las intenciones (p. ej. tras comprobar la rotación), L1 sigue excluido.
    const stored = JSON.parse(
      new TextDecoder().decode(
        Uint8Array.from(atob(prefs.encPrefs!.replace(/-/g, '+').replace(/_/g, '/')), (c) =>
          c.charCodeAt(0),
        ),
      ),
    );
    expect(stored.p.gone).toContain('L1');
    stored.p.rotations = {};
    prefs.encPrefs = toBase64Url(new TextEncoder().encode(JSON.stringify(stored)));
    prefs.version++;
    rotateSubtree.mockClear();
    await store.rotate('mia').catch(() => undefined);
    expect(rotateSubtree).toHaveBeenCalled();
    expect(rotateSubtree.mock.calls[0]![0].excludeLinkIds).toContain('L1');
    await expect(store.linkUrl(link)).rejects.toMatchObject({ code: 'stale_key' });
  });

  describe('lista de revocados llena', () => {
    const link = (id: string): OwnerLink => ({
      id,
      nodeId: 'mia',
      keyEpoch: 0,
      ownerCopy: b64('copy'),
      hasPassword: false,
      expiresAt: null,
      maxDownloads: null,
      downloadCount: 0,
      createdAt: '',
    });
    const full = Array.from({ length: GONE_MAX }, (_, i) => `x${i}`);
    const gone = () =>
      (
        JSON.parse(new TextDecoder().decode(fromBase64Url(prefs.encPrefs!))) as {
          p: { gone: string[]; rotations: object };
        }
      ).p;

    it('no se olvida ninguno que proteja: la operación se rechaza sin cambiar nada', async () => {
      const store = setup([]);
      seedPrefs(full);
      await store.sync();
      const before = prefs.encPrefs;
      await expect(store.revokeLink(link('L1'))).rejects.toMatchObject({ code: 'gone_full' });
      await expect(store.deleteRequest('R1')).rejects.toMatchObject({ code: 'gone_full' });
      expect(prefs.encPrefs).toBe(before);
      expect(calls.filter((c) => !c.startsWith('GET '))).toEqual([]);
    });

    it('sale antes lo que ya no abre nada: otras claves o carpeta que eliminé yo', async () => {
      const store = setup([folderNode('vieja', 'r'), folderNode('oculta', 'r')]);
      seedPrefs(full);
      await store.sync();
      // «mia» consta con la epoch 3: una copia de la 3 aún abriría; una de la 2, no.
      store.epochMarks.raiseNode('mia', 3);
      store.epochMarks.rememberGone('x5', 'mia', 3);
      store.epochMarks.rememberGone('x7', 'mia', 2);
      store.epochMarks.rememberGone('x8', 'oculta', 0);
      store.epochMarks.rememberGone('x9', 'vieja', 0);
      await store.purge('vieja');
      // El servidor deja de mostrar las dos, pero solo una la eliminé yo.
      routes.set('/api/sync', { nodes: [], tombstones: [], nextSince: 2, hasMore: false });
      store.nodes.delete('vieja');
      store.nodes.delete('oculta');
      await store.revokeLink(link('L1')).catch(() => undefined);
      expect(gone().gone).toEqual([...full.filter((x) => x !== 'x7'), 'L1']);
      await store.revokeLink(link('L2')).catch(() => undefined);
      expect(gone().gone).toEqual([...full.filter((x) => x !== 'x7' && x !== 'x9'), 'L1', 'L2']);
      await expect(store.revokeLink(link('L3'))).rejects.toMatchObject({ code: 'gone_full' });
    });

    it('al borrar una solicitud queda anotado de qué carpeta y epoch era', async () => {
      const store = setup([]);
      await store.sync();
      await store.deleteRequest('R1');
      expect(store.epochMarks.goneMarks().get('R1')).toEqual({ node: 'mia', epoch: 0 });
      // Otra pestaña (o la siguiente visita) también lo sabe.
      const other = new DriveStore();
      await other.sync();
      expect(other.epochMarks.goneMarks().get('R1')).toEqual({ node: 'mia', epoch: 0 });
    });
  });

  describe('borrar una solicitud', () => {
    const inGone = async (store: InstanceType<typeof DriveStore>) =>
      (await store.keyring.goneIds()).has('R1');
    const refuse = (status: number, code: string) => {
      evil.onDelete = () => {
        throw new ApiError(status, code);
      };
    };

    it('reserva la plaza antes de cerrarla, y aun así acepta lo recibido', async () => {
      const store = setup([]);
      await store.sync();
      store.nodes.set('ok', sealed('ok', 'mia'));
      routes.set('/api/nodes/ok/versions', [version('ok-v1')]);
      calls.length = 0;
      await store.deleteRequest('R1');
      const at = (c: string) => calls.indexOf(c);
      expect(at('PUT /api/me/prefs')).toBeGreaterThan(-1);
      expect(at('PUT /api/me/prefs')).toBeLessThan(at('POST /api/requests/R1/close'));
      expect(at('POST /api/nodes/ok/adopt')).toBeLessThan(at('DELETE /api/requests/R1'));
      expect(at('POST /api/nodes/ok/adopt')).toBeGreaterThan(-1);
      expect(await inGone(store)).toBe(true);
    });

    it('si el servidor dice que aún tiene archivos, no queda como borrada', async () => {
      const store = setup([]);
      await store.sync();
      refuse(409, 'request_pending');
      await expect(store.deleteRequest('R1')).rejects.toMatchObject({ code: 'request_pending' });
      expect(await inGone(store)).toBe(false);
    });

    it('con un resultado incierto sigue anotada, y al reintentar decide el servidor', async () => {
      const store = setup([]);
      await store.sync();
      for (const [status, code] of [
        [0, 'network'],
        [502, 'internal'],
      ] as const) {
        refuse(status, code);
        await expect(store.deleteRequest('R1')).rejects.toMatchObject({ code });
        expect(await inGone(store)).toBe(true);
      }
      refuse(404, 'not_found');
      await store.deleteRequest('R1');
      expect(await inGone(store)).toBe(true);
    });

    it('si falla antes de pedir el borrado, se quita solo si la solicitud sigue estando', async () => {
      const store = setup([sealed('ok', 'mia')]);
      evil.failAdopt = true;
      routes.set('/api/nodes/ok/versions', [version('ok-v1')]);
      await store.sync();
      await expect(store.deleteRequest('R1')).rejects.toMatchObject({ code: 'request_pending' });
      expect(calls).not.toContain('DELETE /api/requests/R1');
      expect(await inGone(store)).toBe(false);
      routes.set('/api/requests', []);
      await expect(store.deleteRequest('R1')).rejects.toMatchObject({ code: 'request_pending' });
      expect(await inGone(store)).toBe(true);
    });
  });

  it('A1 (cliente): con adopt saboteado, nada se cifra ni se envía con la NK sellada', async () => {
    const store = setup([sealed('ok', 'mia')]);
    evil.failAdopt = true;
    routes.set('/api/nodes/ok/versions', [version('ok-v1')]);
    await store.sync();
    await store.adoptPending();
    expect(store.nodes.get('ok')!.wrapKind).toBe('sealed_request');
    expect(store.isPendingReceived('ok')).toBe(true);
    calls.length = 0;
    ops.length = 0;
    const pending = { code: 'request_pending' };
    await expect(store.rename('ok', 'nuevo')).rejects.toMatchObject(pending);
    await expect(store.move('ok', 'r')).rejects.toMatchObject(pending);
    await expect(store.createLink('ok')).rejects.toMatchObject(pending);
    // Versión nueva / «reemplazar»: el subidor llama a ensureWritable antes de prepareVersion.
    await expect(store.ensureWritable('ok')).rejects.toMatchObject(pending);
    await expect(
      store.share(
        'ok',
        {
          id: 'beto',
          username: 'beto',
          keyVersion: 1,
          pkSign: 'AAAA',
          pkEnc: 'BBBB',
          pkSig: 'CCCC',
        },
        'reader',
        { accept: true },
      ),
    ).rejects.toMatchObject(pending);
    // Restaurar a la raíz re-envolvería la NK sellada: tampoco.
    await expect(
      (store as unknown as { rewrap(id: string, p: string): Promise<string> }).rewrap('ok', 'r'),
    ).rejects.toMatchObject(pending);
    // «Aceptar primero» muestra el error en vez de tragárselo.
    await expect(store.acceptReceived('ok')).rejects.toThrow('500');
    const writes = calls.filter(
      (c) => !c.startsWith('GET ') && c !== 'PUT /api/me/prefs' && c !== 'POST /api/nodes/ok/adopt',
    );
    expect(writes).toEqual([]);
    const writeOps = [
      'encryptNodeName',
      'rewrapNodeKey',
      'prepareVersion',
      'createLink',
      'shareNode',
    ];
    expect(ops.filter((o) => writeOps.includes(o.op))).toEqual([]);
  });

  it('A1 (cliente): el diálogo de duplicados no ofrece versión nueva sobre un pendiente', async () => {
    const { resolvePlan } = await import('../transfer/pick');
    const store = setup([sealed('ok', 'mia')]);
    evil.failAdopt = true;
    routes.set('/api/nodes/ok/versions', [version('ok-v1')]);
    await store.sync();
    const fake = {
      childNames: async () => new Map([['informe.pdf', store.nodes.get('ok')!]]),
      isPendingReceived: (id: string) => store.isPendingReceived(id),
    } as unknown as typeof store;
    const p = {
      file: new File(['x'], 'informe.pdf'),
      parentId: 'mia',
      name: 'informe.pdf',
      existing: store.nodes.get('ok')!,
    };
    const out = await resolvePlan(fake, [p], new Map([[p, 'replace' as const]]));
    expect(out[0]!.target).toMatchObject({ kind: 'new', parentId: 'mia' });
    expect((out[0]!.target as { name: string }).name).not.toBe('informe.pdf');
  });
});
