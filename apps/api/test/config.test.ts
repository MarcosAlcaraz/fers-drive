import { DEFAULT_BRAND } from '@fers-drive/shared';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.js';

const SECRET_URL = 'postgres://user:s3cr3t-password@db:5432/fd';
const REQUIRED = {
  FD_DATABASE_URL: SECRET_URL,
  FD_SERVER_SECRET: 'server-secret-for-tests-0123456789abcdef',
  FD_TOTP_ENC_KEY: 'AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8=',
};

function configError(env: NodeJS.ProcessEnv): ConfigError {
  try {
    loadConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error('expected ConfigError');
}

describe('loadConfig', () => {
  it('reads storage settings in decimal GB and rejects invalid values', () => {
    const config = loadConfig({
      ...REQUIRED,
      FD_STORAGE_ROOT: '/srv/data',
      FD_STORAGE_MAX_GB: '2.5',
      FD_STORAGE_MIN_FREE_GB: '0',
    });
    expect(config).toMatchObject({
      storageRoot: '/srv/data',
      storageMaxBytes: 2.5e9,
      storageMinFreeBytes: 0,
    });
    expect(
      loadConfig({
        ...REQUIRED,
        FD_STORAGE_DENY_PATHS: ' /srv/a, /mnt/b ,',
        FD_TREE_MAX_DEPTH: '32',
      }),
    ).toMatchObject({ storageDenyPaths: ['/srv/a', '/mnt/b'], treeMaxDepth: 32 });
    expect(configError({ ...REQUIRED, FD_TREE_MAX_DEPTH: '1' }).issues[0]).toMatch(
      /^FD_TREE_MAX_DEPTH:/,
    );
    expect(configError({ ...REQUIRED, FD_STORAGE_MAX_GB: '0' }).issues[0]).toMatch(
      /^FD_STORAGE_MAX_GB:/,
    );
    expect(configError({ ...REQUIRED, FD_STORAGE_MIN_FREE_GB: '-1' }).issues[0]).toMatch(
      /^FD_STORAGE_MIN_FREE_GB:/,
    );
  });

  it('applies defaults with only the database URL', () => {
    const config = loadConfig({ ...REQUIRED });
    expect(config).toMatchObject({
      databaseUrl: SECRET_URL,
      host: '0.0.0.0',
      port: 3000,
      logLevel: 'info',
      webDist: undefined,
      brand: { ...DEFAULT_BRAND },
      publicUrl: undefined,
      cookieSecure: true,
      sessionIdleMs: 12 * 3600_000,
      sessionRememberMs: 30 * 86400_000,
      hstsMaxAge: 0,
      trustProxy: false,
      turnstile: null,
      storageRoot: 'data/storage',
      storageMaxBytes: 150e9,
      storageMinFreeBytes: 50e9,
      treeMaxDepth: 256,
      maxNodesPerUser: 200_000,
      storageDenyPaths: [],
      uploadTtlMs: 72 * 3600_000,
      uploadMaxActive: 100,
      uploadMaxPendingBytes: 25_000_000_000,
      anonMaxPendingBytes: 10_000_000_000,
      maxFileBytes: null,
      uploadOrphanMs: 1_800_000,
      storagePolicy: {
        defaultQuotaBytes: 20_000_000_000,
        versionKeepCount: 10,
        versionKeepDays: 30,
        trashRetentionDays: 30,
      },
      auditRetentionDays: 90,
    });
    expect(config.totpEncKey).toHaveLength(32);
  });

  it('FD_AUDIT_RETENTION_DAYS: días enteros, mínimo 7 (D-038)', () => {
    expect(loadConfig({ ...REQUIRED, FD_AUDIT_RETENTION_DAYS: '30' }).auditRetentionDays).toBe(30);
    expect(loadConfig({ ...REQUIRED, FD_AUDIT_RETENTION_DAYS: '7' }).auditRetentionDays).toBe(7);
    expect(loadConfig({ ...REQUIRED, FD_AUDIT_RETENTION_DAYS: '' }).auditRetentionDays).toBe(90);
    for (const bad of ['6', '0', '-1', '1.5', 'abc', '3651']) {
      expect(configError({ ...REQUIRED, FD_AUDIT_RETENTION_DAYS: bad }).message).toContain(
        'FD_AUDIT_RETENTION_DAYS',
      );
    }
  });

  it('reads the storage policy (change 07)', () => {
    const config = loadConfig({
      ...REQUIRED,
      FD_DEFAULT_QUOTA_BYTES: '0',
      FD_VERSION_KEEP_COUNT: '3',
      FD_VERSION_KEEP_DAYS: '7',
      FD_TRASH_RETENTION_DAYS: '14',
    });
    expect(config.storagePolicy).toEqual({
      defaultQuotaBytes: null,
      versionKeepCount: 3,
      versionKeepDays: 7,
      trashRetentionDays: 14,
    });
    expect(configError({ ...REQUIRED, FD_TRASH_RETENTION_DAYS: '0' }).message).toContain(
      'FD_TRASH_RETENTION_DAYS',
    );
    // «Sin límite» explícito, igual que `null` en la API; por debajo de 1 MB es un error.
    for (const v of ['unlimited', 'Unlimited']) {
      expect(loadConfig({ ...REQUIRED, FD_DEFAULT_QUOTA_BYTES: v }).storagePolicy).toMatchObject({
        defaultQuotaBytes: null,
      });
    }
    expect(
      loadConfig({ ...REQUIRED, FD_DEFAULT_QUOTA_BYTES: '5000000' }).storagePolicy
        .defaultQuotaBytes,
    ).toBe(5_000_000);
    expect(loadConfig(REQUIRED).storagePolicy.defaultQuotaBytes).toBe(20_000_000_000);
    expect(configError({ ...REQUIRED, FD_DEFAULT_QUOTA_BYTES: '500' }).message).toContain(
      'FD_DEFAULT_QUOTA_BYTES',
    );
  });

  it('reads brand and server settings', () => {
    const config = loadConfig({
      ...REQUIRED,
      FD_PORT: '8080',
      FD_BRAND_NAME: 'Nube Familiar',
      FD_BRAND_COLOR: '#7C3AED',
      FD_BRAND_LOGO_URL: '/branding/logo.svg',
      FD_WEB_DIST: '/srv/web',
    });
    expect(config.port).toBe(8080);
    expect(config.webDist).toBe('/srv/web');
    expect(config.brand).toEqual({
      name: 'Nube Familiar',
      color: '#7c3aed',
      logoUrl: '/branding/logo.svg',
    });
  });

  it('treats empty values as unset', () => {
    const config = loadConfig({ ...REQUIRED, FD_PORT: '', FD_BRAND_NAME: '' });
    expect(config.port).toBe(3000);
    expect(config.brand.name).toBe(DEFAULT_BRAND.name);
  });

  it('requires FD_DATABASE_URL', () => {
    expect(configError({}).issues.join('\n')).toContain('FD_DATABASE_URL');
  });

  it('names the invalid variable without leaking secrets', () => {
    const error = configError({
      ...REQUIRED,
      FD_PORT: 'abc',
      FD_BRAND_COLOR: 'red',
    });
    expect(error.message).toContain('FD_PORT');
    expect(error.message).toContain('FD_BRAND_COLOR');
    expect(error.message).not.toContain('s3cr3t-password');
  });

  it('does not echo an invalid database URL', () => {
    const error = configError({ ...REQUIRED, FD_DATABASE_URL: 'mysql://root:topsecret@db/fd' });
    expect(error.message).toContain('FD_DATABASE_URL');
    expect(error.message).not.toContain('topsecret');
  });

  it('rejects unsafe logo URLs', () => {
    const error = configError({ ...REQUIRED, FD_BRAND_LOGO_URL: 'javascript:x' });
    expect(error.message).toContain('FD_BRAND_LOGO_URL');
  });

  it('requires the auth secrets without echoing them', () => {
    const missing = configError({ FD_DATABASE_URL: SECRET_URL });
    expect(missing.message).toContain('FD_SERVER_SECRET');
    expect(missing.message).toContain('FD_TOTP_ENC_KEY');
    const weak = configError({
      ...REQUIRED,
      FD_SERVER_SECRET: 'short-secret',
      FD_TOTP_ENC_KEY: 'abc',
    });
    expect(weak.message).toContain('FD_SERVER_SECRET');
    expect(weak.message).toContain('FD_TOTP_ENC_KEY');
    expect(weak.message).not.toContain('short-secret');
  });

  it('accepts a hex TOTP key and session/proxy settings', () => {
    const config = loadConfig({
      ...REQUIRED,
      FD_TOTP_ENC_KEY: 'ab'.repeat(32),
      FD_PUBLIC_URL: 'https://drive.example.org/',
      FD_COOKIE_SECURE: 'false',
      FD_SESSION_IDLE_HOURS: '2',
      FD_SESSION_REMEMBER_DAYS: '7',
      FD_TRUST_PROXY: '127.0.0.1,10.0.0.0/8',
      FD_CLIENT_IP_HEADER: 'CF-Connecting-IP',
    });
    expect(config.totpEncKey.equals(Buffer.alloc(32, 0xab))).toBe(true);
    expect(config.publicUrl).toBe('https://drive.example.org');
    expect(config.cookieSecure).toBe(false);
    expect(config.sessionIdleMs).toBe(2 * 3600_000);
    expect(config.sessionRememberMs).toBe(7 * 86400_000);
    expect(config.trustProxy).toEqual(['127.0.0.1', '10.0.0.0/8']);
    expect(config.clientIpHeader).toBe('cf-connecting-ip');
    expect(config.sessionMaxMs).toBe(90 * 86400_000);
  });

  it('refuses a client IP header without a trusted proxy and a max age below remember', () => {
    expect(configError({ ...REQUIRED, FD_CLIENT_IP_HEADER: 'cf-connecting-ip' }).message).toContain(
      'FD_CLIENT_IP_HEADER',
    );
    expect(
      configError({ ...REQUIRED, FD_SESSION_MAX_DAYS: '10', FD_SESSION_REMEMBER_DAYS: '30' })
        .message,
    ).toContain('FD_SESSION_MAX_DAYS');
    expect(loadConfig({ ...REQUIRED, FD_SESSION_MAX_DAYS: '120' }).sessionMaxMs).toBe(
      120 * 86400_000,
    );
  });

  it('requires both Turnstile keys or none', () => {
    expect(configError({ ...REQUIRED, FD_TURNSTILE_SITE_KEY: 'x' }).message).toContain(
      'FD_TURNSTILE',
    );
    const config = loadConfig({
      ...REQUIRED,
      FD_TURNSTILE_SITE_KEY: 'x',
      FD_TURNSTILE_SECRET: 'y',
    });
    expect(config.turnstile).toEqual({ siteKey: 'x', secret: 'y', origin: null });
  });

  it('FD_IMPORT_ROOTS: pares nombre=/ruta, sin duplicados ni rutas relativas (change 17)', () => {
    expect(loadConfig(REQUIRED).importer).toEqual({
      roots: {},
      bytesPerSec: 25_000_000,
      maxNodes: 100_000,
    });
    const config = loadConfig({
      ...REQUIRED,
      FD_IMPORT_ROOTS: 'usb1=/import/usb1, fotos=/import/fotos',
      FD_IMPORT_MBPS: '80',
      FD_IMPORT_MAX_NODES: '5000',
    });
    expect(config.importer).toEqual({
      roots: { usb1: '/import/usb1', fotos: '/import/fotos' },
      bytesPerSec: 10_000_000,
      maxNodes: 5000,
    });
    for (const bad of ['usb1=import', 'usb1', '=/x', 'USB=/x', 'a=/x,a=/y', 'a b=/x']) {
      expect(configError({ ...REQUIRED, FD_IMPORT_ROOTS: bad }).message).toContain(
        'FD_IMPORT_ROOTS',
      );
    }
  });
});
