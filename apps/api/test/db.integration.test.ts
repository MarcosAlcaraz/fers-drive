import { ATTRIBUTION, DEFAULT_BRAND } from '@fers-drive/shared';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { BRAND_SETTING_KEY } from '../src/brand.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { createSettingsStore } from '../src/settings.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();

describe.skipIf(!hasDb)('PostgreSQL integration', () => {
  let handle: DbHandle;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 2 });
    await runMigrations(handle);
    // Idempotent: a second run must not fail.
    await runMigrations(handle);
  });

  afterAll(async () => {
    await handle?.db.execute(sql`delete from instance_settings`);
    await handle?.close();
  });

  beforeEach(async () => {
    await handle.db.execute(sql`delete from instance_settings`);
  });

  it('creates the instance_settings table', async () => {
    const rows = await handle.db.execute<{ exists: boolean }>(
      sql`select to_regclass('public.instance_settings') is not null as exists`,
    );
    expect(rows[0]?.exists).toBe(true);
  });

  it('stores and updates settings', async () => {
    const store = createSettingsStore(handle.db);
    expect(await store.get('missing')).toBeNull();
    await store.set('k', { a: 1 });
    await store.set('k', { a: 2 });
    expect(await store.get('k')).toEqual({ a: 2 });
  });

  it('serves the brand override from the database', async () => {
    const settings = createSettingsStore(handle.db);
    const app = await buildApp({
      config: { brand: { ...DEFAULT_BRAND }, logLevel: 'silent', webDist: undefined },
      settings,
      logger: false,
    });
    try {
      let info = (await app.inject({ method: 'GET', url: '/api/instance' })).json();
      expect(info.brand).toEqual(DEFAULT_BRAND);

      await settings.set(BRAND_SETTING_KEY, { name: 'Nube Familiar', color: '#7C3AED' });
      info = (await app.inject({ method: 'GET', url: '/api/instance' })).json();
      expect(info.brand).toEqual({ name: 'Nube Familiar', color: '#7c3aed', logoUrl: null });
      expect(info.attribution).toEqual(ATTRIBUTION);

      await settings.set(BRAND_SETTING_KEY, { logoUrl: 'javascript:alert(1)' });
      info = (await app.inject({ method: 'GET', url: '/api/instance' })).json();
      expect(info.brand).toEqual(DEFAULT_BRAND);
    } finally {
      await app.close();
    }
  });
});
