/**
 * Rendimiento de la búsqueda en un navegador real (change 12, D-027): 200k nombres sintéticos en
 * el índice, búsqueda por trozos sin tareas largas, y el coste real de descifrar nombres en el
 * worker (por lotes) y de cifrar el índice con K_local. Las cifras se imprimen para documentarlas
 * en el README; los umbrales son holgados para no fallar en CI.
 */
import { afterAll, describe, expect, it } from 'vitest';
import { createCryptoWorker } from '../crypto/client';
import { DEFAULT_FILTERS, type NodeFacts, SearchIndex } from './searchIndex';

const N = 200_000;
const WORDS = [
  'informe',
  'presupuesto',
  'canción',
  'factura',
  'foto',
  'vacaciones',
  'año',
  'proyecto',
  'contrato',
  'notas',
  'música',
  'película',
  'reunión',
  'diseño',
  'copia',
];
const EXTS = ['pdf', 'jpg', 'docx', 'xlsx', 'mp3', 'mp4', 'txt', 'zip', ''];

const uuid = (n: number) => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;

function syntheticName(i: number): string {
  const a = WORDS[i % WORDS.length]!;
  const b = WORDS[(i * 7 + 3) % WORDS.length]!;
  const ext = EXTS[i % EXTS.length]!;
  return `${a} ${b} ${i}${ext ? `.${ext}` : ''}`;
}

const log = (msg: string) => console.log(`[perf-busqueda] ${msg}`);

describe('búsqueda con 200k nodos (navegador real)', () => {
  const index = new SearchIndex();
  const facts = new Map<string, NodeFacts>();
  const now = Date.now();

  it('construye el índice', () => {
    const t0 = performance.now();
    for (let i = 0; i < N; i++) {
      const id = uuid(i);
      index.set(id, 'fp', syntheticName(i), EXTS[i % EXTS.length] ? 'file' : 'folder');
      facts.set(id, {
        foreign: i % 10 === 0,
        trashed: i % 50 === 0,
        updatedAt: now - (i % 400) * 86_400_000,
      });
    }
    const ms = performance.now() - t0;
    log(`alta de ${N} nombres: ${ms.toFixed(0)} ms`);
    expect(index.size).toBe(N);
  });

  it('busca sin bloquear el hilo (trozos cortos) y con resultados correctos', async () => {
    const lookup = (id: string) => facts.get(id) ?? null;
    const cases: [string, typeof DEFAULT_FILTERS][] = [
      ['cancion', DEFAULT_FILTERS],
      ['AÑO', DEFAULT_FILTERS],
      ['', { ...DEFAULT_FILTERS, modified: 'year' }],
      ['199999', DEFAULT_FILTERS],
      ['', { ...DEFAULT_FILTERS, kind: 'pdf', modified: '30d' }],
      ['foto', { ...DEFAULT_FILTERS, owner: 'others' }],
      ['zzzz-nada', DEFAULT_FILTERS],
    ];
    let worstChunk = 0;
    for (const [q, f] of cases) {
      let last = performance.now();
      const t0 = last;
      const r = await index.search(q, f, lookup, {
        limit: 2000,
        yieldFn: async () => {
          const t = performance.now();
          worstChunk = Math.max(worstChunk, t - last);
          await new Promise((resolve) => setTimeout(resolve, 0));
          last = performance.now();
        },
      });
      worstChunk = Math.max(worstChunk, performance.now() - last);
      log(
        `«${q}» ${JSON.stringify(f)}: ${r.total} resultados en ${(performance.now() - t0).toFixed(0)} ms`,
      );
      if (q === '199999') expect(r.total).toBe(1);
      if (q === 'zzzz-nada') expect(r.total).toBe(0);
      if (q === 'cancion') expect(r.total).toBeGreaterThan(1000);
    }
    log(`trozo más largo sin ceder el hilo: ${worstChunk.toFixed(1)} ms`);
    // Holgado para CI; en local ronda la decena de ms (tarea larga = 50 ms).
    expect(worstChunk).toBeLessThan(250);
  });

  it('bajas y altas incrementales en O(1)', () => {
    const t0 = performance.now();
    for (let i = 0; i < 10_000; i++) index.delete(uuid(i));
    for (let i = 0; i < 10_000; i++) index.set(uuid(i), 'fp2', `renombrado ${i}.txt`, 'file');
    log(`10k bajas + 10k altas: ${(performance.now() - t0).toFixed(0)} ms`);
    expect(index.size).toBe(N);
  });
});

