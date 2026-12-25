/**
 * (d) Abuso: fuerza bruta de login con bloqueos, inundación de Argon2, cuerpos anónimos, cuerpos
 * lentos (con y sin sesión), inundación del 404, llenado de cuota, de nodos y árbol de un enlace.
 * Las ideas de los ataques de cuerpo vienen de las pruebas de la revisión de D-033.
 *
 * Mientras dura cada ataque, unas sondas «legítimas» (prelogin desde una IP nueva, `GET /api/me`
 * con sesión) miden si los usuarios normales siguen atendidos.
 */
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { toBase64Url } from '@fers-drive/shared';
import { login } from '../account.js';
import { type Ctx, newClient, pause } from '../context.js';
import { createFolder, createLink, openLink, syncAll, uploadFile, type NodeRef } from '../drive.js';
import { type Client, fakeIp, freshIp, runCommand, sleep } from '../http.js';
import { HttpFailure, summarize } from '../stats.js';

type Sub = 'brute' | 'argon2' | 'anon' | 'slow' | 'notfound' | 'quota' | 'nodes';
export const ABUSE_PARTS: Sub[] = ['brute', 'argon2', 'anon', 'slow', 'notfound', 'quota', 'nodes'];

const b = toBase64Url;

function hostPort(ctx: Ctx) {
  const u = new URL(ctx.target.base);
  return { host: u.hostname, port: Number(u.port || 80) };
}

/** POST crudo con su propio socket (`agent: false`), como un atacante con muchas conexiones. */
function rawPost(ctx: Ctx, path: string, body: Buffer, headers: Record<string, string>) {
  const { host, port } = hostPort(ctx);
  return new Promise<string>((resolve) => {
    const req = http.request(
      {
        host,
        port,
        method: 'POST',
        path,
        agent: false,
        headers: {
          'content-type': 'application/json',
          'x-fd-csrf': '1',
          'content-length': body.length,
          ...headers,
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(String(res.statusCode)));
        res.on('error', () => resolve('ERR'));
      },
    );
    req.on('error', (e: NodeJS.ErrnoException) => resolve(`ERR ${e.code ?? ''}`.trim()));
    req.end(body);
  });
}

const count = (m: Record<string, number>, k: string) => (m[k] = (m[k] ?? 0) + 1);

/** Sondas legítimas cada `everyMs` mientras `fn` dura. */
async function withProbes<T>(
  ctx: Ctx,
  label: string,
  session: Client | null,
  fn: () => Promise<T>,
) {
  let on = true;
  const loop = (async () => {
    while (on) {
      const fresh = newClient(ctx, freshIp());
      await fresh
        .post(
          '/api/auth/prelogin',
          { username: 'sonda' },
          { op: `[${label}] sonda prelogin (IP nueva)`, expect: [200] },
        )
        .catch(() => undefined);
      if (session) {
        await session
          .get('/api/me', { op: `[${label}] sonda GET /api/me (con sesión)` })
          .catch(() => undefined);
      }
      await sleep(1000);
    }
  })();
  try {
    return await fn();
  } finally {
    on = false;
    await loop;
  }
}

function clearLocks(ctx: Ctx) {
  if (!ctx.adminCli) return;
  try {
    runCommand(ctx.adminCli, ['locks', 'clear', '--all']);
  } catch (error) {
    ctx.rec.note(`locks clear falló: ${String(error)}`);
  }
}

/** La app aplica `locks clear` en su bucle de refresco (≤ 10 s). */
const LOCKS_REFRESH_MS = 11_000;

