import type { ServerResponse } from 'node:http';
import net from 'node:net';
import { Readable } from 'node:stream';
import { DEFAULT_LIMITS_POLICY, type LimitsPolicy, limitsPolicySchema } from '@fers-drive/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';
import { RateLimiter } from '../src/auth/rate-limit.js';
import { HttpError, sendError } from '../src/http.js';
import { LimitsStore } from '../src/limits/policy.js';
import { type Subject, UsageControl } from '../src/limits/usage.js';

/**
 * UsageControl sobre sockets reales y sin base de datos (revisión del change 14): huecos que no se
 * pierden si el cliente se va antes de `begin`, topes por sujeto, reserva global, cortes y copias.
 */

const ANA: Subject = { kind: 'user', id: '00000000-0000-4000-8000-00000000000a', role: 'user' };
const BETO: Subject = { kind: 'user', id: '00000000-0000-4000-8000-00000000000b', role: 'user' };
const ADMIN: Subject = { kind: 'user', id: '00000000-0000-4000-8000-0000000000ad', role: 'admin' };
const LINK: Subject = { kind: 'anon', key: 'link:x', ownerId: ANA.kind === 'user' ? ANA.id : '' };

function policyWith(edit: (p: LimitsPolicy) => void): LimitsPolicy {
  const p = structuredClone(DEFAULT_LIMITS_POLICY);
  p.global.uploadBytesPerSec = null;
  p.global.downloadBytesPerSec = null;
  p.defaults.uploadBytesPerSec = null;
  p.defaults.downloadBytesPerSec = null;
  edit(p);
  return p;
}

const metrics = {
  record() {},
  touch() {},
  lastHour: () => ({ bytesUp: 0, bytesDown: 0, requests: 0, limited: 0 }),
};

let app: FastifyInstance | null = null;
let usage: UsageControl | null = null;
afterEach(async () => {
  await app?.close();
  usage?.close();
  app = null;
  usage = null;
});

const big = () =>
  Readable.from(
    (function* () {
      for (let i = 0; i < 400; i++) yield Buffer.alloc(256 * 1024);
    })(),
  );

/** Servidor con una ruta de bajada y otra de subida; `gate` retrasa `begin` (consulta a la BD). */
async function serve(policy: LimitsPolicy, gate?: (raw: ServerResponse) => Promise<void>) {
  const store = { current: policy } as unknown as LimitsStore;
  usage = new UsageControl({
    store,
    metrics: metrics as never,
    limiter: new RateLimiter({ pruneIntervalMs: 0 }),
  });
  const u = usage;
  app = Fastify();
  app.setErrorHandler((error, _request, reply) =>
    error instanceof HttpError
      ? sendError(reply, error)
      : reply.code(500).send({ error: 'internal' }),
  );
  app.addContentTypeParser('application/octet-stream', (_r, _p, done) => done(null));
  const subjectOf = (who: string): Subject =>
    who === 'beto' ? BETO : who === 'admin' ? ADMIN : who === 'link' ? LINK : ANA;
  app.get('/down/:who', async (request, reply) => {
    if (gate) await gate(reply.raw);
    const t = await u.begin(reply, subjectOf((request.params as { who: string }).who), 'down');
    return reply.send(t.shapeDownload(big()));
  });
  app.put('/up/:who', async (request, reply) => {
    if (gate) await gate(reply.raw);
    const t = await u.begin(reply, subjectOf((request.params as { who: string }).who), 'up', {
      upload: true,
    });
    let n = 0;
    for await (const chunk of t.shapeUpload(request.raw)) n += chunk.byteLength;
    return { n };
  });
  await app.listen({ port: 0, host: '127.0.0.1' });
  return (app.server.address() as net.AddressInfo).port;
}

/** Envía la petición y corta el socket en cuanto el servidor la está procesando. */
function cut(port: number, head: string, body?: Buffer) {
  const s = net.connect(port, '127.0.0.1');
  s.on('error', () => undefined);
  s.write(head);
  if (body) s.write(body);
  return s;
}

const settle = () => new Promise((r) => setTimeout(r, 100));