describe('coste del descifrado en el worker', () => {
  const client = createCryptoWorker();
  afterAll(() => client.terminate());
  const ROOT = uuid(0x9000000);
  const USER = uuid(0x9000001);

  it('nombres por lotes y el índice cifrado con K_local', async () => {
    await client.call('init', {});
    const pw = await client.call('newPasswordKeys', { password: 'una frase larga de prueba' });
    const { rk } = await client.call('newRecoveryKey', {});
    const rec = await client.call('recoveryKeysFromHandle', { rk });
    const m = await client.call('createAccount', {
      kekPw: pw.kek,
      kekRec: rec.kek,
      userId: USER,
      keyVersion: 1,
      rootNodeId: ROOT,
      rootName: 'Mi unidad',
    });
    const { nk: root } = await client.call('openRootKey', {
      nodeId: ROOT,
      wrappedKey: m.rootWrappedKey,
    });
    const COUNT = 2000;
    const children = await Promise.all(
      Array.from({ length: COUNT }, async (_, i) => {
        const childId = uuid(i + 1);
        const c = await client.call('createChildNode', {
          parent: root,
          parentId: ROOT,
          childId,
          epoch: 0,
          name: syntheticName(i),
          scope: 'own',
        });
        await client.call('releaseKey', { handle: c.nk });
        return { childId, epoch: 0, wrapped: c.wrappedKey, encMeta: c.encMeta };
      }),
    );
    // Por lotes de 500 (como el indexador).
    let t0 = performance.now();
    for (let i = 0; i < COUNT; i += 500) {
      const { names } = await client.call('decryptChildNames', {
        parent: root,
        parentId: ROOT,
        children: children.slice(i, i + 500),
      });
      expect(names.every((n) => n !== null)).toBe(true);
    }
    const batched = (performance.now() - t0) / COUNT;
    // Uno a uno (dos llamadas por nodo, como `name()` sin lotes).
    t0 = performance.now();
    await Promise.all(
      children.slice(0, 500).map(async (c) => {
        const { nk } = await client.call('unwrapNodeKey', {
          parent: root,
          childId: c.childId,
          parentId: ROOT,
          epoch: 0,
          wrapped: c.wrapped,
        });
        await client.call('decryptNodeName', { nk, nodeId: c.childId, encMeta: c.encMeta });
        await client.call('releaseKey', { handle: nk });
      }),
    );
    const single = (performance.now() - t0) / 500;
    log(
      `descifrar nombres: ${batched.toFixed(3)} ms/nodo por lotes (≈ ${((batched * N) / 1000).toFixed(0)} s para ${N}), ${single.toFixed(3)} ms/nodo uno a uno`,
    );

    // Índice de 200k entradas cifrado y descifrado con K_local.
    const entries = Array.from({ length: N }, (_, i) => [
      uuid(i),
      `${120 + (i % 30)}.0.${'x'.repeat(24)}`,
      syntheticName(i),
      'file',
    ]);
    t0 = performance.now();
    const { envelope } = await client.call('encryptLocal', {
      purpose: 'search-index',
      value: { v: 1, entries },
    });
    const enc = performance.now() - t0;
    t0 = performance.now();
    const { value } = await client.call('decryptLocal', { purpose: 'search-index', envelope });
    const decMs = performance.now() - t0;
    expect((value as { entries: unknown[] }).entries).toHaveLength(N);
    log(
      `índice local de ${N} entradas: ${(envelope.byteLength / 1e6).toFixed(1)} MB cifrado, cifrar ${enc.toFixed(0)} ms, descifrar ${decMs.toFixed(0)} ms (en el worker)`,
    );
  });
});
