// Deja el almacenamiento de e2e limpio antes de arrancar el servidor: la BD de desarrollo la
// comparten las pruebas de integración, y un destino o un marcador de una ejecución anterior
// dejarían el destino inicial «no disponible». En una BD nueva (sin tablas) no hace nada.
import { mkdirSync, rmSync } from 'node:fs';
import postgres from 'postgres';

rmSync('e2e-logs/storage', { recursive: true, force: true });
// Fuente de importación del e2e (change 17): vacía al arrancar.
if (process.env.FD_E2E_IMPORT_DIR) {
  rmSync(process.env.FD_E2E_IMPORT_DIR, { recursive: true, force: true });
  mkdirSync(process.env.FD_E2E_IMPORT_DIR, { recursive: true });
}
// «Disco nuevo» del pool (change 18): vacío al arrancar.
if (process.env.FD_E2E_POOL_DIR) {
  rmSync(process.env.FD_E2E_POOL_DIR, { recursive: true, force: true });
  mkdirSync(process.env.FD_E2E_POOL_DIR, { recursive: true });
}
// Raíz de discos (change 20): un disco «sin montar» (subdirectorio vacío del mismo sistema de archivos).
if (process.env.FD_E2E_DISKS_DIR) {
  rmSync(process.env.FD_E2E_DISKS_DIR, { recursive: true, force: true });
  mkdirSync(`${process.env.FD_E2E_DISKS_DIR}/disco9`, { recursive: true });
}
const sql = postgres(process.env.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
try {
  const [row] = await sql`select to_regclass('storage_targets') as t`;
  if (row.t) {
    await sql`truncate table blob_deletions, file_versions, storage_targets restart identity cascade`;
  }
  const [jobs] = await sql`select to_regclass('storage_jobs') as t`;
  if (jobs.t) await sql`truncate table storage_jobs`;
  await sql`delete from instance_settings where key = 'storage_pool'`.catch(() => undefined);
} finally {
  await sql.end();
}
