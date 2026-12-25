/**
 * DriveStore e importaciones del admin (change 17): solo se abren y aceptan nodos de importaciones
 * anotadas en el llavero; la aceptación va de arriba abajo por lotes y deja en cuarentena lo raro;
 * mientras no se acepte, nada se escribe con las claves del servidor.
 */
import { type SyncNode, toBase64Url } from '@fers-drive/shared';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as apiModule from '../api';

let syncNodes: SyncNode[] = [];
const versions = new Map<string, unknown[]>();
const calls: string[] = [];
const bodies: { path: string; body: unknown }[] = [];
const prefs = { version: 0, encPrefs: null as string | null };
const ops: { op: string; args: Record<string, unknown> }[] = [];
/** Estado que el servidor devuelve para la importación I1, y nodos cuya aceptación rechaza. */
const server = {
  status: 'completed',
  pendingNodes: 0,
  reject: new Set<string>(),
  /** Nodos que el servidor dice aceptar pero no guarda (responde con el sobre sellado de antes). */
  lie: new Set<string>(),
  /** Nodos cuya CVK re-envuelta el servidor devuelve cambiada. */
  lieCvk: new Set<string>(),
};
/** Sobres que no abren con la NK del padre indicado (`hijo:padre`): el AAD liga el padre. */
const unwrapFails = new Set<string>();

vi.mock('../api', async (orig) => {
  const real = await orig<typeof apiModule>();
  return {
    ...real,
    get: vi.fn(async (path: string) => {
      calls.push(`GET ${path}`);
      if (path === '/api/me/prefs') return { ...prefs };
      if (path === '/api/me/keys') return { root: { id: 'r' } };
      if (path.startsWith('/api/sync')) {
        return { nodes: syncNodes, tombstones: [], nextSince: 0, hasMore: false };
      }
      if (path === '/api/shares/received') return [];
      if (path === '/api/requests') return [];
      if (path === '/api/rotations/pending') return { nodeIds: [] };
      const m = /^\/api\/nodes\/([^/]+)\/versions$/.exec(path);
      if (m) return versions.get(m[1]!) ?? [];
      if (path.endsWith('/rotation')) throw new real.ApiError(409, 'stop');
      if (path === '/api/admin/imports/I1') {
        return { id: 'I1', status: server.status, pendingNodes: server.pendingNodes };
      }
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
      bodies.push({ path, body });
      if (path.endsWith('/accept')) {
        const sent = (
          body as {
            nodes: {
              id: string;
              wrappedKey: string;
              encMeta: string;
              versions: { id: string; wrappedCvk: string }[];
            }[];
          }
        ).nodes;
        const ids = sent.map((n) => n.id);
        if (ids.some((id) => server.reject.has(id))) throw new real.ApiError(409, 'conflict');
        syncNodes = syncNodes.map((n) => {
          const x = sent.find((y) => y.id === n.id);
          if (!x || server.lie.has(n.id)) return n;
          return {
            ...n,
            wrapKind: 'parent',
            wrapRef: null,
            keyEpoch: n.keyEpoch + 1,
            wrappedKey: x.wrappedKey,
            encMeta: x.encMeta,
          };
        });
        return {
          accepted: ids.length,
          nodes: syncNodes.filter((n) => ids.includes(n.id)),
          versions: sent.flatMap((x) =>
            x.versions.map((v) => ({
              id: v.id,
              nodeId: x.id,
              wrappedCvk: server.lieCvk.has(x.id) ? 'otra' : v.wrappedCvk,
            })),
          ),
        };
      }
      if (path === '/api/admin/imports') return { id: (body as { id: string }).id };
      return {};
    }),
  };
});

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
      if (op === 'unwrapNodeKey' && unwrapFails.has(`${args.childId}:${args.parentId}`)) {
        throw new Error('decrypt failed');
      }
      if (op === 'openRootKey' || op === 'unwrapNodeKey') return { nk: `nk-${op}` };
      if (op === 'openSealedImportNode') return { nk: 'nk-import' };
      if (op === 'rekeySealedImport') {
        const vs = args.versions as { id: string }[];
        return {
          keyEpoch: (args.keyEpoch as number) + 1,
          wrappedKey: new Uint8Array([7]),
          encMeta: new Uint8Array([8]),
          versions: vs.map((v) => ({ id: v.id, wrappedCvk: new Uint8Array([9]) })),
        };
      }
      if (op === 'releaseKey') return {};
      throw new Error(op);
    }),
  }),
}));

const { DriveStore } = await import('./store');

