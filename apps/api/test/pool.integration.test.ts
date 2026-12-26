import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toBase64Url } from '@fers-drive/shared';
import { eq } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashAuthKey, randomToken } from '../src/auth/primitives.js';
import { encryptTotpSecret, generateTotp, newTotpSecret } from '../src/auth/totp.js';
import { BackupService } from '../src/backup/service.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import {
  blobDeletions,
  blobHashes,
  blobReplicas,
  derivatives,
  fileVersions,
  nodes,
  sessions,
  storageJobs,
  storageTargets,
  users,
} from '../src/db/schema.js';
import { BACKUP_GATE_LOCK } from '../src/locks.js';
import { createSettingsStore } from '../src/settings.js';
import type { ObjectFile, SpaceInfo, WriteResult, WriteSource } from '../src/storage/backend.js';
import { LocalBackend } from '../src/storage/local.js';
import { type JobStep, SimulatedCrash, StorageJobs } from '../src/storage/migration.js';
import { objectRelPath } from '../src/storage/paths.js';
import { StorageService } from '../src/storage/service.js';
import { TargetIo } from '../src/storage/target-io.js';
import { activeUploadTemps } from '../src/uploads.js';
import { Client, TEST_TOTP_KEY, makeApp, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');
const b = toBase64Url;

/**
 * Discos simulados: cada destino es un directorio temporal con su «sistema de archivos» (st_dev
 * propio), capacidad y fallos inyectables (lecturas colgadas o con error de E/S). El espacio libre
 * se calcula con lo que hay escrito en el directorio.
 */
interface Disk {
  device: number;
  /** Abrir un objeto se cuelga hasta que se resuelve. */
  hang: Promise<void> | null;
  /** Cada lectura de un objeto abierto se cuelga hasta que se resuelve. */
  hangRead: Promise<void> | null;
  /** Cada escritura en un temporal se cuelga hasta que se resuelve. */
  hangWrite: Promise<void> | null;
  eio: boolean;
  /** Las próximas N lecturas devuelven un byte cambiado (lectura pasajera mala, M1). */
  flipReads: number;
}
const disks = new Map<string, Disk>();
/** Capacidad por «sistema de archivos»: los directorios del mismo comparten el espacio libre. */
const capacities = new Map<number, number>();
function setCapacity(device: number, bytes: number) {
  capacities.set(device, bytes);
}

async function du(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const e of entries) {
    const p = join(dir, e.name);
    if (e.isDirectory()) total += await du(p);
    else if (e.isFile()) total += (await stat(p)).size;
  }
  return total;
}

class FakeDisk extends LocalBackend {
  private get disk(): Disk | undefined {
    return disks.get(this.root);
  }
  override async space(): Promise<SpaceInfo> {
    const d = this.disk;
    if (!d) return super.space();
    let used = 0;
    for (const [dir, other] of disks) if (other.device === d.device) used += await du(dir);
    const capacity = capacities.get(d.device) ?? 10_000_000;
    return { free: Math.max(0, capacity - used), total: capacity };
  }
  override async device(): Promise<number> {
    return this.disk?.device ?? super.device();
  }
  override async openFile(objectId: string): Promise<ObjectFile> {
    const d = this.disk;
    if (d?.hang) await d.hang;
    if (d?.eio) throw Object.assign(new Error('EIO'), { code: 'EIO' });
    const file = await super.openFile(objectId);
    return {
      size: file.size,
      read: async (position, length) => {
        if (d?.hangRead) await d.hangRead;
        if (d?.eio) throw Object.assign(new Error('EIO'), { code: 'EIO' });
        const buf = await file.read(position, length);
        if (d && d.flipReads > 0 && buf.length > 100) {
          d.flipReads--;
          const copy = Buffer.from(buf);
          copy[100] = copy[100]! ^ 0xff;
          return copy;
        }
        return buf;
      },
      close: () => file.close(),
    };
  }
  override async writeAt(
    tempId: string,
    offset: number,
    source: WriteSource,
    opts?: { sha256?: string; maxBytes?: number; limit?: number },
  ): Promise<WriteResult> {
    const d = this.disk;
    if (d?.hangWrite) await d.hangWrite;
    return super.writeAt(tempId, offset, source, opts);
  }
}

/** Contenido de un blob con cabecera v1 válida (magic + blobId) y relleno aleatorio. */
/**
 * Plazos de E/S de las pruebas. El plazo de una llamada se mide con un temporizador: si el proceso
 * se para (carga del runner de CI, GC) mientras la llamada está en vuelo, el temporizador vence antes
 * de entregar la respuesta del disco y el destino se da por colgado aunque el disco haya respondido.
 * Por eso las pruebas usan un plazo holgado y solo las que simulan un disco colgado o una cola de
 * E/S llena lo acortan (`shortDeadline`). La espera de turno interactiva sí es corta: solo vence
 * cuando una prueba retiene los turnos.
 */
const IO_TIMEOUT_MS = 10_000;
const IO_BUSY_WAIT_MS = 300;
const IO_HANG_TIMEOUT_MS = 300;

function blobBytes(blobId: string, size: number): Buffer {
  const buf = Buffer.alloc(size);
  randomBytes(size).copy(buf);
  buf.fill(0, 0, Math.min(64, size));
  buf.set([0x46, 0x44, 0x52, 0x56, 1, 1, 20, 0]);
  Buffer.from(blobId.replace(/-/g, ''), 'hex').copy(buf, 8);
  return buf;
}

