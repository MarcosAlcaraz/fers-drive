import { describe, expect, it } from 'vitest';
import { logUrl } from '../src/app.js';
import { maskIpKey } from '../src/auth/context.js';
import { RateLimiter } from '../src/auth/rate-limit.js';
import { userAgentLabel } from '../src/auth/user-agent.js';
import { ConfigError, loadConfig } from '../src/config.js';
import { safeError, sanitizeErrorMessage } from '../src/log-safe.js';
import {
  contentSecurityPolicy,
  normalizeHost,
  turnstileFrameCsp,
} from '../src/security-headers.js';

const MIN = 60_000;

describe('bloqueo progresivo del limitador', () => {
  const rule = { max: 3, windowMs: MIN, progressive: { maxLockMs: 4 * MIN, decayMs: 10 * MIN } };

  it('cada bloqueo seguido dura el doble hasta el máximo y avisa', () => {
    let now = 0;
    const limiter = new RateLimiter({ now: () => now, pruneIntervalMs: 0 });
    const locks: [string, number, number][] = [];
    limiter.onLock = (key, ms, strikes) => locks.push([key, ms, strikes]);
    const fail = () => limiter.hit('r:k', rule);
    const expected = [MIN, 2 * MIN, 4 * MIN, 4 * MIN];
    for (const lockMs of expected) {
      for (let i = 0; i < 3; i++) fail();
      expect(limiter.check('r:k', rule)).toEqual({ ok: false, retryAfterSec: lockMs / 1000 });
      now += lockMs;
      expect(limiter.check('r:k', rule).ok).toBe(true);
    }
    expect(locks.map((l) => l[1])).toEqual(expected);
    expect(locks.map((l) => l[2])).toEqual([1, 2, 3, 4]);
  });

  it('el historial se olvida tras el periodo sin bloqueos o al reiniciarlo con strikes', () => {
    let now = 0;
    const limiter = new RateLimiter({ now: () => now, pruneIntervalMs: 0 });
    for (let i = 0; i < 3; i++) limiter.hit('r:k', rule);
    now += MIN + 10 * MIN + 1;
    limiter.prune();
    for (let i = 0; i < 3; i++) limiter.hit('r:k', rule);
    expect(limiter.check('r:k', rule).retryAfterSec).toBe(60);
    limiter.reset('r:k', { strikes: true });
    for (let i = 0; i < 3; i++) limiter.hit('r:k', rule);
    expect(limiter.check('r:k', rule).retryAfterSec).toBe(60);
    expect(limiter.activeLocks()).toEqual([{ key: 'r:k', until: now + MIN, strikes: 1 }]);
  });

  it('las reglas sin progresión no bloquean ni avisan', () => {
    const limiter = new RateLimiter({ pruneIntervalMs: 0 });
    let called = false;
    limiter.onLock = () => (called = true);
    for (let i = 0; i < 5; i++) limiter.hit('x:k', { max: 3, windowMs: MIN });
    expect(called).toBe(false);
    expect(limiter.activeLocks()).toEqual([]);
  });
});

