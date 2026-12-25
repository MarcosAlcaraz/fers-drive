import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DEFAULT_BACKUP_CONFIG } from '@fers-drive/shared';
import { desc } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { applyConfigFlags, runBackupAdminCommand } from '../src/backup/cli-admin.js';
import { BackupService } from '../src/backup/service.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { auditLog, backupDestinations } from '../src/db/schema.js';
import { createSettingsStore } from '../src/settings.js';
import type { StorageService } from '../src/storage/service.js';
import { makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const SECRET = 'test-backup-cli-server-secret-0123456789-abcdef';

describe('applyConfigFlags', () => {
  it('combina las opciones con la configuración actual', () => {
    expect(
      applyConfigFlags(DEFAULT_BACKUP_CONFIG, [
        '--daily',
        '02:00',
        '--timezone',
        'UTC',
        '--db-retention-days',
        '14',
        '--verify-copies',
        'on',
      ]),
    ).toMatchObject({
      schedule: { mode: 'daily', time: '02:00' },
      timezone: 'UTC',
      dbRetentionDays: 14,
      verifyCopies: true,
      concurrency: DEFAULT_BACKUP_CONFIG.concurrency,
    });
    expect(applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--interval', '6']).schedule).toEqual({
      mode: 'interval',
      hours: 6,
    });
    expect(applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--manual']).schedule).toEqual({
      mode: 'manual',
    });
  });

  it('rechaza opciones desconocidas, vacías, repetidas o no enteras', () => {
    expect(() => applyConfigFlags(DEFAULT_BACKUP_CONFIG, [])).toThrow();
    expect(() => applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--foo', '1'])).toThrow();
    expect(() => applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--daily'])).toThrow();
    expect(() =>
      applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--manual', '--interval', '2']),
    ).toThrow();
    expect(() => applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--db-retention-days', '1.5'])).toThrow();
    expect(() => applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--concurrency', '-1'])).toThrow();
    expect(() => applyConfigFlags(DEFAULT_BACKUP_CONFIG, ['--verify-copies', 'yes'])).toThrow();
  });
});

describe.skipIf(!hasDb)('CLI de respaldos (PostgreSQL)', () => {
  let handle: DbHandle;
  let storage: StorageService;
  let storageRoot: string;
  let backups: BackupService;
  const dirs: string[] = [];
  let out: string[] = [];
  let err: string[] = [];

  const run = (...argv: string[]) =>
    runBackupAdminCommand(['backup', ...argv], {
      backups,
      db: handle.db,
      out: (l) => out.push(l),
      err: (l) => err.push(l),
    });

  async function tempDir(prefix: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  async function lastAudit() {
    const [row] = await handle.db.select().from(auditLog).orderBy(desc(auditLog.id)).limit(1);
    return row;
  }

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 4 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });
  beforeEach(async () => {
    await truncateAll(handle);
    out = [];
    err = [];
    const made = await makeStorage(handle);
    storage = made.storage;
    storageRoot = made.root;
    dirs.push(made.root);
    backups = new BackupService({
      db: handle.db,
      sql: handle.sql,
      settings: createSettingsStore(handle.db),
      storage,
      serverSecret: SECRET,
    });
  });
  afterEach(async () => {
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  it('añade, lista, desactiva y quita un destino con marcador y auditoría `cli`', async () => {
    const dir = await tempDir('fd-cli-backup-');
    expect(await run('destination', 'add', 'HDD', dir)).toBe(0);
    const [row] = await handle.db.select().from(backupDestinations);
    expect(row).toMatchObject({ name: 'HDD', enabled: true });
    expect((await readFile(join(dir, '.fers-drive-backup'), 'utf8')).trim()).toContain(row!.id);
    expect(await lastAudit()).toMatchObject({
      event: 'backup_destination_created',
      actorId: null,
      details: { actor: 'cli', destinationId: row!.id },
    });

    out = [];
    expect(await run('destination', 'list')).toBe(0);
    expect(out.join('\n')).toContain(row!.id);
    expect(out.join('\n')).toContain('nunca');
    out = [];
    expect(await run('destination', 'list', '--json')).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject([{ id: row!.id, enabled: true }]);

    expect(await run('destination', 'disable', row!.id)).toBe(0);
    expect(await lastAudit()).toMatchObject({
      event: 'backup_destination_updated',
      details: { actor: 'cli', enabled: false },
    });
    expect(await run('destination', 'enable', row!.id)).toBe(0);

    expect(await run('destination', 'remove', row!.id)).toBe(0);
    expect(await handle.db.select().from(backupDestinations)).toHaveLength(0);
    expect(existsSync(join(dir, '.fers-drive-backup'))).toBe(false);
    expect(await lastAudit()).toMatchObject({
      event: 'backup_destination_deleted',
      details: { actor: 'cli', destinationId: row!.id },
    });
    expect(await run('destination', 'remove', row!.id)).toBe(1);
  });

  it('valida la ruta como el alta del panel y no audita los rechazos', async () => {
    const dir = await tempDir('fd-cli-backup-');
    expect(await run('destination', 'add', 'Relativa', 'backups')).toBe(1);
    expect(await run('destination', 'add', 'Falta', join(dir, 'no-existe'))).toBe(1);
    expect(await run('destination', 'add', 'Sistema', '/etc')).toBe(1);
    // Dentro del destino de almacenamiento por defecto: se solaparía.
    const inside = join(storageRoot, 'respaldo');
    await mkdir(inside, { recursive: true });
    expect(await run('destination', 'add', 'Solapa', inside)).toBe(1);
    expect(err.join('\n')).toContain('Ruta no válida');
    expect(await run('destination', 'add', '', dir)).toBe(2);
    expect(await run('destination', 'remove', 'no-es-un-uuid')).toBe(2);
    // Un directorio que ya es destino vivo no se puede añadir dos veces.
    expect(await run('destination', 'add', 'Uno', dir)).toBe(0);
    expect(await run('destination', 'add', 'Dos', dir)).toBe(1);
    expect(await handle.db.select().from(backupDestinations)).toHaveLength(1);
    const events = (await handle.db.select().from(auditLog)).map((r) => r.event);
    expect(events).toEqual(['backup_destination_created']);
  });

  it('configura el respaldo nocturno y lo muestra', async () => {
    expect(
      await run(
        'config',
        'set',
        '--daily',
        '02:00',
        '--timezone',
        'UTC',
        '--db-retention-days',
        '14',
      ),
    ).toBe(0);
    expect(await backups.getConfig()).toMatchObject({
      schedule: { mode: 'daily', time: '02:00' },
      timezone: 'UTC',
      dbRetentionDays: 14,
      concurrency: DEFAULT_BACKUP_CONFIG.concurrency,
    });
    expect(await lastAudit()).toMatchObject({
      event: 'backup_config_updated',
      actorId: null,
      details: { actor: 'cli', mode: 'daily', dbRetentionDays: 14 },
    });

    // Con un destino activo hay próximo respaldo.
    expect(await run('destination', 'add', 'HDD', await tempDir('fd-cli-backup-'))).toBe(0);
    out = [];
    expect(await run('config', 'show')).toBe(0);
    const text = out.join('\n');
    expect(text).toContain('diario a las 02:00 (UTC)');
    expect(text).toContain('14 días');
    // A las 02:00 o, si hoy ya pasó la hora sin respaldo (CI justo después de las 02:00 UTC), «ya».
    const next = /Próximo respaldo: (\S+)/.exec(text)?.[1] ?? '';
    const due = Math.abs(Date.parse(next) - Date.now()) < 120_000;
    expect(due || /^\d{4}-\d{2}-\d{2}T02:00:00\.000Z$/.test(next), next).toBe(true);
    out = [];
    expect(await run('config', 'show', '--json')).toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      config: { schedule: { mode: 'daily', time: '02:00' } },
    });
  });

  it('rechaza valores fuera de rango con backupConfigSchema sin guardar nada', async () => {
    const before = await backups.getConfig();
    expect(await run('config', 'set', '--daily', '25:00')).toBe(2);
    expect(await run('config', 'set', '--timezone', 'Marte/Olimpo')).toBe(2);
    expect(await run('config', 'set', '--db-retention-days', '0')).toBe(2);
    expect(await run('config', 'set', '--interval', '500')).toBe(2);
    expect(await run('config', 'set', '--concurrency', '9')).toBe(2);
    expect(await run('config', 'set')).toBe(2);
    expect(await run('config', 'set', '--bogus')).toBe(2);
    expect(err.join('\n')).toContain('Configuración inválida');
    expect(await backups.getConfig()).toEqual(before);
    expect(await handle.db.select().from(auditLog)).toHaveLength(0);
  });

  it('el binario de la CLI enruta los subcomandos', async () => {
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
    const tsx = fileURLToPath(new URL('../node_modules/.bin/tsx', import.meta.url));
    const cliStorage = await tempDir('fd-cli-storage-');
    const env = {
      ...process.env,
      FD_DATABASE_URL: TEST_DATABASE_URL,
      FD_SERVER_SECRET: SECRET,
      FD_TOTP_ENC_KEY: Buffer.alloc(32, 7).toString('base64'),
      FD_STORAGE_ROOT: cliStorage,
      FD_STORAGE_MIN_FREE_GB: '0',
    };
    const exec = promisify(execFile);
    const show = await exec(tsx, ['--conditions=source', cli, 'backup', 'config', 'show'], {
      env,
    });
    expect(show.stdout).toContain('Frecuencia:');
    await expect(
      exec(tsx, ['--conditions=source', cli, 'backup', 'config', 'set', '--daily', '99:99'], {
        env,
      }),
    ).rejects.toMatchObject({ code: 2 });
  });
});
