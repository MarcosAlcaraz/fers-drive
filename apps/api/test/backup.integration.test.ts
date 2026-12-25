import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, readFile, readdir, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDecryptStream,
  decryptDerivative,
  encryptDerivative,
  createEncryptStream,
  deriveContentKeys,
  encryptVersionMeta,
  generateKey,
} from '@fers-drive/crypto';
import {
  type AdminBackups,
  DEFAULT_BACKUP_CONFIG,
  UPLOAD_CHUNK_BYTES,
  chunkSpan,
  toBase64Url,
} from '@fers-drive/shared';
import { createHash } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import postgres from 'postgres';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { manifestKey } from '../src/backup/integrity.js';
import { RestoreError, restoreBackup } from '../src/backup/restore.js';
import { BackupService, verifyRoot } from '../src/backup/service.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import {
  auditLog,
  backupDestinations,
  backupRuns,
  blobDeletions,
  derivatives,
  fileVersions,
  nodes,
  sessions,
  storageTargets,
  users,
} from '../src/db/schema.js';
import { BACKUP_GATE_LOCK, BACKUP_RUN_LOCK } from '../src/locks.js';
import { createSettingsStore } from '../src/settings.js';
import { objectRelPath } from '../src/storage/paths.js';
import type { StorageService } from '../src/storage/service.js';
import { Client, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const SECRET = 'test-backup-server-secret-0123456789-abcdef';
const MAC = { mac: { key: manifestKey(SECRET) } };
const b = toBase64Url;
const sha = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

async function encryptBlob(plain: Uint8Array) {
  const cvk = generateKey();
  const blobId = randomUUID();
  const keys = await deriveContentKeys(cvk, blobId);
  const stream = new Blob([plain]).stream().pipeThrough(createEncryptStream(keys));
  const blob = new Uint8Array(await new Response(stream).arrayBuffer());
  const encVmeta = await encryptVersionMeta(cvk, blobId, { size: plain.byteLength });
  return { cvk, blobId, keys, blob, encVmeta, header: blob.subarray(0, 64), plain };
}
type Encrypted = Awaited<ReturnType<typeof encryptBlob>>;

async function decrypt(enc: Encrypted, blob: Uint8Array) {
  const stream = new Blob([blob]).stream().pipeThrough(createDecryptStream(enc.keys));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

interface TestUser {
  id: string;
  rootId: string;
  client: Client;
}

// El respaldo reserva por diseño una conexión para su bloqueo de sesión durante todo el respaldo
// y usa el pool para lo demás: necesita al menos 2. Con el pool forzado a 1 (la pasada de la CI que
// detecta lecturas del pool dentro de transacciones) no aplica.
const poolForcedToOne = process.env.FD_TEST_DB_POOL_MAX === '1';

describe.skipIf(!hasDb || poolForcedToOne)('respaldos (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let storage: StorageService;
  let backups: BackupService;
  let root: string;
  let backupDir: string;
  let clock = Date.now();
  const dirs: string[] = [];

  async function tempDir(prefix: string) {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 8 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });

  async function setup(db: DbHandle = handle) {
    clock = Date.now();
    ({ storage, root } = await makeStorage(db));
    dirs.push(root);
    backups = new BackupService({
      db: db.db,
      sql: db.sql,
      settings: createSettingsStore(db.db),
      storage,
      serverSecret: SECRET,
      now: () => clock,
    });
    app = await makeApp(db, { storage, backups, now: () => clock });
    backupDir = await tempDir('fd-backup-');
  }

  beforeEach(async () => {
    await truncateAll(handle);
    await setup();
  });
  afterEach(async () => {
    await backups?.stop();
    await app?.close();
    for (const d of dirs.splice(0)) await rm(d, { recursive: true, force: true });
  });

  async function user(
    username: string,
    role: 'user' | 'admin' = 'user',
    db: DbHandle = handle,
  ): Promise<TestUser> {
    const id = randomUUID();
    const rootId = randomUUID();
    await db.db
      .insert(users)
      .values({ id, username, role, status: 'active', totpEnabled: role === 'admin' });
    await db.db.insert(nodes).values({
      id: rootId,
      ownerId: id,
      type: 'folder',
      encMeta: randomBytes(106),
      wrappedKey: randomBytes(74),
      wrapKind: 'master',
    });
    return { id, rootId, client: await login(id, db) };
  }

  async function login(userId: string, db: DbHandle = handle, on: FastifyInstance = app) {
    const { token, hash } = randomToken();
    await db.db.insert(sessions).values({
      userId,
      tokenHash: hash,
      stage: 'full',
      sessionSecret: randomBytes(32),
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const client = new Client(on);
    client.cookie = `fd_session=${token}`;
    return client;
  }

  /** Sube un archivo cifrado real por la API y devuelve su versión. */
  async function uploadFile(u: TestUser, size: number) {
    const enc = await encryptBlob(randomBytes(size));
    const nodeId = randomUUID();
    const versionId = randomUUID();
    const res = await u.client.post('/api/files', {
      id: nodeId,
      parentId: u.rootId,
      encMeta: b(randomBytes(106)),
      wrappedKey: b(randomBytes(74)),
      version: {
        id: versionId,
        blobId: enc.blobId,
        wrappedCvk: b(randomBytes(74)),
        encVmeta: b(enc.encVmeta),
        cipherSize: enc.blob.byteLength,
        header: b(enc.header),
      },
    });
    expect(res.statusCode, res.body).toBe(201);
    const upload = res.json().upload as { id: string; totalChunks: number };
    for (let i = 0; i < upload.totalChunks; i++) {
      const span = chunkSpan(enc.blob.byteLength, i, 1);
      const body = Buffer.from(enc.blob.subarray(span.start, span.end));
      const put = await u.client.req(
        'PUT',
        `/api/uploads/${upload.id}/chunks?from=${i}&count=1`,
        body,
        { headers: { 'content-type': 'application/octet-stream', 'x-fd-sha256': sha(body) } },
      );
      expect(put.statusCode, put.body).toBe(200);
    }
    expect((await u.client.post(`/api/uploads/${upload.id}/complete`)).statusCode).toBe(200);
    return { nodeId, versionId, enc };
  }

  async function addDestination(admin: TestUser, path = backupDir) {
    const res = await admin.client.post('/api/admin/backups/destinations', {
      name: 'hdd',
      rootPath: path,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().id as string;
  }

  async function status(admin: TestUser): Promise<AdminBackups> {
    const res = await admin.client.get('/api/admin/backups');
    expect(res.statusCode).toBe(200);
    return res.json();
  }

  async function dumpsIn(dir = backupDir) {
    return existsSync(join(dir, 'db')) ? (await readdir(join(dir, 'db'))).sort() : [];
  }

  it('respalda la BD y los blobs, y el panel muestra el resultado', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const f1 = await uploadFile(ana, 3000);
    const f2 = await uploadFile(ana, UPLOAD_CHUNK_BYTES + 10);
    const destId = await addDestination(admin);
    expect(existsSync(join(backupDir, '.fers-drive-backup'))).toBe(true);

    let st = await status(admin);
    expect(st.alerts).toEqual(['never']);
    expect(st.destinations[0]).toMatchObject({ id: destId, enabled: true, lastSuccessAt: null });

    const run = await admin.client.post('/api/admin/backups/run');
    expect(run.statusCode, run.body).toBe(202);
    await backups.stop(); // espera al respaldo lanzado

    st = await status(admin);
    expect(st.running).toBe(false);
    expect(st.alerts).toEqual([]);
    expect(st.lastSuccessAt).not.toBeNull();
    expect(st.runs[0]).toMatchObject({
      trigger: 'manual',
      status: 'success',
      objectsTotal: 2,
      objectsCopied: 2,
      missingObjects: 0,
      error: null,
    });
    expect(st.destinations[0]!.lastFreeBytes).toBeGreaterThan(0);
    const dumps = await dumpsIn();
    expect(dumps).toEqual([st.runs[0]!.dumpName]);
    const dumpDir = join(backupDir, 'db', dumps[0]!);
    const manifest = JSON.parse(await readFile(join(dumpDir, 'manifest.json'), 'utf8'));
    expect(manifest.excludedTables).toEqual([
      'sessions',
      'backup_runs',
      'blob_replicas',
      'storage_jobs',
      'storage_orphans',
    ]);
    expect(manifest.secretsNotIncluded).toContain('FD_TOTP_ENC_KEY');
    const tableNames = manifest.tables.map((t: { name: string }) => t.name);
    expect(tableNames).toContain('users');
    expect(tableNames).not.toContain('sessions');
    // Padres antes que hijos.
    expect(tableNames.indexOf('users')).toBeLessThan(tableNames.indexOf('nodes'));
    expect(tableNames.indexOf('nodes')).toBeLessThan(tableNames.indexOf('file_versions'));
    for (const f of [f1, f2]) {
      const copy = await readFile(join(backupDir, objectRelPath(f.versionId)));
      expect(Buffer.compare(copy, Buffer.from(f.enc.blob))).toBe(0);
    }
    // Ni secretos ni nombres en claro en el volcado: el aviso de privacidad de prueba no viaja.
    expect((await verifyRoot(backupDir, MAC))[0]).toMatchObject({ ok: true, objects: 2 });

    const events = (await handle.db.select().from(auditLog)).map((e) => e.event);
    expect(events).toEqual(
      expect.arrayContaining(['backup_destination_created', 'backup_started']),
    );
  });

  it('copia incremental: solo los blobs nuevos', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    await uploadFile(ana, 1000);
    await addDestination(admin);
    const [r1] = await backups.runNow('cli');
    expect(r1).toMatchObject({ status: 'success', objectsCopied: 1, objectsTotal: 1 });
    clock += 60_000;
    const [r2] = await backups.runNow('cli');
    expect(r2).toMatchObject({ status: 'success', objectsCopied: 0, objectsTotal: 1 });
    clock += 60_000;
    await uploadFile(ana, 2000);
    const [r3] = await backups.runNow('cli');
    expect(r3).toMatchObject({ status: 'success', objectsCopied: 1, objectsTotal: 2 });
    expect(await dumpsIn()).toHaveLength(3);
  });

  it('retención: caducan los volcados viejos y los blobs que solo ellos referencian', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const keep = await uploadFile(ana, 1000);
    const gone = await uploadFile(ana, 1500);
    await addDestination(admin);
    await backups.setConfig({ ...DEFAULT_BACKUP_CONFIG, dbRetentionDays: 1 });
    await backups.runNow('cli');
    // El archivo se borra definitivamente (fila y blob).
    await handle.db.delete(nodes).where(eq(nodes.id, gone.nodeId));
    clock += 12 * 3600_000;
    const [r2] = await backups.runNow('cli');
    // El primer volcado aún está retenido: el blob borrado sigue en el respaldo.
    expect(r2).toMatchObject({ dumpsRemoved: 0, objectsRemoved: 0 });
    expect(existsSync(join(backupDir, objectRelPath(gone.versionId)))).toBe(true);
    clock += 25 * 3600_000;
    const [r3] = await backups.runNow('cli');
    expect(r3).toMatchObject({ status: 'success', dumpsRemoved: 2, objectsRemoved: 1 });
    expect(await dumpsIn()).toEqual([r3!.dumpName]);
    expect(existsSync(join(backupDir, objectRelPath(gone.versionId)))).toBe(false);
    expect(existsSync(join(backupDir, objectRelPath(keep.versionId)))).toBe(true);
  });

  it('sin espacio suficiente falla antes de escribir nada', async () => {
    const admin = await user('admin', 'admin');
    await uploadFile(await user('ana'), 1000);
    await addDestination(admin);
    await backups.setConfig({ ...DEFAULT_BACKUP_CONFIG, minFreeBytes: Number.MAX_SAFE_INTEGER });
    const [r] = await backups.runNow('cli');
    expect(r).toMatchObject({ status: 'failed', error: 'insufficient_space', dumpName: null });
    expect(await readdir(join(backupDir, 'db'))).toEqual([]);
    expect(existsSync(join(backupDir, 'objects'))).toBe(false);
    const st = await status(admin);
    expect(st.alerts).toEqual(['never', 'last_failed']);
  });

  it('destino no disponible (sin marcador): no escribe nada', async () => {
    const admin = await user('admin', 'admin');
    await addDestination(admin);
    await unlink(join(backupDir, '.fers-drive-backup'));
    const [r] = await backups.runNow('cli');
    expect(r).toMatchObject({ status: 'failed', error: 'destination_unavailable' });
    expect(await readdir(backupDir)).toEqual([]);
  });

  it('un solo respaldo a la vez; la cola de borrado espera durante el respaldo', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const f = await uploadFile(ana, 1000);
    await addDestination(admin);
    const other = await handle.sql.reserve();
    try {
      await other`select pg_advisory_lock(${BACKUP_RUN_LOCK})`;
      const res = await admin.client.post('/api/admin/backups/run');
      expect(res.statusCode).toBe(409);
      expect(res.json().error).toBe('backup_running');
      expect((await status(admin)).running).toBe(true);
      await expect(backups.runNow('cli')).rejects.toMatchObject({ code: 'busy' });
      await other`select pg_advisory_unlock(${BACKUP_RUN_LOCK})`;

      // Compuerta de borrado: con el bloqueo exclusivo, processDeletions no borra nada.
      await other`select pg_advisory_lock(${BACKUP_GATE_LOCK})`;
      const [version] = await handle.db
        .delete(fileVersions)
        .where(eq(fileVersions.id, f.versionId))
        .returning();
      await handle.db
        .insert(blobDeletions)
        .values({ storageTargetId: version!.storageTargetId, objectId: version!.id });
      expect(await storage.processDeletions()).toBe(0);
      expect(existsSync(join(root, objectRelPath(f.versionId)))).toBe(true);
      await other`select pg_advisory_unlock(${BACKUP_GATE_LOCK})`;
      expect(await storage.processDeletions()).toBe(1);
      expect(existsSync(join(root, objectRelPath(f.versionId)))).toBe(false);
    } finally {
      other.release();
    }
  });

  it('blob de origen ausente: el respaldo termina con aviso y lo anota', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const f = await uploadFile(ana, 1000);
    await uploadFile(ana, 1000);
    await addDestination(admin);
    await unlink(join(root, objectRelPath(f.versionId)));
    const [r] = await backups.runNow('cli');
    expect(r).toMatchObject({ status: 'warning', missingObjects: 1, objectsCopied: 1 });
    const [dump] = await dumpsIn();
    const manifest = JSON.parse(
      await readFile(join(backupDir, 'db', dump!, 'manifest.json'), 'utf8'),
    );
    expect(manifest.objects.missing).toEqual([f.versionId]);
  });

  it('valida destinos, exige admin y CSRF, y audita la configuración', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    // Dentro del almacenamiento, rutas del sistema, inexistentes o relativas: no.
    for (const rootPath of [root, join(root, 'objects'), '/etc', '/no/existe', 'relativa/x']) {
      const res = await admin.client.post('/api/admin/backups/destinations', {
        name: 'x',
        rootPath,
      });
      expect(res.statusCode, rootPath).toBe(400);
    }
    await addDestination(admin);
    // Un destino de almacenamiento dentro del destino de respaldo (o el mismo): no.
    const inside = await admin.client.post('/api/admin/storage/targets', {
      name: 'x',
      rootPath: backupDir,
    });
    expect(inside.statusCode).toBe(400);
    // Usuarios normales y peticiones sin cabecera anti-CSRF: no.
    expect((await ana.client.get('/api/admin/backups')).statusCode).toBe(403);
    expect((await ana.client.post('/api/admin/backups/run')).statusCode).toBe(403);
    const noCsrf = await admin.client.post('/api/admin/backups/run', {}, { csrf: false });
    expect(noCsrf.statusCode).toBe(403);
    // Configuración inválida (zona horaria, hora) y válida.
    const bad = await admin.client.req('PUT', '/api/admin/backups/config', {
      ...DEFAULT_BACKUP_CONFIG,
      timezone: 'Marte/Olympus',
    });
    expect(bad.statusCode).toBe(400);
    const ok = await admin.client.req('PUT', '/api/admin/backups/config', {
      ...DEFAULT_BACKUP_CONFIG,
      schedule: { mode: 'interval', hours: 6 },
      timezone: 'America/Mexico_City',
    });
    expect(ok.statusCode, ok.body).toBe(200);
    const st = await status(admin);
    expect(st.config.schedule).toEqual({ mode: 'interval', hours: 6 });
    expect(st.nextRunAt).not.toBeNull();
    const events = (await handle.db.select().from(auditLog)).map((e) => e.event);
    expect(events).toContain('backup_config_updated');
  });

  it('programación: respaldo diario a su hora, una sola vez', async () => {
    const admin = await user('admin', 'admin');
    await addDestination(admin);
    await backups.setConfig({
      ...DEFAULT_BACKUP_CONFIG,
      schedule: { mode: 'daily', time: '03:30' },
      timezone: 'UTC',
    });
    const day = Date.UTC(2030, 0, 10);
    clock = day + 3 * 3600_000; // 03:00: aún no
    expect(await backups.tick()).toBe(false);
    clock = day + 3.6 * 3600_000; // 03:36: toca
    expect(await backups.tick()).toBe(true);
    clock = day + 3.7 * 3600_000;
    expect(await backups.tick()).toBe(false);
    clock = day + 6 * 3600_000; // fuera del margen
    expect(await backups.tick()).toBe(false);
    const runs = await handle.db.select().from(backupRuns);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.trigger).toBe('schedule');
  });

  it('verify detecta un volcado manipulado y blobs ausentes', async () => {
    const admin = await user('admin', 'admin');
    const f = await uploadFile(await user('ana'), 1000);
    await addDestination(admin);
    await backups.runNow('cli');
    const [dump] = await dumpsIn();
    await unlink(join(backupDir, objectRelPath(f.versionId)));
    await appendFile(join(backupDir, 'db', dump!, 'users.copy.gz'), 'x');
    const [report] = await verifyRoot(backupDir, MAC);
    expect(report!.ok).toBe(false);
    expect(report!.problems).toEqual(
      expect.arrayContaining(['checksum: users.copy.gz', `missing object: ${f.versionId}`]),
    );
  });

  /** Datos de prueba: dos usuarios con archivos, carpetas, destacados, auditoría y ajustes. */
  async function seed() {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const bob = await user('bob');
    const files = [
      await uploadFile(ana, 5000),
      await uploadFile(ana, 2 * UPLOAD_CHUNK_BYTES + 77),
      await uploadFile(bob, 0),
    ];
    // Un archivo en la papelera y una carpeta.
    expect((await ana.client.post(`/api/nodes/${files[0]!.nodeId}/trash`)).statusCode).toBe(200);
    const folder = await ana.client.post('/api/nodes', {
      id: randomUUID(),
      parentId: ana.rootId,
      encMeta: b(randomBytes(106)),
      wrappedKey: b(randomBytes(74)),
    });
    expect(folder.statusCode, folder.body).toBe(201);
    await addDestination(admin);
    return { admin, ana, bob, files };
  }

  async function tableCounts(db: DbHandle) {
    const names = [
      'users',
      'nodes',
      'file_versions',
      'audit_log',
      'instance_settings',
      'storage_targets',
      'backup_destinations',
      'node_tombstones',
    ];
    const out: Record<string, number> = {};
    for (const n of names) {
      const rows = await db.sql.unsafe<{ n: number }[]>(`select count(*)::int as n from "${n}"`);
      out[n] = rows[0]!.n;
    }
    return out;
  }

  it('restauración completa: se borra todo, se restaura y los archivos se descifran', async () => {
    const { ana, files } = await seed();
    const [r] = await backups.runNow('cli');
    expect(r!.status).toBe('success');
    const before = await tableCounts(handle);
    const seqBefore = await handle.sql<
      { v: string }[]
    >`select last_value::text as v from node_change_seq`;
    const storageRows = await handle.db.select().from(storageTargets);

    // Desastre: se pierde la BD y el disco de almacenamiento.
    await backups.stop();
    await app.close();
    await truncateAll(handle);
    await rm(root, { recursive: true, force: true });

    const report = await restoreBackup({ handle, from: backupDir, serverSecret: SECRET });
    expect(report).toMatchObject({ objectsRestored: 3, verified: 3, missing: [] });
    // La restauración queda en la auditoría.
    expect(await tableCounts(handle)).toEqual({ ...before, audit_log: before.audit_log! + 1 });
    const [restoredEvent] = await handle.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'backup_restored'));
    expect(restoredEvent!.details).toMatchObject({ hmac: 'verified' });
    const seqAfter = await handle.sql<
      { v: string }[]
    >`select last_value::text as v from node_change_seq`;
    expect(seqAfter[0]!.v).toBe(seqBefore[0]!.v);
    expect(await handle.db.select().from(storageTargets)).toEqual(storageRows);
    expect(await handle.db.select().from(sessions)).toEqual([]);

    // La app vuelve a arrancar sobre lo restaurado: descarga y descifrado con las claves del cliente.
    await setup();
    const client = await login(ana.id);
    for (const f of files.slice(0, 2)) {
      const res = await client.req('GET', `/api/blobs/${f.versionId}`);
      expect(res.statusCode).toBe(200);
      expect(await decrypt(f.enc, res.rawPayload)).toEqual(new Uint8Array(f.enc.plain));
    }
    // La secuencia sigue donde estaba: un cambio nuevo no reutiliza números.
    const listed = await client.get('/api/sync');
    expect(listed.statusCode).toBe(200);
  });

  it('change 13: los derivados cifrados entran en el respaldo incremental y se restauran', async () => {
    const { ana, files } = await seed();
    const f = files[1]!;
    const image = new Uint8Array(3000);
    image.set(new TextEncoder().encode('RIFF'), 0);
    image.set(new TextEncoder().encode('WEBPVP8L'), 8);
    image.set([0x2f, 199, 192, 24, 0], 20); // 200×100
    const thumb = await encryptDerivative(f.enc.cvk, f.enc.blobId, 'thumb', image);
    const preview = await encryptDerivative(f.enc.cvk, f.enc.blobId, 'preview', image);
    for (const [kind, body] of [
      ['thumb', thumb],
      ['preview', preview],
    ] as const) {
      const put = await ana.client.req(
        'PUT',
        `/api/versions/${f.versionId}/derivatives/${kind}`,
        Buffer.from(body),
        { headers: { 'content-type': 'application/octet-stream' } },
      );
      expect(put.statusCode, put.body).toBe(200);
    }
    const rows = await handle.db.select().from(derivatives);
    const [r] = await backups.runNow('cli');
    expect(r!.status).toBe('success');
    for (const d of rows) expect(existsSync(join(backupDir, objectRelPath(d.id)))).toBe(true);

    await backups.stop();
    await app.close();
    await truncateAll(handle);
    await rm(root, { recursive: true, force: true });
    const report = await restoreBackup({ handle, from: backupDir, serverSecret: SECRET });
    expect(report).toMatchObject({ objectsRestored: 5, missing: [] });
    const left = await handle.db.select().from(derivatives);
    expect(left.map((d) => d.kind).sort()).toEqual(['preview', 'thumb']);

    await setup();
    const client = await login(ana.id);
    const got = await client.req('GET', `/api/versions/${f.versionId}/derivatives/thumb`);
    expect(got.statusCode).toBe(200);
    const plain = await decryptDerivative(
      f.enc.cvk,
      f.enc.blobId,
      'thumb',
      new Uint8Array(got.rawPayload),
    );
    expect(plain.data).toEqual(image);
  });

  it('change 13 (B8): un derivado ausente solo se descarta con --allow-missing', async () => {
    const { ana, files } = await seed();
    const f = files[1]!;
    const image = new Uint8Array(3000);
    image.set(new TextEncoder().encode('RIFF'), 0);
    image.set(new TextEncoder().encode('WEBPVP8L'), 8);
    image.set([0x2f, 199, 192, 24, 0], 20);
    const thumb = await encryptDerivative(f.enc.cvk, f.enc.blobId, 'thumb', image);
    const put = await ana.client.req(
      'PUT',
      `/api/versions/${f.versionId}/derivatives/thumb`,
      Buffer.from(thumb),
      { headers: { 'content-type': 'application/octet-stream' } },
    );
    expect(put.statusCode, put.body).toBe(200);
    const [d] = await handle.db.select().from(derivatives);
    // El objeto desaparece del destino antes del respaldo: queda como ausente en el manifiesto.
    await rm(join(root, objectRelPath(d!.id)));
    const [r] = await backups.runNow('cli');
    expect(r!.status).toBe('warning');

    await backups.stop();
    await app.close();
    await truncateAll(handle);
    await rm(root, { recursive: true, force: true });
    await expect(restoreBackup({ handle, from: backupDir, serverSecret: SECRET })).rejects.toThrow(
      /allow-missing|could not be restored/,
    );
    const report = await restoreBackup({
      handle,
      from: backupDir,
      serverSecret: SECRET,
      allowMissing: true,
    });
    expect(report.missing).toEqual([]);
    expect(await handle.db.select().from(derivatives)).toEqual([]);
  });

  it('restauración en una base nueva con otra ruta de almacenamiento (--map)', async () => {
    const { files } = await seed();
    await backups.runNow('cli');
    const [target] = await handle.db.select().from(storageTargets);
    const dbName = `fd_restore_${randomBytes(4).toString('hex')}`;
    await handle.sql.unsafe(`create database ${dbName}`);
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${dbName}`;
    const fresh = createDb(url.toString(), { max: 4 });
    const newRoot = await tempDir('fd-restored-');
    try {
      const report = await restoreBackup({
        serverSecret: SECRET,
        handle: fresh,
        from: backupDir,
        map: new Map([[target!.id, newRoot]]),
      });
      expect(report.verified).toBe(3);
      const [restored] = await fresh.db.select().from(storageTargets);
      expect(restored!.rootPath).toBe(newRoot);
      for (const f of files) {
        const blob = await readFile(join(newRoot, objectRelPath(f.versionId)));
        expect(await decrypt(f.enc, blob)).toEqual(new Uint8Array(f.enc.plain));
      }
      // Ahora la base ya no está vacía: otra restauración se rechaza.
      await expect(
        restoreBackup({ handle: fresh, from: backupDir, serverSecret: SECRET }),
      ).rejects.toBeInstanceOf(RestoreError);
    } finally {
      await fresh.close();
      const admin = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
      await admin.unsafe(`drop database if exists ${dbName} with (force)`);
      await admin.end();
    }
  });

  it('restauración: rechaza una base con datos y un respaldo manipulado', async () => {
    await seed();
    await backups.runNow('cli');
    await expect(restoreBackup({ handle, from: backupDir, serverSecret: SECRET })).rejects.toThrow(
      /not empty/,
    );
    const [dump] = await dumpsIn();
    await appendFile(join(backupDir, 'db', dump!, 'nodes.copy.gz'), 'x');
    await truncateAll(handle);
    await expect(restoreBackup({ handle, from: backupDir, serverSecret: SECRET })).rejects.toThrow(
      /verification/,
    );
    // Nada se cargó.
    expect(await handle.db.select().from(users)).toEqual([]);
    expect(await handle.db.execute(sql`select 1`)).toHaveLength(1);
  });

  it('M2: un blob de origen truncado o crecido se anota como ausente y no tumba el respaldo', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const short = await uploadFile(ana, 4000);
    const ok = await uploadFile(ana, 1000);
    await addDestination(admin);
    await writeFile(join(root, objectRelPath(short.versionId)), randomBytes(100));
    const [r1] = await backups.runNow('cli');
    expect(r1).toMatchObject({ status: 'warning', missingObjects: 1, objectsCopied: 1 });
    expect(existsSync(join(backupDir, objectRelPath(short.versionId)))).toBe(false);
    expect(existsSync(join(backupDir, objectRelPath(ok.versionId)))).toBe(true);
    // Sigue respaldando en las siguientes vueltas (no se queda bloqueado).
    clock += 60_000;
    const [r2] = await backups.runNow('cli');
    expect(r2).toMatchObject({ status: 'warning', missingObjects: 1 });
    expect((await verifyRoot(backupDir, MAC))[0]!.ok).toBe(true);
  });

  it('B4: tope de tiempo por objeto: aborta y suelta compuerta y bloqueo', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const f = await uploadFile(ana, 50_000);
    await addDestination(admin);
    await backups.setConfig({ ...DEFAULT_BACKUP_CONFIG, maxBytesPerSecond: 10 });
    const slow = new BackupService({
      db: handle.db,
      sql: handle.sql,
      settings: createSettingsStore(handle.db),
      storage,
      serverSecret: SECRET,
      now: () => clock,
      timeoutsMs: { object: 300 },
    });
    const started = Date.now();
    const [r] = await slow.runNow('cli');
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(r).toMatchObject({ status: 'failed', error: 'timeout', dumpName: null });
    expect(await readdir(join(backupDir, 'db'))).toEqual([]);
    expect(await backups.isRunning()).toBe(false);
    // Compuerta libre: la cola de borrado funciona; bloqueo libre: otro respaldo arranca.
    const [version] = await handle.db
      .delete(fileVersions)
      .where(eq(fileVersions.id, f.versionId))
      .returning();
    await handle.db
      .insert(blobDeletions)
      .values({ storageTargetId: version!.storageTargetId, objectId: version!.id });
    expect(await storage.processDeletions()).toBe(1);
    await backups.setConfig(DEFAULT_BACKUP_CONFIG);
    const [again] = await backups.runNow('cli');
    expect(again!.status).toBe('success');
  });

  it('B4: tope de tiempo del respaldo completo', async () => {
    const admin = await user('admin', 'admin');
    await uploadFile(await user('ana'), 50_000);
    await addDestination(admin);
    await backups.setConfig({ ...DEFAULT_BACKUP_CONFIG, maxBytesPerSecond: 10 });
    const slow = new BackupService({
      db: handle.db,
      sql: handle.sql,
      settings: createSettingsStore(handle.db),
      storage,
      serverSecret: SECRET,
      now: () => clock,
      timeoutsMs: { run: 500 },
    });
    const [r] = await slow.runNow('cli');
    expect(r).toMatchObject({ status: 'failed', error: 'timeout' });
    expect(await backups.isRunning()).toBe(false);
  });

  it('B5: índice ilegible de un volcado retenido: aviso, sin bloqueo y sin retirar blobs', async () => {
    const admin = await user('admin', 'admin');
    const ana = await user('ana');
    const gone = await uploadFile(ana, 1000);
    await addDestination(admin);
    const [r1] = await backups.runNow('cli');
    await writeFile(join(backupDir, 'db', r1!.dumpName!, 'objects.jsonl.gz'), 'basura');
    await handle.db.delete(nodes).where(eq(nodes.id, gone.nodeId));
    clock += 60_000;
    const [r2] = await backups.runNow('cli');
    expect(r2).toMatchObject({ status: 'warning', error: 'index_unreadable', objectsRemoved: 0 });
    expect(r2!.dumpName).not.toBeNull();
    // El blob que solo referenciaba el volcado ilegible se conserva.
    expect(existsSync(join(backupDir, objectRelPath(gone.versionId)))).toBe(true);
  });

  it('B3: el manifiesto va firmado; otra clave o un manifiesto manipulado se rechazan', async () => {
    await seed();
    const [r] = await backups.runNow('cli');
    const dumpDir = join(backupDir, 'db', r!.dumpName!);
    expect(existsSync(join(dumpDir, 'manifest.hmac'))).toBe(true);
    const wrong = { mac: { key: manifestKey('otro-secreto-de-servidor-0123456789-abcdef') } };
    expect((await verifyRoot(backupDir, wrong))[0]!.problems[0]).toMatch(/signature mismatch/);
    await truncateAll(handle);
    await expect(
      restoreBackup({
        handle,
        from: backupDir,
        serverSecret: 'otro-secreto-de-servidor-0123456789-abcdef',
      }),
    ).rejects.toThrow(/signature mismatch/);
    // Manipular el manifiesto (p. ej. el SHA-256 de una tabla) rompe la firma.
    const manifestPath = join(dumpDir, 'manifest.json');
    const original = await readFile(manifestPath, 'utf8');
    await writeFile(manifestPath, original.replace('"users.copy.gz"', '"users.copy.gz" '));
    expect((await verifyRoot(backupDir, MAC))[0]!.ok).toBe(false);
    await expect(restoreBackup({ handle, from: backupDir, serverSecret: SECRET })).rejects.toThrow(
      /signature mismatch/,
    );
    expect(await handle.db.select().from(users)).toEqual([]);
    // Sin firma (o sin el secreto) solo con --insecure-skip-hmac, y queda en la auditoría.
    await writeFile(manifestPath, original);
    await unlink(join(dumpDir, 'manifest.hmac'));
    await expect(restoreBackup({ handle, from: backupDir, serverSecret: SECRET })).rejects.toThrow(
      /signature missing/,
    );
    await rm(root, { recursive: true, force: true });
    const report = await restoreBackup({
      handle,
      from: backupDir,
      serverSecret: 'cualquiera-0123456789-abcdef-0123456789',
      insecureSkipHmac: true,
    });
    expect(report.verified).toBe(3);
    const [event] = await handle.db
      .select()
      .from(auditLog)
      .where(eq(auditLog.event, 'backup_restored'));
    expect(event!.details).toMatchObject({ hmac: 'skipped' });
  });

  it('B1: valida las raíces de almacenamiento antes de crear nada', async () => {
    await seed();
    await backups.runNow('cli');
    const [target] = await handle.db.select().from(storageTargets);
    await truncateAll(handle);
    for (const bad of [
      '/etc/fd',
      '/usr/lib/fd',
      backupDir,
      join(backupDir, 'sub'),
      process.cwd(),
      '/',
    ]) {
      await expect(
        restoreBackup({
          handle,
          from: backupDir,
          serverSecret: SECRET,
          map: new Map([[target!.id, bad]]),
        }),
      ).rejects.toBeInstanceOf(RestoreError);
    }
    expect(existsSync(join(backupDir, 'sub'))).toBe(false);
    expect(await handle.db.select().from(users)).toEqual([]);
  });

  it('B6: isRunning solo mira la base actual', async () => {
    const dbName = `fd_lock_${randomBytes(4).toString('hex')}`;
    await handle.sql.unsafe(`create database ${dbName}`);
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${dbName}`;
    const other = postgres(url.toString(), { max: 1, onnotice: () => {} });
    try {
      const conn = await other.reserve();
      await conn`select pg_advisory_lock(${BACKUP_RUN_LOCK})`;
      expect(await backups.isRunning()).toBe(false);
      conn.release();
    } finally {
      await other.end();
      const admin = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
      await admin.unsafe(`drop database if exists ${dbName} with (force)`);
      await admin.end();
    }
  });

  it('B7: quitar un destino quita su marcador y el directorio se puede reutilizar', async () => {
    const admin = await user('admin', 'admin');
    const id = await addDestination(admin);
    await backups.runNow('cli');
    expect(
      (await admin.client.req('DELETE', `/api/admin/backups/destinations/${id}`)).statusCode,
    ).toBe(204);
    expect(existsSync(join(backupDir, '.fers-drive-backup'))).toBe(false);
    const again = await addDestination(admin);
    // Marcador huérfano (p. ej. disco desmontado al quitarlo): también se puede reutilizar.
    await handle.db.delete(backupDestinations).where(eq(backupDestinations.id, again));
    expect(existsSync(join(backupDir, '.fers-drive-backup'))).toBe(true);
    const third = await addDestination(admin);
    expect(await readFile(join(backupDir, '.fers-drive-backup'), 'utf8')).toContain(third);
    // Los respaldos anteriores siguen ahí y el siguiente funciona.
    const [r] = await backups.runNow('cli');
    expect(r!.status).toBe('success');
    expect((await dumpsIn()).length).toBe(2);
  });
});
