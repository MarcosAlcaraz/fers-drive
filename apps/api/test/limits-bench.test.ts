/**
 * Medición del limitador sobre HTTP real (localhost), solo con `FD_BENCH=1`:
 *   FD_BENCH=1 pnpm exec vitest run --project api test/limits-bench.test.ts --silent=false
 * Sube 256 MiB cifrados en peticiones de 32 trozos con tres políticas: sin límites, con topes muy
 * holgados (el camino con cubetas activo pero sin frenar) y con un tope de 100 Mbps (precisión).
 * Resultados en el design del change 14.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import {
  type LimitsPolicy,
  MBPS,
  UPLOAD_CHUNK_BYTES,
  chunkSpan,
  cipherSizeForPlain,
  toBase64Url,
} from '@fers-drive/shared';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomToken } from '../src/auth/primitives.js';
import { type DbHandle, createDb, runMigrations } from '../src/db/client.js';
import { nodes, sessions, users } from '../src/db/schema.js';
import { OPEN_LIMITS, makeApp, makeStorage, truncateAll } from './auth-helpers.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const run = process.env.FD_BENCH === '1' && (await databaseAvailable());
const b = toBase64Url;
const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const CHUNKS = 256;
const PER_REQUEST = 32;

describe.skipIf(!run)('medición del limitador (HTTP real)', () => {
  let handle: DbHandle;
  beforeAll(async () => {
    handle = createDb(TEST_DATABASE_URL, { max: 4 });
    await runMigrations(handle);
  });
  afterAll(async () => {
    await truncateAll(handle);
    await handle.close();
  });

  async function measure(policy: LimitsPolicy): Promise<number> {
    await truncateAll(handle);
    const { storage, root } = await makeStorage(handle);
    const app: FastifyInstance = await makeApp(handle, { storage, limitsPolicy: policy });
    await app.listen({ host: '127.0.0.1', port: 0 });
    const base = `http://127.0.0.1:${(app.server.address() as { port: number }).port}`;
    try {
      const id = randomUUID();
      const rootId = randomUUID();
      await handle.db
        .insert(users)
        .values({ id, username: 'bench', role: 'user', status: 'active' });
      await handle.db.insert(nodes).values({
        id: rootId,
        ownerId: id,
        type: 'folder',
        encMeta: randomBytes(106),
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
      const headers = { cookie: `fd_session=${token}`, 'x-fd-csrf': '1' };
      // Blob sintético con una cabecera v1 válida (el servidor no descifra).
      const blobId = randomUUID();
      const cipherSize = cipherSizeForPlain(CHUNKS * UPLOAD_CHUNK_BYTES);
      const header = new Uint8Array(64);
      header.set([0x46, 0x44, 0x52, 0x56, 1, 1, 20, 0]);
      header.set(Buffer.from(blobId.replace(/-/g, ''), 'hex'), 8);
      const created = await fetch(`${base}/api/files`, {
        method: 'POST',
        headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({
          id: randomUUID(),
          parentId: rootId,
          encMeta: b(randomBytes(106)),
          wrappedKey: b(randomBytes(74)),
          version: {
            id: randomUUID(),
            blobId,
            wrappedCvk: b(randomBytes(74)),
            encVmeta: b(randomBytes(80)),
            cipherSize,
            header: b(header),
          },
        }),
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const upload = ((await created.json()) as { upload: { id: string } }).upload;
      const first = chunkSpan(cipherSize, 0, PER_REQUEST);
      const body = randomBytes(first.end - first.start);
      const digest = sha(body);
      const t0 = process.hrtime.bigint();
      for (let from = 0; from < CHUNKS; from += PER_REQUEST) {
        const span = chunkSpan(cipherSize, from, PER_REQUEST);
        expect(span.end - span.start).toBe(body.length);
        const res = await fetch(
          `${base}/api/uploads/${upload.id}/chunks?from=${from}&count=${PER_REQUEST}`,
          {
            method: 'PUT',
            headers: {
              ...headers,
              'content-type': 'application/octet-stream',
              'x-fd-sha256': digest,
            },
            body,
          },
        );
        expect(res.status, await res.text()).toBe(200);
      }
      const seconds = Number(process.hrtime.bigint() - t0) / 1e9;
      return ((cipherSize - 64) * 8) / seconds / 1e6;
    } finally {
      await app.close();
      await rm(root, { recursive: true, force: true });
    }
  }

  it('sin límites, con topes holgados y con 100 Mbps', async () => {
    const generous: LimitsPolicy = {
      ...OPEN_LIMITS,
      defaults: { ...OPEN_LIMITS.defaults, uploadBytesPerSec: 80_000 * MBPS, uploadConcurrency: 4 },
      global: {
        ...OPEN_LIMITS.global,
        uploadBytesPerSec: 80_000 * MBPS,
        maxConcurrentTransfers: 64,
      },
    };
    const capped: LimitsPolicy = {
      ...generous,
      defaults: { ...generous.defaults, uploadBytesPerSec: 100 * MBPS },
    };
    const results: Record<string, number[]> = { open: [], generous: [], capped: [] };
    for (let i = 0; i < 3; i++) {
      results.open!.push(await measure(OPEN_LIMITS));
      results.generous!.push(await measure(generous));
    }
    results.capped!.push(await measure(capped));
    const fmt = (l: number[]) => l.map((v) => v.toFixed(0)).join(' / ');
    console.info(
      `[medición] Mbps sin límites: ${fmt(results.open!)} · holgados: ${fmt(results.generous!)} · tope 100 Mbps: ${fmt(results.capped!)}`,
    );
    expect(Math.min(...results.generous!)).toBeGreaterThan(100);
    expect(results.capped![0]!).toBeLessThan(110);
    expect(results.capped![0]!).toBeGreaterThan(85);
  }, 300_000);
});