async function brute(ctx: Ctx) {
  const [victim, other] = ctx.state.users;
  if (!victim || !other) throw new Error('hacen falta 2 testers');
  // Dispositivo conocido de la víctima: un login completo antes del ataque.
  const known = newClient(ctx, freshIp());
  await login(known, victim);
  const wrong = (c: Client, op: string, username = victim.username) =>
    c.post('/api/auth/login', { username, authKey: b(randomBytes(32)), remember: false }, { op });

  // 1) Una IP contra una cuenta.
  const attacker = newClient(ctx, freshIp());
  let first429: number | null = null;
  let code: string | undefined;
  for (let i = 1; i <= 40; i++) {
    try {
      await wrong(attacker, '[brute] login erróneo (1 IP)');
    } catch (e) {
      if (e instanceof HttpFailure && e.status === 429) {
        first429 = i;
        code = e.code;
        break;
      }
    }
  }
  ctx.rec.facts.bruteSingleIp = { first429AtAttempt: first429, code };

  // 2) Muchas IP contra la misma cuenta (bloqueo por nombre, 50 fallos en 15 min).
  let accountLockedAt: number | null = null;
  let attempts = 0;
  const codes: Record<string, number> = {};
  for (let wave = 0; wave < 12 && accountLockedAt === null; wave++) {
    await Promise.all(
      Array.from({ length: 6 }, async () => {
        attempts++;
        const c = newClient(ctx, freshIp());
        try {
          await wrong(c, '[brute] login erróneo (muchas IP)');
          count(codes, '2xx');
        } catch (e) {
          if (e instanceof HttpFailure) {
            count(codes, `${e.status} ${e.code ?? ''}`);
            if (e.status === 429 && accountLockedAt === null) accountLockedAt = attempts;
          }
        }
      }),
    );
  }
  ctx.rec.facts.bruteManyIps = { firstLockAtAttempt: accountLockedAt, attempts, codes };

  // 3) Consecuencias: la víctima desde un navegador nuevo, desde su dispositivo conocido y otro usuario.
  const outcome = async (label: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
      return 'ok';
    } catch (e) {
      return e instanceof HttpFailure ? `${e.status} ${e.code ?? ''}`.trim() : String(e);
    }
  };
  ctx.rec.facts.bruteAfter = {
    victimNewBrowser: await outcome('nuevo', () => login(newClient(ctx, freshIp()), victim)),
    victimKnownDevice: await outcome('conocido', () => login(known, victim)),
    otherUser: await outcome('otro', () => login(newClient(ctx, freshIp()), other)),
  };
  clearLocks(ctx);
  await sleep(LOCKS_REFRESH_MS);
}

async function argon2Flood(ctx: Ctx, seconds: number, concurrency: number) {
  const legit = ctx.state.users[1]!;
  const end = Date.now() + seconds * 1000;
  const codes: Record<string, number> = {};
  const attackers = Array.from({ length: concurrency }, async () => {
    let c = newClient(ctx, freshIp());
    let n = 0;
    while (Date.now() < end && !ctx.stop.signal.aborted) {
      // Cuentas inexistentes (sin bloquear a nadie real) y una IP nueva cada 10 intentos.
      if (++n % 10 === 0) c = newClient(ctx, freshIp());
      try {
        await c.post(
          '/api/auth/login',
          {
            username: `nadie${randomBytes(4).toString('hex')}`,
            authKey: b(randomBytes(32)),
            remember: false,
          },
          { op: '[argon2] login erróneo (inundación)' },
        );
        count(codes, '200');
      } catch (e) {
        count(codes, e instanceof HttpFailure ? `${e.status} ${e.code ?? ''}` : 'error');
        if (e instanceof HttpFailure && e.status === 429) await sleep(200);
      }
    }
  });
  const legitLoop = (async () => {
    const c = newClient(ctx, freshIp());
    while (Date.now() < end && !ctx.stop.signal.aborted) {
      await ctx.rec
        .time('[argon2] login legítimo completo durante la inundación', () => login(c, legit))
        .catch(() => undefined);
      await sleep(3000);
    }
  })();
  await Promise.all([...attackers, legitLoop]);
  ctx.rec.facts.argon2Flood = { seconds, concurrency, codes };
  clearLocks(ctx);
  await sleep(LOCKS_REFRESH_MS);
}

