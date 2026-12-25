/**
 * Prueba de carga a escala mínima (change 16): el generador `tools/load` recorre todos sus
 * escenarios contra el servidor del e2e (alta del admin por la CLI, invitaciones, mezcla de
 * testers con subidas cifradas reanudables y descargas con Range descifradas, saturación de
 * subidas y bajadas, fuerza bruta y llenado de cuota). Falla con cualquier 5xx inesperado o error
 * de red, o si los topes no responden (429 en la fuerza bruta, `quota_exceeded`).
 */
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import postgres from 'postgres';
import { E2E_BASE_URL, E2E_ENV } from '../playwright.config';

test.describe.configure({ mode: 'serial' });

test('el generador de carga recorre sus escenarios sin errores del servidor', async () => {
  test.setTimeout(240_000);
  const sql = postgres(E2E_ENV.FD_DATABASE_URL, { max: 1, onnotice: () => {} });
  await sql`truncate table imports, usage_metrics, audit_log, sessions, invitations, blob_deletions, uploads, derivatives, file_versions, stars, node_tombstones, shares, pending_rotations, links, file_requests, nodes, users restart identity cascade`;
  await sql.end();
  const dir = mkdtempSync(join(tmpdir(), 'fd-load-'));
  const out = join(dir, 'informe.json');
  const run = promisify(execFile);
  let stdout = '';
  let failed: unknown = null;
  try {
    ({ stdout } = await run(
      'node',
      [
        'tools/load/dist/cli.js',
        'smoke',
        '--base',
        E2E_BASE_URL,
        '--state',
        join(dir, 'estado.json'),
        '--admin-cli',
        'node apps/api/dist/cli.js',
        '--yes',
        '--out',
        out,
      ],
      { env: { ...process.env, ...E2E_ENV }, timeout: 220_000, maxBuffer: 16 * 1024 * 1024 },
    ));
  } catch (error) {
    failed = error;
  }
  const report = JSON.parse(readFileSync(out, 'utf8')) as {
    ops: Record<string, { count: number; statuses: Record<string, number> }>;
    facts: { smokeProblems: string[]; bruteAfter: Record<string, string> };
  };
  expect(report.facts.smokeProblems, stdout).toEqual([]);
  expect(failed).toBeNull();
  // Lo esencial pasó de verdad: subidas por trozos, descargas con Range descifradas y enlaces.
  expect(report.ops['PUT /api/uploads/:id/chunks']?.statuses['200']).toBeGreaterThan(0);
  expect(report.ops['GET /api/blobs/:id (Range)']?.statuses['206']).toBeGreaterThan(0);
  expect(report.ops['POST /api/public/links/:id/session']?.statuses['200']).toBeGreaterThan(0);
  // Tras la fuerza bruta, la víctima entra desde su dispositivo conocido y los demás, sin cambios.
  expect(report.facts.bruteAfter.victimKnownDevice).toBe('ok');
  expect(report.facts.bruteAfter.otherUser).toBe('ok');
});
