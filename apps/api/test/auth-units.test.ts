import Fastify from 'fastify';
import { describe, expect, it, vi } from 'vitest';
import { createPeerTrust, ipRateKey } from '../src/auth/client-ip.js';
import {
  decryptAtRest,
  encryptAtRest,
  hashAuthKey,
  verifyAuthKey,
  verifyIdentitySignature,
} from '../src/auth/primitives.js';
import { RateLimiter } from '../src/auth/rate-limit.js';
import { createTurnstileVerifier } from '../src/auth/turnstile.js';
import {
  decryptTotpSecret,
  encryptTotpSecret,
  generateTotp,
  newTotpSecret,
  totpUri,
  verifyTotp,
} from '../src/auth/totp.js';
import { contentSecurityPolicy, registerSecurityHeaders } from '../src/security-headers.js';
import { generateIdentity, randomId, signEncryptionKey } from '@fers-drive/crypto';

const KEY = Buffer.alloc(32, 1);

describe('TOTP', () => {
  const secret = newTotpSecret();
  const t0 = 1_800_000_000_000;

  it('acepta el paso actual y ±1, y rechaza el resto', () => {
    const step = Math.floor(t0 / 30_000);
    expect(verifyTotp(secret, generateTotp(secret, t0), null, t0)).toBe(step);
    expect(verifyTotp(secret, generateTotp(secret, t0 - 30_000), null, t0)).toBe(step - 1);
    expect(verifyTotp(secret, generateTotp(secret, t0 + 30_000), null, t0)).toBe(step + 1);
    expect(verifyTotp(secret, generateTotp(secret, t0 - 90_000), null, t0)).toBeNull();
    expect(verifyTotp(secret, 'abcdef', null, t0)).toBeNull();
  });

  it('no permite reutilizar un paso ya usado ni uno anterior', () => {
    const code = generateTotp(secret, t0);
    const step = verifyTotp(secret, code, null, t0)!;
    expect(verifyTotp(secret, code, step, t0)).toBeNull();
    expect(verifyTotp(secret, generateTotp(secret, t0 - 30_000), step, t0)).toBeNull();
    expect(verifyTotp(secret, generateTotp(secret, t0 + 30_000), step, t0 + 30_000)).toBe(step + 1);
  });

  it('cifra el secreto en reposo con AES-GCM autenticado', () => {
    const enc = encryptTotpSecret(KEY, secret);
    expect(enc.toString('latin1')).not.toContain(secret);
    expect(decryptTotpSecret(KEY, enc)).toBe(secret);
    const tampered = Buffer.from(enc);
    tampered[14]! ^= 1;
    expect(() => decryptTotpSecret(KEY, tampered)).toThrow();
    expect(() => decryptTotpSecret(Buffer.alloc(32, 2), enc)).toThrow();
    expect(() =>
      decryptAtRest(KEY, encryptAtRest(KEY, 'x', 'otro'), 'fd/totp-secret/v1'),
    ).toThrow();
  });

  it('genera una URI otpauth con emisor y usuario', () => {
    const uri = totpUri(secret, "Fer's Drive", 'ana');
    expect(uri).toMatch(/^otpauth:\/\/totp\/Fer's%20Drive:ana\?/);
    expect(uri).toContain(`secret=${secret}`);
  });
});

describe('RateLimiter', () => {
  it('cuenta por clave dentro de la ventana y se reinicia', () => {
    let now = 0;
    const limiter = new RateLimiter({ now: () => now, pruneIntervalMs: 0 });
    const rule = { max: 2, windowMs: 1000 };
    expect(limiter.hit('a', rule).ok).toBe(true);
    expect(limiter.hit('a', rule).ok).toBe(true);
    const third = limiter.hit('a', rule);
    expect(third).toEqual({ ok: false, retryAfterSec: 1 });
    expect(limiter.hit('b', rule).ok).toBe(true);
    now = 1001;
    expect(limiter.hit('a', rule).ok).toBe(true);
    limiter.reset('a');
    expect(limiter.hit('a', rule).ok).toBe(true);
  });

  it('check no cuenta; por víctima, llena expulsa la de menos intentos sin tocar a la víctima', () => {
    let now = 0;
    const limiter = new RateLimiter({ now: () => now, maxEntries: 3, pruneIntervalMs: 0 });
    const rule = { max: 3, windowMs: 1000 };
    expect(limiter.check('r:v', rule).ok).toBe(true);
    expect(limiter.size).toBe(0);
    for (let i = 0; i < 3; i++) limiter.hit('r:v', rule);
    expect(limiter.check('r:v', rule).ok).toBe(false);
    limiter.hit('r:x1', rule);
    limiter.hit('r:x2', rule);
    // Llena (D-033): la clave nueva entra expulsando una de 1 intento; «v» (3) sigue ahí.
    expect(limiter.hit('r:x3', rule).ok).toBe(true);
    expect(limiter.size).toBe(3);
    expect(limiter.check('r:v', rule).ok).toBe(false);
    // Al caducar, la purga libera sitio.
    now = 1001;
    expect(limiter.hit('r:x4', rule).ok).toBe(true);
    expect(limiter.size).toBe(1);
  });

  it('por víctima: falla cerrado solo si todas las claves están bloqueadas', () => {
    const limiter = new RateLimiter({ maxEntries: 2, pruneIntervalMs: 0 });
    const rule = { max: 1, windowMs: 60_000, progressive: { maxLockMs: 3600_000 } };
    limiter.hit('r:a', rule);
    limiter.hit('r:b', rule);
    expect(limiter.hit('r:c', rule)).toEqual({ ok: false, retryAfterSec: 60 });
    expect(limiter.check('r:a', rule).ok).toBe(false);
    expect(limiter.check('r:b', rule).ok).toBe(false);
  });

  it('por IP: llena expulsa la menos reciente (LRU) y nunca falla cerrado', () => {
    const limiter = new RateLimiter({ maxEntries: 3, pruneIntervalMs: 0 });
    const rule = { max: 2, windowMs: 60_000, perIp: true };
    limiter.hit('ip:a', rule);
    limiter.hit('ip:b', rule);
    limiter.hit('ip:c', rule);
    limiter.hit('ip:a', rule); // «a» pasa a ser la más reciente
    expect(limiter.hit('ip:d', rule).ok).toBe(true); // expulsa «b»
    expect(limiter.size).toBe(3);
    expect(limiter.check('ip:a', rule).ok).toBe(false); // «a» conserva sus 2 intentos
    expect(limiter.hit('ip:b', rule).ok).toBe(true); // «b» empezó de cero
  });

  it('purga periódica por temporizador', () => {
    vi.useFakeTimers();
    try {
      let now = 0;
      const limiter = new RateLimiter({ now: () => now, pruneIntervalMs: 1000 });
      limiter.hit('a', { max: 1, windowMs: 500 });
      now = 600;
      vi.advanceTimersByTime(1000);
      expect(limiter.size).toBe(0);
      limiter.close();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('IP del cliente', () => {
  it('agrupa IPv6 por /64 y desenvuelve IPv4 mapeada', () => {
    expect(ipRateKey('203.0.113.5')).toBe('203.0.113.5');
    expect(ipRateKey('::ffff:203.0.113.5')).toBe('203.0.113.5');
    expect(ipRateKey('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
    expect(ipRateKey('2001:db8:1:2:ffff:ffff:ffff:ffff')).toBe('2001:db8:1:2::/64');
    expect(ipRateKey('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipRateKey('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  });

  it('solo confía en proxies configurados', () => {
    expect(createPeerTrust(false)('127.0.0.1')).toBe(false);
    expect(createPeerTrust(true)('8.8.8.8')).toBe(true);
    expect(createPeerTrust(1)('8.8.8.8')).toBe(true);
    const list = createPeerTrust(['127.0.0.1', '172.16.0.0/12', '::1']);
    expect(list('127.0.0.1')).toBe(true);
    expect(list('::ffff:172.18.0.3')).toBe(true);
    expect(list('::1')).toBe(true);
    expect(list('8.8.8.8')).toBe(false);
    expect(list(undefined)).toBe(false);
  });
});

describe('cabeceras del documento de Turnstile', () => {
  it('CSP propia y SAMEORIGIN solo en /turnstile.html y solo con Turnstile', async () => {
    const make = async (turnstile: boolean) => {
      const app = Fastify();
      registerSecurityHeaders(app, { hstsMaxAge: 0, turnstile });
      for (const path of ['/turnstile.js', '/turnstile.html', '/app.js'])
        app.get(path, async () => 'x');
      return app;
    };
    const on = await make(true);
    const off = await make(false);
    try {
      const frame = await on.inject({ url: '/turnstile.html' });
      expect(frame.headers['content-security-policy']).toContain(
        "script-src 'self' https://challenges.cloudflare.com",
      );
      expect(frame.headers['x-frame-options']).toBe('SAMEORIGIN');
      // Mismo origen: los recursos del iframe pasan con CORP same-origin.
      expect(
        (await on.inject({ url: '/turnstile.js' })).headers['cross-origin-resource-policy'],
      ).toBe('same-origin');
      const app = await on.inject({ url: '/app.js' });
      expect(app.headers['content-security-policy']).toContain("frame-src 'self'");
      expect(app.headers['x-frame-options']).toBe('DENY');
      const disabled = await off.inject({ url: '/turnstile.html' });
      expect(disabled.headers['content-security-policy']).toContain("default-src 'none'");
      expect(disabled.headers['content-security-policy']).not.toContain('cloudflare');
      expect(disabled.headers['x-frame-options']).toBe('DENY');
    } finally {
      await on.close();
      await off.close();
    }
  });
});

describe('Turnstile', () => {
  it('desactivado sin secreto', async () => {
    const v = createTurnstileVerifier(null);
    expect(v.enabled).toBe(false);
    expect(await v.verify(undefined, '1.2.3.4', 'login')).toBe(true);
  });

  it('envía secreto, token e IP y falla cerrado ante timeout', async () => {
    let seen: URLSearchParams | undefined;
    const v = createTurnstileVerifier('s3', async (_url, init) => {
      seen = init.body as URLSearchParams;
      return new Response('{"success":true,"action":"login"}');
    });
    expect(await v.verify('tok', '1.2.3.4', 'login')).toBe(true);
    expect(seen?.get('secret')).toBe('s3');
    expect(seen?.get('response')).toBe('tok');
    expect(seen?.get('remoteip')).toBe('1.2.3.4');
    expect(await v.verify(undefined, '1.2.3.4', 'login')).toBe(false);
    const slow = createTurnstileVerifier(
      's3',
      (_url, init) =>
        new Promise((_resolve, reject) =>
          init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
        ),
      { timeoutMs: 20 },
    );
    expect(await slow.verify('tok', '1.2.3.4', 'login')).toBe(false);
  });

  it('informa del motivo de cada rechazo sin incluir el token', async () => {
    const reasons: string[] = [];
    const report = (r: string) => reasons.push(r);
    const answer = (status: number, body: Record<string, unknown>) => async () =>
      new Response(JSON.stringify(body), { status });
    const opts = { hostname: 'turnstile-drive.example.test' };
    await createTurnstileVerifier('s', answer(200, {})).verify(undefined, 'ip', 'login', report);
    await createTurnstileVerifier('s', answer(500, {})).verify('t', 'ip', 'login', report);
    await createTurnstileVerifier(
      's',
      answer(200, { success: false, 'error-codes': ['timeout-or-duplicate', 'bad code!'] }),
    ).verify('t', 'ip', 'login', report);
    await createTurnstileVerifier('s', answer(200, { success: false })).verify(
      't',
      'ip',
      'login',
      report,
    );
    await createTurnstileVerifier(
      's',
      answer(200, { success: true, action: 'login', hostname: 'x.example' }),
      opts,
    ).verify('t', 'ip', 'register', report);
    await createTurnstileVerifier(
      's',
      answer(200, { success: true, action: 'login', hostname: 'x.example' }),
      opts,
    ).verify('t', 'ip', 'login', report);
    await createTurnstileVerifier('s', async () => {
      throw new Error('down');
    }).verify('t', 'ip', 'login', report);
    expect(reasons).toEqual([
      'missing',
      'http_500',
      'timeout-or-duplicate',
      'rejected',
      'action_mismatch',
      'hostname_mismatch',
      'network',
    ]);
  });

  it('exige la acción del flujo y el hostname del widget (salvo claves de prueba)', async () => {
    const answer = (body: Record<string, unknown>) => async () =>
      new Response(JSON.stringify({ success: true, ...body }));
    const opts = { hostname: 'turnstile-drive.example.test' };
    const ok = { action: 'login', hostname: 'turnstile-drive.example.test' };
    expect(await createTurnstileVerifier('s', answer(ok), opts).verify('t', 'ip', 'login')).toBe(
      true,
    );
    expect(await createTurnstileVerifier('s', answer(ok), opts).verify('t', 'ip', 'register')).toBe(
      false,
    );
    expect(
      await createTurnstileVerifier('s', answer({ ...ok, hostname: 'evil.example' }), opts).verify(
        't',
        'ip',
        'login',
      ),
    ).toBe(false);
    expect(
      await createTurnstileVerifier('s', answer({ action: 'login' }), opts).verify(
        't',
        'ip',
        'login',
      ),
    ).toBe(false);
    // Claves secretas de prueba de Cloudflare: hostname y acción ficticios, no se comprueban.
    const testSecret = '1x0000000000000000000000000000000AA';
    expect(
      await createTurnstileVerifier(testSecret, answer({ hostname: 'example.com' }), opts).verify(
        't',
        'ip',
        'login',
      ),
    ).toBe(true);
  });
});

describe('primitivas del servidor', () => {
  it('hash de authKey argon2id con bytes arbitrarios', async () => {
    const authKey = new Uint8Array(32).map((_, i) => 255 - i);
    const hash = await hashAuthKey(authKey);
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(await verifyAuthKey(hash, authKey)).toBe(true);
    expect(await verifyAuthKey(hash, new Uint8Array(32))).toBe(false);
    expect(await verifyAuthKey(null, authKey)).toBe(false);
  });

  it('verifica la firma de identidad del registro', async () => {
    const id = await generateIdentity();
    const userId = randomId();
    const sig = await signEncryptionKey(id.signSeed, userId, id.encPublicKey);
    expect(verifyIdentitySignature(userId, id.encPublicKey, id.signPublicKey, sig)).toBe(true);
    expect(verifyIdentitySignature(randomId(), id.encPublicKey, id.signPublicKey, sig)).toBe(false);
    expect(verifyIdentitySignature(userId, id.encPublicKey, new Uint8Array(32), sig)).toBe(false);
  });

  it('CSP: solo añade frame-src con Turnstile', () => {
    expect(contentSecurityPolicy({ turnstile: false })).not.toContain('frame-src');
    expect(contentSecurityPolicy({ turnstile: true })).toContain("frame-src 'self'");
  });
});