describe.skipIf(!hasDb)('pool de destinos y migración (PostgreSQL)', () => {
  let handle: DbHandle;
  let storage: StorageService;
  let jobs: StorageJobs;
  let io: TargetIo;
  const dirs: string[] = [];
  let primary: string;
  let ownerId: string;
  let rootId: string;
  const contents = new Map<string, Buffer>();

  // Otra sesión (la de un respaldo) que toma el bloqueo de respaldos: su propio pool, así la app
  // conserva sus conexiones también con el pool forzado a 1 (`pnpm test:pool1`).
  let locker: DbHandle;
  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 8 });
    locker = createDb(TEST_DATABASE_URL, { max: 1 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
    await locker?.close();
  });

  async function disk(name: string, device: number, capacity?: number): Promise<string> {
    const dir = await realpath(await mkdtemp(join(tmpdir(), `fd-pool-${name}-`)));
    dirs.push(dir);
    disks.set(dir, {
      device,
      hang: null,
      hangRead: null,
      hangWrite: null,
      eio: false,
      flipReads: 0,
    });
    if (capacity !== undefined || !capacities.has(device))
      setCapacity(device, capacity ?? 10_000_000);
    return dir;
  }

  async function makeService(minFreeBytes = 0, maxBytes = 150e9) {
    io = new TargetIo({ timeoutMs: IO_TIMEOUT_MS, interactiveWaitMs: IO_BUSY_WAIT_MS });
    storage = new StorageService({
      db: handle.db,
      settings: createSettingsStore(handle.db),
      defaults: { root: primary, maxBytes, minFreeBytes },
      activeTemps: () => activeUploadTemps(handle.db),
      backendFactory: (root) => new FakeDisk(root),
      io,
    });
    await storage.init();
    return storage;
  }

  function makeJobs(
    faults?: (step: JobStep, blob: { id: string }) => void | Promise<void>,
    extra: { cancelWaitMs?: number } = {},
  ) {
    jobs = new StorageJobs({
      db: handle.db,
      storage,
      chunkBytes: 1000,
      bytesPerSec: null,
      maintenanceMs: 0,
      rebalanceMinGapBytes: 100,
      faults,
      ...extra,
    });
    return jobs;
  }

  /** «Desenchufa» un disco: el punto de montaje queda vacío (sin marcador). */
  async function unplug(targetId: string) {
    const root = storage.targetInfo(targetId)!.row.rootPath;
    await rename(root, `${root}.gone`);
    await mkdir(root);
    await storage.refresh();
    return async () => {
      await rm(root, { recursive: true });
      await rename(`${root}.gone`, root);
      await storage.refresh();
    };
  }

  /** Espejo de 2 con réplica en `other` para cada versión. */
  async function mirrored(other: string, n = 2) {
    const vs = [];
    for (let i = 0; i < n; i++) vs.push(await putVersion(principalId(), 2000 + i));
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await storage.updateTarget(other, { poolMember: true });
    const job = await runJob('apply');
    expect(job.status).toBe('done');
    for (const v of vs) expect((await locations(v.id)).replicas).toEqual([other]);
    return vs;
  }

  beforeEach(async () => {
    await truncateAll(handle);
    disks.clear();
    capacities.clear();
    contents.clear();
    primary = await disk('principal', 1);
    await makeService();
    makeJobs();
    ownerId = randomUUID();
    rootId = randomUUID();
    await handle.db
      .insert(users)
      .values({ id: ownerId, username: 'dueno', role: 'user', status: 'active' });
    await handle.db.insert(nodes).values({
      id: rootId,
      ownerId,
      type: 'folder',
      encMeta: randomBytes(106),
      wrappedKey: randomBytes(74),
      wrapKind: 'master',
    });
  });
  afterEach(async () => {
    await jobs?.close();
    for (const d of disks.values()) {
      d.hang = null;
      d.hangRead = null;
      d.hangWrite = null;
      d.flipReads = 0;
    }
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  /**
   * Plazo (y espera de turno) cortos para las pruebas que simulan un disco colgado o retienen los
   * turnos de E/S: lo que se espera que venza no responde nunca, así que vence siempre.
   */
  function shortDeadline() {
    io.timeoutMs = IO_HANG_TIMEOUT_MS;
    io.longTimeoutMs = IO_HANG_TIMEOUT_MS * 10;
  }

  function principalId(): string {
    return storage.loadedTargets().find((t) => t.row.rootPath === primary)!.row.id;
  }

  async function addTarget(name: string, device: number, capacity?: number) {
    const dir = await disk(name, device, capacity);
    const row = await storage.createTarget({ name, rootPath: dir });
    return row.id;
  }

  /** Versión completa con su blob escrito en `targetId`. */
  async function putVersion(targetId: string, size = 2500, id = randomUUID()) {
    const nodeId = randomUUID();
    const blobId = randomUUID();
    const data = blobBytes(blobId, size);
    await handle.db.insert(nodes).values({
      id: nodeId,
      ownerId,
      parentId: rootId,
      type: 'file',
      encMeta: randomBytes(106),
      wrappedKey: randomBytes(74),
      wrapKind: 'parent',
    });
    await handle.db.insert(fileVersions).values({
      id,
      nodeId,
      blobId,
      wrappedCvk: randomBytes(74),
      encVmeta: randomBytes(40),
      cipherSize: size,
      storageTargetId: targetId,
      storagePath: objectRelPath(id),
      status: 'complete',
      completedAt: new Date(),
    });
    await handle.db.update(nodes).set({ currentVersionId: id }).where(eq(nodes.id, nodeId));
    const backend = new LocalBackend(storage.targetInfo(targetId)!.row.rootPath);
    await backend.init();
    const temp = await backend.createTemp();
    await backend.writeAt(temp, 0, data);
    await backend.commit(temp, id, size);
    contents.set(id, data);
    return { id, nodeId, blobId, data };
  }

  function pathOf(targetId: string, id: string) {
    return join(storage.targetInfo(targetId)!.row.rootPath, objectRelPath(id));
  }

  async function locations(id: string) {
    const [v] = await handle.db
      .select({ t: fileVersions.storageTargetId })
      .from(fileVersions)
      .where(eq(fileVersions.id, id));
    const reps = await storage.replicasOf(id);
    return { primary: v?.t ?? null, replicas: reps.sort() };
  }

  /** Cada blob: su copia principal y sus réplicas existen y son idénticas al original. */
  async function assertIntact() {
    const rows = await handle.db.select().from(fileVersions);
    for (const v of rows) {
      const want = contents.get(v.id)!;
      expect(await readFile(pathOf(v.storageTargetId, v.id)), `principal ${v.id}`).toEqual(want);
      for (const r of await storage.replicasOf(v.id)) {
        expect(await readFile(pathOf(r, v.id)), `réplica ${v.id}`).toEqual(want);
      }
    }
  }

  /** Ningún archivo de objeto sin fila que lo use (tras vaciar la cola de borrado). */
  async function assertNoOrphans() {
    await storage.processDeletions();
    for (const t of storage.loadedTargets()) {
      const files: string[] = [];
      const walk = async (dir: string) => {
        for (const e of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
          if (e.isDirectory()) await walk(join(dir, e.name));
          else files.push(e.name);
        }
      };
      await walk(join(t.row.rootPath, 'objects'));
      for (const f of files) {
        expect(await storage.isLive(t.row.id, f), `huérfano ${f} en ${t.row.name}`).toBe(true);
      }
    }
  }

  async function runJob(kind: 'apply' | 'rebalance' | 'verify', params: object = {}) {
    const row = await jobs.start(kind, kind === 'apply' ? { drain: [], ...params } : params, null);
    await jobs.idle();
    return (await jobs.get(row.id))!;
  }

  // --- Modos ------------------------------------------------------------------------------------

  it('repartir (por defecto): cada reserva va al miembro con más espacio útil', async () => {
    const big = await addTarget('grande', 2, 50_000_000);
    await addTarget('aislado', 3, 90_000_000).then((id) =>
      storage.updateTarget(id, { poolMember: false }),
    );
    const chosen = await storage.chooseTarget(1000);
    expect(chosen).toBe(big);
    expect((await storage.getPool()).mode).toBe('spread');
  });

  it('llenar en orden: el de mayor prioridad hasta que no cabe, luego el siguiente', async () => {
    const second = await addTarget('segundo', 2, 50_000_000);
    await storage.setPool({ mode: 'fill', copies: 2 });
    await storage.updateTarget(principalId(), { priority: 10 });
    expect(await storage.chooseTarget(1000)).toBe(principalId());
    // El primero se llena (menos del mínimo útil): pasa al segundo.
    setCapacity(1, 500);
    expect(await storage.chooseTarget(1000)).toBe(second);
  });

  it('aislado: nunca recibe escrituras nuevas; sin miembros, `unavailable`', async () => {
    await storage.updateTarget(principalId(), { poolMember: false });
    await expect(storage.chooseTarget(10)).rejects.toMatchObject({ code: 'unavailable' });
  });

  it('espejo: réplicas verificadas en otro sistema de archivos; al volver a repartir se quitan', async () => {
    const mirrorSame = await addTarget('mismo-disco', 1);
    const other = await addTarget('otro', 2);
    const v1 = await putVersion(principalId());
    const v2 = await putVersion(principalId(), 64);
    const plan = await jobs.plan({
      mode: 'mirror',
      copies: 2,
      members: [principalId(), mirrorSame, other],
      drain: [],
    });
    expect(plan).toMatchObject({ ok: true, copies: { blobs: 2 } });
    expect(plan.warnings).toContain('same_filesystem');
    const row = await jobs.apply(
      { mode: 'mirror', copies: 2, members: [principalId(), mirrorSame, other], drain: [] },
      null,
    );
    await jobs.idle();
    const done = (await jobs.get(row.id))!;
    expect(done.status).toBe('done');
    // La réplica va al otro disco (no al mismo sistema de archivos que la principal).
    expect(await locations(v1.id)).toEqual({ primary: principalId(), replicas: [other] });
    expect(await locations(v2.id)).toEqual({ primary: principalId(), replicas: [other] });
    const [h] = await handle.db.select().from(blobHashes).where(eq(blobHashes.objectId, v1.id));
    expect(h!.sha256).toBe(sha(v1.data));
    expect(await storage.missingCopies()).toBe(0);
    await assertIntact();
    const described = await storage.describe();
    expect(described.pool).toMatchObject({
      mode: 'mirror',
      copies: 2,
      degraded: false,
      missingCopies: 0,
    });
    expect(described.targets.find((t) => t.id === other)!.replicaBytes).toBe(2500 + 64);
    // Cuota y tope global no cuentan las réplicas.
    expect(await storage.userUsage(ownerId)).toBe(2500 + 64);
    expect(await storage.globalUsage()).toBe(2500 + 64);

    // Vuelta a repartir: sobran las réplicas y se borran; la principal queda.
    await jobs.apply(
      { mode: 'spread', copies: 2, members: [principalId(), mirrorSame, other], drain: [] },
      null,
    );
    await jobs.idle();
    expect(await locations(v1.id)).toEqual({ primary: principalId(), replicas: [] });
    await storage.processDeletions();
    expect(existsSync(pathOf(other, v1.id))).toBe(false);
    await assertIntact();
    await assertNoOrphans();
  });

  it('borrar una versión replicada encola también sus réplicas (disparador)', async () => {
    const other = await addTarget('otro', 2);
    const v = await putVersion(principalId());
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await runJob('apply');
    expect((await locations(v.id)).replicas).toEqual([other]);
    await handle.db.delete(fileVersions).where(eq(fileVersions.id, v.id));
    expect(await handle.db.select().from(blobReplicas)).toEqual([]);
    expect(await handle.db.select().from(blobHashes)).toEqual([]);
    await storage.processDeletions();
    expect(existsSync(pathOf(other, v.id))).toBe(false);
  });

  // --- Vaciar un destino (migración) -------------------------------------------------------------

  it('vaciar un destino: copia verificada, cambio en la BD y borrado de la copia antigua', async () => {
    const b1 = await addTarget('nuevo1', 2);
    const b2 = await addTarget('nuevo2', 3);
    const vs = [];
    for (let i = 0; i < 5; i++) vs.push(await putVersion(principalId(), 1500 + i * 700));
    const plan = await jobs.plan({
      mode: 'spread',
      copies: 2,
      members: [b1, b2],
      drain: [principalId()],
    });
    expect(plan).toMatchObject({ ok: true, moves: { blobs: 5 } });
    await jobs.apply(
      { mode: 'spread', copies: 2, members: [b1, b2], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    const job = (await jobs.current())!;
    expect(job.status).toBe('done');
    expect(job.stats).toMatchObject({ moved: 5, failed: 0 });
    for (const v of vs) expect([b1, b2]).toContain((await locations(v.id)).primary);
    const p = (
      await handle.db.select().from(storageTargets).where(eq(storageTargets.id, principalId()))
    )[0]!;
    expect(p).toMatchObject({ status: 'retired', poolMember: false });
    await assertIntact();
    await assertNoOrphans();
    for (const v of vs) expect(existsSync(pathOf(principalId(), v.id))).toBe(false);
    // Nada nuevo va al retirado.
    expect([b1, b2]).toContain(await storage.chooseTarget(100));
  });

  it('un respaldo en curso pausa el borrado de la copia antigua', async () => {
    const b1 = await addTarget('nuevo', 2);
    const v = await putVersion(principalId());
    // Con el bloqueo exclusivo del respaldo tomado (como durante un respaldo), la cola espera.
    const reserved = await locker.sql.reserve();
    try {
      await reserved`select pg_advisory_lock(${BACKUP_GATE_LOCK})`;
      await jobs.apply({ mode: 'spread', copies: 2, members: [b1], drain: [principalId()] }, null);
      await jobs.idle();
      expect(await storage.processDeletions()).toBe(0);
      expect(existsSync(pathOf(principalId(), v.id))).toBe(true);
    } finally {
      await reserved`select pg_advisory_unlock_all()`;
      reserved.release();
    }
    await storage.processDeletions();
    expect(existsSync(pathOf(principalId(), v.id))).toBe(false);
  });

  it('lo que se completa en el destino a vaciar durante el trabajo se mueve en otra pasada', async () => {
    const dest = await addTarget('destino', 2);
    await putVersion(principalId(), 2000, 'ffffffff-0000-4000-8000-000000000001');
    let added = false;
    makeJobs(async (s) => {
      if (s === 'cursor' && !added) {
        added = true;
        // Una subida que termina ahora con un id ya pasado por el cursor.
        await putVersion(principalId(), 1800, '00000000-0000-4000-8000-000000000001');
      }
    });
    await jobs.apply({ mode: 'spread', copies: 2, members: [dest], drain: [principalId()] }, null);
    await jobs.idle();
    for (const v of await handle.db.select().from(fileVersions))
      expect(v.storageTargetId).toBe(dest);
    await assertIntact();
    await assertNoOrphans();
  });

  const STEPS: JobStep[] = ['inflight', 'copied', 'committed', 'verified', 'switched', 'cursor'];
  it.each(STEPS)(
    'caída del proceso en el paso «%s»: al reanudar termina sin perder nada',
    async (step) => {
      const dest = await addTarget('destino', 2);
      const vs = [];
      for (let i = 0; i < 3; i++) vs.push(await putVersion(principalId(), 3000 + i));
      let crashed = false;
      makeJobs((s) => {
        if (s === step && !crashed) {
          crashed = true;
          throw new SimulatedCrash(s);
        }
      });
      const row = await jobs.apply(
        { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
        null,
      );
      await jobs.idle();
      expect(crashed).toBe(true);
      // «Caído»: el trabajo sigue `running` y cada blob tiene al menos su copia en la BD íntegra.
      expect((await jobs.get(row.id))!.status).toBe('running');
      await assertIntact();
      // Proceso nuevo: retoma.
      await jobs.close();
      makeJobs();
      await jobs.resumeInterrupted();
      await jobs.idle();
      const done = (await jobs.get(row.id))!;
      expect(done.status).toBe('done');
      expect(done.inflight).toBeNull();
      for (const v of vs) expect((await locations(v.id)).primary).toBe(dest);
      await assertIntact();
      await assertNoOrphans();
    },
  );

  it.each(['inflight', 'copied', 'committed', 'verified', 'switched'] as JobStep[])(
    'caída en «%s» al crear una réplica: al reanudar queda el espejo completo',
    async (step) => {
      const other = await addTarget('otro', 2);
      const v = await putVersion(principalId());
      await storage.setPool({ mode: 'mirror', copies: 2 });
      let crashed = false;
      makeJobs((s) => {
        if (s === step && !crashed) {
          crashed = true;
          throw new SimulatedCrash(s);
        }
      });
      const row = await jobs.start('apply', { drain: [] }, null);
      await jobs.idle();
      await assertIntact();
      await jobs.close();
      makeJobs();
      await jobs.resumeInterrupted();
      await jobs.idle();
      expect((await jobs.get(row.id))!.status).toBe('done');
      expect(await locations(v.id)).toEqual({ primary: principalId(), replicas: [other] });
      await assertIntact();
      await assertNoOrphans();
    },
  );

  it('cancelar: se detiene tras el blob en curso, limpia la copia a medias y nada se pierde', async () => {
    const dest = await addTarget('destino', 2);
    for (let i = 0; i < 6; i++) await putVersion(principalId(), 4000);
    let row: { id: string } | null = null;
    let n = 0;
    makeJobs((s) => {
      if (s === 'copied' && ++n === 3 && row) void jobs.cancel(row.id);
    });
    row = await jobs.apply(
      { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    await new Promise((r) => setTimeout(r, 50));
    const done = (await jobs.get(row.id))!;
    expect(done.status).toBe('cancelled');
    expect(done.inflight).toBeNull();
    await assertIntact();
    await assertNoOrphans();
  });

  it('nunca dos trabajos a la vez; el automático cede ante el del admin', async () => {
    const dest = await addTarget('destino', 2);
    await addTarget('espejo', 3);
    for (let i = 0; i < 3; i++) await putVersion(principalId(), 3000);
    await storage.setPool({ mode: 'mirror', copies: 2 });
    makeJobs(async (s) => {
      if (s === 'copied') await new Promise((r) => setTimeout(r, 200));
    });
    await jobs.start('apply', { drain: [], auto: true }, null);
    await expect(jobs.start('verify', {}, null)).rejects.toMatchObject({ code: 'job_running' });
    const adminId = randomUUID();
    await handle.db
      .insert(users)
      .values({ id: adminId, username: 'admin', role: 'admin', status: 'active' });
    const row = await jobs.apply(
      { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
      adminId,
    );
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    await assertIntact();
    const all = await handle.db.select().from(storageJobs);
    expect(all.filter((j) => j.status === 'cancelled')).toHaveLength(1);
  });

  // --- Destino que desaparece o se cuelga --------------------------------------------------------

  it('el destino desaparece a mitad (desenchufado): el trabajo espera y sigue al volver', async () => {
    const dest = await addTarget('usb', 2);
    const destRoot = storage.targetInfo(dest)!.row.rootPath;
    for (let i = 0; i < 4; i++) await putVersion(principalId(), 2000);
    let n = 0;
    makeJobs((s) => {
      // Tras mover el primero, el disco «se desconecta» (el punto de montaje queda vacío).
      if (s === 'cursor' && ++n === 1) {
        return rename(destRoot, `${destRoot}.gone`).then(() => mkdir(destRoot)) as unknown as void;
      }
    });
    const row = await jobs.apply(
      { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    const waiting = (await jobs.get(row.id))!;
    expect(waiting.status).toBe('waiting');
    expect(waiting.errorCode).toBe('target_unavailable');
    expect(storage.isAvailable(dest)).toBe(false);
    // Lo que quedó en el origen sigue allí y legible; lo movido está en el disco desconectado.
    const rows = await handle.db.select().from(fileVersions);
    for (const v of rows.filter((r) => r.storageTargetId === principalId())) {
      expect(await readFile(pathOf(principalId(), v.id))).toEqual(contents.get(v.id));
    }
    // Sin el disco, un mantenimiento no avanza (y no escribe en el punto de montaje vacío).
    await jobs.maintenance();
    await jobs.idle();
    expect(existsSync(join(destRoot, 'objects'))).toBe(false);
    // Vuelve el disco.
    await rm(destRoot, { recursive: true });
    await rename(`${destRoot}.gone`, destRoot);
    await storage.refresh();
    await jobs.maintenance();
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    for (const v of await handle.db.select().from(fileVersions))
      expect(v.storageTargetId).toBe(dest);
    await assertIntact();
    await assertNoOrphans();
  });

  it('origen colgado (fs lento): plazo, destino «io_timeout» y sin bloquear el resto', async () => {
    const dest = await addTarget('destino', 2);
    for (let i = 0; i < 2; i++) await putVersion(principalId(), 2000);
    shortDeadline();
    let release!: () => void;
    disks.get(primary)!.hang = new Promise<void>((r) => (release = r));
    const row = await jobs.apply(
      { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('waiting');
    const described = await storage.describe();
    expect(described.targets.find((t) => t.id === principalId())).toMatchObject({
      available: false,
      problem: 'io_timeout',
    });
    // El otro destino sigue funcionando.
    expect(await storage.chooseTarget(10)).toBe(dest);
    // El disco responde: vuelve y el trabajo termina.
    disks.get(primary)!.hang = null;
    release();
    // La llamada colgada termina cuando el disco responde (E/S real): se espera a eso, no un tiempo fijo.
    await vi.waitFor(() => expect(io.isStuck(principalId())).toBe(false), { timeout: 10_000 });
    await storage.refresh();
    await jobs.maintenance();
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    await assertIntact();
    await assertNoOrphans();
  });

  it('origen con error de E/S y réplica sana: se vacía copiando desde la réplica', async () => {
    const other = await addTarget('otro', 2);
    const third = await addTarget('tercero', 3);
    const v = await putVersion(principalId());
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await runJob('apply');
    expect((await locations(v.id)).replicas).toEqual([other]);
    // La réplica en `other` es la que queda; el principal se vacía hacia `third`.
    disks.get(primary)!.eio = true;
    await jobs.apply(
      { mode: 'mirror', copies: 2, members: [other, third], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    const loc = await locations(v.id);
    expect(loc.primary).toBe(other); // promovida tras comprobar su resumen
    expect(loc.replicas).toEqual([third]);
    disks.get(primary)!.eio = false;
    await assertIntact();
  });

  // --- Lecturas en espejo y reparación ---------------------------------------------------------

  it('espejo: si falta la copia principal se lee la réplica y se repara la principal', async () => {
    const other = await addTarget('otro', 2);
    const v = await putVersion(principalId());
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await runJob('apply');
    await rm(pathOf(principalId(), v.id));
    const located = await storage.locate({
      kind: 'version',
      id: v.id,
      targetId: principalId(),
      size: v.data.length,
      blobId: v.blobId,
    });
    expect(located.targetId).toBe(other);
    expect(storage.pendingBadCopies()).toHaveLength(1);
    await jobs.maintenance();
    expect(await readFile(pathOf(principalId(), v.id))).toEqual(v.data);
    expect(storage.pendingBadCopies()).toHaveLength(0);
    // Y la lectura vuelve a la principal.
    expect(
      (
        await storage.locate({
          kind: 'version',
          id: v.id,
          targetId: principalId(),
          size: v.data.length,
          blobId: v.blobId,
        })
      ).targetId,
    ).toBe(principalId());
  });

  it('espejo: una cabecera cambiada se detecta al leer y se repara', async () => {
    const other = await addTarget('otro', 2);
    const v = await putVersion(principalId());
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await runJob('apply');
    const bad = Buffer.from(v.data);
    bad[10] = bad[10]! ^ 0xff;
    await writeFile(pathOf(other, v.id), bad);
    // Primero la principal, que está bien.
    expect(
      (
        await storage.locate({
          kind: 'version',
          id: v.id,
          targetId: principalId(),
          size: v.data.length,
          blobId: v.blobId,
        })
      ).targetId,
    ).toBe(principalId());
    await writeFile(pathOf(principalId(), v.id), bad);
    await writeFile(pathOf(other, v.id), v.data);
    const located = await storage.locate({
      kind: 'version',
      id: v.id,
      targetId: principalId(),
      size: v.data.length,
      blobId: v.blobId,
    });
    expect(located.targetId).toBe(other);
    await jobs.maintenance();
    expect(await readFile(pathOf(principalId(), v.id))).toEqual(v.data);
  });

  it('verificar: detecta una copia corrupta (mismo tamaño) con el resumen guardado y la repara', async () => {
    const other = await addTarget('otro', 2);
    const v = await putVersion(principalId(), 5000);
    const lone = await putVersion(principalId(), 3000);
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await runJob('apply');
    // Bit podrido en medio de la réplica.
    const rotten = Buffer.from(v.data);
    rotten[4000] = rotten[4000]! ^ 0x01;
    await writeFile(pathOf(other, v.id), rotten);
    const job = await runJob('verify');
    expect(job.status).toBe('done');
    expect(job.stats).toMatchObject({ repaired: 1, unrepaired: 0 });
    expect(await readFile(pathOf(other, v.id))).toEqual(v.data);
    const [t] = await handle.db.select().from(storageTargets).where(eq(storageTargets.id, other));
    expect(t!.lastVerifiedAt).not.toBeNull();
    expect(t!.lastVerify).toMatchObject({ checked: 2, corrupt: 1, repaired: 1 });
    const described = await storage.describe();
    expect(described.targets.find((x) => x.id === other)!.lastVerify).toMatchObject({
      repaired: 1,
    });
    // Copia única sin réplica corrupta: se informa, no se puede reparar.
    await handle.db.delete(blobReplicas).where(eq(blobReplicas.objectId, lone.id));
    const r2 = Buffer.from(lone.data);
    r2[2000] = r2[2000]! ^ 0x01;
    await writeFile(pathOf(principalId(), lone.id), r2);
    const job2 = await runJob('verify', { targetId: principalId() });
    expect(job2.stats).toMatchObject({ unrepaired: 1 });
  });

  // --- Reequilibrio ----------------------------------------------------------------------------

  it('reequilibrar (repartir): mueve de lo más lleno a lo más vacío hasta igualar', async () => {
    setCapacity(1, 40_000);
    const empty = await addTarget('vacio', 2, 40_000);
    for (let i = 0; i < 8; i++) await putVersion(principalId(), 3000);
    const job = await runJob('rebalance');
    expect(job.status).toBe('done');
    const rows = await handle.db.select().from(fileVersions);
    const onEmpty = rows.filter((r) => r.storageTargetId === empty).length;
    expect(onEmpty).toBeGreaterThanOrEqual(3);
    expect(onEmpty).toBeLessThanOrEqual(5);
    await assertIntact();
    await assertNoOrphans();
  });

  it('reequilibrar (llenar en orden): sube al de mayor prioridad lo que quepa', async () => {
    const first = await addTarget('primero', 2, 1_000_000);
    await storage.setPool({ mode: 'fill', copies: 2 });
    await storage.updateTarget(first, { priority: 5 });
    for (let i = 0; i < 3; i++) await putVersion(principalId(), 2000);
    await runJob('rebalance');
    for (const v of await handle.db.select().from(fileVersions))
      expect(v.storageTargetId).toBe(first);
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await expect(jobs.start('rebalance', {}, null)).rejects.toMatchObject({
      code: 'rebalance_mirror',
    });
  });

  // --- Tope global y espacio libre ---------------------------------------------------------------

  it('tope global = bytes lógicos (sin réplicas); mínimo libre por sistema de archivos', async () => {
    await truncateAll(handle);
    disks.clear();
    capacities.clear();
    primary = await disk('principal', 1, 100_000);
    await makeService(20_000, 10_000);
    makeJobs();
    await handle.db
      .insert(users)
      .values({ id: ownerId, username: 'dueno', role: 'user', status: 'active' });
    await handle.db.insert(nodes).values({
      id: rootId,
      ownerId,
      type: 'folder',
      encMeta: randomBytes(106),
      wrappedKey: randomBytes(74),
      wrapKind: 'master',
    });
    const sameFs = await addTarget('mismo', 1, 100_000);
    const other = await addTarget('otro', 2, 100_000);
    await putVersion(principalId(), 6000);
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await runJob('apply');
    expect(await storage.globalUsage()).toBe(6000);
    // Con la réplica, el tope (10 000 lógicos) admite otros 4000, no 0.
    await handle.db
      .transaction(async (tx) => {
        await expect(
          storage.reserve(tx, { userId: ownerId, bytes: 4000, objectId: randomUUID() }),
        ).resolves.toBeTruthy();
        tx.rollback();
      })
      .catch(() => undefined);
    await handle.db
      .transaction(async (tx) => {
        await expect(
          storage.reserve(tx, { userId: ownerId, bytes: 4001, objectId: randomUUID() }),
        ).rejects.toMatchObject({ code: 'insufficient_storage' });
      })
      .catch(() => undefined);
    // Mínimo libre: dos destinos del mismo disco comparten espacio (el útil no se duplica).
    const cands = await storage.placementCandidates({ members: true });
    const a = cands.find((c) => c.id === principalId())!;
    const s2 = cands.find((c) => c.id === sameFs)!;
    expect(a.headroom).toBe(s2.headroom);
    const described = await storage.describe();
    // usable = (headroom disco1 + headroom disco2) / 2
    const o = cands.find((c) => c.id === other)!;
    expect(described.pool.usableBytes).toBe(Math.floor((a.headroom + o.headroom) / 2));
    // Una réplica que dejaría el disco por debajo del mínimo no se crea.
    setCapacity(2, 25_000);
    const v2 = await putVersion(principalId(), 6000);
    const job = await runJob('apply');
    expect(job.status).toBe('done');
    expect((await locations(v2.id)).replicas).toEqual([]);
    // El espejo queda degradado (se ve en el panel) hasta que haya sitio.
    expect((await storage.describe()).pool).toMatchObject({ degraded: true, missingCopies: 1 });
  });

  it('plan: espejo sin sistemas de archivos suficientes, a vaciar dentro del pool y sin espacio', async () => {
    const same = await addTarget('mismo', 1);
    const tiny = await addTarget('diminuto', 2, 1000);
    await putVersion(principalId(), 5000);
    expect(
      (await jobs.plan({ mode: 'mirror', copies: 2, members: [principalId(), same], drain: [] }))
        .errors,
    ).toContain('mirror_needs_filesystems');
    expect(
      (
        await jobs.plan({
          mode: 'spread',
          copies: 2,
          members: [principalId()],
          drain: [principalId()],
        })
      ).errors,
    ).toContain('drain_is_member');
    expect(
      (await jobs.plan({ mode: 'spread', copies: 2, members: [tiny], drain: [principalId()] }))
        .errors,
    ).toContain('insufficient_space');
    expect(
      (await jobs.plan({ mode: 'spread', copies: 2, members: [randomUUID()], drain: [] })).errors,
    ).toContain('unknown_target');
    await expect(
      jobs.apply({ mode: 'mirror', copies: 2, members: [principalId(), same], drain: [] }, null),
    ).rejects.toMatchObject({ code: 'mirror_needs_filesystems' });
  });

  // --- Respaldos -------------------------------------------------------------------------------

  // --- Revisión del PR #22: nunca quitar copias sin comprobar las que quedan (H1) ---------------

  it('H1-A: espejo A+B, A se desconecta y se aplica repartir solo con B: la réplica de B se queda', async () => {
    const other = await addTarget('otro', 2);
    const vs = await mirrored(other);
    const replug = await unplug(principalId());
    const row = await jobs.apply({ mode: 'spread', copies: 2, members: [other], drain: [] }, null);
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    for (const v of vs) {
      expect((await locations(v.id)).replicas).toEqual([other]);
      expect(await readFile(pathOf(other, v.id))).toEqual(v.data);
    }
    await storage.processDeletions();
    for (const v of vs) expect(existsSync(pathOf(other, v.id))).toBe(true);
    await replug();
    await assertIntact();
    await assertNoOrphans();
  });

  it('H1-B: falta el archivo de la principal y se pasa a repartir: la réplica no se borra y la principal se repara', async () => {
    const other = await addTarget('otro', 2);
    const [v] = await mirrored(other, 1);
    await rm(pathOf(principalId(), v!.id));
    // Sin la reparación inmediata (como si aún no hubiera podido hacerse).
    storage.onBadCopy = null;
    // Una lectura usa la réplica (y anota la principal como mala).
    const located = await storage.locate({
      kind: 'version',
      id: v!.id,
      targetId: principalId(),
      size: v!.data.length,
      blobId: v!.blobId,
    });
    expect(located.targetId).toBe(other);
    await jobs.apply(
      { mode: 'spread', copies: 2, members: [principalId(), other], drain: [] },
      null,
    );
    await jobs.idle();
    expect((await locations(v!.id)).replicas).toEqual([other]);
    await storage.processDeletions();
    expect(await readFile(pathOf(other, v!.id))).toEqual(v!.data);
    // El mantenimiento repara la principal desde la réplica.
    await jobs.maintenance();
    await jobs.idle();
    expect(await readFile(pathOf(principalId(), v!.id))).toEqual(v!.data);
    // Con la principal sana, aplicar otra vez sí quita la réplica que sobra.
    await jobs.apply(
      { mode: 'spread', copies: 2, members: [principalId(), other], drain: [] },
      null,
    );
    await jobs.idle();
    expect((await locations(v!.id)).replicas).toEqual([]);
    await assertIntact();
    await assertNoOrphans();
  });

  it('H1-C: trabajo automático con B desconectado a mitad: B sigue siendo miembro y no pierde sus réplicas', async () => {
    const other = await addTarget('otro', 2);
    const vs = await mirrored(other, 3);
    let n = 0;
    let replug: (() => Promise<void>) | null = null;
    makeJobs(async (step) => {
      if (step === 'cursor' && ++n === 1) replug = await unplug(other);
    });
    const row = await jobs.start('apply', { drain: [], auto: true }, null);
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    for (const v of vs) expect((await locations(v.id)).replicas).toEqual([other]);
    await storage.processDeletions();
    await replug!();
    await storage.processDeletions();
    await assertIntact();
    await assertNoOrphans();
  });

  it('H1-D: un disco del espejo pasa a solo lectura o retirado sin sitio para sustitutos: sus réplicas se quedan', async () => {
    const other = await addTarget('otro', 2);
    const vs = await mirrored(other);
    // Solo lectura: deja de ser miembro activo, pero sus réplicas no se quitan solas.
    await storage.updateTarget(other, { status: 'read_only' });
    expect((await runJob('apply')).status).toBe('done');
    for (const v of vs) expect((await locations(v.id)).replicas).toEqual([other]);
    // Retirado y sin otro disco donde poner la segunda copia: tampoco. El trabajo queda en
    // espera (quedan copias en el destino retirado) en vez de terminar como si nada.
    await storage.updateTarget(other, { status: 'retired' });
    const row = await jobs.start('apply', { drain: [] }, null);
    await jobs.idle();
    const waiting = (await jobs.get(row.id))!;
    expect(waiting).toMatchObject({ status: 'waiting', errorCode: 'drain_pending' });
    for (const v of vs) expect((await locations(v.id)).replicas).toEqual([other]);
    await storage.processDeletions();
    await assertIntact();
    // Con un tercer disco, la copia se pone allí y entonces sí se quita la del retirado.
    const third = await addTarget('tercero', 3);
    await storage.updateTarget(third, { poolMember: true });
    await jobs.resumeInterrupted();
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    for (const v of vs) expect((await locations(v.id)).replicas).toEqual([third]);
    await assertIntact();
    await assertNoOrphans();
  });

  // --- Referencia SHA-256 (M1) -----------------------------------------------------------------

  it('M1: sin resumen guardado, una lectura pasajera mala no se convierte en copia ni en referencia', async () => {
    const other = await addTarget('otro', 2);
    const v = await putVersion(principalId(), 3000);
    // La primera lectura del origen trae un byte cambiado; la segunda, no: no coinciden.
    disks.get(primary)!.flipReads = 1;
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await storage.updateTarget(other, { poolMember: true });
    const job = await runJob('apply');
    expect(jobs.toWire(job).stats.copied).toBe(0);
    expect(await storage.storedHash(v.id)).toBeNull();
    expect((await locations(v.id)).replicas).toEqual([]);
    // En el siguiente intento, con lecturas buenas, la referencia sale de dos lecturas iguales.
    const again = await runJob('apply');
    expect(jobs.toWire(again).stats.copied).toBe(1);
    expect(await storage.storedHash(v.id)).toBe(sha(v.data));
    await assertIntact();
  });

  it('M1: verificar sin resumen guardado fija la referencia solo con dos lecturas que coinciden', async () => {
    const lone = await putVersion(principalId(), 3000);
    // Copia única: la primera lectura pasajera mala no coincide con la segunda.
    disks.get(primary)!.flipReads = 1;
    const j1 = await runJob('verify');
    expect(jobs.toWire(j1).stats.repaired).toBe(0);
    expect(await storage.storedHash(lone.id)).toBeNull();
    const j2 = await runJob('verify');
    expect(j2.status).toBe('done');
    expect(await storage.storedHash(lone.id)).toBe(sha(lone.data));
    // Dos copias distintas sin referencia: no se sabe cuál vale, no se repara ninguna.
    const other = await addTarget('otro', 2);
    const v = await putVersion(principalId(), 2000);
    const bad = Buffer.from(v.data);
    bad[1500] = bad[1500]! ^ 1;
    await mkdir(join(pathOf(other, v.id), '..'), { recursive: true });
    await writeFile(pathOf(other, v.id), bad);
    await handle.db
      .insert(blobReplicas)
      .values({ objectId: v.id, storageTargetId: other, kind: 'version', size: 2000 });
    const j3 = await runJob('verify');
    expect(j3.stats).toMatchObject({ repaired: 0, unrepaired: 2 });
    expect(await readFile(pathOf(principalId(), v.id))).toEqual(v.data);
    expect(await storage.storedHash(v.id)).toBeNull();
  });

  it('M1: el resumen de un blob recién publicado se calcula en segundo plano', async () => {
    const v = await putVersion(principalId(), 4000);
    storage.queueHash(principalId(), v.id, 4000);
    await storage.hashesIdle();
    expect(await storage.storedHash(v.id)).toBe(sha(v.data));
  });

  // --- TargetIo (M2) ---------------------------------------------------------------------------

  it('M2: cancelar con un disco colgado no espera a que responda; la copia a medias se limpia después', async () => {
    const dest = await addTarget('destino', 2);
    for (let i = 0; i < 2; i++) await putVersion(principalId(), 3000);
    let release!: () => void;
    let hung!: () => void;
    const reached = new Promise<void>((r) => (hung = r));
    makeJobs(
      (step) => {
        if (step === 'inflight') {
          disks.get(primary)!.hangRead = new Promise<void>((r) => (release = r));
          hung();
        }
      },
      { cancelWaitMs: 50 },
    );
    const row = await jobs.apply(
      { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
      null,
    );
    await reached;
    await new Promise((r) => setTimeout(r, 30));
    const t0 = Date.now();
    const cancelled = await jobs.cancel(row.id);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(cancelled!.status).toBe('cancelled');
    disks.get(primary)!.hangRead = null;
    release();
    await jobs.idle();
    // Cada blob sigue en su sitio (nada cambió de destino tras cancelar).
    for (const v of await handle.db.select().from(fileVersions))
      expect(v.storageTargetId).toBe(principalId());
    await jobs.maintenance();
    expect((await jobs.get(row.id))!.inflight).toBeNull();
    await assertIntact();
    await assertNoOrphans();
  });

  it('M2: una escritura colgada en el destino vence, lo marca «no responde» y el trabajo espera', async () => {
    const dest = await addTarget('destino', 2);
    await putVersion(principalId(), 3000);
    shortDeadline();
    let release!: () => void;
    disks.get(storage.targetInfo(dest)!.row.rootPath)!.hangWrite = new Promise<void>(
      (r) => (release = r),
    );
    const row = await jobs.apply(
      { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('waiting');
    expect(io.isStuck(dest)).toBe(true);
    disks.get(storage.targetInfo(dest)!.row.rootPath)!.hangWrite = null;
    release();
    // La llamada colgada termina cuando el disco responde (E/S real): se espera a eso, no un tiempo fijo.
    await vi.waitFor(() => expect(io.isStuck(dest)).toBe(false), { timeout: 10_000 });
    await storage.refresh();
    await jobs.maintenance();
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    await assertIntact();
    await assertNoOrphans();
  });

  it('M2: una ruta montada que no responde sale «no responde» en el asistente', async () => {
    const mount = await disk('montado', 2);
    const quick = new TargetIo({ timeoutMs: 100 });
    const s2 = new StorageService({
      db: handle.db,
      settings: createSettingsStore(handle.db),
      defaults: { root: primary, maxBytes: 150e9, minFreeBytes: 0 },
      backendFactory: (root) => new FakeDisk(root),
      mounts: { lento: mount },
      io: quick,
    });
    await s2.init();
    let release!: () => void;
    await quick
      .run('mount:lento', () => new Promise<void>((r) => (release = r)))
      .catch(() => undefined);
    expect((await s2.candidates())[0]!.state).toBe('not_responding');
    release();
    await new Promise((r) => setTimeout(r, 10));
    expect((await s2.candidates())[0]!.state).toBe('ready');
  });

  // --- Lows ------------------------------------------------------------------------------------

  it('L1: una subida en curso en el destino a vaciar deja el trabajo en espera hasta moverla', async () => {
    const dest = await addTarget('destino', 2);
    await putVersion(principalId(), 2000);
    const pending = await putVersion(principalId(), 1500);
    await handle.db
      .update(fileVersions)
      .set({ status: 'uploading', completedAt: null })
      .where(eq(fileVersions.id, pending.id));
    const row = await jobs.apply(
      { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    const waiting = (await jobs.get(row.id))!;
    expect(waiting.status).toBe('waiting');
    expect(waiting.errorCode).toBe('drain_pending');
    expect(jobs.toWire(waiting).stats.remaining).toBe(1);
    const described = await storage.describe();
    expect(described.targets.find((t) => t.id === principalId())).toMatchObject({
      status: 'retired',
      draining: true,
    });
    // La subida termina (en el destino retirado) y el trabajo, al retomarse, la mueve.
    await handle.db
      .update(fileVersions)
      .set({ status: 'complete', completedAt: new Date() })
      .where(eq(fileVersions.id, pending.id));
    await jobs.resumeInterrupted();
    await jobs.idle();
    const done = (await jobs.get(row.id))!;
    expect(done.status).toBe('done');
    expect(jobs.toWire(done).stats.remaining).toBe(0);
    for (const v of await handle.db.select().from(fileVersions))
      expect(v.storageTargetId).toBe(dest);
    await storage.processDeletions();
    expect((await storage.describe()).targets.find((t) => t.id === principalId())!.draining).toBe(
      false,
    );
    await assertIntact();
    await assertNoOrphans();
  });

  it('L2/LA: con un respaldo en curso no se borra nada: una copia previa idéntica se adopta y una distinta se sustituye sin borrarla antes', async () => {
    const dest = await addTarget('destino', 2);
    const same = await putVersion(principalId(), 2000);
    const differs = await putVersion(principalId(), 2100);
    // Copias previas del mismo objeto en el destino, pendientes de borrar: una idéntica y otra no.
    const rotten = Buffer.from(differs.data);
    rotten[1500] = rotten[1500]! ^ 1;
    for (const [v, data] of [
      [same, Buffer.from(same.data)],
      [differs, rotten],
    ] as const) {
      await mkdir(join(pathOf(dest, v.id), '..'), { recursive: true });
      await writeFile(pathOf(dest, v.id), data);
      await handle.db.insert(blobDeletions).values({ storageTargetId: dest, objectId: v.id });
    }
    const reserved = await locker.sql.reserve();
    let row;
    try {
      await reserved`select pg_advisory_lock(${BACKUP_GATE_LOCK})`;
      // En todo momento hay un archivo en el destino (nunca se borra antes de comprobar).
      makeJobs(() => {
        expect(existsSync(pathOf(dest, same.id))).toBe(true);
        expect(existsSync(pathOf(dest, differs.id))).toBe(true);
      });
      row = await jobs.apply(
        { mode: 'spread', copies: 2, members: [dest], drain: [principalId()] },
        null,
      );
      await jobs.idle();
      const done = (await jobs.get(row.id))!;
      expect(done.status).toBe('done');
      expect(jobs.toWire(done).stats.adopted).toBe(1);
      expect(await readFile(pathOf(dest, same.id))).toEqual(same.data);
      expect(await readFile(pathOf(dest, differs.id))).toEqual(differs.data);
      expect(
        (await handle.db.select().from(blobDeletions)).filter((d) => d.storageTargetId === dest),
      ).toEqual([]);
    } finally {
      await reserved`select pg_advisory_unlock_all()`;
      reserved.release();
    }
    expect((await locations(same.id)).primary).toBe(dest);
    expect((await locations(differs.id)).primary).toBe(dest);
    await assertIntact();
    await assertNoOrphans();
  });

  it.each(['inflight', 'copied', 'committed', 'verified'] as JobStep[])(
    'L3: caída al reparar en el paso «%s»: la copia nunca falta y al reintentar queda reparada',
    async (step) => {
      const other = await addTarget('otro', 2);
      const [v] = await mirrored(other, 1);
      const rotten = Buffer.from(v!.data);
      rotten[1000] = rotten[1000]! ^ 1;
      await writeFile(pathOf(other, v!.id), rotten);
      let crashed = false;
      makeJobs((s) => {
        if (s === step && !crashed) {
          crashed = true;
          // El archivo de la copia existe en todo momento (la mala o la buena).
          expect(existsSync(pathOf(other, v!.id))).toBe(true);
          throw new SimulatedCrash(s);
        }
      });
      await runJob('verify');
      expect(crashed).toBe(true);
      expect(existsSync(pathOf(other, v!.id))).toBe(true);
      // Tras la «caída», al retomar se termina y queda reparada.
      makeJobs();
      await jobs.resumeInterrupted();
      await jobs.idle();
      await jobs.maintenance();
      await jobs.idle();
      expect(await readFile(pathOf(other, v!.id))).toEqual(v!.data);
      await assertNoOrphans();
    },
  );

  it('L4: el barrido encola copias sin referencias vistas sin usar hace tiempo (no por mtime) y no toca nada vivo ni reciente', async () => {
    const other = await addTarget('otro', 2);
    const live = await putVersion(principalId(), 2000);
    const orphanId = randomUUID();
    const freshId = randomUUID();
    await mkdir(join(pathOf(other, orphanId), '..'), { recursive: true });
    await writeFile(pathOf(other, orphanId), blobBytes(randomUUID(), 500));
    // Un mtime antiguo (p. ej. conservado al restaurar) no cuenta: la edad empieza al verlo.
    const old = new Date(Date.now() - 30 * 86400_000);
    await utimes(pathOf(other, orphanId), old, old);
    await utimes(pathOf(principalId(), live.id), old, old);
    const t0 = Date.now();
    expect(await storage.sweepOrphans({ force: true, now: t0 })).toBe(0);
    // A los 3 días aún no; a los 8, sí (el reciente, visto por primera vez a los 3, no).
    await mkdir(join(pathOf(other, freshId), '..'), { recursive: true });
    await writeFile(pathOf(other, freshId), blobBytes(randomUUID(), 500));
    expect(await storage.sweepOrphans({ force: true, now: t0 + 3 * 86400_000 })).toBe(0);
    const later = t0 + 8 * 86400_000;
    expect(await storage.sweepOrphans({ force: true, now: later })).toBe(1);
    await storage.processDeletions();
    expect(existsSync(pathOf(other, orphanId))).toBe(false);
    expect(existsSync(pathOf(other, freshId))).toBe(true);
    expect(await readFile(pathOf(principalId(), live.id))).toEqual(live.data);
    // Sin forzar, como mucho una vez al día.
    expect(await storage.sweepOrphans({ now: later + 1000 })).toBe(0);
  });

  it('LA: tras restaurar, una réplica sin fila se adopta (con la principal dañada) en vez de borrarse', async () => {
    const other = await addTarget('otro', 2);
    const [v] = await mirrored(other, 1);
    // «Restauración»: el respaldo no guarda `blob_replicas` (sí los resúmenes); la principal,
    // además, quedó dañada.
    await handle.db.delete(blobReplicas);
    const rotten = Buffer.from(v!.data);
    rotten[1200] = rotten[1200]! ^ 1;
    await writeFile(pathOf(principalId(), v!.id), rotten);
    storage.onBadCopy = null;
    const job = await runJob('apply', { auto: true });
    expect(job.status).toBe('done');
    expect(jobs.toWire(job).stats.adopted).toBe(1);
    expect((await locations(v!.id)).replicas).toEqual([other]);
    expect(await readFile(pathOf(other, v!.id))).toEqual(v!.data);
    // La verificación repara la principal desde la réplica adoptada.
    expect((await runJob('verify')).status).toBe('done');
    await assertIntact();
    await assertNoOrphans();
  });

  it('LA: el barrido adopta una réplica sin fila que coincide con la referencia y encola una distinta', async () => {
    const other = await addTarget('otro', 2);
    const third = await addTarget('tercero', 3);
    const [v] = await mirrored(other, 1);
    await handle.db.delete(blobReplicas);
    await storage.setPool({ mode: 'spread', copies: 2 });
    const rotten = Buffer.from(v!.data);
    rotten[1200] = rotten[1200]! ^ 1;
    await mkdir(join(pathOf(third, v!.id), '..'), { recursive: true });
    await writeFile(pathOf(third, v!.id), rotten);
    const t0 = Date.now();
    expect(await storage.sweepOrphans({ force: true, now: t0 })).toBe(0);
    expect(await storage.sweepOrphans({ force: true, now: t0 + 8 * 86400_000 })).toBe(1);
    expect((await locations(v!.id)).replicas).toEqual([other]);
    await storage.processDeletions();
    expect(existsSync(pathOf(third, v!.id))).toBe(false);
    expect(await readFile(pathOf(other, v!.id))).toEqual(v!.data);
    await assertIntact();
    await assertNoOrphans();
  });

  it('M1: el barrido nunca encola una copia sin fila que no pudo leer', async () => {
    const other = await addTarget('otro', 2);
    const [v] = await mirrored(other, 1);
    await handle.db.delete(blobReplicas);
    await storage.setPool({ mode: 'spread', copies: 2 });
    const t0 = Date.now();
    await storage.sweepOrphans({ force: true, now: t0 });
    // Lectura con error de E/S al comprobarla: ni se adopta ni se borra.
    disks.get(storage.targetInfo(other)!.row.rootPath)!.eio = true;
    expect(await storage.sweepOrphans({ force: true, now: t0 + 8 * 86400_000 })).toBe(0);
    disks.get(storage.targetInfo(other)!.row.rootPath)!.eio = false;
    expect(await handle.db.select().from(blobDeletions)).toEqual([]);
    expect((await locations(v!.id)).replicas).toEqual([]);
    expect(await readFile(pathOf(other, v!.id))).toEqual(v!.data);
    // En el siguiente barrido, legible: se adopta.
    await storage.sweepOrphans({ force: true, now: t0 + 9 * 86400_000 });
    expect((await locations(v!.id)).replicas).toEqual([other]);
    await assertIntact();
  });

  it('M2: no se adopta si el blob se borra mientras se lee la copia', async () => {
    const other = await addTarget('otro', 2);
    const [v] = await mirrored(other, 1);
    await handle.db.delete(blobReplicas);
    const t0 = Date.now();
    await storage.sweepOrphans({ force: true, now: t0 });
    const hash = storage.hashObject.bind(storage);
    storage.hashObject = async (targetId, id, size) => {
      const digest = await hash(targetId, id, size);
      if (targetId === other && id === v!.id) {
        await handle.db
          .update(nodes)
          .set({ currentVersionId: null })
          .where(eq(nodes.id, v!.nodeId));
        await handle.db.delete(fileVersions).where(eq(fileVersions.id, v!.id));
      }
      return digest;
    };
    await storage.sweepOrphans({ force: true, now: t0 + 8 * 86400_000 });
    storage.hashObject = hash;
    expect(await handle.db.select().from(blobReplicas)).toEqual([]);
    // Ya no es un blob vivo: el siguiente barrido la encola como huérfana.
    expect(await storage.sweepOrphans({ force: true, now: t0 + 9 * 86400_000 })).toBe(1);
  });

  it('M2: una copia sin fila en el mismo sistema de archivos que la principal no se adopta', async () => {
    const same = await addTarget('mismo-disco', 1);
    await storage.updateTarget(same, { poolMember: true });
    const v = await putVersion(principalId(), 2000);
    await storage.saveHash(v.id, sha(v.data));
    await mkdir(join(pathOf(same, v.id), '..'), { recursive: true });
    await writeFile(pathOf(same, v.id), v.data);
    const t0 = Date.now();
    await storage.sweepOrphans({ force: true, now: t0 });
    // Sobrante comprobado (la principal se lee entera y coincide): se encola, no se adopta.
    expect(await storage.sweepOrphans({ force: true, now: t0 + 8 * 86400_000 })).toBe(1);
    expect(await storage.replicasOf(v.id)).toEqual([]);
    await storage.processDeletions();
    expect(existsSync(pathOf(same, v.id))).toBe(false);
    await assertIntact();
  });

  it('M2: copias en el mismo disco cuentan como una; al quitar, se queda la del otro disco', async () => {
    const same = await addTarget('mismo-disco', 1);
    const other = await addTarget('otro', 2);
    const v = await putVersion(principalId(), 2000);
    await storage.saveHash(v.id, sha(v.data));
    await storage.setPool({ mode: 'mirror', copies: 2 });
    for (const t of [same, other]) await storage.updateTarget(t, { poolMember: true });
    // Réplica (heredada) en el mismo sistema de archivos que la principal: no cuenta.
    await mkdir(join(pathOf(same, v.id), '..'), { recursive: true });
    await writeFile(pathOf(same, v.id), v.data);
    await handle.db
      .insert(blobReplicas)
      .values({ objectId: v.id, storageTargetId: same, kind: 'version', size: v.data.length });
    expect(await storage.missingCopies(2)).toBe(1);
    // El trabajo crea la del otro disco y quita la del mismo disco (no al revés).
    expect((await runJob('apply')).status).toBe('done');
    expect(await locations(v.id)).toEqual({ primary: principalId(), replicas: [other] });
    expect(await storage.missingCopies(2)).toBe(0);
    await assertIntact();
    await assertNoOrphans();
  });

  it('L4: la espera de «no quitable» olvida los blobs que ya no existen', async () => {
    const other = await addTarget('otro', 2);
    const vs = await mirrored(other);
    await storage.updateTarget(other, { status: 'retired' });
    const row = await jobs.start('apply', { drain: [] }, null);
    await jobs.idle();
    expect(jobs.unremovableCount()).toBe(vs.length);
    await handle.db.delete(fileVersions).where(eq(fileVersions.id, vs[0]!.id));
    await jobs.resumeInterrupted();
    await jobs.idle();
    expect(jobs.unremovableCount()).toBe(vs.length - 1);
    void row;
  });

  it('LB: el resumen de una subida se fija solo si dos lecturas coinciden', async () => {
    const v = await putVersion(principalId(), 3000);
    disks.get(primary)!.flipReads = 1;
    storage.queueHash(principalId(), v.id, v.data.length);
    await storage.hashesIdle();
    expect(await storage.storedHash(v.id)).toBeNull();
    storage.queueHash(principalId(), v.id, v.data.length);
    await storage.hashesIdle();
    expect(await storage.storedHash(v.id)).toBe(sha(v.data));
  });

  it('LC: al vaciar con promoción, la copia del destino vaciado se borra la última', async () => {
    const other = await addTarget('otro', 2);
    const third = await addTarget('tercero', 3);
    const [v] = await mirrored(other, 1);
    let checked = false;
    makeJobs(async (step) => {
      if (step !== 'copied') return;
      // Creando la réplica nueva (paso 2): la copia antigua sigue siendo réplica, sin borrar.
      const queued = (await handle.db.select().from(blobDeletions)).filter(
        (d) => d.objectId === v!.id,
      );
      expect(queued).toEqual([]);
      expect(await storage.replicasOf(v!.id)).toContain(principalId());
      expect(existsSync(pathOf(principalId(), v!.id))).toBe(true);
      checked = true;
    });
    await jobs.apply(
      { mode: 'mirror', copies: 2, members: [other, third], drain: [principalId()] },
      null,
    );
    await jobs.idle();
    expect(checked).toBe(true);
    expect(await locations(v!.id)).toEqual({ primary: other, replicas: [third] });
    await storage.processDeletions();
    expect(existsSync(pathOf(principalId(), v!.id))).toBe(false);
    await assertIntact();
    await assertNoOrphans();
  });

  it('LE: si la copia escrita no coincide al comprobarla, se encola para borrar (no queda huérfana)', async () => {
    const dest = await addTarget('destino', 2);
    const v = await putVersion(principalId(), 3000);
    const destDisk = disks.get(storage.targetInfo(dest)!.row.rootPath)!;
    makeJobs((step) => {
      if (step === 'committed') destDisk.flipReads = 1;
    });
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await storage.updateTarget(dest, { poolMember: true });
    const row = await runJob('apply');
    expect(jobs.toWire(row).stats.failed).toBe(1);
    expect((await locations(v.id)).replicas).toEqual([]);
    const queued = (await handle.db.select().from(blobDeletions)).filter(
      (d) => d.storageTargetId === dest && d.objectId === v.id,
    );
    expect(queued).toHaveLength(1);
    await storage.processDeletions();
    expect(existsSync(pathOf(dest, v.id))).toBe(false);
    await assertIntact();
    await assertNoOrphans();
  });

  it('LF: la cola no borra una réplica si en ese momento no queda otra copia presente', async () => {
    const other = await addTarget('otro', 2);
    const [v] = await mirrored(other, 1);
    // La réplica se quitó (borrado encolado) y, entre tanto, desaparece la principal.
    await handle.db.delete(blobReplicas);
    await handle.db.insert(blobDeletions).values({ storageTargetId: other, objectId: v!.id });
    const saved = await readFile(pathOf(principalId(), v!.id));
    await rm(pathOf(principalId(), v!.id));
    await storage.processDeletions();
    expect(existsSync(pathOf(other, v!.id))).toBe(true);
    // Aplazado sin contar intento (L1): nunca se aparca por esto.
    const [row] = await handle.db.select().from(blobDeletions);
    expect(row!.attempts).toBe(0);
    expect(row!.notBefore).not.toBeNull();
    // Vuelve la principal: mientras dura el aplazamiento no se intenta; después, sí se borra.
    await writeFile(pathOf(principalId(), v!.id), saved);
    await storage.processDeletions();
    expect(existsSync(pathOf(other, v!.id))).toBe(true);
    await storage.processDeletions(500, Date.now() + 11 * 60_000);
    expect(existsSync(pathOf(other, v!.id))).toBe(false);
    await assertIntact();
  });

  it('MA: con un disco retirado y desconectado, el trabajo automático salta su blob y sigue con los demás', async () => {
    const other = await addTarget('otro', 2);
    const old = await addTarget('viejo', 3);
    // El blob del disco viejo va primero en el recorrido.
    const first = await putVersion(old, 2000, '00000000-0000-4000-8000-000000000001');
    const later = [];
    for (let i = 0; i < 3; i++) later.push(await putVersion(principalId(), 2100 + i));
    await storage.updateTarget(old, { status: 'retired' });
    await storage.setPool({ mode: 'mirror', copies: 2 });
    await storage.updateTarget(other, { poolMember: true });
    const replug = await unplug(old);
    const row = await jobs.start('apply', { drain: [], auto: true }, null);
    await jobs.idle();
    const waiting = (await jobs.get(row.id))!;
    expect(waiting).toMatchObject({ status: 'waiting', errorCode: 'target_unavailable' });
    expect(jobs.toWire(waiting).stats.skipped).toBe(1);
    // Los blobs posteriores sí tienen su réplica.
    for (const v of later) expect((await locations(v.id)).replicas).toEqual([other]);
    // Mientras falte el disco no se repasa todo cada minuto.
    await jobs.maintenance();
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('waiting');
    await replug();
    await jobs.maintenance();
    await jobs.idle();
    expect((await jobs.get(row.id))!.status).toBe('done');
    expect((await locations(first.id)).replicas.length).toBe(1);
    await assertIntact();
    await assertNoOrphans();
  });

  it('MB: sin turno de E/S (carga), una lectura responde «ocupado» y no marca el destino', async () => {
    shortDeadline(); // la espera de turno vence pronto: los turnos están retenidos
    const v = await putVersion(principalId(), 2000);
    const hold: (() => void)[] = [];
    const busy = [1, 2].map(() =>
      io.run(principalId(), () => new Promise<void>((r) => hold.push(r)), 10_000),
    );
    await expect(
      storage.locate({
        kind: 'version',
        id: v.id,
        targetId: principalId(),
        size: v.data.length,
        blobId: v.blobId,
      }),
    ).rejects.toMatchObject({ code: 'busy' });
    expect(storage.isAvailable(principalId())).toBe(true);
    expect(await storage.probe(principalId())).toBe(true);
    for (const r of hold) r();
    await Promise.all(busy);
    expect(storage.isAvailable(principalId())).toBe(true);
  });

  it('D-036: reservar con la cola de E/S llena: «ocupado» si no hay otro destino, el tope sigue decidiendo y otro miembro libre sirve', async () => {
    shortDeadline(); // la espera de turno vence pronto: los turnos están retenidos
    const hold: (() => void)[] = [];
    const saturate = (targetId: string) =>
      Array.from({ length: io.concurrency }, () =>
        io.run(targetId, () => new Promise<void>((r) => hold.push(r)), 10_000),
      );
    // Reserva sin dejar filas: devuelve el destino elegido o lanza el error de `reserve`.
    const reserve = async (bytes: number) => {
      let picked: string | null = null;
      await handle.db
        .transaction(async (tx) => {
          const r = await storage.reserve(tx, { userId: ownerId, bytes, objectId: randomUUID() });
          picked = r.targetId;
          tx.rollback();
        })
        .catch((error: unknown) => {
          if (picked === null) throw error;
        });
      return picked;
    };
    const held = saturate(principalId());
    try {
      // Un solo destino, ocupado: 503 `server_busy` (reintentable), no `storage_unavailable`.
      await expect(reserve(1000)).rejects.toMatchObject({ code: 'busy' });
      expect(storage.isAvailable(principalId())).toBe(true);
      // La contabilidad de la BD bajo el bloqueo sigue mandando: el tope global va antes.
      await expect(reserve(200e9)).rejects.toMatchObject({ code: 'insufficient_storage' });
      // Con otro miembro libre, la escritura va a ese.
      const other = await addTarget('otro', 2);
      await storage.updateTarget(other, { poolMember: true });
      expect(await reserve(1000)).toBe(other);
    } finally {
      for (const r of hold) r();
      await Promise.all(held);
    }
  });

  it('MB: un destino marcado como no disponible se recupera al sondearlo aunque haya un trabajo en marcha', async () => {
    const other = await addTarget('otro', 2);
    await unplug(other);
    expect(storage.isAvailable(other)).toBe(false);
    // Vuelve sin `refresh` (que no corre durante un trabajo): el mantenimiento lo resondea.
    const root = storage.targetInfo(other)!.row.rootPath;
    await rm(root, { recursive: true });
    await rename(`${root}.gone`, root);
    await storage.recheckUnavailable();
    expect(storage.isAvailable(other)).toBe(true);
  });

  it('LD: una copia a quitar que aún no se puede no se relee en cada pasada', async () => {
    const other = await addTarget('otro', 2);
    const vs = await mirrored(other);
    await storage.updateTarget(other, { status: 'retired' });
    const row = await jobs.start('apply', { drain: [] }, null);
    await jobs.idle();
    const first = jobs.toWire((await jobs.get(row.id))!);
    expect(first.status).toBe('waiting');
    expect(first.stats.unremovable).toBe(vs.length);
    await jobs.resumeInterrupted();
    await jobs.idle();
    const again = jobs.toWire((await jobs.get(row.id))!);
    expect(again.stats.unremovable).toBe(vs.length);
    // Ni un byte releído: espera creciente.
    expect(again.stats.bytes).toBe(first.stats.bytes);
    await storage.processDeletions();
    await assertIntact();
  });

  it('L5: aplicar es todo o nada: si otro trabajo se adelanta no queda nada cambiado', async () => {
    const other = await addTarget('otro', 2);
    await putVersion(principalId());
    const before = await handle.db.select().from(storageTargets);
    const poolBefore = await storage.getPool();
    // Otro trabajo (automático: el plan no lo ve) se cuela justo antes de insertar.
    await handle.db.insert(storageJobs).values({
      kind: 'apply',
      status: 'waiting',
      params: { drain: [], auto: true },
      stats: {},
    });
    (jobs as unknown as { makeRoom: () => Promise<void> }).makeRoom = async () => {};
    await expect(
      jobs.apply({ mode: 'mirror', copies: 2, members: [principalId(), other], drain: [] }, null),
    ).rejects.toThrow('job_running');
    const after = await handle.db.select().from(storageTargets);
    expect(after.map((t) => [t.id, t.poolMember, t.status, t.priority]).sort()).toEqual(
      before.map((t) => [t.id, t.poolMember, t.status, t.priority]).sort(),
    );
    expect(await storage.getPool()).toEqual(poolBefore);
  });

  it('L6: una reparación imposible se reintenta con espera creciente', async () => {
    const v = await putVersion(principalId(), 2000);
    storage.reportBadCopy({ kind: 'version', id: v.id, targetId: principalId(), reason: 'header' });
    const now = Date.now();
    expect(storage.pendingBadCopies(now)).toHaveLength(1);
    await jobs.maintenance();
    // Sin otra copia no se puede reparar: queda aplazada 10 min, luego 20.
    expect(storage.pendingBadCopies(Date.now())).toHaveLength(0);
    expect(storage.pendingBadCopies(Date.now() + 11 * 60_000)).toHaveLength(1);
    storage.deferBadCopy(principalId(), v.id, now);
    expect(storage.pendingBadCopies(now + 11 * 60_000)).toHaveLength(0);
    expect(storage.pendingBadCopies(now + 21 * 60_000)).toHaveLength(1);
  });

  it('L7: el plan de espejo recuerda comprobar que son discos físicos distintos', async () => {
    const other = await addTarget('otro', 2);
    const plan = await jobs.plan({
      mode: 'mirror',
      copies: 2,
      members: [principalId(), other],
      drain: [],
    });
    expect(plan.ok).toBe(true);
    expect(plan.warnings).toContain('mirror_check_disks');
  });

  // El respaldo necesita al menos 2 conexiones por diseño (ver backup.integration.test.ts): no
  // aplica con el pool forzado a 1.
  it.skipIf(process.env.FD_TEST_DB_POOL_MAX === '1')(
    'respaldo: cada blob exactamente una vez con espejo, y desde la réplica si falta la principal',
    async () => {
      const other = await addTarget('otro', 2);
      const vs = [await putVersion(principalId()), await putVersion(principalId(), 900)];
      await storage.setPool({ mode: 'mirror', copies: 2 });
      await runJob('apply');
      // Un derivado también replicado.
      const derivId = randomUUID();
      const dData = blobBytes(vs[0]!.blobId, 700);
      await handle.db.insert(derivatives).values({
        id: derivId,
        versionId: vs[0]!.id,
        kind: 'thumb',
        cipherSize: 700,
        storageTargetId: principalId(),
        storagePath: objectRelPath(derivId),
      });
      const be = new LocalBackend(primary);
      await be.init();
      const tmp = await be.createTemp();
      await be.writeAt(tmp, 0, dData);
      await be.commit(tmp, derivId, 700);
      await runJob('apply');
      expect(await storage.replicasOf(derivId)).toEqual([other]);
      await rm(pathOf(principalId(), vs[1]!.id));
      const backupDir = await mkdtemp(join(tmpdir(), 'fd-pool-backup-'));
      dirs.push(backupDir);
      const backups = new BackupService({
        db: handle.db,
        sql: handle.sql,
        settings: createSettingsStore(handle.db),
        storage,
        serverSecret: 'test-backup-server-secret-0123456789-abcdef',
      });
      await backups.createDestination({ name: 'hdd', rootPath: backupDir });
      const [run] = await backups.runNow('cli');
      expect(run!.status).toBe('success');
      const dbDir = join(backupDir, 'db');
      const [dump] = await readdir(dbDir);
      const manifest = JSON.parse(await readFile(join(dbDir, dump!, 'manifest.json'), 'utf8'));
      expect(manifest.objects.count).toBe(3);
      expect(manifest.objects.missing).toEqual([]);
      expect(manifest.tables.map((t: { name: string }) => t.name)).not.toContain('blob_replicas');
      expect(await readFile(join(backupDir, objectRelPath(vs[1]!.id)))).toEqual(vs[1]!.data);
      expect(await readFile(join(backupDir, objectRelPath(derivId)))).toEqual(dData);
      await backups.stop();
    },
  );

  // --- Rutas del admin ----------------------------------------------------------------------------

  describe('rutas', () => {
    let app: FastifyInstance;
    afterEach(async () => {
      await app?.close();
    });

    async function admin() {
      const id = randomUUID();
      const authKey = randomBytes(32);
      const totpSecret = newTotpSecret();
      await handle.db.insert(users).values({
        id,
        username: 'admin',
        role: 'admin',
        status: 'active',
        totpEnabled: true,
        authHash: await hashAuthKey(authKey),
        totpSecretEnc: encryptTotpSecret(TEST_TOTP_KEY, totpSecret),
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
      return { client, authKey, totpSecret };
    }

    it('asistente, plan, aplicar con reautenticación, progreso y cancelar', async () => {
      const mountOk = await disk('montado', 2);
      const missing = join(tmpdir(), `fd-pool-nope-${randomUUID()}`);
      storage = new StorageService({
        db: handle.db,
        settings: createSettingsStore(handle.db),
        defaults: { root: primary, maxBytes: 150e9, minFreeBytes: 0 },
        backendFactory: (root) => new FakeDisk(root),
        mounts: { disco2: mountOk, falta: missing, principal: primary },
        importRoots: [join(primary, 'x')],
      });
      await storage.init();
      app = await makeApp(handle, { storage, storageJobs: { chunkBytes: 1000, maintenanceMs: 0 } });
      const a = await admin();
      const wiz = await a.client.get('/api/admin/storage/wizard');
      expect(wiz.statusCode).toBe(200);
      const byName = Object.fromEntries(
        (wiz.json().candidates as { name: string; state: string }[]).map((c) => [c.name, c.state]),
      );
      expect(byName).toEqual({ disco2: 'ready', falta: 'missing', principal: 'is_target' });
      // Alta del disco ofrecido y plan.
      const created = await a.client.post('/api/admin/storage/targets', {
        name: 'disco2',
        rootPath: mountOk,
      });
      expect(created.statusCode).toBe(201);
      const newId = created.json().id as string;
      const pid = storage.loadedTargets().find((t) => t.row.rootPath === primary)!.row.id;
      await putVersion(pid);
      const plan = await a.client.post('/api/admin/storage/pool/plan', {
        mode: 'mirror',
        copies: 2,
        members: [pid, newId],
      });
      expect(plan.statusCode).toBe(200);
      expect(plan.json()).toMatchObject({ ok: true, copies: { blobs: 1 } });
      // Aplicar exige reautenticación.
      const bare = await a.client.req('PUT', '/api/admin/storage/pool', {
        mode: 'mirror',
        copies: 2,
        members: [pid, newId],
      });
      expect(bare.statusCode).toBe(403);
      expect(bare.json().error).toBe('reauth_required');
      const applied = await a.client.req('PUT', '/api/admin/storage/pool', {
        mode: 'mirror',
        copies: 2,
        members: [pid, newId],
        authKey: b(a.authKey),
        totpCode: generateTotp(a.totpSecret, Date.now()),
      });
      expect(applied.statusCode, applied.body).toBe(200);
      const jobId = applied.json().job.id as string;
      await app.storageJobs!.idle();
      const st = await a.client.get(`/api/admin/storage/jobs/${jobId}`);
      expect(st.json().job).toMatchObject({ status: 'done', kind: 'apply', stats: { copied: 1 } });
      const panel = await a.client.get('/api/admin/storage');
      expect(panel.json()).toMatchObject({
        pool: { mode: 'mirror', copies: 2, degraded: false },
        job: { id: jobId },
      });
      // Verificar y cancelar (ya terminado: queda igual).
      const v = await a.client.post('/api/admin/storage/jobs', { kind: 'verify' });
      expect(v.statusCode).toBe(200);
      await app.storageJobs!.idle();
      const c = await a.client.post(`/api/admin/storage/jobs/${v.json().job.id}/cancel`);
      expect(c.json().job.status).toBe('done');
      // Un destino no puede solaparse con una raíz de importación.
      await mkdir(join(primary, 'x'), { recursive: true });
      const bad = await a.client.post('/api/admin/storage/targets', {
        name: 'imp',
        rootPath: join(primary, 'x'),
      });
      expect(bad.statusCode).toBe(400);
      // Cambiar el estado de un destino exige reautenticación (H1).
      const patchBare = await a.client.req('PATCH', `/api/admin/storage/targets/${newId}`, {
        status: 'read_only',
      });
      expect(patchBare.statusCode).toBe(403);
      expect(patchBare.json().error).toBe('reauth_required');
      await new Promise((r) => setTimeout(r, 1)); // otro código TOTP no es necesario: otro paso sí
      const patched = await a.client.req('PATCH', `/api/admin/storage/targets/${newId}`, {
        status: 'read_only',
        authKey: b(a.authKey),
        totpCode: generateTotp(a.totpSecret, Date.now() + 30_000),
      });
      expect(patched.statusCode, patched.body).toBe(200);
      // Un usuario normal no ve nada de esto.
      const uid = randomUUID();
      await handle.db
        .insert(users)
        .values({ id: uid, username: 'normal', role: 'user', status: 'active' });
      const { token, hash } = randomToken();
      await handle.db.insert(sessions).values({
        userId: uid,
        tokenHash: hash,
        stage: 'full',
        sessionSecret: randomBytes(32),
        expiresAt: new Date(Date.now() + 3600_000),
      });
      const u = new Client(app);
      u.cookie = `fd_session=${token}`;
      expect((await u.get('/api/admin/storage/wizard')).statusCode).toBe(403);
      // Ningún nombre de archivo en las respuestas (solo ids y contadores).
      expect(JSON.stringify(panel.json())).not.toMatch(/name":"[^"]*\.(txt|jpg)/);
    });
  });
});
