import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ATTRIBUTION,
  DEFAULT_BRAND,
  healthResponseSchema,
  instanceInfoSchema,
} from '@fers-drive/shared';
import { afterEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/app.js';
import type { SettingsStore } from '../src/settings.js';

function memorySettings(initial: Record<string, unknown> = {}): SettingsStore {
  const data = new Map(Object.entries(initial));
  return {
    get: async (key) => data.get(key) ?? null,
    set: async (key, value) => {
      data.set(key, value);
    },
  };
}

const baseConfig = { brand: { ...DEFAULT_BRAND }, logLevel: 'silent' as const, webDist: undefined };
let app: FastifyInstance | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
});

describe('GET /api/health', () => {
  it('returns only status and version', async () => {
    app = await buildApp({ config: baseConfig, settings: memorySettings(), logger: false });
    const res = await app.inject({ method: 'GET', url: '/api/health' });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Object.keys(body).sort()).toEqual(['status', 'version']);
    expect(healthResponseSchema.parse(body).status).toBe('ok');
  });
});

describe('GET /api/instance', () => {
  it('returns the env brand and attribution', async () => {
    app = await buildApp({ config: baseConfig, settings: memorySettings(), logger: false });
    const res = await app.inject({ method: 'GET', url: '/api/instance' });
    expect(res.statusCode).toBe(200);
    const info = instanceInfoSchema.parse(res.json());
    expect(info.brand).toEqual(DEFAULT_BRAND);
    expect(info.languages).toEqual(['es', 'en']);
    expect(info.attribution).toEqual(ATTRIBUTION);
  });

  it('applies a stored override but keeps the attribution', async () => {
    const settings = memorySettings({
      brand: { name: 'Nube Familiar', credits: 'nadie', attribution: { author: 'x' } },
    });
    app = await buildApp({ config: baseConfig, settings, logger: false });
    const info = (await app.inject({ method: 'GET', url: '/api/instance' })).json();
    expect(info.brand).toEqual({ ...DEFAULT_BRAND, name: 'Nube Familiar' });
    expect(info.attribution).toEqual(ATTRIBUTION);
  });

  it('ignores an invalid override', async () => {
    const settings = memorySettings({ brand: { name: 'X', color: 'red;}' } });
    app = await buildApp({ config: baseConfig, settings, logger: false });
    const info = (await app.inject({ method: 'GET', url: '/api/instance' })).json();
    expect(info.brand).toEqual(DEFAULT_BRAND);
  });
});

describe('static web', () => {
  function webDist(): string {
    const root = mkdtempSync(join(tmpdir(), 'fd-web-'));
    const dist = join(root, 'dist');
    mkdirSync(join(dist, 'assets'), { recursive: true });
    writeFileSync(join(dist, 'index.html'), '<!doctype html><title>shell</title>');
    writeFileSync(join(dist, 'assets', 'app.js'), 'console.log(1)');
    writeFileSync(join(root, 'secret.txt'), 'TOP-SECRET');
    return dist;
  }

  it('serves assets and falls back to index.html', async () => {
    app = await buildApp({
      config: { ...baseConfig, webDist: webDist() },
      settings: memorySettings(),
      logger: false,
    });
    const asset = await app.inject({ method: 'GET', url: '/assets/app.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.body).toBe('console.log(1)');
    const deep = await app.inject({ method: 'GET', url: '/carpeta/abc' });
    expect(deep.statusCode).toBe(200);
    expect(deep.body).toContain('shell');
  });

  it.each(['/../secret.txt', '/%2e%2e/secret.txt', '/assets/..%2f..%2fsecret.txt'])(
    'never serves files outside the build (%s)',
    async (url) => {
      app = await buildApp({
        config: { ...baseConfig, webDist: webDist() },
        settings: memorySettings(),
        logger: false,
      });
      const res = await app.inject({ method: 'GET', url });
      expect(res.body).not.toContain('TOP-SECRET');
    },
  );

  it('returns JSON 404 for unknown API routes', async () => {
    app = await buildApp({
      config: { ...baseConfig, webDist: webDist() },
      settings: memorySettings(),
      logger: false,
    });
    const res = await app.inject({ method: 'GET', url: '/api/nope' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ error: 'not_found' });
  });
});
