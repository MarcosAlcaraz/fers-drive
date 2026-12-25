/**
 * D-036: dos migradores a la vez sobre la misma BD (el servidor y la CLI, o dos réplicas que
 * arrancan juntas). Sin bloqueo, el segundo fallaba (p. ej. `CREATE SCHEMA IF NOT EXISTS
 * "drizzle"` choca con el del primero). Con el bloqueo de sesión `MIGRATION_LOCK`, ambos terminan.
 */
import { randomBytes } from 'node:crypto';
import postgres from 'postgres';
import { afterEach, describe, expect, it } from 'vitest';
import { sql as dsql } from 'drizzle-orm';
import { readJournal } from '../src/backup/dump.js';
import { MigrationLockTimeoutError, createDb, runMigrations } from '../src/db/client.js';
import { MIGRATION_LOCK } from '../src/locks.js';
import { TEST_DATABASE_URL, databaseAvailable } from './helpers.js';

const hasDb = await databaseAvailable();

describe.skipIf(!hasDb)('migraciones con bloqueo (PostgreSQL)', () => {
  const created: string[] = [];

  /** BD nueva y vacía (como la de una instalación recién hecha). */
  async function freshDb(): Promise<string> {
    const name = `fd_migrate_${randomBytes(4).toString('hex')}`;
    const admin = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      await admin.unsafe(`create database ${name}`);
    } finally {
      await admin.end();
    }
    created.push(name);
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    return url.toString();
  }

  afterEach(async () => {
    const admin = postgres(TEST_DATABASE_URL, { max: 1, onnotice: () => {} });
    try {
      for (const name of created.splice(0)) {
        await admin.unsafe(`drop database if exists ${name} with (force)`);
      }
    } finally {
      await admin.end();
    }
  });

  async function appliedHashes(url: string): Promise<string[]> {
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const rows = await sql<{ hash: string }[]>`select hash from drizzle.__drizzle_migrations`;
      return rows.map((r) => r.hash);
    } finally {
      await sql.end();
    }
  }

  async function advisoryHolders(url: string): Promise<number> {
    const sql = postgres(url, { max: 1, onnotice: () => {} });
    try {
      const [row] = await sql<{ n: number }[]>`
        select count(*)::int as n from pg_locks
        where locktype = 'advisory' and objid = ${MIGRATION_LOCK} and database = (
          select oid from pg_database where datname = current_database())`;
      return row?.n ?? 0;
    } finally {
      await sql.end();
    }
  }

  it('dos migradores a la vez sobre una BD nueva terminan los dos', async () => {
    const url = await freshDb();
    // Pools de la app de una sola conexión (como `pnpm test:pool1` y la CLI): el bloqueo va en
    // una conexión propia, así que no compite con ellos.
    const a = createDb(url, { max: 1 });
    const b = createDb(url, { max: 1 });
    try {
      const results = await Promise.allSettled([
        runMigrations(a),
        runMigrations(b),
        runMigrations({ url }),
      ]);
      expect(results.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
      const hashes = await appliedHashes(url);
      // Cada migración aplicada una sola vez.
      expect(hashes.length).toBe((await readJournal()).entries.length);
      expect(new Set(hashes).size).toBe(hashes.length);
      // Los pools de la app siguen sirviendo y el bloqueo quedó libre.
      const rows = await a.db.execute<{ ok: boolean }>(
        dsql`select to_regclass('public.users') is not null as ok`,
      );
      expect(rows[0]?.ok).toBe(true);
      expect(await advisoryHolders(url)).toBe(0);
    } finally {
      await a.close();
      await b.close();
    }
  });

  it('la espera por el bloqueo está acotada y da un error claro', async () => {
    const url = await freshDb();
    const holder = postgres(url, { max: 1, onnotice: () => {} });
    try {
      await holder`select pg_advisory_lock(${MIGRATION_LOCK})`;
      const started = Date.now();
      await expect(runMigrations({ url }, { lockWaitMs: 400 })).rejects.toBeInstanceOf(
        MigrationLockTimeoutError,
      );
      expect(Date.now() - started).toBeLessThan(5000);
      // Mientras esperaba no aplicó nada.
      const sql = postgres(url, { max: 1, onnotice: () => {} });
      const [row] = await sql<{ ok: boolean }[]>`
        select to_regclass('drizzle.__drizzle_migrations') is null as ok`;
      await sql.end();
      expect(row?.ok).toBe(true);
      // Al soltarlo, el que espera entra y migra.
      const waiting = runMigrations({ url }, { lockWaitMs: 10_000 });
      await new Promise((r) => setTimeout(r, 300));
      await holder`select pg_advisory_unlock(${MIGRATION_LOCK})`;
      await waiting;
      expect((await appliedHashes(url)).length).toBe((await readJournal()).entries.length);
    } finally {
      await holder.end();
    }
  });

  it('si una migración falla, el bloqueo se suelta igual', async () => {
    const url = await freshDb();
    await expect(
      runMigrations({ url }, { migrationsFolder: '/nonexistent-fd-migrations' }),
    ).rejects.toThrow();
    expect(await advisoryHolders(url)).toBe(0);
    await runMigrations({ url });
    expect((await appliedHashes(url)).length).toBe((await readJournal()).entries.length);
  });
});