async function anonFlood(ctx: Ctx, session: Client, seconds: number, concurrency: number) {
  const per = 60;
  const pad = Array.from({ length: 900 }, (_, i) => (i + 'y'.repeat(per)).slice(0, per));
  const body = Buffer.from(JSON.stringify({ username: 'nadie', pad }).slice(0, 65536 - 2) + '"]}');
  const end = Date.now() + seconds * 1000;
  const codes: Record<string, number> = {};
  await withProbes(ctx, 'anon', session, () =>
    Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (Date.now() < end && !ctx.stop.signal.aborted) {
          count(
            codes,
            await rawPost(ctx, '/api/auth/prelogin', body, { [ctx.target.ipHeader]: freshIp() }),
          );
        }
      }),
    ),
  );
  ctx.rec.facts.anonFlood = { seconds, concurrency, bodyBytes: body.length, codes };
}

function rawSocket(ctx: Ctx, head: string, first?: Buffer) {
  const { host, port } = hostPort(ctx);
  const s = net.connect(port, host);
  s.on('error', () => undefined);
  s.write(head);
  if (first) s.write(first);
  return s;
}

async function slowBodies(ctx: Ctx, session: Client, sessions: Client[], hold: number) {
  // a) Sockets sin sesión que declaran 64 KiB y solo mandan `{`.
  const idle = Array.from({ length: 300 }, (_, i) =>
    rawSocket(
      ctx,
      `POST /api/auth/prelogin HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nx-fd-csrf: 1\r\n${ctx.target.ipHeader}: ${fakeIp(i, 2)}\r\nContent-Length: 65536\r\n\r\n{`,
    ),
  );
  // b) Usuarios con sesión que mandan casi entero un JSON de 1 MiB y se paran.
  const len = 1024 * 1024 - 1024;
  const big = Buffer.from(`["${'x'.repeat(len - 4)}"]`);
  const stalled = sessions.flatMap((c, u) =>
    Array.from({ length: 45 }, (_, i) =>
      rawSocket(
        ctx,
        `POST /api/auth/prelogin HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nx-fd-csrf: 1\r\ncookie: ${c.cookieHeader}\r\n${ctx.target.ipHeader}: ${fakeIp(u * 256 + i, 3)}\r\nContent-Length: ${len}\r\n\r\n`,
        big.subarray(0, len - 1),
      ),
    ),
  );
  const all = [...idle, ...stalled];
  let closedIdle = 0;
  let closedStalled = 0;
  for (const s of idle) s.on('close', () => closedIdle++);
  for (const s of stalled) s.on('close', () => closedStalled++);
  const t0 = Date.now();
  await withProbes(ctx, 'lentos', session, () => pause(ctx, hold * 1000));
  ctx.rec.facts.slowBodies = {
    idleSockets: idle.length,
    idleClosedByServer: closedIdle,
    stalledSessionSockets: stalled.length,
    stalledClosedByServer: closedStalled,
    heldSeconds: Math.round((Date.now() - t0) / 1000),
  };
  for (const s of all) s.destroy();
}

async function notFoundFlood(ctx: Ctx, session: Client, seconds: number, concurrency: number) {
  const unit = '{},';
  const len = 1024 * 1024 - 64;
  const body = Buffer.from(`[${unit.repeat(Math.floor((len - 2) / 3)).slice(0, -1)}]`);
  const end = Date.now() + seconds * 1000;
  const codes: Record<string, number> = {};
  const one = (i: number) =>
    new Promise<string>((resolve) => {
      const s = rawSocket(
        ctx,
        `POST /api/x${i} HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nx-fd-csrf: 1\r\n${ctx.target.ipHeader}: ${freshIp()}\r\nTransfer-Encoding: chunked\r\n\r\n${body.length.toString(16)}\r\n`,
      );
      let d = '';
      s.on('data', (c: Buffer) => (d += c.toString('latin1')));
      s.on('close', () => resolve(d.split('\r\n')[0]?.split(' ')[1] ?? 'closed'));
      s.write(body);
      s.write('\r\n0\r\n\r\n');
      setTimeout(() => s.destroy(), 5000);
    });
  await withProbes(ctx, '404', session, () =>
    Promise.all(
      Array.from({ length: concurrency }, async (_, i) => {
        while (Date.now() < end && !ctx.stop.signal.aborted) count(codes, await one(i));
      }),
    ),
  );
  ctx.rec.facts.notFoundFlood = { seconds, concurrency, bodyBytes: body.length, codes };
}