describe('huecos: el cliente se va antes de begin', () => {
  it('bajadas y subidas, de usuario y anónimas: nada queda ocupado', async () => {
    // `begin` llega cuando la respuesta ya se cerró (como tras una consulta lenta a la BD).
    const gate = (raw: ServerResponse) =>
      raw.destroyed ? Promise.resolve() : new Promise<void>((r) => raw.once('close', () => r()));
    const port = await serve(
      policyWith((p) => {
        p.global.maxConcurrentTransfers = 2;
        p.global.queueTimeoutSec = 1;
      }),
      gate,
    );
    const sockets = [
      ...Array.from({ length: 5 }, () => cut(port, 'GET /down/ana HTTP/1.1\r\nHost: x\r\n\r\n')),
      ...Array.from({ length: 5 }, () => cut(port, 'GET /down/link HTTP/1.1\r\nHost: x\r\n\r\n')),
      ...Array.from({ length: 5 }, () =>
        cut(
          port,
          'PUT /up/ana HTTP/1.1\r\nHost: x\r\ncontent-type: application/octet-stream\r\ncontent-length: 100000\r\n\r\n',
          Buffer.alloc(1000),
        ),
      ),
    ];
    await settle();
    for (const s of sockets) s.destroy();
    await settle();
    await settle();
    expect(usage!.stats()).toMatchObject({
      activeTransfers: 0,
      queuedTransfers: 0,
      anonActiveTransfers: 0,
    });
    expect(usage!.activeUploads(ANA.kind === 'user' ? ANA.id : '')).toBe(0);
  });

  it('sin retraso: cortes en cualquier momento tampoco dejan huecos', async () => {
    const port = await serve(
      policyWith((p) => {
        p.global.maxConcurrentTransfers = 3;
      }),
      () => new Promise((r) => setTimeout(r, 5)),
    );
    const sockets: net.Socket[] = [];
    for (const d of [0, 1, 2, 3, 5, 8, 13, 40]) {
      const s = cut(port, 'GET /down/ana HTTP/1.1\r\nHost: x\r\n\r\n');
      sockets.push(s);
      setTimeout(() => s.destroy(), d);
    }
    await new Promise((r) => setTimeout(r, 400));
    expect(usage!.stats()).toMatchObject({ activeTransfers: 0, queuedTransfers: 0 });
    const res = await fetch(`http://127.0.0.1:${port}/down/ana`);
    expect(res.status).toBe(200);
    expect((await res.arrayBuffer()).byteLength).toBe(400 * 256 * 1024);
  });
});

/** Empieza una bajada y la deja a medias (lee el primer trozo y no sigue). */
async function hold(port: number, who: string, ctl: AbortController) {
  const res = await fetch(`http://127.0.0.1:${port}/down/${who}`, { signal: ctl.signal });
  if (res.status === 200) await res.body!.getReader().read();
  return res;
}

describe('topes por sujeto y reserva global', () => {
  it('un usuario no acapara los huecos globales: otro entra aunque llegue después', async () => {
    const port = await serve(
      policyWith((p) => {
        p.global.maxConcurrentTransfers = 3;
        p.global.queueTimeoutSec = 2;
      }),
    );
    const ctl = new AbortController();
    try {
      await Promise.all([hold(port, 'ana', ctl), hold(port, 'ana', ctl)]);
      // La tercera de ana espera turno (no pasa de la mitad del global)…
      const third = fetch(`http://127.0.0.1:${port}/down/ana`, { signal: ctl.signal }).catch(
        () => null,
      );
      await settle();
      expect(usage!.stats()).toMatchObject({ activeTransfers: 2, queuedTransfers: 1 });
      // …y beto entra ya.
      const t0 = Date.now();
      const beto = await fetch(`http://127.0.0.1:${port}/down/beto`);
      expect(beto.status).toBe(200);
      expect(Date.now() - t0).toBeLessThan(1500);
      await beto.arrayBuffer();
      void third;
    } finally {
      ctl.abort();
    }
  });

  it('transferencias por usuario: 429 transfer_concurrency inmediato con Retry-After', async () => {
    const port = await serve(
      policyWith((p) => {
        p.defaults.maxConcurrentTransfers = 2;
      }),
    );
    const ctl = new AbortController();
    try {
      await Promise.all([hold(port, 'ana', ctl), hold(port, 'ana', ctl)]);
      const res = await fetch(`http://127.0.0.1:${port}/down/ana`);
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBe('2');
      expect(await res.json()).toMatchObject({ error: 'transfer_concurrency', limit: 'user' });
      // Otro usuario no se ve afectado.
      const beto = await fetch(`http://127.0.0.1:${port}/down/beto`);
      expect(beto.status).toBe(200);
      await beto.arrayBuffer();
    } finally {
      ctl.abort();
    }
  });

  it('por enlace: 429 con limit link; el admin sin tope propio tiene la cola acotada', async () => {
    const port = await serve(
      policyWith((p) => {
        p.anon.perLinkConcurrentTransfers = 1;
        p.global.maxConcurrentTransfers = 2;
        p.global.queueTimeoutSec = 5;
      }),
    );
    const ctl = new AbortController();
    try {
      await hold(port, 'link', ctl);
      const res = await fetch(`http://127.0.0.1:${port}/down/link`);
      expect(res.status).toBe(429);
      expect(await res.json()).toMatchObject({ error: 'transfer_concurrency', limit: 'link' });
      // Admin: parte = 1 de 2, cola hasta 2× su parte = 2 en vuelo; la tercera, 429 inmediato.
      await hold(port, 'admin', ctl);
      const queued = fetch(`http://127.0.0.1:${port}/down/admin`, { signal: ctl.signal }).catch(
        () => null,
      );
      await settle();
      const t0 = Date.now();
      const over = await fetch(`http://127.0.0.1:${port}/down/admin`);
      expect(over.status).toBe(429);
      expect(Date.now() - t0).toBeLessThan(1000);
      void queued;
    } finally {
      ctl.abort();
    }
  });
});