const b64 = (s: string) => toBase64Url(new TextEncoder().encode(s));

function node(id: string, parentId: string | null, extra: Partial<SyncNode> = {}): SyncNode {
  return {
    id,
    parentId,
    type: 'folder',
    encMeta: b64('m'),
    wrappedKey: b64(id),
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
  };
}

const imported = (id: string, parentId: string, extra: Partial<SyncNode> = {}) =>
  node(id, parentId, { wrapKind: 'sealed_import', wrapRef: 'I1', ...extra });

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

type Anchor = { id: string; root: string; dest: string; startedAt: number; closed: boolean };

function seedPrefs(importsList: (string | Partial<Anchor>)[]) {
  const base = { id: 'I1', root: 'raiz', dest: 'r', startedAt: Date.now(), closed: false };
  const imports = importsList.map((x) =>
    typeof x === 'string' ? { ...base, id: x } : { ...base, ...x },
  );
  const p = { v: 3, contacts: {}, rotations: {}, grants: {}, gone: [], imports };
  prefs.version = 1;
  prefs.encPrefs = toBase64Url(new TextEncoder().encode(JSON.stringify({ c: 1, p })));
}

function setup(nodes: SyncNode[]) {
  calls.length = 0;
  bodies.length = 0;
  ops.length = 0;
  versions.clear();
  server.status = 'completed';
  server.pendingNodes = 0;
  server.reject.clear();
  server.lie.clear();
  server.lieCvk.clear();
  unwrapFails.clear();
  prefs.version = 0;
  prefs.encPrefs = null;
  localStorage.clear();
  syncNodes = [node('r', null), ...nodes];
  return new DriveStore();
}

const accepts = () => bodies.filter((x) => x.path.endsWith('/accept'));

