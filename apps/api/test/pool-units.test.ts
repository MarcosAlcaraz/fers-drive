import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';
import { StorageError } from '../src/storage/errors.js';
import { LocalBackend } from '../src/storage/local.js';
import { headerMatches } from '../src/storage/paths.js';
import {
  type PlacementCandidate,
  distinctDevices,
  pickReplicaTargets,
  rankForWrite,
  shouldRebalance,
  usableBytes,
} from '../src/storage/pool.js';
import { GuardedBackend, TargetIo } from '../src/storage/target-io.js';

const c = (id: string, over: Partial<PlacementCandidate> = {}): PlacementCandidate => ({
  id,
  priority: 0,
  createdAt: 0,
  device: null,
  headroom: 1000,
  capacityLeft: null,
  ...over,
});

describe('colocación del pool', () => {
  it('repartir: el de más espacio útil primero; fuera los que no caben', () => {
    const r = rankForWrite(
      'spread',
      [c('a', { headroom: 100 }), c('b', { headroom: 900 }), c('c', { headroom: 10 })],
      50,
    );
    expect(r.map((x) => x.id)).toEqual(['b', 'a']);
  });

  it('llenar en orden: mayor prioridad primero aunque tenga menos espacio', () => {
    const r = rankForWrite(
      'fill',
      [
        c('a', { headroom: 900, priority: 1 }),
        c('b', { headroom: 100, priority: 5 }),
        c('c', { headroom: 900, priority: 1, createdAt: -1 }),
      ],
      50,
    );
    expect(r.map((x) => x.id)).toEqual(['b', 'c', 'a']);
    // Lleno el primero (no cabe): pasa al siguiente.
    expect(
      rankForWrite('fill', [c('b', { headroom: 10, priority: 5 }), c('a', { priority: 1 })], 50)[0]!
        .id,
    ).toBe('a');
  });

  it('la capacidad propia de un destino limita como el espacio libre', () => {
    expect(rankForWrite('spread', [c('a', { capacityLeft: 10 })], 50)).toEqual([]);
  });

  it('réplicas en sistemas de archivos distintos y sin repetir destino', () => {
    const cands = [
      c('a', { device: 1, headroom: 900 }),
      c('a2', { device: 1, headroom: 800 }),
      c('b', { device: 2, headroom: 500 }),
      c('d', { device: 3, headroom: 100 }),
    ];
    const picks = pickReplicaTargets(cands, 50, 3, new Set(['a']), new Set([1]));
    expect(picks.map((p) => p.id)).toEqual(['b', 'd']);
  });

  it('espacio útil: dos destinos del mismo disco no se suman; espejo divide entre copias', () => {
    const cands = [
      c('a', { device: 1, headroom: 1000 }),
      c('a2', { device: 1, headroom: 1000 }),
      c('b', { device: 2, headroom: 600 }),
    ];
    expect(usableBytes(cands, 1)).toBe(1600);
    expect(usableBytes(cands, 2)).toBe(800);
    expect(distinctDevices(cands)).toBe(2);
    expect(usableBytes([c('x', { headroom: -5 })], 1)).toBe(0);
  });

  it('reequilibrio sin oscilar y nunca en el mismo disco', () => {
    const from = c('a', { headroom: 100, device: 1 });
    expect(shouldRebalance(from, c('b', { headroom: 1000, device: 2 }), 50, 10)).toBe(true);
    expect(shouldRebalance(from, c('b', { headroom: 150, device: 2 }), 50, 10)).toBe(false);
    expect(shouldRebalance(from, c('b', { headroom: 1000, device: 1 }), 50, 10)).toBe(false);
    expect(shouldRebalance(from, c('b', { headroom: 1000, device: 2 }), 50, 5000)).toBe(false);
  });

  it('cabecera: magic y blobId', () => {
    const blobId = randomUUID();
    const h = Buffer.alloc(64);
    h.set([0x46, 0x44, 0x52, 0x56]);
    Buffer.from(blobId.replace(/-/g, ''), 'hex').copy(h, 8);
    expect(headerMatches(h, blobId)).toBe(true);
    expect(headerMatches(h, randomUUID())).toBe(false);
    h[0] = 0;
    expect(headerMatches(h, blobId)).toBe(false);
    expect(headerMatches(h.subarray(0, 10), blobId)).toBe(false);
  });
});

