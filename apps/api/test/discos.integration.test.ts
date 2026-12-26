import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashAuthKey, randomToken } from '../src/auth/primitives.js';
import { encryptTotpSecret, newTotpSecret } from '../src/auth/totp.js';
import { validateRestoreRoots } from '../src/backup/restore.js';
import { readBackupMarker, writeBackupMarker } from '../src/backup/layout.js';
import { loadConfig } from '../src/config.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { sessions, storageTargets, users } from '../src/db/schema.js';
import { createSettingsStore } from '../src/settings.js';
import { LocalBackend } from '../src/storage/local.js';
import { MARKER_FILE } from '../src/storage/paths.js';
import { StorageService } from '../src/storage/service.js';
import { TargetIo } from '../src/storage/target-io.js';
import { Client, TEST_TOTP_KEY, makeApp, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();

/**
 * Change 20 (D-039): discos automáticos bajo `FD_DISKS_ROOT`. Sin montar nada: los puntos de
 * montaje se simulan con `deviceOf` (un `st_dev` distinto para los directorios «montados»).
 */
describe.skipIf(!hasDb)('discos automáticos (PostgreSQL)', () => {
  let handle: DbHandle;
  let base: string;
  let primary: string;
  let disksRoot: string;
  /** Directorios con un `st_dev` simulado distinto del de la raíz de discos («montados»). */
  let mounted: Map<string, number>;
  const deviceOf = async (path: string) => mounted.get(path) ?? (await stat(path)).dev;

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
    base = await realpath(await mkdtemp(join(tmpdir(), 'fd-discos-')));
    primary = join(base, 'data', 'storage');
    disksRoot = join(base, 'disks');
    await mkdir(disksRoot, { recursive: true });
    mounted = new Map();
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  function service(opts: { disksRoot?: string | null; io?: TargetIo } = {}) {
    return new StorageService({
      db: handle.db,
      settings: createSettingsStore(handle.db),
      defaults: { root: primary, maxBytes: 150e9, minFreeBytes: 0 },
      disksRoot: opts.disksRoot === undefined ? disksRoot : opts.disksRoot,
      deviceOf,
      ...(opts.io ? { io: opts.io } : {}),
    });
  }

  /** «Enchufa» un disco: crea su punto de montaje y le da otro `st_dev`. */
  async function plug(name: string, device = 900 + mounted.size): Promise<string> {
    const dir = join(disksRoot, name);
    await mkdir(dir, { recursive: true });
    mounted.set(dir, device);
    return dir;
  }

  it('lista los subdirectorios: montados, sin montar, e ignora enlaces, archivos y nombres raros', async () => {
    const s = service();
    await s.init();
    await plug('disco1');
    await mkdir(join(disksRoot, 'disco2'));
    await mkdir(join(disksRoot, 'Mal Nombre'));
    await writeFile(join(disksRoot, 'archivo'), 'x');
    await symlink(base, join(disksRoot, 'enlace'));
    const wiz = await s.wizard();
    expect(wiz.disksRoot).toBe(disksRoot);
    expect(wiz.disksRootState).toBe('ok');
    const byName = Object.fromEntries(wiz.candidates.map((c) => [c.name, c]));
    expect(Object.keys(byName).sort()).toEqual(['disco1', 'disco2']);
    expect(byName.disco1).toMatchObject({ state: 'ready', source: 'disk', mounted: true });
    expect(byName.disco1!.totalBytes).toBeGreaterThan(0);
    // Sin montar: ni espacio (sería el del disco del sistema) ni opción de añadirlo.
    expect(byName.disco2).toMatchObject({
      state: 'not_mounted',
      source: 'disk',
      mounted: false,
      freeBytes: null,
      totalBytes: null,
    });
  });

  it('nunca da de alta (ni escribe en) un disco sin montar, ni la raíz de discos', async () => {
    const s = service();
    await s.init();
    const empty = join(disksRoot, 'disco2');
    await mkdir(empty);
    await expect(s.createTarget({ name: 'disco2', rootPath: empty })).rejects.toThrow(
      'not mounted',
    );
    expect(await readdir(empty)).toEqual([]);
    // Tampoco una carpeta dentro de un disco sin montar.
    await mkdir(join(empty, 'sub'));
    await expect(s.createTarget({ name: 'sub', rootPath: join(empty, 'sub') })).rejects.toThrow(
      'not mounted',
    );
    await expect(s.createTarget({ name: 'raiz', rootPath: disksRoot })).rejects.toThrow(
      'overlaps the disks root',
    );
    await expect(s.createTarget({ name: 'base', rootPath: base })).rejects.toThrow(/overlaps/);
    expect(await handle.db.select().from(storageTargets)).toHaveLength(1);
  });

  it('alta de un disco montado; al desenchufarlo queda no disponible y no se escribe en su punto de montaje', async () => {
    const s = service();
    await s.init();
    const dir = await plug('disco1');
    const row = await s.createTarget({ name: 'disco1', rootPath: dir, poolMember: false });
    expect(s.isAvailable(row.id)).toBe(true);
    expect((await s.wizard()).candidates[0]).toMatchObject({ name: 'disco1', state: 'is_target' });

    // Desenchufado: el punto de montaje queda vacío y en el disco de la raíz.
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir);
    mounted.delete(dir);
    await s.refresh();
    expect(s.isAvailable(row.id)).toBe(false);
    expect(s.loadedTargets().find((t) => t.row.id === row.id)!.row.status).toBe('active');
    const c = (await s.wizard()).candidates[0]!;
    expect(c).toMatchObject({ state: 'is_target', mounted: false });
    expect(await readdir(dir)).toEqual([]);
  });

  it('un destino cuyo disco desaparece no recrea tmp/ ni objects/ en el punto de montaje', async () => {
    const dir = await plug('disco1');
    const backend = new LocalBackend(dir, { requireMarker: true });
    await backend.init();
    await backend.writeMarker(randomUUID());
    const data = randomBytes(64);
    const first = await backend.createTemp();
    await backend.writeAt(first, 0, data);
    await backend.commit(first, randomUUID(), data.length);
    // Desmontado bajo la app: el directorio queda vacío.
    for (const e of await readdir(dir)) await rm(join(dir, e), { recursive: true, force: true });
    await expect(backend.createTemp()).rejects.toMatchObject({ code: 'unavailable' });
    expect(await readdir(dir)).toEqual([]);
    // Un respaldo (otro marcador) no exige el de destino.
    const plain = new LocalBackend(join(base, 'backup'));
    await mkdir(join(base, 'backup'));
    await plain.init();
    expect(await plain.createTemp()).toMatch(/^[0-9a-f]{32}$/);
  });

  it('un marcador de otro destino tampoco vale para crear directorios (L5)', async () => {
    const dir = await plug('disco1');
    const id = randomUUID();
    const backend = new LocalBackend(dir, { requireMarker: true });
    await backend.init();
    await backend.writeMarker(id);
    backend.expectMarker(id);
    await rm(join(dir, 'tmp'), { recursive: true, force: true });
    expect(await backend.createTemp()).toMatch(/^[0-9a-f]{32}$/);
    // Otro disco con el marcador de otro destino montado en el mismo sitio.
    await writeFile(
      join(dir, MARKER_FILE),
      `${JSON.stringify({ format: 1, targetId: randomUUID() })}\n`,
    );
    await rm(join(dir, 'tmp'), { recursive: true, force: true });
    await expect(backend.createTemp()).rejects.toMatchObject({ code: 'unavailable' });
    expect(await readdir(dir)).toEqual([MARKER_FILE]);
  });

  it('un FIFO plantado como objeto no bloquea: se rechaza al abrir (M3)', async () => {
    const dir = await plug('disco1');
    const backend = new LocalBackend(dir, { requireMarker: true });
    await backend.init();
    await backend.writeMarker(randomUUID());
    const data = randomBytes(16);
    const okId = randomUUID();
    const t = await backend.createTemp();
    await backend.writeAt(t, 0, data);
    await backend.commit(t, okId, data.length);
    // Un FIFO en la ruta de otro objeto (mismo directorio de reparto que okId no hace falta).
    const fifoId = `${okId.slice(0, 35)}${okId.endsWith('0') ? '1' : '0'}`;
    const objDir = join(dir, 'objects', fifoId.slice(0, 2), fifoId.slice(2, 4));
    await mkdir(objDir, { recursive: true });
    execFileSync('mkfifo', [join(objDir, fifoId)]);
    const started = Date.now();
    await expect(backend.openFile(fifoId)).rejects.toMatchObject({ code: 'confinement' });
    await expect(backend.openRead(fifoId)).rejects.toMatchObject({ code: 'confinement' });
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('respaldo: sin su marcador no se crean directorios en su raíz (L6)', async () => {
    const root = join(base, 'respaldo');
    await mkdir(root);
    const destId = randomUUID();
    await writeBackupMarker(root, destId);
    const check = async () => (await readBackupMarker(root)) === destId;
    const backend = new LocalBackend(root, { markerCheck: check });
    await backend.init();
    for (const e of await readdir(root)) await rm(join(root, e), { recursive: true, force: true });
    await expect(backend.createTemp()).rejects.toMatchObject({ code: 'unavailable' });
    expect(await readdir(root)).toEqual([]);
    // init() tampoco crea tmp/ en una raíz sin marcador.
    await expect(new LocalBackend(root, { markerCheck: check }).init()).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(await readdir(root)).toEqual([]);
  });

  it('restaurar no escribe en un disco sin montar de la raíz de discos (L6)', async () => {
    await mkdir(join(disksRoot, 'disco1'));
    const opts = {
      denyPaths: [],
      appDir: join(base, 'app'),
      backupRoot: join(base, 'bk'),
      disksRoot,
    };
    await expect(
      validateRestoreRoots(new Map([['t1', join(disksRoot, 'disco1', 'datos')]]), opts),
    ).rejects.toThrow(/not mounted/);
    await expect(validateRestoreRoots(new Map([['t1', disksRoot]]), opts)).rejects.toThrow(
      /disks root/,
    );
    expect(await readdir(join(disksRoot, 'disco1'))).toEqual([]);
    const ok = await validateRestoreRoots(new Map([['t1', join(base, 'otra')]]), opts);
    expect(ok.get('t1')).toBe(join(base, 'otra'));
  });

  it('raíz de discos inexistente o colgada: se informa sin bloquear', async () => {
    const missing = service({ disksRoot: join(base, 'no-existe') });
    await missing.init();
    expect(await missing.wizard()).toEqual({
      candidates: [],
      disksRoot: join(base, 'no-existe'),
      disksRootState: 'missing',
    });
    const quick = new TargetIo({ timeoutMs: 100 });
    const s = service({ io: quick });
    await s.init();
    let release!: () => void;
    await quick
      .run(`path:${disksRoot}`, () => new Promise<void>((r) => (release = r)))
      .catch(() => undefined);
    expect((await s.wizard()).disksRootState).toBe('not_responding');
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect((await s.wizard()).disksRootState).toBe('ok');
  });

  it('FD_STORAGE_MOUNTS sigue funcionando junto a la raíz de discos (sin duplicar)', async () => {
    const dir = await plug('disco1');
    const s = new StorageService({
      db: handle.db,
      settings: createSettingsStore(handle.db),
      defaults: { root: primary, maxBytes: 150e9, minFreeBytes: 0 },
      disksRoot,
      deviceOf,
      mounts: { viejo: dir },
    });
    await s.init();
    const wiz = await s.wizard();
    expect(wiz.candidates).toHaveLength(1);
    expect(wiz.candidates[0]).toMatchObject({ name: 'viejo', source: 'mount', state: 'ready' });
  });

  describe('producción sin raíz de discos (compatibilidad)', () => {
    let app: FastifyInstance | undefined;
    afterEach(async () => {
      await app?.close();
      app = undefined;
    });

    it('desplegar este código sin FD_DISKS_DIR no cambia nada', async () => {
      // Configuración de producción: sin FD_DISKS_ROOT ni FD_STORAGE_MOUNTS.
      const cfg = loadConfig({
        FD_DATABASE_URL: TEST_DATABASE_URL,
        FD_SERVER_SECRET: 'x'.repeat(40),
        FD_TOTP_ENC_KEY: '0'.repeat(64),
        FD_STORAGE_ROOT: primary,
        FD_DISKS_ROOT: '',
        FD_STORAGE_MOUNTS: '',
      });
      expect(cfg.pool).toMatchObject({ disksRoot: null, mounts: {} });

      // Instancia anterior: destino inicial en el volumen con datos.
      const before = new StorageService({
        db: handle.db,
        settings: createSettingsStore(handle.db),
        defaults: { root: cfg.storageRoot, maxBytes: 150e9, minFreeBytes: 0 },
      });
      await before.init();
      const [target] = await handle.db.select().from(storageTargets);
      const backend = new LocalBackend(target!.rootPath, { requireMarker: true });
      await backend.init();
      const objectId = randomUUID();
      const data = randomBytes(1000);
      const temp = await backend.createTemp();
      await backend.writeAt(temp, 0, data);
      await backend.commit(temp, objectId, data.length);
      const rowsBefore = await handle.db.select().from(storageTargets);
      const markerBefore = await readFile(join(primary, MARKER_FILE), 'utf8');

      // Redespliegue con este código y la misma configuración.
      const storage = new StorageService({
        db: handle.db,
        settings: createSettingsStore(handle.db),
        defaults: { root: cfg.storageRoot, maxBytes: 150e9, minFreeBytes: 0 },
        mounts: cfg.pool!.mounts,
        disksRoot: cfg.pool!.disksRoot,
      });
      await storage.init();
      expect(await handle.db.select().from(storageTargets)).toEqual(rowsBefore);
      expect(await readFile(join(primary, MARKER_FILE), 'utf8')).toBe(markerBefore);
      expect(storage.isAvailable(target!.id)).toBe(true);
      // Las escrituras siguen creando sus directorios en el destino de siempre.
      const again = new LocalBackend(target!.rootPath, { requireMarker: true });
      await again.init();
      expect((await again.stat(objectId))?.size).toBe(1000);
      const t2 = await again.createTemp();
      await again.writeAt(t2, 0, data);
      await again.commit(t2, randomUUID(), data.length);

      // El asistente: sin candidatas y sin raíz de discos (el panel muestra las instrucciones).
      expect(await storage.wizard()).toEqual({
        candidates: [],
        disksRoot: null,
        disksRootState: null,
      });
      app = await makeApp(handle, { storage });
      const id = randomUUID();
      await handle.db.insert(users).values({
        id,
        username: 'fer',
        role: 'admin',
        status: 'active',
        totpEnabled: true,
        authHash: await hashAuthKey(randomBytes(32)),
        totpSecretEnc: encryptTotpSecret(TEST_TOTP_KEY, newTotpSecret()),
      });
      const { token, hash } = randomToken();
      await handle.db.insert(sessions).values({
        userId: id,
        tokenHash: hash,
        stage: 'full',
        sessionSecret: randomBytes(32),
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const client = new Client(app);
      client.cookie = `fd_session=${token}`;
      const wiz = await client.get('/api/admin/storage/wizard');
      expect(wiz.statusCode).toBe(200);
      expect(wiz.json()).toEqual({ candidates: [], disksRoot: null, disksRootState: null });
      const panel = await client.get('/api/admin/storage');
      expect(panel.json().targets).toHaveLength(1);
      expect(panel.json().targets[0]).toMatchObject({ id: target!.id, available: true });
      expect(await handle.db.select().from(storageTargets)).toEqual(rowsBefore);
    });
  });
});