describe('cortes', () => {
  it('abortUser corta lo propio y, con links, las anónimas de sus enlaces; exceptSession respeta la sesión', async () => {
    const port = await serve(policyWith(() => {}));
    const ctl = new AbortController();
    try {
      await hold(port, 'ana', ctl);
      await hold(port, 'link', ctl);
      await hold(port, 'beto', ctl);
      expect(usage!.stats().activeTransfers).toBe(3);
      // Sin sesión en estas peticiones: `exceptSession` de otra sesión las corta igualmente.
      expect(usage!.abortUser(ANA.kind === 'user' ? ANA.id : '', { exceptSession: 'otra' })).toBe(
        1,
      );
      await settle();
      expect(usage!.abortUser(ANA.kind === 'user' ? ANA.id : '', { links: true })).toBe(1);
      await settle();
      expect(usage!.stats().activeTransfers).toBe(1);
    } finally {
      ctl.abort();
    }
  });
});

describe('copias en el servidor', () => {
  it('se apuntan en la cubeta de subida del usuario: con deuda, 429 con Retry-After', async () => {
    const policy = policyWith((p) => {
      p.defaults.uploadBytesPerSec = 1_000_000;
    });
    await serve(policy);
    const ana = { id: ANA.kind === 'user' ? ANA.id : '', role: 'user' as const };
    usage!.chargeCopy(ana, 50_000_000);
    let error: unknown = null;
    try {
      usage!.chargeCopy(ana, 1000);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).statusCode).toBe(429);
    expect((error as HttpError).extra).toMatchObject({ limit: 'copy' });
    // Deuda acotada a 20 s de su tasa (no deja parados sus sockets más que eso).
    expect((error as HttpError).extra!.retryAfter as number).toBeLessThanOrEqual(21);
    // El admin sin tope propio no se ve afectado.
    expect(() => usage!.chargeCopy({ id: 'x', role: 'admin' }, 50_000_000)).not.toThrow();
  });
});

describe('política guardada no válida', () => {
  it('valida por partes: conserva los overrides válidos y avisa', async () => {
    const warnings: unknown[] = [];
    const stored = {
      defaults: { ...DEFAULT_LIMITS_POLICY.defaults, requestsPerMinute: 1 /* < 30 */ },
      global: { ...DEFAULT_LIMITS_POLICY.global },
      anon: { perLinkBytesPerSec: 200_000 } /* versión anterior: faltan campos */,
      users: {
        '00000000-0000-4000-8000-00000000000a': { uploadConcurrency: 2 },
        '00000000-0000-4000-8000-00000000000b': { uploadConcurrency: 0 },
        'no-uuid': { uploadConcurrency: 1 },
      },
    };
    const settings = { get: async () => stored, set: async () => undefined };
    const store = new LimitsStore(settings, DEFAULT_LIMITS_POLICY, Date.now, (m, d) =>
      warnings.push({ m, d }),
    );
    const p = await store.load();
    expect(limitsPolicySchema.safeParse(p).success).toBe(true);
    expect(p.defaults.requestsPerMinute).toBe(DEFAULT_LIMITS_POLICY.defaults.requestsPerMinute);
    expect(p.defaults.uploadConcurrency).toBe(DEFAULT_LIMITS_POLICY.defaults.uploadConcurrency);
    expect(p.anon.perLinkBytesPerSec).toBe(200_000);
    expect(p.anon.perLinkConcurrentTransfers).toBe(4);
    expect(p.users).toEqual({ '00000000-0000-4000-8000-00000000000a': { uploadConcurrency: 2 } });
    expect(warnings.length).toBeGreaterThanOrEqual(3);
  });

  it('tope global demasiado bajo para tantas transferencias y espera de turno > 60 s: rechazados', () => {
    const bad = structuredClone(DEFAULT_LIMITS_POLICY);
    bad.global.downloadBytesPerSec = 64_000;
    expect(limitsPolicySchema.safeParse(bad).success).toBe(false);
    const slow = structuredClone(DEFAULT_LIMITS_POLICY);
    slow.global.queueTimeoutSec = 120;
    expect(limitsPolicySchema.safeParse(slow).success).toBe(false);
  });
});