async function quotaFill(ctx: Ctx, maxFileMiB: number) {
  const q = ctx.state.quotaUser;
  if (!q) throw new Error('falta quotaUser en el estado');
  // Varios archivos por cuota: el rechazo llega a mitad de camino, no en el primero.
  const fileMiB = Math.max(1, Math.min(maxFileMiB, Math.floor(q.quotaBytes / 2 ** 20 / 4)));
  const c = newClient(ctx, freshIp());
  const me = await login(c, q);
  const folder = await createFolder(c, { id: me.rootId, nk: me.rootNk });
  let uploaded = 0;
  let refusal: string | null = null;
  for (let i = 0; i < 1000 && !ctx.stop.signal.aborted; i++) {
    try {
      const f = await uploadFile(c, folder, fileMiB * 1024 * 1024, { retryBusy: true });
      uploaded += f.cipherSize;
    } catch (e) {
      refusal = e instanceof HttpFailure ? `${e.status} ${e.code ?? ''}` : String(e);
      break;
    }
  }
  const usage = (await c.get('/api/me/usage')).json;
  ctx.rec.facts.quotaFill = {
    quotaBytes: q.quotaBytes,
    uploadedCipherBytes: uploaded,
    refusal,
    usage,
  };
}

async function nodesFill(ctx: Ctx, maxNodes: number, concurrency: number) {
  const nu = ctx.state.nodesUser;
  if (!nu) throw new Error('falta nodesUser en el estado');
  const c = newClient(ctx, freshIp());
  const me = await login(c, nu);
  const root = { id: me.rootId, nk: me.rootNk };
  // 1) Ritmo de altas por defecto (300/min): ¿cuándo llega el 429?
  let created = 0;
  let first429: string | null = null;
  const big = await createFolder(c, root);
  created++;
  while (!first429 && created < 2000) {
    try {
      await createFolder(c, big);
      created++;
    } catch (e) {
      if (e instanceof HttpFailure && e.status === 429)
        first429 = `${created} altas → ${e.code} (Retry-After ${e.retryAfter ?? '?'} s)`;
      else throw e;
    }
  }
  ctx.rec.facts.nodeCreateRate = first429;
  // 2) El admin quita el límite de ritmo a esta cuenta para medir el árbol lleno.
  const admin = newClient(ctx, freshIp());
  await login(admin, ctx.state.admin);
  await admin.req('PUT', `/api/admin/users/${me.userId}/limits`, {
    body: { nodeCreatesPerMinute: 100_000, requestsPerMinute: 1_000_000 },
  });
  await sleep(500);
  const subs: NodeRef[] = [];
  for (let i = 0; i < 50; i++) subs.push(await createFolder(c, big));
  created += 50;
  let limitHit: string | null = null;
  const windows: { at: number; p50: number; p95: number }[] = [];
  let lat: number[] = [];
  await Promise.all(
    Array.from({ length: concurrency }, async (_, w) => {
      let k = w;
      while (!limitHit && created < maxNodes + 10 && !ctx.stop.signal.aborted) {
        const t0 = performance.now();
        try {
          await createFolder(c, subs[k++ % subs.length]!);
          created++;
          lat.push(performance.now() - t0);
          if (lat.length >= 1000) {
            const s = summarize(lat);
            windows.push({ at: created, p50: +s.p50.toFixed(1), p95: +s.p95.toFixed(1) });
            lat = [];
          }
        } catch (e) {
          if (e instanceof HttpFailure && e.status === 409)
            limitHit = `${e.status} ${e.code} con ~${created} nodos`;
          else if (e instanceof HttpFailure && e.retryAfter) await sleep(e.retryAfter * 1000);
          else throw e;
        }
      }
    }),
  );
  // 3) Coste de un árbol lleno: sincronización entera, enlace y páginas del visitante.
  const t0 = performance.now();
  const synced = await syncAll(c, 0, '[nodos] GET /api/sync con el árbol lleno');
  const syncMs = Math.round(performance.now() - t0);
  let linkResult: string;
  let pages = 0;
  const pageMs: number[] = [];
  try {
    const link = await createLink(c, me, { ...big, parentId: me.rootId });
    linkResult = 'creado';
    let v = newClient(ctx, freshIp());
    const { token } = await openLink(v, link);
    let after: string | undefined;
    for (let i = 0; i < 40; i++) {
      if (i % 25 === 24) v = newClient(ctx, freshIp());
      const p0 = performance.now();
      const res = await v.get(
        `/api/public/links/${link.id}/nodes?limit=1000${after ? `&after=${after}` : ''}`,
        { headers: { 'x-fd-link-token': token }, op: '[nodos] página del árbol del enlace (1000)' },
      );
      pageMs.push(performance.now() - p0);
      pages++;
      const body = res.json as { nodes: { id: string }[]; hasMore: boolean };
      if (!body.hasMore) break;
      after = body.nodes[body.nodes.length - 1]!.id;
    }
  } catch (e) {
    linkResult = e instanceof HttpFailure ? `${e.status} ${e.code}` : String(e);
  }
  const ps = summarize(pageMs);
  await admin
    .req('PUT', `/api/admin/users/${me.userId}/limits`, { body: {} })
    .catch(() => undefined);
  ctx.rec.facts.nodesFill = {
    created,
    limitHit,
    createLatencyWindows: windows,
    fullSync: { nodes: synced.nodes, ms: syncMs },
    link: linkResult,
    linkPages: { pages, p50: +ps.p50.toFixed(1), p95: +ps.p95.toFixed(1), max: +ps.max.toFixed(1) },
  };
}

