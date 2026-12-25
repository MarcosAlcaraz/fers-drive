import postgres from 'postgres';

export const TEST_DATABASE_URL =
  process.env.FD_TEST_DATABASE_URL ??
  process.env.FD_DATABASE_URL ??
  'postgres://fersdrive:fersdrive_dev@127.0.0.1:55440/fersdrive';

/** En CI (`FD_REQUIRE_DB=1`) la base de datos es obligatoria; en local, sin ella se saltan los tests. */
export async function databaseAvailable(): Promise<boolean> {
  const sql = postgres(TEST_DATABASE_URL, { max: 1, connect_timeout: 3, onnotice: () => {} });
  try {
    await sql`select 1`;
    return true;
  } catch (error) {
    if (process.env.FD_REQUIRE_DB === '1') throw error;
    console.warn(
      `[api tests] PostgreSQL unavailable; skipping integration tests (run "pnpm db:up").`,
    );
    return false;
  } finally {
    await sql.end({ timeout: 1 });
  }
}
