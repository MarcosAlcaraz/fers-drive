import { fileURLToPath } from 'node:url';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { MIGRATION_LOCK } from '../locks.js';
import * as schema from './schema.js';

export type Database = PostgresJsDatabase<typeof schema>;

export interface DbHandle {
  db: Database;
  /** Cadena de conexión (para la conexión propia de las migraciones); nunca se registra. */
  url: string;
  /** Cliente postgres.js subyacente (COPY y bloqueos de sesión del respaldo, change 08). */
  sql: postgres.Sql;
  close: () => Promise<void>;
}

// src/db y dist/db están a la misma profundidad respecto a apps/api/drizzle.
export const MIGRATIONS_FOLDER = fileURLToPath(new URL('../../drizzle', import.meta.url));

/**
 * `FD_TEST_DB_POOL_MAX` (solo para pruebas) fuerza el tamaño de todos los pools. La CI pasa la suite
 * de integración con 1: una lectura con el pool dentro de una transacción (en vez de con su `tx`)
 * se queda colgada para siempre y la prueba falla por tiempo (interbloqueo del change 16).
 */
export function createDb(url: string, options: { max?: number } = {}): DbHandle {
  const forced = Number(process.env.FD_TEST_DB_POOL_MAX);
  const max = Number.isInteger(forced) && forced > 0 ? forced : (options.max ?? 10);
  const sql = postgres(url, { max, onnotice: () => {} });
  return { db: drizzle(sql, { schema }), sql, url, close: () => sql.end({ timeout: 5 }) };
}

/** Espera máxima por el bloqueo de migraciones antes de fallar con un error claro. */
export const MIGRATION_LOCK_WAIT_MS = 5 * 60_000;
const MIGRATION_LOCK_POLL_MS = 200;

export class MigrationLockTimeoutError extends Error {
  constructor(waitedMs: number) {
    super(
      `another process has been migrating this database for more than ${Math.round(waitedMs / 1000)} s; ` +
        'check for a stuck app or CLI and retry',
    );
    this.name = 'MigrationLockTimeoutError';
  }
}

/**
 * Aplica las migraciones pendientes en exclusión con cualquier otro migrador de la misma BD (app
 * y CLI): bloqueo consultivo de sesión `MIGRATION_LOCK` en una conexión propia de un solo hilo,
 * aparte del pool de la app (así funciona igual con `FD_TEST_DB_POOL_MAX=1` y no le quita
 * conexiones). El segundo espera a que el primero termine y luego no encuentra nada que aplicar.
 * La espera se acota (`lockWaitMs`, 5 min por defecto) intentando el bloqueo cada 200 ms, sin
 * `lock_timeout`, que también afectaría a las sentencias de las migraciones.
 */
export async function runMigrations(
  handle: Pick<DbHandle, 'url'>,
  opts: { lockWaitMs?: number; migrationsFolder?: string } = {},
): Promise<void> {
  const folder = opts.migrationsFolder ?? MIGRATIONS_FOLDER;
  await withMigrationLock(handle.url, opts.lockWaitMs ?? MIGRATION_LOCK_WAIT_MS, (db) =>
    migrate(db, { migrationsFolder: folder }),
  );
}

async function withMigrationLock(
  url: string,
  lockWaitMs: number,
  fn: (db: Database) => Promise<void>,
): Promise<void> {
  // Una sola conexión, sin caducidad por inactividad ni por edad: el bloqueo es de la sesión.
  const sql = postgres(url, { max: 1, idle_timeout: null, max_lifetime: null, onnotice: () => {} });
  try {
    const deadline = Date.now() + lockWaitMs;
    let pid: number;
    for (;;) {
      const [row] = await sql<{ ok: boolean; pid: number }[]>`
        select pg_try_advisory_lock(${MIGRATION_LOCK}) as ok, pg_backend_pid() as pid`;
      if (row?.ok) {
        pid = row.pid;
        break;
      }
      if (Date.now() >= deadline) throw new MigrationLockTimeoutError(lockWaitMs);
      await new Promise((r) => setTimeout(r, MIGRATION_LOCK_POLL_MS));
    }
    let failure: { error: unknown } | null = null;
    try {
      await fn(drizzle(sql, { schema }));
    } catch (error) {
      failure = { error };
    }
    // Se suelta siempre (también si la migración falló). Si la conexión se hubiera rehecho a mitad,
    // el bloqueo ya no sería nuestro: se avisa, salvo que la migración ya haya fallado (su error
    // es el que importa). Cerrar la conexión, abajo, también suelta el bloqueo.
    const after = await sql<{ pid: number; released: boolean }[]>`
      select pg_backend_pid() as pid, pg_advisory_unlock(${MIGRATION_LOCK}) as released`.catch(
      () => null,
    );
    if (failure) throw failure.error;
    if (after?.[0]?.pid !== pid || !after[0].released) {
      throw new Error('database connection was lost while migrating; retry');
    }
  } finally {
    await sql.end({ timeout: 5 });
  }
}