/**
 * Plazo holgado para preparar las pruebas con disco real (crear, escribir, `fsync`): con plazos de
 * decenas de ms, una pausa del proceso o un disco cargado vence el temporizador antes de entregar la
 * respuesta y el destino se da por colgado en la preparación. Cada prueba acorta el plazo solo para
 * la llamada que simula el cuelgue (que no responde nunca, así que vence siempre).
 */
const SETUP_TIMEOUT_MS = 10_000;

describe('E/S de destinos con plazo (TargetIo)', () => {
  it('una llamada que no responde deja el destino colgado y las siguientes fallan ya', async () => {
    const io = new TargetIo({ timeoutMs: 50, concurrency: 2 });
    let finish!: () => void;
    const hung = new Promise<void>((r) => (finish = r));
    await expect(io.run('t1', () => hung)).rejects.toMatchObject({ code: 'unavailable' });
    expect(io.isStuck('t1')).toBe(true);
    let called = false;
    await expect(
      io.run('t1', async () => {
        called = true;
      }),
    ).rejects.toBeInstanceOf(StorageError);
    expect(called).toBe(false);
    // Otro destino no se ve afectado.
    await expect(io.run('t2', async () => 7)).resolves.toBe(7);
    // Cuando la colgada responde, el destino vuelve.
    finish();
    await hung;
    await new Promise((r) => setImmediate(r));
    expect(io.isStuck('t1')).toBe(false);
    await expect(io.run('t1', async () => 1)).resolves.toBe(1);
  });

  it('como mucho `concurrency` llamadas en vuelo por destino', async () => {
    const io = new TargetIo({ timeoutMs: 1000, concurrency: 2 });
    let active = 0;
    let peak = 0;
    const op = () =>
      io.run('t', async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 10));
        active--;
      });
    await Promise.all([op(), op(), op(), op(), op()]);
    expect(peak).toBe(2);
  });

  it('la espera de turno tiene plazo: una llamada colgada no deja esperando para siempre', async () => {
    const io = new TargetIo({ timeoutMs: 60, concurrency: 1, globalConcurrency: 2 });
    let finish!: () => void;
    const hung = new Promise<void>((r) => (finish = r));
    const first = io.run('a', () => hung).catch((e: unknown) => e);
    // En cola tras la colgada: falla en cuanto el destino queda colgado (no espera a que responda).
    const t0 = Date.now();
    await expect(io.run('a', async () => 1)).rejects.toMatchObject({ code: 'unavailable' });
    expect(Date.now() - t0).toBeLessThan(500);
    await first;
    expect(io.isStuck('a')).toBe(true);
    // La colgada sigue ocupando su turno (y su hilo) hasta que responde: el tope es real.
    expect(io.inFlight('a')).toBe(1);
    expect(io.inFlight()).toBe(1);
    finish();
    await hung;
    await new Promise((r) => setImmediate(r));
    expect(io.inFlight()).toBe(0);
    expect(io.isStuck('a')).toBe(false);
  });

  it('tope global entre destinos: sin turno a tiempo falla sin marcar el destino que espera', async () => {
    const io = new TargetIo({ timeoutMs: 60, concurrency: 4, globalConcurrency: 2 });
    const hold: (() => void)[] = [];
    const slow = () =>
      io.run('a', () => new Promise<void>((r) => hold.push(r)), 10_000).catch(() => undefined);
    const s1 = slow();
    const s2 = slow();
    // Sin turno a tiempo: `busy` (reintentable), nunca `unavailable` ni destino marcado (MB).
    await expect(io.run('b', async () => 1)).rejects.toMatchObject({ code: 'busy' });
    expect(io.isStuck('b')).toBe(false);
    for (const r of hold) r();
    await Promise.all([s1, s2]);
    await expect(io.run('b', async () => 2)).resolves.toBe(2);
  });

  it('una escritura en streaming se hace por trozos: un trozo colgado vence y marca el destino', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fd-guard-'));
    try {
      const raw = new LocalBackend(root);
      await raw.init();
      const io = new TargetIo({ timeoutMs: SETUP_TIMEOUT_MS });
      const g = new GuardedBackend(raw, io, 'x');
      const temp = await g.createTemp();
      io.timeoutMs = 50;
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const realWrite = raw.writeAt.bind(raw);
      raw.writeAt = async (...args) => {
        await gate; // el disco no responde
        return realWrite(...args);
      };
      async function* body() {
        yield new Uint8Array(10);
      }
      await expect(g.writeAt(temp, 0, body())).rejects.toMatchObject({ code: 'unavailable' });
      expect(io.isStuck('x')).toBe(true);
      release();
      // La llamada colgada termina cuando el disco responde (E/S real): se espera a eso, no un tiempo fijo.
      await vi.waitFor(() => expect(io.isStuck('x')).toBe(false), { timeout: 10_000 });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('un flujo de lectura que se cuelga a mitad falla y marca el destino', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fd-guard-'));
    try {
      const raw = new LocalBackend(root);
      await raw.init();
      const io = new TargetIo({ timeoutMs: SETUP_TIMEOUT_MS });
      const g = new GuardedBackend(raw, io, 'x');
      const temp = await g.createTemp();
      const size = 3 * 1024 * 1024;
      await g.writeAt(temp, 0, new Uint8Array(size));
      const id = randomUUID();
      await g.commit(temp, id, size);
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const realOpen = raw.openFile.bind(raw);
      raw.openFile = async (objectId) => {
        const f = await realOpen(objectId);
        let n = 0;
        return {
          size: f.size,
          read: async (pos, len) => {
            // El primer trozo se lee con el plazo holgado (ya fijado al llamar); los siguientes,
            // con el corto. El segundo no llega nunca: su plazo vence siempre.
            if (++n === 1) io.timeoutMs = 50;
            if (n === 2) await gate; // el segundo trozo no llega
            return f.read(pos, len);
          },
          close: () => f.close(),
        };
      };
      const { stream } = await g.openRead(id);
      let got = 0;
      const err = await new Promise<unknown>((resolve) => {
        stream.on('data', (c: Buffer) => (got += c.length));
        stream.on('error', resolve);
        stream.on('end', () => resolve(null));
      });
      expect(err).toMatchObject({ code: 'unavailable' });
      expect(got).toBe(1024 * 1024);
      expect(io.isStuck('x')).toBe(true);
      release();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('la espera a la red en una escritura en streaming no cuenta como cuelgue', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fd-guard-'));
    try {
      const raw = new LocalBackend(root);
      await raw.init();
      const io = new TargetIo({ timeoutMs: SETUP_TIMEOUT_MS });
      const g = new GuardedBackend(raw, io, 'x');
      const temp = await g.createTemp();
      // La espera a la red (600 ms) supera de sobra el plazo (200 ms); la escritura de 3 bytes, no.
      io.timeoutMs = 200;
      async function* slow() {
        await new Promise((r) => setTimeout(r, 600));
        yield new Uint8Array([1, 2, 3]);
      }
      await expect(g.writeAt(temp, 0, slow())).resolves.toMatchObject({ bytes: 3 });
      io.timeoutMs = SETUP_TIMEOUT_MS;
      const id = randomUUID();
      await g.commit(temp, id, 3);
      expect([...(await g.readRange(id, 1, 2))]).toEqual([2, 3]);
      expect(io.isStuck('x')).toBe(false);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('L3: la vista interactiva espera turno poco y responde «ocupado» antes que el plazo normal', async () => {
    const io = new TargetIo({ timeoutMs: 2_000, interactiveWaitMs: 50, concurrency: 1 });
    const g = new GuardedBackend(new LocalBackend(tmpdir()), io, 'x');
    let release!: () => void;
    const held = io.run('x', () => new Promise<void>((r) => (release = r)), 5_000);
    const t0 = Date.now();
    await expect(g.interactive().probeMarker()).rejects.toMatchObject({ code: 'busy' });
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(io.isStuck('x')).toBe(false);
    release();
    await held;
  });

  it('L2: la copia por trozos no se publica si no coincide con la referencia', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fd-guard-'));
    try {
      const raw = new LocalBackend(root);
      await raw.init();
      const g = new GuardedBackend(raw, new TargetIo({ timeoutMs: 1_000 }), 'x');
      const temp = await g.createTemp();
      const data = Buffer.alloc(3 * 1024 * 1024, 9);
      await g.writeAt(temp, 0, data);
      const src = randomUUID();
      await g.commit(temp, src, data.length);
      raw.cloneObject = async () => false;
      const dst = randomUUID();
      await expect(g.copy(src, dst, { sha256: 'a'.repeat(64) })).rejects.toMatchObject({
        code: 'integrity',
      });
      expect(await g.stat(dst)).toBeNull();
      const ok = randomUUID();
      const sha = createHash('sha256').update(data).digest('hex');
      await g.copy(src, ok, { sha256: sha });
      expect((await g.stat(ok))!.size).toBe(data.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('MB: una copia en el mismo destino más larga que el plazo largo, pero que avanza, termina', async () => {
    const root = await mkdtemp(join(tmpdir(), 'fd-guard-'));
    try {
      const raw = new LocalBackend(root);
      await raw.init();
      const io = new TargetIo({ timeoutMs: SETUP_TIMEOUT_MS, longTimeoutMs: SETUP_TIMEOUT_MS });
      const g = new GuardedBackend(raw, io, 'x');
      const size = 6 * 1024 * 1024 + 5;
      const data = Buffer.alloc(size, 7);
      const temp = await g.createTemp();
      await g.writeAt(temp, 0, data);
      const src = randomUUID();
      await g.commit(temp, src, size);
      // Sin reflink (copia por trozos) y cada trozo lento, pero dentro de su plazo.
      raw.cloneObject = async () => false;
      const realOpen = raw.openFile.bind(raw);
      raw.openFile = async (id) => {
        const f = await realOpen(id);
        return {
          ...f,
          size: f.size,
          read: async (pos, len) => {
            await new Promise((r) => setTimeout(r, 150));
            return f.read(pos, len);
          },
        };
      };
      // Cada trozo (150 ms de espera) cabe holgado en su plazo (1 s); los 7 trozos juntos superan
      // el plazo largo (600 ms).
      io.timeoutMs = 1_000;
      io.longTimeoutMs = 600;
      const dst = randomUUID();
      const t0 = Date.now();
      await g.copy(src, dst);
      expect(Date.now() - t0).toBeGreaterThan(600);
      expect(io.isStuck('x')).toBe(false);
      io.timeoutMs = SETUP_TIMEOUT_MS;
      const out = await raw.openFile(dst);
      expect(out.size).toBe(size);
      await out.close();
      expect(Buffer.compare(await g.readRange(dst, size - 5, 5), data.subarray(size - 5))).toBe(0);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('configuración del pool', () => {
  const base = {
    FD_DATABASE_URL: 'postgres://u:p@localhost/db',
    FD_SERVER_SECRET: 'x'.repeat(40),
    FD_TOTP_ENC_KEY: '0'.repeat(64),
  };
  it('FD_STORAGE_MOUNTS, plazo y ritmo', () => {
    const cfg = loadConfig({
      ...base,
      FD_STORAGE_MOUNTS: 'disco2=/storage/disco2, usb=/storage/usb',
      FD_STORAGE_IO_TIMEOUT_SEC: '20',
      FD_STORAGE_IO_INTERACTIVE_WAIT_SEC: '5',
      FD_STORAGE_MIGRATION_MBPS: '80',
    });
    expect(cfg.pool).toEqual({
      mounts: { disco2: '/storage/disco2', usb: '/storage/usb' },
      disksRoot: null,
      ioTimeoutMs: 20_000,
      ioInteractiveWaitMs: 5_000,
      bytesPerSec: 10_000_000,
    });
  });
  it('rechaza rutas relativas o nombres raros', () => {
    expect(() => loadConfig({ ...base, FD_STORAGE_MOUNTS: 'disco=relativa' })).toThrow(
      /FD_STORAGE_MOUNTS/,
    );
    expect(() => loadConfig({ ...base, FD_STORAGE_MOUNTS: 'Disco Dos=/x' })).toThrow(
      /FD_STORAGE_MOUNTS/,
    );
  });
});
