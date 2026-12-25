/**
 * Endurecimiento de red (D-033), piezas sin base de datos: turno de Argon2, presupuesto de cuerpos,
 * declaración obligatoria de `bodyAuth`, tamaño de la rotación y clave /48.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { toBase64Url } from '@fers-drive/shared';
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { bodySessionUser } from '../src/app.js';
import { v6Prefix48 } from '../src/auth/context.js';
import { Argon2Gate } from '../src/auth/primitives.js';
import { HttpError } from '../src/http.js';
import { BodyBudget, DEFAULT_GUARD, installRequestGuard, scanJson } from '../src/request-guard.js';
import { ROTATION_BODY_LIMIT, ROTATION_MAX_TOKENS } from '../src/routes/shares.js';

const guardOpts = {
  ...DEFAULT_GUARD,
  defaultBodyLimit: 1024 * 1024,
  sessionUser: () => null,
};

describe('turno de Argon2 (M1)', () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('como mucho `max` a la vez; el resto espera su turno', async () => {
    const gate = new Argon2Gate({ max: 2, queue: 8, waitMs: 2000 });
    let running = 0;
    let peak = 0;
    const job = () =>
      gate.run(async () => {
        running++;
        peak = Math.max(peak, running);
        await sleep(20);
        running--;
        return 1;
      });
    const results = await Promise.all(Array.from({ length: 6 }, job));
    expect(results).toEqual([1, 1, 1, 1, 1, 1]);
    expect(peak).toBe(2);
    expect(gate.inUse).toBe(0);
    expect(gate.waiting).toBe(0);
  });

  it('cola llena o espera excesiva: 503 server_busy con retryAfter', async () => {
    const gate = new Argon2Gate({ max: 1, queue: 1, waitMs: 50 });
    const slow = gate.run(() => sleep(200));
    const queued = gate.run(() => sleep(1)).catch((e: unknown) => e);
    const rejected = await gate.run(() => sleep(1)).catch((e: unknown) => e);
    expect(rejected).toBeInstanceOf(HttpError);
    expect((rejected as HttpError).statusCode).toBe(503);
    expect((rejected as HttpError).code).toBe('server_busy');
    expect((rejected as HttpError).extra).toEqual({ retryAfter: 1 });
    // La que esperaba en la cola agota su espera.
    expect(await queued).toBeInstanceOf(HttpError);
    await slow;
    expect(gate.inUse).toBe(0);
    // Libre otra vez.
    expect(await gate.run(async () => 'ok')).toBe('ok');
  });
});

describe('guarda de cuerpos (H1)', () => {
  it('una ruta con bodyLimit mayor que el global sin bodyAuth impide arrancar', async () => {
    const app = Fastify({ bodyLimit: 1024 * 1024 });
    installRequestGuard(app, guardOpts);
    expect(() =>
      app.post('/grande', { bodyLimit: 8 * 1024 * 1024 }, async () => ({ ok: true })),
    ).toThrow(/declare config\.bodyAuth/);
    // Declarándolo, sí.
    app.post(
      '/grande-ok',
      { bodyLimit: 8 * 1024 * 1024, config: { bodyAuth: 'full' } },
      async () => ({ ok: true }),
    );
    // Hereda a los ámbitos hijos (rutas de changes futuros registradas en plugins).
    await app.register(async (scope) => {
      expect(() =>
        scope.post('/hijo', { bodyLimit: 2 * 1024 * 1024 }, async () => ({ ok: true })),
      ).toThrow(/bodyAuth/);
    });
    await app.close();
  });

  it('presupuesto: bolsas separadas (con sesión, por usuario, sin sesión, login, turno)', () => {
    const budget = new BodyBudget({
      userPoolBytes: 100,
      perUserBytes: 40,
      anonPoolBytes: 30,
      loginPoolBytes: 10,
      gatedPoolBytes: 50,
    });
    // Por usuario: muy por debajo de la bolsa; 2 usuarios no la agotan.
    const a = budget.open('ana');
    expect(a.add(40)).toBe(true);
    expect(budget.open('ana').add(1)).toBe(false);
    const b = budget.open('bea');
    expect(b.add(40)).toBe(true);
    expect(budget.open('cris').add(20)).toBe(true);
    expect(budget.open('dani').add(1)).toBe(false); // bolsa con sesión llena
    // Los usuarios nunca tocan la de sin sesión ni la de login.
    const anon = budget.open(null);
    expect(anon.add(30)).toBe(true);
    expect(budget.open(null).add(1)).toBe(false); // sin sesión, llena
    const login = budget.open(null, true);
    expect(login.add(10)).toBe(true); // reserva de login
    expect(login.add(1)).toBe(false);
    // El turno tiene su bolsa.
    expect(a.addGated(50)).toBe(true);
    expect(b.addGated(1)).toBe(false);
    a.close();
    a.close(); // idempotente
    anon.close();
    login.close();
    expect(budget.used.anon).toBe(0);
    expect(budget.used.login).toBe(0);
    expect(budget.used.gated).toBe(0);
    expect(budget.perUser.has('ana')).toBe(false);
    expect(budget.total).toBe(60);
  });

  it('elementos del JSON: contenedores y comas fuera de cadenas, con profundidad', () => {
    expect(scanJson('{"a":[1,2,3],"b":"x,{[y"}', 100)).toBe(5);
    expect(scanJson('"\\",[', 100)).toBe(0);
    expect(scanJson('[' + '{},'.repeat(1000) + '{}]', 500)).toBe(-1);
    expect(scanJson('['.repeat(40) + ']'.repeat(40), 1000)).toBe(-1);
    expect(scanJson('['.repeat(10) + ']'.repeat(10), 1000)).toBe(10);
  });
});

describe('tamaño de la rotación (H1-b)', () => {
  it('el máximo de nodos y versiones con metadatos típicos cabe en el límite', () => {
    const b = (n: number) => toBase64Url(randomBytes(n));
    const body = {
      nodes: Array.from({ length: 20_000 }, () => ({
        id: randomUUID(),
        parentId: randomUUID(),
        keyEpoch: 12,
        wrappedKey: b(74),
        encMeta: b(300),
      })),
      versions: Array.from({ length: 100_000 }, () => ({ id: randomUUID(), wrappedCvk: b(74) })),
      shares: Array.from({ length: 200 }, () => ({
        id: randomUUID(),
        sealedKey: b(118),
        signature: b(64),
      })),
      dropShares: [],
      quarantine: [],
      links: [],
      dropLinks: [],
      requests: [],
      dropRequests: [],
    };
    const text = JSON.stringify(body);
    const size = Buffer.byteLength(text);
    // Y sus elementos caben en el tope de la rotación.
    expect(scanJson(text, ROTATION_MAX_TOKENS)).toBeGreaterThan(0);
    expect(size).toBeLessThan(ROTATION_BODY_LIMIT);
    // Y el límite no es mucho mayor de lo necesario.
    expect(ROTATION_BODY_LIMIT).toBeLessThan(size * 1.5);
  });
});

describe('clave /48 (H2)', () => {
  it('de un /64 a su /48; IPv4 y otras claves no tienen', () => {
    expect(v6Prefix48('2001:db8:1:2::/64')).toBe('2001:db8:1::/48');
    expect(v6Prefix48('203.0.113.5')).toBeNull();
    expect(v6Prefix48('ana|2001:db8:1:2::/64')).toBeNull();
  });
});

describe('bodyAuth admin (revisión del PR #21)', () => {
  const auth = (stage: string, role: string, totpEnabled: boolean) =>
    ({ session: { stage }, user: { id: 'u1', role, totpEnabled } }) as unknown as Parameters<
      typeof bodySessionUser
    >[0];

  it('exige sesión completa, rol de admin y TOTP activo, como requireAdmin', () => {
    expect(bodySessionUser(undefined)).toBeNull();
    expect(bodySessionUser(auth('totp', 'admin', true))).toBeNull();
    expect(bodySessionUser(auth('full', 'user', true))).toEqual({ id: 'u1', admin: false });
    expect(bodySessionUser(auth('full', 'admin', false))).toEqual({ id: 'u1', admin: false });
    expect(bodySessionUser(auth('full', 'admin', true))).toEqual({ id: 'u1', admin: true });
  });

  it('una ruta con bodyAuth admin rechaza (401) un admin sin TOTP antes de leer el cuerpo', async () => {
    const app = Fastify();
    let current: ReturnType<typeof bodySessionUser> = null;
    installRequestGuard(app, {
      ...DEFAULT_GUARD,
      defaultBodyLimit: 1024,
      sessionUser: () => current,
    });
    app.post('/import', { bodyLimit: 4096, config: { bodyAuth: 'admin' } }, async () => ({
      ok: true,
    }));
    const send = () =>
      app.inject({ method: 'POST', url: '/import', payload: { a: 'x'.repeat(2000) } });
    current = bodySessionUser(auth('full', 'admin', false));
    expect((await send()).statusCode).toBe(401);
    current = bodySessionUser(auth('full', 'admin', true));
    expect((await send()).statusCode).toBe(200);
    await app.close();
  });
});
