import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  chmodSync,
  linkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDecryptStream,
  decryptNodeMeta,
  decryptVersionMeta,
  deriveContentKeys,
  encryptNodeMeta,
  generateIdentity,
  generateKey,
  openImportNodeKey,
  openImportReport,
  rekeySealedImport,
  signEncryptionKey,
  unwrapContentKey,
  unwrapNodeKey,
} from '@fers-drive/crypto';
import {
  type AcceptImportResponse,
  type ImportJob,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { eq, sql } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { hashAuthKey, randomToken } from '../src/auth/primitives.js';
import { encryptTotpSecret, generateTotp, newTotpSecret } from '../src/auth/totp.js';
import type { ImporterConfig } from '../src/config.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { fileVersions, imports, nodes, sessions, users } from '../src/db/schema.js';
import { objectRelPath } from '../src/storage/paths.js';
import type { StorageService } from '../src/storage/service.js';
import { STATE_TTL_MS, importLogError } from '../src/import/service.js';
import { Client, TEST_TOTP_KEY, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();
const b = toBase64Url;

interface Admin {
  id: string;
  rootId: string;
  rootNk: Uint8Array;
  identity: Awaited<ReturnType<typeof generateIdentity>>;
  authKey: Uint8Array;
  totpSecret: string;
  client: Client;
}

const MARKER = 'contenido-en-claro-unico-7f3a';

describe.skipIf(!hasDb)('importación del admin desde una ruta montada (PostgreSQL)', () => {
  let handle: DbHandle;
  let app: FastifyInstance;
  let storage: StorageService;
  let storageRoot: string;
  let src: string;
  let clock = Date.now();
  let admin: Admin;

  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 8 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle?.close();
  });

  function buildSource(dir: string) {
    mkdirSync(join(dir, 'a', 'b'), { recursive: true });
    writeFileSync(join(dir, 'a', 'hola.txt'), `hola ${MARKER}`);
    writeFileSync(join(dir, 'a', 'vacio.txt'), '');
    writeFileSync(join(dir, 'a', 'b', 'grande.bin'), randomBytes(3 * 1024 * 1024 + 17));
    // Duplicado tras NFC: «é» compuesto y descompuesto.
    writeFileSync(join(dir, 'a', 'caf\u00e9.txt'), 'nfc');
    writeFileSync(join(dir, 'a', 'cafe\u0301.txt'), 'nfd');
    // Enlaces simbólicos hacia fuera (archivo y carpeta): nunca se siguen.
    symlinkSync('/etc/passwd', join(dir, 'enlace'));
    symlinkSync('/etc', join(dir, 'a', 'enlace-dir'));
    // Nombre que no es UTF-8 válido.
    writeFileSync(Buffer.from(join(dir, 'a', 'mal-\xff.txt'), 'latin1'), 'x');
    try {
      execFileSync('mkfifo', [join(dir, 'tuberia')]);
    } catch {
      // sin mkfifo: se omite
    }
  }

  async function start(importer: Partial<ImporterConfig> = {}, storageOpts = {}) {
    clock = Date.now();
    // Base limpia: el destino inicial se crea con la raíz de este almacenamiento.
    await truncateAll(handle);
    if (storageRoot) await rm(storageRoot, { recursive: true, force: true });
    ({ storage, root: storageRoot } = await makeStorage(handle, storageOpts));
    app = await makeApp(handle, {
      storage,
      now: () => clock,
      config: {
        importer: {
          roots: { usb: src, sistema: '/etc', datos: storageRoot, falta: '/no/existe' },
          bytesPerSec: 1e9,
          maxNodes: 1000,
          ...importer,
        },
      },
    });
    await app.ready();
  }

  beforeEach(async () => {
    await truncateAll(handle);
    src = await mkdtemp(join(tmpdir(), 'fd-import-src-'));
    buildSource(src);
    await start();
    admin = await makeAdmin('admin');
  });
  afterEach(async () => {
    await app?.close();
    await rm(storageRoot, { recursive: true, force: true });
    await rm(src, { recursive: true, force: true });
  });

  async function makeAdmin(username: string, role: 'admin' | 'user' = 'admin'): Promise<Admin> {
    const id = randomUUID();
    const rootId = randomUUID();
    const identity = await generateIdentity();
    const rootNk = generateKey();
    const authKey = randomBytes(32);
    const totpSecret = newTotpSecret();
    await handle.db.insert(users).values({
      id,
      username,
      role,
      status: 'active',
      totpEnabled: true,
      authHash: await hashAuthKey(authKey),
      totpSecretEnc: encryptTotpSecret(TEST_TOTP_KEY, totpSecret),
      pkEnc: Buffer.from(identity.encPublicKey),
      pkSign: Buffer.from(identity.signPublicKey),
      pkSig: Buffer.from(await signEncryptionKey(identity.signSeed, id, identity.encPublicKey)),
    });
    await handle.db.insert(nodes).values({
      id: rootId,
      ownerId: id,
      type: 'folder',
      encMeta: Buffer.from(await encryptNodeMeta(rootNk, rootId, { name: 'Mi unidad' })),
      wrappedKey: randomBytes(74),
      wrapKind: 'master',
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
    return { id, rootId, rootNk, identity, authKey, totpSecret, client };
  }

  async function unlock(a: Admin = admin) {
    clock += 30_000;
    const res = await a.client.post('/api/admin/import/unlock', {
      authKey: b(a.authKey),
      totpCode: generateTotp(a.totpSecret, clock),
    });
    expect(res.statusCode).toBe(200);
  }

  async function begin(paths: string[], a: Admin = admin) {
    const id = randomUUID();
    const res = await a.client.post('/api/admin/imports', {
      id,
      rootNodeId: randomUUID(),
      source: 'usb',
      paths,
      destParentId: a.rootId,
      rootName: 'Importado de USB – prueba',
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json<ImportJob>();
  }

  async function job(id: string): Promise<ImportJob> {
    return (await admin.client.get(`/api/admin/imports/${id}`)).json<ImportJob>();
  }

  const keys = () => ({
    publicKey: admin.identity.encPublicKey,
    secretKey: admin.identity.encSecretKey,
  });

  async function importedNodes(importId: string) {
    return handle.db.select().from(nodes).where(eq(nodes.wrapRef, importId));
  }

  /** Árbol descifrado con la clave privada del admin: ruta → contenido (o null si carpeta). */
  async function decryptTree(importId: string, rootNodeId: string) {
    const rows = await handle.db.select().from(nodes).where(eq(nodes.ownerId, admin.id));
    const byId = new Map(rows.map((r) => [r.id, r]));
    const nk = new Map<string, Uint8Array>([[admin.rootId, admin.rootNk]]);
    const keyOf = async (id: string): Promise<Uint8Array> => {
      const known = nk.get(id);
      if (known) return known;
      const n = byId.get(id)!;
      const k =
        n.wrapKind === 'sealed_import'
          ? await openImportNodeKey(keys(), n.wrappedKey, { nodeId: n.id, importId })
          : await unwrapNodeKey(await keyOf(n.parentId!), n.wrappedKey, {
              childId: n.id,
              parentId: n.parentId!,
              epoch: n.keyEpoch,
            });
      nk.set(id, k);
      return k;
    };
    const out = new Map<string, Buffer | null>();
    const pathOf = async (id: string): Promise<string> => {
      if (id === rootNodeId) return '';
      const n = byId.get(id)!;
      const name = (await decryptNodeMeta(await keyOf(id), id, n.encMeta)).name;
      const parent = await pathOf(n.parentId!);
      return parent ? `${parent}/${name}` : name;
    };
    for (const n of rows) {
      if (n.id === admin.rootId || n.id === rootNodeId) continue;
      if (!(await isUnder(byId, n.id, rootNodeId))) continue;
      const path = await pathOf(n.id);
      if (n.type === 'folder') {
        out.set(path, null);
        continue;
      }
      const [v] = await handle.db
        .select()
        .from(fileVersions)
        .where(eq(fileVersions.id, n.currentVersionId!));
      const cvk = await unwrapContentKey(await keyOf(n.id), v!.wrappedCvk, {
        versionId: v!.id,
        nodeId: n.id,
        epoch: n.keyEpoch,
      });
      const vmeta = await decryptVersionMeta(cvk, v!.blobId, v!.encVmeta);
      const blob = await readFile(join(storageRoot, objectRelPath(v!.id)));
      const ck = await deriveContentKeys(cvk, v!.blobId);
      const plain = new Uint8Array(
        await new Response(
          new Blob([blob]).stream().pipeThrough(createDecryptStream(ck, { realSize: vmeta.size })),
        ).arrayBuffer(),
      );
      out.set(path, Buffer.from(plain));
    }
    void importId;
    return out;
  }

  async function isUnder(
    byId: Map<string, typeof nodes.$inferSelect>,
    id: string,
    ancestor: string,
  ): Promise<boolean> {
    let cur = byId.get(id);
    while (cur?.parentId) {
      if (cur.parentId === ancestor) return true;
      cur = byId.get(cur.parentId);
    }
    return false;
  }

  /** Acepta todo lo de una importación de arriba abajo (como el navegador). */
  async function acceptAll(importId: string) {
    for (;;) {
      const rows = await importedNodes(importId);
      const pending = rows.filter((r) => r.wrapKind === 'sealed_import');
      if (pending.length === 0) return;
      const all = await handle.db.select().from(nodes).where(eq(nodes.ownerId, admin.id));
      const byId = new Map(all.map((r) => [r.id, r]));
      const ready = pending.filter((n) => byId.get(n.parentId!)!.wrapKind !== 'sealed_import');
      const batch = [];
      for (const n of ready) {
        const parent = byId.get(n.parentId!)!;
        const parentNk = await nkOf(byId, parent.id, importId);
        const versions = await handle.db
          .select()
          .from(fileVersions)
          .where(eq(fileVersions.nodeId, n.id));
        const out = await rekeySealedImport({
          keys: keys(),
          importId,
          node: { ...n, parentId: n.parentId! },
          parentNk,
          versions: versions.map((v) => ({ id: v.id, wrappedCvk: v.wrappedCvk })),
        });
        batch.push({
          id: n.id,
          keyEpoch: n.keyEpoch,
          parentKeyEpoch: parent.keyEpoch,
          wrappedKey: b(out.wrappedKey),
          encMeta: b(out.encMeta),
          versions: out.versions.map((v) => ({ id: v.id, wrappedCvk: b(v.wrappedCvk) })),
        });
      }
      const res = await admin.client.post(`/api/admin/imports/${importId}/accept`, {
        nodes: batch,
      });
      expect(res.statusCode, res.body).toBe(200);
      // La respuesta trae cada nodo tal como quedó (la web lo comprueba campo a campo).
      const reply = res.json<AcceptImportResponse>();
      expect(reply.accepted).toBe(batch.length);
      for (const sent of batch) {
        const got = reply.nodes.find((n) => n.id === sent.id);
        expect(got).toMatchObject({
          wrappedKey: sent.wrappedKey,
          encMeta: sent.encMeta,
          keyEpoch: sent.keyEpoch + 1,
          wrapKind: 'parent',
          wrapRef: null,
        });
      }
    }
  }

  async function nkOf(
    byId: Map<string, typeof nodes.$inferSelect>,
    id: string,
    importId: string,
  ): Promise<Uint8Array> {
    if (id === admin.rootId) return admin.rootNk;
    const n = byId.get(id)!;
    if (n.wrapKind === 'sealed_import') {
      return openImportNodeKey(keys(), n.wrappedKey, { nodeId: n.id, importId });
    }
    return unwrapNodeKey(await nkOf(byId, n.parentId!, importId), n.wrappedKey, {
      childId: n.id,
      parentId: n.parentId!,
      epoch: n.keyEpoch,
    });
  }

  async function leftovers() {
    const tmp = join(storageRoot, 'tmp');
    const temps = existsSync(tmp) ? readdirSync(tmp) : [];
    const uploading = await handle.db
      .select({ id: fileVersions.id })
      .from(fileVersions)
      .where(eq(fileVersions.status, 'uploading'));
    return { temps, uploading: uploading.length };
  }

  it('solo el admin, y explorar exige reautenticación reciente', async () => {
    const user = await makeAdmin('usuaria', 'user');
    expect((await user.client.get('/api/admin/import/sources')).statusCode).toBe(403);
    const locked = await admin.client.get('/api/admin/import/sources');
    expect(locked.statusCode).toBe(403);
    expect(locked.json().error).toBe('import_locked');
    const bad = await admin.client.post('/api/admin/import/unlock', {
      authKey: b(admin.authKey),
      totpCode: '000000',
    });
    expect(bad.statusCode).toBe(401);
    // L5: la misma respuesta con la contraseña mal que con el código mal (no dice cuál acertó).
    const badPw = await admin.client.post('/api/admin/import/unlock', {
      authKey: b(randomBytes(32)),
      totpCode: generateTotp(admin.totpSecret, clock),
    });
    expect(badPw.statusCode).toBe(401);
    expect(badPw.json().error).toBe('invalid_credentials');
    expect(bad.json().error).toBe('invalid_credentials');
    expect(
      (await admin.client.post('/api/admin/import/browse', { source: 'usb', path: '' })).statusCode,
    ).toBe(403);
    await unlock();
    const sources = (await admin.client.get('/api/admin/import/sources')).json<
      { name: string; problem: string | null }[]
    >();
    const by = new Map(sources.map((s) => [s.name, s.problem]));
    expect(by.get('usb')).toBeNull();
    expect(by.get('sistema')).toBe('denied');
    expect(by.get('datos')).toBe('overlap');
    expect(by.get('falta')).toBe('missing');
    // El desbloqueo caduca a los 15 minutos.
    clock += 16 * 60_000;
    await handle.db
      .update(sessions)
      .set({ lastSeen: new Date(clock), expiresAt: new Date(clock + 3600_000) });
    expect((await admin.client.get('/api/admin/import/sources')).statusCode).toBe(403);
  });

  it('explora con totales, sin seguir enlaces y sin salir de la raíz', async () => {
    await unlock();
    const root = await admin.client.post('/api/admin/import/browse', { source: 'usb', path: '' });
    expect(root.statusCode).toBe(200);
    expect(root.headers['cache-control']).toBe('no-store');
    const body = root.json<{
      entries: { name: string; type: string; skip: string | null }[];
      totals: { folders: number; files: number; skipped: number };
    }>();
    const enlace = body.entries.find((e) => e.name === 'enlace')!;
    expect(enlace).toMatchObject({ type: 'other', skip: 'symlink' });
    expect(body.totals.folders).toBe(1);
    const a = (
      await admin.client.post('/api/admin/import/browse', { source: 'usb', path: 'a' })
    ).json<{ entries: { name: string; skip: string | null }[]; totals: { bytes: number } }>();
    expect(a.entries.find((e) => e.name === 'enlace-dir')?.skip).toBe('symlink');
    expect(a.entries.some((e) => e.skip === 'invalid_name')).toBe(true);
    for (const path of ['..', 'a/../..', '/etc', 'a/./b', 'a//b']) {
      const res = await admin.client.post('/api/admin/import/browse', { source: 'usb', path });
      expect(res.statusCode, path).toBe(400);
    }
    for (const path of ['enlace', 'a/enlace-dir', 'no-existe']) {
      const res = await admin.client.post('/api/admin/import/browse', { source: 'usb', path });
      expect(res.statusCode, path).toBe(404);
    }
    expect(
      (await admin.client.post('/api/admin/import/browse', { source: 'sistema', path: '' }))
        .statusCode,
    ).toBe(409);
    expect(
      (await admin.client.post('/api/admin/import/browse', { source: 'nada', path: '' }))
        .statusCode,
    ).toBe(404);
    const scan = (
      await admin.client.post('/api/admin/import/scan', { source: 'usb', paths: [''] })
    ).json<{ files: number; folders: number; skipped: number; tooMany: boolean }>();
    expect(scan).toMatchObject({ files: 5, folders: 3, tooMany: false });
    expect(scan.skipped).toBeGreaterThanOrEqual(3);
    // Un enlace simbólico no se puede elegir.
    const res = await admin.client.post('/api/admin/imports', {
      id: randomUUID(),
      rootNodeId: randomUUID(),
      source: 'usb',
      paths: ['enlace'],
      destParentId: admin.rootId,
      rootName: 'x',
    });
    expect(res.statusCode).toBe(404);
  });

  it('importa sellando para el admin, sin claro en la BD ni temporales, y se acepta', async () => {
    await unlock();
    const started = await begin(['']);
    await app.importer!.idle();
    const done = await job(started.id);
    expect(done.status).toBe('completed');
    expect(done).toMatchObject({ totalFiles: 5, doneFiles: 5, failed: 0 });
    expect(done.skipped).toBeGreaterThanOrEqual(3);
    expect(done.pendingNodes).toBe(9);

    // Informe sellado: solo el admin lo abre.
    const report = await openImportReport(keys(), started.id, fromBase64Url(done.encReport!));
    const codes = new Map(report.errors.map((e) => [e.path, e.code]));
    expect(codes.get('enlace')).toBe('symlink');
    expect(codes.get('a/enlace-dir')).toBe('symlink');
    expect([...codes.values()]).toContain('invalid_name');
    const other = await generateIdentity();
    await expect(
      openImportReport(
        { publicKey: other.encPublicKey, secretKey: other.encSecretKey },
        started.id,
        fromBase64Url(done.encReport!),
      ),
    ).rejects.toThrow();

    // Nada en claro: ni nombres en la BD (estado borrado), ni contenido en el disco.
    const [row] = await handle.db.select().from(imports).where(eq(imports.id, started.id));
    expect(row!.encState).toBeNull();
    const dump = JSON.stringify(
      await handle.db.execute(sql`
        select (select json_agg(n) from nodes n)::text as n, (select json_agg(i) from imports i)::text as i,
               (select json_agg(a) from audit_log a)::text as a, (select json_agg(v) from file_versions v)::text as v`),
    );
    for (const needle of [
      'hola.txt',
      'grande.bin',
      'vacio.txt',
      'caf\u00e9.txt',
      'enlace-dir',
      MARKER,
    ]) {
      expect(dump.includes(needle), needle).toBe(false);
      expect(dump.includes(Buffer.from(needle).toString('hex')), needle).toBe(false);
    }
    const files = readdirSync(join(storageRoot, 'objects'), {
      recursive: true,
      withFileTypes: true,
    });
    for (const f of files.filter((x) => x.isFile())) {
      const data = await readFile(join(f.parentPath, f.name));
      expect(data.includes(Buffer.from(MARKER))).toBe(false);
    }
    expect(await leftovers()).toEqual({ temps: [], uploading: 0 });

    // Estructura y contenido idénticos (descifrando como el admin).
    const tree = await decryptTree(started.id, started.rootNodeId);
    const expected = new Map<string, Buffer | null>([
      ['usb/a', null],
      ['usb/a/b', null],
      ['usb/a/hola.txt', await readFile(join(src, 'a', 'hola.txt'))],
      ['usb/a/vacio.txt', Buffer.alloc(0)],
      ['usb/a/b/grande.bin', await readFile(join(src, 'a', 'b', 'grande.bin'))],
    ]);
    for (const [path, content] of expected) {
      expect(tree.has(path), path).toBe(true);
      if (content) expect(Buffer.compare(tree.get(path)!, content), path).toBe(0);
    }
    // Duplicado por NFC: los dos se conservan con nombres distintos.
    const cafes = [...tree.keys()].filter((p) => p.normalize('NFC').startsWith('usb/a/caf\u00e9'));
    expect(cafes).toHaveLength(2);

    // Mientras no se acepte, nada se crea dentro (ni con claves elegidas por el servidor).
    const child = await admin.client.post('/api/nodes', {
      id: randomUUID(),
      parentId: started.rootNodeId,
      encMeta: b(randomBytes(106)),
      wrappedKey: b(randomBytes(74)),
    });
    expect(child.statusCode).toBe(409);
    expect(child.json().error).toBe('import_pending');
    // Ni se rota un subárbol con nodos sin aceptar.
    const plan = await admin.client.get(`/api/nodes/${started.rootNodeId}/rotation`);
    expect(plan.statusCode).toBe(409);

    // Aceptar en orden: un hijo antes que su padre no se acepta.
    const rows = await importedNodes(started.id);
    const deep = rows.find(
      (r) => r.parentId !== started.rootNodeId && r.id !== started.rootNodeId,
    )!;
    const early = await admin.client.post(`/api/admin/imports/${started.id}/accept`, {
      nodes: [
        {
          id: deep.id,
          keyEpoch: 0,
          parentKeyEpoch: 0,
          wrappedKey: b(randomBytes(74)),
          encMeta: b(randomBytes(106)),
          versions: [],
        },
      ],
    });
    expect(early.statusCode).toBe(409);

    await acceptAll(started.id);
    expect((await job(started.id)).pendingNodes).toBe(0);
    const after = await importedNodes(started.id);
    expect(after).toHaveLength(0); // wrap_ref se borra al aceptar
    const accepted = await decryptTree(started.id, started.rootNodeId);
    for (const [path, content] of expected) {
      if (content) expect(Buffer.compare(accepted.get(path)!, content), path).toBe(0);
    }
  });

  it('cancela un trabajo en curso sin dejar temporales ni versiones a medias', async () => {
    await app.close();
    await start({ bytesPerSec: 1_000_000 });
    admin = await makeAdmin('admin2');
    await unlock();
    const started = await begin(['a']);
    await new Promise((r) => setTimeout(r, 400));
    const res = await admin.client.post(`/api/admin/imports/${started.id}/cancel`);
    expect(res.statusCode).toBe(200);
    await app.importer!.idle();
    const j = await job(started.id);
    expect(j.status).toBe('cancelled');
    expect(j.doneFiles).toBeLessThan(5);
    expect(await leftovers()).toEqual({ temps: [], uploading: 0 });
    const [row] = await handle.db.select().from(imports).where(eq(imports.id, started.id));
    expect(row!.encState).toBeNull();
  });

  it('se reanuda tras reiniciar el proceso sin duplicar nada', async () => {
    await app.close();
    await start({ bytesPerSec: 2_000_000 });
    admin = await makeAdmin('admin3');
    await unlock();
    const started = await begin(['a']);
    await new Promise((r) => setTimeout(r, 1200));
    await app.close(); // sigue `running` en la BD
    const [mid] = await handle.db.select().from(imports).where(eq(imports.id, started.id));
    expect(mid!.status).toBe('running');
    app = await makeApp(handle, {
      storage,
      now: () => clock,
      config: { importer: { roots: { usb: src }, bytesPerSec: 1e9, maxNodes: 1000 } },
    });
    admin.client = Object.assign(new Client(app), { cookie: admin.client.cookie });
    await app.ready();
    await new Promise((r) => setTimeout(r, 50));
    await app.importer!.idle();
    const j = await job(started.id);
    expect(j.status).toBe('completed');
    expect(j.doneFiles).toBe(5);
    expect(await leftovers()).toEqual({ temps: [], uploading: 0 });
    const tree = await decryptTree(started.id, started.rootNodeId);
    expect([...tree.keys()].filter((p) => p.endsWith('grande.bin'))).toHaveLength(1);
    expect(tree.size).toBe(7);
    // El archivo a medias se purgó (lápida) y se reimportó con otro id: la sincronización desde
    // cero trae todos los nodos importados y ninguno con lápida (un id borrado no se reutiliza).
    const sync = (await admin.client.get('/api/sync?since=0&limit=1000')).json<{
      nodes: { id: string; wrapRef?: string | null; type: string }[];
      tombstones: string[] | { id: string }[];
    }>();
    const tombs = new Set(
      (sync.tombstones as (string | { id: string })[]).map((t) =>
        typeof t === 'string' ? t : t.id,
      ),
    );
    expect(tombs.size).toBeGreaterThan(0);
    const imported = await importedNodes(started.id);
    expect(imported.filter((n) => n.type === 'file')).toHaveLength(5);
    const synced = new Set(sync.nodes.map((n) => n.id));
    for (const n of imported) {
      expect(synced.has(n.id)).toBe(true);
      expect(tombs.has(n.id)).toBe(false);
    }
  });

  it('un archivo que cambia durante la lectura va al informe y no se importa', async () => {
    await app.close();
    await start({ bytesPerSec: 1_000_000 });
    admin = await makeAdmin('admin4');
    await unlock();
    const started = await begin(['a/b/grande.bin']);
    await new Promise((r) => setTimeout(r, 500));
    appendFileSync(join(src, 'a', 'b', 'grande.bin'), 'más');
    await app.importer!.idle();
    const j = await job(started.id);
    expect(j.status).toBe('completed');
    expect(j).toMatchObject({ doneFiles: 0, failed: 1 });
    const report = await openImportReport(keys(), started.id, fromBase64Url(j.encReport!));
    expect(report.errors).toEqual([{ path: 'a/b/grande.bin', code: 'changed' }]);
    const files = (await importedNodes(started.id)).filter((n) => n.type === 'file');
    expect(files).toHaveLength(0);
    expect(await leftovers()).toEqual({ temps: [], uploading: 0 });
  });

  it('respeta el tope global: falla sin dejar nada a medias y se puede reanudar', async () => {
    await app.close();
    await start({}, { maxBytes: 1_000_000 });
    admin = await makeAdmin('admin5');
    await unlock();
    const started = await begin(['a']);
    await app.importer!.idle();
    const j = await job(started.id);
    expect(j.status).toBe('failed');
    expect(j.errorCode).toBe('insufficient_storage');
    expect(await leftovers()).toEqual({ temps: [], uploading: 0 });
    // El estado cifrado se conserva para reanudar.
    const [row] = await handle.db.select().from(imports).where(eq(imports.id, started.id));
    expect(row!.encState).not.toBeNull();
    // Otra importación no puede empezar mientras… sí puede (la anterior está fallida); y reanudar
    // exige estar desbloqueado.
    const resumed = await admin.client.post(`/api/admin/imports/${started.id}/resume`);
    expect(resumed.statusCode).toBe(200);
    await app.importer!.idle();
    expect((await job(started.id)).errorCode).toBe('insufficient_storage');
    const cancelled = await admin.client.post(`/api/admin/imports/${started.id}/cancel`);
    expect(cancelled.json<ImportJob>().status).toBe('cancelled');
  });

  it('el estado de un trabajo fallido caduca a los 7 días', async () => {
    await app.close();
    await start({}, { maxBytes: 1_000_000 });
    admin = await makeAdmin('admin6');
    await unlock();
    const started = await begin(['a']);
    await app.importer!.idle();
    expect((await job(started.id)).status).toBe('failed');
    expect(await app.importer!.expireFailed()).toBe(0);
    clock += 8 * 24 * 3600_000;
    expect(await app.importer!.expireFailed()).toBe(1);
    const [row] = await handle.db.select().from(imports).where(eq(imports.id, started.id));
    expect(row).toMatchObject({ status: 'cancelled', errorCode: 'expired', encState: null });
    expect(row!.encReport).not.toBeNull();
  });

  it('un solo trabajo aunque lleguen dos altas a la vez; enlaces duros y carpetas profundas', async () => {
    // Enlaces duros: comparten inodo con otro archivo (quizá de fuera de la fuente): se omiten.
    mkdirSync(join(src, 'p'));
    linkSync(join(src, 'a', 'hola.txt'), join(src, 'p', 'duro.txt'));
    // Más profunda que el tope (64): se omite como `too_deep`, sin dar el recuento por truncado.
    const deep = join(src, 'p', ...Array.from({ length: 66 }, () => 'd'));
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(deep, 'fondo.txt'), 'x');
    writeFileSync(join(src, 'p', 'arriba.txt'), 'y');
    await unlock();
    const scan = (
      await admin.client.post('/api/admin/import/scan', { source: 'usb', paths: ['p'] })
    ).json<{ files: number; truncated: boolean; tooMany: boolean }>();
    expect(scan).toMatchObject({ truncated: false, tooMany: false });
    const post = () =>
      admin.client.post('/api/admin/imports', {
        id: randomUUID(),
        rootNodeId: randomUUID(),
        source: 'usb',
        paths: ['p'],
        destParentId: admin.rootId,
        rootName: 'x',
      });
    const [r1, r2] = await Promise.all([post(), post()]);
    expect([r1.statusCode, r2.statusCode].sort()).toEqual([201, 409]);
    const started = (r1.statusCode === 201 ? r1 : r2).json<ImportJob>();
    await app.importer!.idle();
    const j = await job(started.id);
    expect(j.status).toBe('completed');
    const report = await openImportReport(keys(), started.id, fromBase64Url(j.encReport!));
    expect(report.errors.map((e) => e.code)).toEqual(
      expect.arrayContaining(['too_deep', 'hardlink']),
    );
    expect(j.doneFiles).toBe(1); // solo p/arriba.txt
  });

  it('al reanudar no rellena una carpeta ya aceptada que el admin sacó de la importación', async () => {
    await app.close();
    await start({}, { maxBytes: 1_000_000 });
    admin = await makeAdmin('admin7');
    await unlock();
    const started = await begin(['a']);
    await app.importer!.idle();
    expect((await job(started.id)).status).toBe('failed'); // grande.bin no cabe
    await acceptAll(started.id);
    // El admin saca «a/b» (ya aceptada) de la importación; la fuente cambia y se reanuda.
    expect(await importedNodes(started.id)).toHaveLength(0);
    const all = await handle.db.select().from(nodes).where(eq(nodes.ownerId, admin.id));
    const folderA = all.find((n) => n.parentId === started.rootNodeId)!;
    const folderB = all.find((n) => n.parentId === folderA.id && n.type === 'folder')!;
    await handle.db.update(nodes).set({ parentId: admin.rootId }).where(eq(nodes.id, folderB.id));
    rmSync(join(src, 'a', 'b', 'grande.bin'));
    writeFileSync(join(src, 'a', 'b', 'nuevo.txt'), 'nuevo');
    const resumed = await admin.client.post(`/api/admin/imports/${started.id}/resume`);
    expect(resumed.statusCode, resumed.body).toBe(200);
    await app.importer!.idle();
    const j = await job(started.id);
    expect(j.status).toBe('completed');
    const report = await openImportReport(keys(), started.id, fromBase64Url(j.encReport!));
    expect(report.errors).toContainEqual({ path: 'a/b', code: 'moved' });
    const inB = await handle.db.select().from(nodes).where(eq(nodes.parentId, folderB.id));
    expect(inB).toHaveLength(0);
  });

  it('el modo «solo admin» pausa el trabajo entre archivos; cancelar sigue funcionando', async () => {
    await app.close();
    await start({ bytesPerSec: 1e9 });
    admin = await makeAdmin('admin3');
    Object.assign(app.importer!, { pausePollMs: 20 });
    const mode = (m: 'open' | 'admin_only') =>
      admin.client.req('PUT', '/api/admin/access-mode', { mode: m });
    expect((await mode('admin_only')).statusCode).toBe(200);
    await unlock();
    const started = await begin(['a']);
    await new Promise((r) => setTimeout(r, 300));
    // En pausa: no avanza.
    const paused = await job(started.id);
    expect(paused.status).toBe('running');
    expect(paused.doneFiles).toBe(0);
    // Al reabrir, sigue y termina.
    expect((await mode('open')).statusCode).toBe(200);
    await app.importer!.idle();
    expect((await job(started.id)).status).toBe('completed');
    // En pausa otra vez, cancelar lo despierta y lo cierra sin dejar nada a medias.
    expect((await mode('admin_only')).statusCode).toBe(200);
    await unlock();
    const second = await begin(['a/b']);
    await new Promise((r) => setTimeout(r, 200));
    expect((await admin.client.post(`/api/admin/imports/${second.id}/cancel`)).statusCode).toBe(
      200,
    );
    await app.importer!.idle();
    expect((await job(second.id)).status).toBe('cancelled');
    expect(await leftovers()).toEqual({ temps: [], uploading: 0 });
    await mode('open');
  });

  it('una pausa de más de 7 días cierra el trabajo como cancelado y borra su estado (L4)', async () => {
    await app.close();
    await start({ bytesPerSec: 1e9 });
    admin = await makeAdmin('admin4');
    Object.assign(app.importer!, { pausePollMs: 20 });
    expect(
      (await admin.client.req('PUT', '/api/admin/access-mode', { mode: 'admin_only' })).statusCode,
    ).toBe(200);
    await unlock();
    const started = await begin(['a']);
    await new Promise((r) => setTimeout(r, 200));
    expect((await job(started.id)).status).toBe('running');
    clock += STATE_TTL_MS + 60_000;
    await app.importer!.idle();
    // Leído de la BD (con el reloj adelantado, la sesión de prueba ya caducó).
    const [row] = await handle.db.select().from(imports).where(eq(imports.id, started.id));
    expect(row!.status).toBe('cancelled');
    expect(row!.errorCode).toBe('paused_expired');
    expect(row!.encState).toBeNull();
    expect(row!.encReport).not.toBeNull();
    expect(await leftovers()).toEqual({ temps: [], uploading: 0 });
  });

  it('las rutas con cuerpos grandes exigen un admin con TOTP antes de leerlos (D-033)', async () => {
    const user = await makeAdmin('usuario', 'user');
    const big = { nodes: [], pad: 'x'.repeat(1_200_000) };
    for (const path of [
      '/api/admin/import/scan',
      '/api/admin/imports',
      `/api/admin/imports/${randomUUID()}/accept`,
    ]) {
      // Un usuario sin rol de admin: rechazado antes de leer el cuerpo (por encima de 1 MiB):
      // 403 del ámbito de admin o 401 de la guarda, nunca 413 ni 400 del esquema.
      expect([401, 403], path).toContain((await user.client.post(path, big)).statusCode);
      // El admin: el cuerpo se lee y lo rechaza el esquema (nunca 413 por el tamaño).
      expect((await admin.client.post(path, big)).statusCode, path).not.toBe(413);
    }
  });

  it('un error de fs durante la importación no lleva su ruta ni nombres al registro', async () => {
    // Registro capturado del servicio (el de la app está desactivado en las pruebas).
    const lines: string[] = [];
    const capture = (obj: unknown, msg: string) => lines.push(`${msg} ${JSON.stringify(obj)}`);
    Object.assign(app.importer!, { log: { info: capture, warn: capture, error: capture } });
    // Un archivo y una carpeta sin permiso de lectura (EACCES con la ruta en el mensaje).
    writeFileSync(join(src, 'a', 'secreto-ilegible.txt'), 'x');
    chmodSync(join(src, 'a', 'secreto-ilegible.txt'), 0o000);
    mkdirSync(join(src, 'a', 'carpeta-ilegible'));
    chmodSync(join(src, 'a', 'carpeta-ilegible'), 0o000);
    try {
      await unlock();
      const started = await begin(['a']);
      await app.importer!.idle();
      const j = await job(started.id);
      expect(j.status).toBe('completed');
      const report = await openImportReport(keys(), started.id, fromBase64Url(j.encReport!));
      const codes = Object.fromEntries(report.errors.map((e) => [e.path, e.code]));
      if (process.getuid?.() !== 0) {
        expect(codes['a/secreto-ilegible.txt']).toBe('permission');
        expect(codes['a/carpeta-ilegible']).toBe('permission');
      }
      expect(lines.length).toBeGreaterThan(0);
      const log = lines.join('\n');
      for (const needle of [src, 'secreto-ilegible', 'carpeta-ilegible', 'hola.txt', MARKER]) {
        expect(log.includes(needle), needle).toBe(false);
      }
    } finally {
      chmodSync(join(src, 'a', 'secreto-ilegible.txt'), 0o644);
      chmodSync(join(src, 'a', 'carpeta-ilegible'), 0o755);
    }
    // Y el formato del registro: solo tipo y código, nunca el mensaje con la ruta.
    const err = Object.assign(new Error(`EACCES: permission denied, open '${src}/a/x'`), {
      code: 'EACCES',
    });
    expect(importLogError(err)).toEqual({ type: 'Error', code: 'EACCES' });
  });
});