describe('DriveStore: importaciones (change 17)', () => {
  beforeEach(() => setup([]));

  it('no abre ni acepta nodos de una importación que no inició esta cuenta', async () => {
    const store = setup([imported('raiz', 'r')]);
    seedPrefs([]);
    await store.sync();
    await expect(store.key('raiz')).rejects.toThrow();
    await expect(store.acceptImport('I1')).rejects.toMatchObject({ code: 'import_pending' });
    expect(ops.some((o) => o.op === 'openSealedImportNode' || o.op === 'rekeySealedImport')).toBe(
      false,
    );
    expect(accepts()).toHaveLength(0);
  });

  it('solo da por aceptado lo que la respuesta confirma campo a campo (D-032)', async () => {
    const store = setup([imported('raiz', 'r'), imported('sub', 'raiz')]);
    seedPrefs(['I1']);
    // El servidor dice «aceptado» para `raiz` pero sigue sirviendo el sobre sellado.
    server.lie.add('raiz');
    await store.sync();
    const done = await store.acceptImport('I1');
    expect(done).toBe(0);
    expect(store.nodes.get('raiz')?.wrapKind).toBe('sealed_import');
    // Sin padre aceptado, el hijo no se envía; la raíz no se reintenta en bucle (cuarentena).
    expect(accepts()).toHaveLength(1);
    expect(store.isPendingReceived('sub')).toBe(true);
  });

  it('ni si la CVK re-envuelta de la respuesta no es la enviada', async () => {
    const store = setup([
      imported('raiz', 'r'),
      imported('f1', 'raiz', { type: 'file', currentVersionId: 'v1' }),
    ]);
    seedPrefs(['I1']);
    versions.set('f1', [version('v1')]);
    server.lieCvk.add('f1');
    await store.sync();
    expect(await store.acceptImport('I1')).toBe(1);
    expect(store.nodes.get('raiz')?.wrapKind).toBe('parent');
    // El servidor guardó el nodo, pero dice otra CVK: no se da por aceptado aquí (se resincroniza).
    expect(accepts()).toHaveLength(2);
  });

  it('antes de rotar A solo acepta lo de A; no lo de B, con su propia intención (L1)', async () => {
    const store = setup([
      node('raiz', 'r'),
      node('A', 'raiz'),
      node('B', 'raiz'),
      imported('fa', 'A', { type: 'file', currentVersionId: 'va' }),
      imported('fb', 'B', { type: 'file', currentVersionId: 'vb' }),
    ]);
    const anchor = { id: 'I1', root: 'raiz', dest: 'r', startedAt: Date.now(), closed: false };
    const p = {
      v: 3,
      contacts: {},
      rotations: { B: { revoked: ['s1'], reason: 'revoke', at: 'x' } },
      grants: {},
      gone: [],
      imports: [anchor],
    };
    prefs.version = 1;
    prefs.encPrefs = toBase64Url(new TextEncoder().encode(JSON.stringify({ c: 1, p })));
    versions.set('fa', [version('va')]);
    versions.set('fb', [version('vb')]);
    await store.sync();
    // El plan de rotación responde 409: la rotación se corta después de aceptar.
    await expect(store.rotate('A')).rejects.toBeTruthy();
    const accepted = accepts().flatMap((x) =>
      (x.body as { nodes: { id: string }[] }).nodes.map((n) => n.id),
    );
    expect(accepted).toEqual(['fa']);
    expect(ops.some((o) => o.op === 'rekeySealedImport' && o.args.nodeId === 'fb')).toBe(false);
    expect(store.nodes.get('fb')?.wrapKind).toBe('sealed_import');
  });

  it('borra para siempre los restos de una importación cerrada (L4), no los de una abierta', async () => {
    const store = setup([
      node('mia', 'r'),
      imported('raiz', 'r'),
      imported('sub', 'raiz'),
      imported('f', 'sub', { type: 'file', currentVersionId: 'v' }),
      imported('otra', 'mia', { wrapRef: 'I2' }),
    ]);
    seedPrefs([
      { id: 'I1', closed: true },
      { id: 'I2', root: 'otra', dest: 'mia' },
    ]);
    await store.sync();
    expect((await store.leftoverImported()).map((n) => n.id).sort()).toEqual(['f', 'raiz', 'sub']);
    const r = await store.purgeLeftoverImports({ importId: 'I1' });
    expect(r).toEqual({ purged: 3, failed: 0 });
    // Solo la rama más alta: papelera y purga (se lleva lo de debajo).
    expect(calls.filter((c) => c.includes('/trash') || c.startsWith('DELETE'))).toEqual([
      'POST /api/nodes/raiz/trash',
      'DELETE /api/nodes/raiz',
    ]);
    expect(await store.leftoverImported({ importId: 'I2' })).toEqual([]);
  });

  it('acepta de arriba abajo por lotes y deja en cuarentena lo raro', async () => {
    const store = setup([
      imported('raiz', 'r'),
      imported('sub', 'raiz'),
      imported('f1', 'sub', { type: 'file', currentVersionId: 'v1' }),
      // Aún escribiéndose: sin versión vigente.
      imported('f2', 'sub', { type: 'file', currentVersionId: null }),
      // Dos versiones: una importación nunca crea eso.
      imported('f3', 'raiz', { type: 'file', currentVersionId: 'v3' }),
    ]);
    seedPrefs(['I1']);
    versions.set('f1', [version('v1')]);
    versions.set('f3', [version('v3'), version('v3b')]);
    await store.sync();
    // Mientras no se acepte, nada se escribe con su NK.
    expect(() => store.assertAccepted('f1')).toThrow();
    expect(store.isPendingReceived('sub')).toBe(true);
    const progress: [number, number][] = [];
    const done = await store.acceptImport('I1', (d, t) => progress.push([d, t]));
    expect(done).toBe(3);
    const batches = accepts().map((x) =>
      (x.body as { nodes: { id: string; parentKeyEpoch: number }[] }).nodes.map((n) => n.id),
    );
    // Primero la raíz (su padre ya aceptado), luego su hijo, luego el archivo: nunca un hijo antes
    // que su padre.
    expect(batches).toEqual([['raiz'], ['sub'], ['f1']]);
    expect(store.nodes.get('f2')?.wrapKind).toBe('sealed_import');
    expect(store.nodes.get('f3')?.wrapKind).toBe('sealed_import');
    expect(progress.length).toBeGreaterThan(0);
    // Las CVK van re-envueltas en la petición (una versión por archivo).
    const fileBatch = accepts()[2]!.body as { nodes: { versions: { id: string }[] }[] };
    expect(fileBatch.nodes[0]!.versions.map((v) => v.id)).toEqual(['v1']);
  });

  it('iniciar una importación la anota en el llavero antes de pedirla', async () => {
    const store = setup([]);
    await store.sync();
    await store.startImport({ source: 'usb', paths: [''], destParentId: 'r', rootName: 'x' });
    const start = bodies.find((x) => x.path === '/api/admin/imports')!;
    const { id, rootNodeId } = start.body as { id: string; rootNodeId: string };
    expect(await store.isOwnImport(id)).toBe(true);
    // El ancla (carpeta raíz) también la elige el navegador.
    expect(rootNodeId).toMatch(/^[0-9a-f-]{36}$/);
    expect(rootNodeId).not.toBe(id);
    const prefsWrite = calls.indexOf('PUT /api/me/prefs');
    expect(prefsWrite).toBeGreaterThanOrEqual(0);
    expect(prefsWrite).toBeLessThan(calls.indexOf('POST /api/admin/imports'));
  });

  it('no se importa dentro de una carpeta importada sin aceptar', async () => {
    const store = setup([imported('raiz', 'r')]);
    seedPrefs(['I1']);
    await store.sync();
    await expect(
      store.startImport({ source: 'usb', paths: [''], destParentId: 'raiz', rootName: 'x' }),
    ).rejects.toMatchObject({ code: 'request_pending' });
  });

  it('antes de rotar acepta lo importado del subárbol', async () => {
    const store = setup([node('mia', 'r'), imported('raiz', 'mia')]);
    seedPrefs([{ dest: 'mia' }]);
    await store.sync();
    await store.rotate('mia').catch(() => undefined);
    expect(accepts().map((x) => (x.body as { nodes: { id: string }[] }).nodes[0]!.id)).toEqual([
      'raiz',
    ]);
  });

  it('no abre ni acepta nodos con un id de importación real fuera de su carpeta raíz', async () => {
    const store = setup([
      node('mia', 'r'),
      imported('raiz', 'r'),
      // Colado por el servidor en otra carpeta del admin con el id de una importación real.
      imported('intruso', 'mia', { type: 'file', currentVersionId: 'vi' }),
    ]);
    seedPrefs(['I1']);
    versions.set('intruso', [version('vi')]);
    await store.sync();
    await expect(store.key('intruso')).rejects.toThrow('no key path');
    await store.acceptImport('I1');
    const accepted = accepts().flatMap((x) =>
      (x.body as { nodes: { id: string }[] }).nodes.map((n) => n.id),
    );
    expect(accepted).toEqual(['raiz']);
    expect(store.nodes.get('intruso')?.wrapKind).toBe('sealed_import');
  });

  it('una importación cerrada no se abre ni se acepta más', async () => {
    const store = setup([imported('raiz', 'r')]);
    seedPrefs([{ closed: true }]);
    await store.sync();
    await expect(store.key('raiz')).rejects.toThrow();
    await expect(store.acceptImport('I1')).rejects.toMatchObject({ code: 'import_pending' });
    store.autoAcceptImports('r');
    expect(accepts()).toHaveLength(0);
  });

  it('se cierra en el llavero al terminar y aceptarse entera', async () => {
    const store = setup([imported('raiz', 'r')]);
    seedPrefs(['I1']);
    await store.sync();
    server.status = 'running';
    await store.acceptImport('I1');
    // Aún en curso: sigue abierta.
    expect(await store.isOwnImport('I1')).toBe(true);
    server.status = 'completed';
    await store.acceptImport('I1');
    expect(await store.isOwnImport('I1')).toBe(false);
  });

  it('un hijo envuelto por el padre bajo un nodo importado sin aceptar no tiene clave', async () => {
    const store = setup([imported('raiz', 'r'), node('colado', 'raiz')]);
    seedPrefs(['I1']);
    await store.sync();
    await expect(store.key('colado')).rejects.toThrow('no key path');
    expect(ops.some((o) => o.op === 'unwrapNodeKey' && o.args.childId === 'colado')).toBe(false);
  });

  it('tras aceptar, las NK en caché de lo que cuelga se recalculan', async () => {
    const store = setup([imported('raiz', 'r'), node('colado', 'raiz')]);
    seedPrefs(['I1']);
    await store.sync();
    await store.acceptImport('I1');
    // Ya aceptada la raíz, el hijo se abre con la NK nueva del padre (no con una de la caché).
    ops.length = 0;
    await store.key('colado');
    expect(ops.some((o) => o.op === 'unwrapNodeKey' && o.args.childId === 'colado')).toBe(true);
  });

  it('un nodo rechazado (409) no tumba el lote: se aísla y el resto se acepta', async () => {
    const store = setup([
      imported('raiz', 'r'),
      imported('a', 'raiz'),
      imported('malo', 'raiz'),
      imported('c', 'raiz'),
    ]);
    seedPrefs(['I1']);
    server.reject.add('malo');
    await store.sync();
    const done = await store.acceptImport('I1');
    expect(done).toBe(3);
    expect(store.nodes.get('a')?.wrapKind).toBe('parent');
    expect(store.nodes.get('c')?.wrapKind).toBe('parent');
    expect(store.nodes.get('malo')?.wrapKind).toBe('sealed_import');
  });

  // --- Revisión del PR #18: la caché de NK no salta las comprobaciones ----------------------------

  it('si el servidor cambia cómo se abre una NK (mismo sobre), no se reutiliza la de la caché', async () => {
    const store = setup([
      imported('raiz', 'r'),
      imported('f1', 'raiz', { type: 'file', currentVersionId: 'v1' }),
    ]);
    seedPrefs(['I1']);
    await store.sync();
    // El admin ve la importación pendiente: NK conocidas por el servidor en caché.
    expect(await store.key('raiz')).toBe('nk-import');
    expect(await store.key('f1')).toBe('nk-import');
    // Servidor malicioso: los da por aceptados conservando el sobre sellado y cuela un hijo.
    syncNodes = syncNodes.map((n) =>
      n.id === 'raiz' || n.id === 'f1' ? { ...n, wrapKind: 'parent', wrapRef: null } : n,
    );
    syncNodes.push(node('colado', 'raiz'));
    // El sobre sellado no abre como envuelto por el padre.
    unwrapFails.add('raiz:r');
    await store.sync();
    ops.length = 0;
    await expect(store.key('f1')).rejects.toThrow();
    await expect(store.key('colado')).rejects.toThrow();
    const u = ops.find((o) => o.op === 'unwrapNodeKey' && o.args.childId === 'colado');
    expect(u).toBeUndefined();
  });

  it('un padre falsificado (mismo sobre) bajo la raíz no deja aceptar lo colado dentro', async () => {
    const store = setup([node('docs', 'r'), imported('raiz', 'r')]);
    seedPrefs(['I1']);
    versions.set('intruso', [version('vi')]);
    await store.sync();
    await store.key('docs'); // el admin abrió «docs» antes: su NK está en caché
    // Servidor: mueve «docs» (mismo sobre) bajo la raíz de la importación y cuela un nodo dentro.
    syncNodes = syncNodes.map((n) => (n.id === 'docs' ? { ...n, parentId: 'raiz' } : n));
    syncNodes.push(imported('intruso', 'docs', { type: 'file', currentVersionId: 'vi' }));
    // El sobre de «docs» está ligado a su padre real: no abre con la NK de la raíz.
    unwrapFails.add('docs:raiz');
    await store.acceptImport('I1');
    const accepted = accepts().flatMap((x) =>
      (x.body as { nodes: { id: string }[] }).nodes.map((n) => n.id),
    );
    expect(accepted).not.toContain('intruso');
    // La NK de «docs» en caché ya no vale: se vuelve a obtener contra el padre nuevo (y falla).
    await expect(store.key('docs')).rejects.toThrow();
    expect(
      ops.some(
        (o) => o.op === 'unwrapNodeKey' && o.args.childId === 'docs' && o.args.parentId === 'raiz',
      ),
    ).toBe(true);
  });

  it('una importación caducada (30 días) o con la raíz fuera de su destino no se abre', async () => {
    const store = setup([node('otra', 'r'), imported('raiz', 'otra')]);
    seedPrefs([{ dest: 'r' }]);
    await store.sync();
    // La raíz sin aceptar no está en el destino anotado.
    await expect(store.key('raiz')).rejects.toThrow('no key path');
    const store2 = setup([imported('raiz', 'r')]);
    seedPrefs([{ startedAt: Date.now() - 31 * 24 * 3600_000 }]);
    await store2.sync();
    await expect(store2.key('raiz')).rejects.toThrow('no key path');
    expect(await store2.isOwnImport('I1')).toBe(false);
  });

  it('cerrar a mano: lo pendiente ya no se abre, aunque estuviera en caché', async () => {
    const store = setup([imported('raiz', 'r')]);
    seedPrefs(['I1']);
    await store.sync();
    expect(await store.key('raiz')).toBe('nk-import');
    await store.closeImport('I1');
    await expect(store.key('raiz')).rejects.toThrow('no key path');
    await expect(store.acceptImport('I1')).rejects.toMatchObject({ code: 'import_pending' });
  });

  it('se cierra al ver el trabajo terminado sin pendientes (sin aceptar nada)', async () => {
    const store = setup([]);
    seedPrefs(['I1']);
    await store.sync();
    await store.observeImportJobs([{ id: 'I1', status: 'running', pendingNodes: 0 } as never]);
    expect(await store.isOwnImport('I1')).toBe(true);
    await store.observeImportJobs([{ id: 'I1', status: 'completed', pendingNodes: 0 } as never]);
    expect(await store.isOwnImport('I1')).toBe(false);
  });
});