export async function abuse(ctx: Ctx, parts: Sub[]) {
  const sessionUser = ctx.state.users[2] ?? ctx.state.users[0]!;
  const session = newClient(ctx, freshIp());
  await login(session, sessionUser);
  const n = ctx.n;
  for (const part of parts) {
    if (ctx.stop.signal.aborted) break;
    ctx.log(`abuso: ${part}`);
    const t0 = Date.now();
    try {
      switch (part) {
        case 'brute':
          await brute(ctx);
          break;
        case 'argon2':
          await argon2Flood(ctx, n('argon2-seconds', 30), n('argon2-concurrency', 24));
          break;
        case 'anon':
          await anonFlood(ctx, session, n('flood-seconds', 30), n('anon-concurrency', 200));
          break;
        case 'slow': {
          const others = [];
          for (const creds of ctx.state.users.slice(3, 6)) {
            const c = newClient(ctx, freshIp());
            await login(c, creds);
            others.push(c);
          }
          await slowBodies(ctx, session, others, n('slow-seconds', 15));
          break;
        }
        case 'notfound':
          await notFoundFlood(ctx, session, n('flood-seconds', 30), n('notfound-concurrency', 300));
          break;
        case 'quota':
          await quotaFill(ctx, n('quota-file-mib', 100));
          break;
        case 'nodes':
          await nodesFill(ctx, n('max-nodes', 20_000), n('nodes-concurrency', 8));
          break;
      }
    } catch (error) {
      ctx.rec.note(`${part} falló: ${String(error)}`);
    }
    ctx.rec.facts[`${part}Window`] = { from: t0, to: Date.now() };
  }
}