describe('utilidades', () => {
  it('logUrl quita los valores de la consulta', () => {
    expect(logUrl('/api/users/lookup?username=ana')).toBe('/api/users/lookup?username=…');
    expect(logUrl('/api/nodes/abc')).toBe('/api/nodes/abc');
    expect(logUrl('/x?a=1&b')).toBe('/x?a=…&b=…');
  });

  it('maskIpKey', () => {
    expect(maskIpKey('203.0.113.77')).toBe('203.0.113.x');
    expect(maskIpKey('2001:db8:1:2::/64')).toBe('2001:db8:…/64');
    expect(maskIpKey('loquesea')).toBe('…');
  });

  it('userAgentLabel', () => {
    expect(
      userAgentLabel(
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36 Edg/140.0',
      ),
    ).toBe('Edge · Windows');
    expect(
      userAgentLabel(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('Safari · iOS');
    expect(userAgentLabel('curl/8.0')).toBeNull();
    expect(userAgentLabel(undefined)).toBeNull();
  });

  it('CSP: frame-src según el modo de Turnstile', () => {
    expect(contentSecurityPolicy({ turnstile: false })).not.toContain('frame-src');
    expect(contentSecurityPolicy({ turnstile: true })).toContain("frame-src 'self'");
    expect(
      contentSecurityPolicy({ turnstile: true, turnstileOrigin: 'https://t.example.test' }),
    ).toContain('frame-src https://t.example.test;');
    expect(turnstileFrameCsp('https://d.example.test')).toContain(
      'frame-ancestors https://d.example.test',
    );
  });
});

describe('FD_TURNSTILE_ORIGIN', () => {
  const base = {
    FD_DATABASE_URL: 'postgres://u:p@localhost/db',
    FD_SERVER_SECRET: 'x'.repeat(40),
    FD_TOTP_ENC_KEY: '00'.repeat(32),
    FD_PUBLIC_URL: 'https://drive.example.test',
    FD_TURNSTILE_SITE_KEY: 'k',
    FD_TURNSTILE_SECRET: 's',
  };

  it('se acepta un origen distinto y queda normalizado', () => {
    const config = loadConfig({ ...base, FD_TURNSTILE_ORIGIN: 'https://t.example.test/' });
    expect(config.turnstile?.origin).toBe('https://t.example.test');
  });

  it.each([
    [{ FD_TURNSTILE_ORIGIN: 'https://drive.example.test' }, 'different origin'],
    [{ FD_TURNSTILE_ORIGIN: 'https://t.example.test/ruta' }, 'without path'],
    [{ FD_TURNSTILE_ORIGIN: 'http://t.example.test' }, 'https'],
    [
      {
        FD_TURNSTILE_ORIGIN: 'https://t.example.test',
        FD_TURNSTILE_SITE_KEY: '',
        FD_TURNSTILE_SECRET: '',
      },
      'Turnstile keys',
    ],
    [{ FD_TURNSTILE_ORIGIN: 'https://t.example.test', FD_PUBLIC_URL: '' }, 'FD_PUBLIC_URL'],
  ])('rechaza %o', (env, message) => {
    expect(() => loadConfig({ ...base, ...env })).toThrow(ConfigError);
    expect(() => loadConfig({ ...base, ...env })).toThrow(message);
  });
});

describe('revisión de seguridad: unidades', () => {
  it('M2: los intentos apartados cuentan al comprobar y solo suman si fallan', () => {
    const limiter = new RateLimiter({ pruneIntervalMs: 0 });
    const rule = { max: 3, windowMs: 60_000 };
    const ok = [1, 2, 3, 4, 5].map(() => limiter.reserve('r:k', rule).ok);
    expect(ok).toEqual([true, true, true, false, false]);
    // Dos aciertos devuelven su sitio sin contar; un fallo cuenta.
    limiter.release('r:k');
    limiter.release('r:k');
    limiter.hit('r:k', rule);
    limiter.release('r:k');
    expect(limiter.check('r:k', rule).ok).toBe(true);
    expect(limiter.reserve('r:k', rule).ok).toBe(true);
    expect(limiter.reserve('r:k', rule).ok).toBe(true);
    expect(limiter.reserve('r:k', rule).ok).toBe(false);
  });

  it('L3: el tope de claves es por regla (una regla llena no afecta a otra)', () => {
    const limiter = new RateLimiter({ pruneIntervalMs: 0, maxEntries: 3 });
    const rule = { max: 5, windowMs: 60_000 };
    limiter.hit('loginUserIp:ana|1.2.3.4', rule);
    for (let i = 0; i < 3; i++) expect(limiter.hit(`linkFetchLink:${i}`, rule).ok).toBe(true);
    // Llena (D-033): la clave nueva entra expulsando otra de la misma regla, nunca de otra.
    expect(limiter.hit('linkFetchLink:otro', rule).ok).toBe(true);
    expect(limiter.size).toBe(4);
    expect(limiter.check('loginUserIp:ana|1.2.3.4', { ...rule, max: 1 }).ok).toBe(false);
    expect(limiter.reserve('loginUser:ana', rule).ok).toBe(true);
    // Desbloqueo en bloque por predicado.
    expect(limiter.resetWhere((k) => k.startsWith('linkFetchLink:'))).toBe(3);
    expect(limiter.size).toBe(1);
  });

  it('L1: los errores registrados no llevan los parámetros de la consulta', () => {
    class DrizzleQueryError extends Error {
      constructor(
        message: string,
        override readonly cause: { code: string },
      ) {
        super(message);
      }
    }
    const error = new DrizzleQueryError(
      'Failed query: select * from "users" where "username" = $1\nparams: ana-secreta,deadbeef',
      { code: '23505' },
    );
    const logged = safeError(error);
    expect(logged).toEqual({
      type: 'DrizzleQueryError',
      code: '23505',
      message: expect.stringContaining('Failed query'),
    });
    expect(JSON.stringify(logged)).not.toContain('ana-secreta');
    expect(sanitizeErrorMessage('params: x')).not.toContain('x');
    expect(sanitizeErrorMessage('a'.repeat(1000)).length).toBeLessThan(400);
  });

  it('el Host del origen dedicado se normaliza (puerto por defecto, punto final, mayúsculas)', () => {
    expect(normalizeHost('Turnstile-Drive.Example.test.:443')).toBe('turnstile-drive.example.test');
    expect(normalizeHost('t.example.test:80')).toBe('t.example.test');
    expect(normalizeHost('localhost:4213')).toBe('localhost:4213');
    expect(normalizeHost('[::1]:443')).toBe('[::1]');
    expect(normalizeHost('[::1]:8443')).toBe('[::1]:8443');
  });
});
