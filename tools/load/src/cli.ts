#!/usr/bin/env node
/**
 * fd-load: pruebas de carga y abuso de Fer's Drive (change 16). Ver tools/load/README.md.
 *
 *   fd-load setup    --base URL --admin-cli "CMD" [--state estado.json] [--users 10] --yes
 *   fd-load baseline --duration 300 --probe fotos=URL --probe archivos=URL
 *   fd-load mix|soak|upload|download --base URL [--state estado.json] [opciones]
 *   fd-load abuse|smoke --base URL --admin-cli "CMD" [opciones] --yes
 *
 * `--base` es obligatorio (no hay destino por defecto: nunca apuntes a producción). `setup`,
 * `abuse` y `smoke` crean cuentas o atacan la instancia y piden `--yes`; `abuse` ejecuta además
 * `locks clear --all`, que borra los bloqueos y contadores de intentos de **toda** la instancia.
 * El estado (cuentas de prueba con sus contraseñas) va por defecto a `os.tmpdir()`.
 *
 * Opciones comunes: --ip-header cf-connecting-ip · --duration S · --out informe.json ·
 * --container NOMBRE [--docker-cmd "sudo -n docker"] | --pid N · --db-cmd "CMD" ·
 * --probe nombre=URL (repetible) · --baseline-file informe-baseline.json · --disks <disco1>,<disco2>.
 */
import { existsSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';
import { type Ctx, loadState, saveState, startPhase } from './context.js';
import { Monitor } from './monitor.js';
import { ABUSE_PARTS, abuse } from './scenarios/abuse.js';
import { mix } from './scenarios/mix.js';
import { setup } from './scenarios/setup.js';
import { downloadSaturation, uploadSaturation } from './scenarios/transfer.js';
import { Recorder, mbps } from './stats.js';

interface Args {
  command: string;
  flags: Map<string, string[]>;
}

function parseArgs(argv: string[]): Args {
  const [command = 'help', ...rest] = argv;
  const flags = new Map<string, string[]>();
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (!a.startsWith('--')) throw new Error(`argumento inesperado: ${a}`);
    const key = a.slice(2);
    const value = rest[i + 1] && !rest[i + 1]!.startsWith('--') ? rest[++i]! : 'true';
    flags.set(key, [...(flags.get(key) ?? []), value]);
  }
  return { command, flags };
}

const USAGE = `uso: fd-load <setup|baseline|mix|soak|upload|download|abuse|smoke> --base URL [opciones]
ver tools/load/README.md`;

async function main(): Promise<number> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  const one = (k: string) => flags.get(k)?.[flags.get(k)!.length - 1];
  const n = (k: string, fallback: number) => (one(k) !== undefined ? Number(one(k)) : fallback);
  if (command === 'help' || command === '--help') {
    console.log(USAGE);
    return 0;
  }
  const baseFlag = one('base');
  if (command !== 'baseline' && (!baseFlag || baseFlag === 'true')) {
    console.error(`falta --base URL (sin valor por defecto)\n${USAGE}`);
    return 2;
  }
  const base = (baseFlag ?? '').replace(/\/$/, '');
  if (base) console.error(`destino: ${base} (${command})`);
  if (['setup', 'abuse', 'smoke'].includes(command) && one('yes') !== 'true') {
    console.error(
      `«${command}» crea cuentas o ataca ${base}` +
        (command === 'setup'
          ? ''
          : ' y borra con `locks clear --all` los bloqueos de toda la instancia') +
        '. Confirma con --yes.',
    );
    return 2;
  }
  const target = { base, ipHeader: one('ip-header') ?? 'x-forwarded-for' };
  const statePath = one('state') ?? join(os.tmpdir(), 'fd-load-state.json');
  const rec = new Recorder();
  const log = (msg: string) => console.error(`[${new Date().toISOString().slice(11, 19)}] ${msg}`);
  const probes = Object.fromEntries(
    (flags.get('probe') ?? []).map((p) => {
      const i = p.indexOf('=');
      return [p.slice(0, i), p.slice(i + 1)];
    }),
  );
  let baseline: Record<string, number> | undefined;
  if (one('baseline-file')) {
    const { readFileSync } = await import('node:fs');
    const b = JSON.parse(readFileSync(one('baseline-file')!, 'utf8')) as {
      monitor: { probes: Record<string, { p95: number }> };
    };
    baseline = Object.fromEntries(Object.entries(b.monitor.probes).map(([k, v]) => [k, v.p95]));
  }
  const monitor = new Monitor({
    container: one('container'),
    dockerCmd: one('docker-cmd'),
    pid: one('pid') ? Number(one('pid')) : undefined,
    dbCmd: one('db-cmd'),
    probes,
    baseline,
    disks: one('disks')?.split(','),
  });
  const duration = n('duration', 60) * 1000;
  const stop = new AbortController();
  const ctx: Ctx = {
    target,
    rec,
    state: existsSync(statePath)
      ? loadState(statePath)
      : { base, admin: { username: '', password: '' }, users: [] },
    adminCli: one('admin-cli'),
    n,
    stopAt: Date.now() + duration,
    stop,
    log,
  };
  monitor.whenTripped((reason) => {
    log(`VIGILANTE: ${reason} → se para el escenario`);
    rec.note(`vigilante: ${reason}`);
    ctx.stop.abort();
  });

  const params = Object.fromEntries([...flags].map(([k, v]) => [k, v.length > 1 ? v : v[0]]));
  for (const secretish of ['admin-cli', 'db-cmd', 'docker-cmd']) delete params[secretish];

  monitor.start();
  // `--nice N`: baja la prioridad del generador (las sondas, ya arrancadas, conservan la suya).
  // En producción esta carga llega por la red y no compite por la CPU del host.
  if (one('nice')) os.setPriority(Number(one('nice')));
  const cpu0 = process.cpuUsage();
  let exit = 0;
  const endPhase = ['mix', 'soak', 'upload', 'download'].includes(command)
    ? startPhase(ctx, duration)
    : () => undefined;
  try {
    switch (command) {
      case 'setup': {
        const state = await setup(ctx, {
          users: n('users', 10),
          quotaBytes: n('quota-bytes', 1_000_000_000),
          prefix: one('prefix') ?? 'carga',
        });
        saveState(statePath, state);
        log(`estado guardado en ${statePath}`);
        break;
      }
      case 'baseline':
        await new Promise((r) => setTimeout(r, duration));
        break;
      case 'mix':
      case 'soak':
        await mix(ctx, {
          testers: n('testers', command === 'soak' ? 5 : 10),
          thinkMs: n('think-ms', command === 'soak' ? 2000 : 1000),
          smallMaxKiB: n('small-max-kib', 2048),
          largeMiB: n('large-mib', 40),
        });
        break;
      case 'upload':
        await uploadSaturation(ctx, {
          users: n('users', 10),
          streams: n('streams', 6),
          fileMiB: n('file-mib', 64),
          chunksPerRequest: n('chunks', 16),
        });
        break;
      case 'download':
        await downloadSaturation(ctx, {
          users: n('users', 10),
          streams: n('streams', 12),
          fileMiB: n('file-mib', 16),
          visitors: n('visitors', 40),
        });
        break;
      case 'abuse': {
        const parts = (one('only')?.split(',') ?? ABUSE_PARTS) as typeof ABUSE_PARTS;
        ctx.stopAt = Number.MAX_SAFE_INTEGER;
        await abuse(ctx, parts);
        break;
      }
      case 'smoke':
        exit = await smoke(ctx, statePath);
        break;
      default:
        console.error(USAGE);
        return 2;
    }
  } finally {
    endPhase();
    rec.endedAt = Date.now();
    monitor.stop();
  }
  const report = {
    scenario: command,
    params,
    startedAt: new Date(rec.startedAt).toISOString(),
    endedAt: new Date(rec.endedAt).toISOString(),
    durationSec: Math.round((rec.endedAt - rec.startedAt) / 1000),
    aborted: monitor.tripped,
    /** CPU del propio generador (% de un núcleo): en producción esta carga no está en el host. */
    generatorCpuPct: Math.round(
      ((process.cpuUsage(cpu0).user + process.cpuUsage(cpu0).system) /
        1e3 /
        Math.max(1, rec.endedAt - rec.startedAt)) *
        100,
    ),
    ops: rec.summary(),
    facts: rec.facts,
    notes: rec.notes,
    monitor: monitor.report(),
    timeline:
      one('timeline') === 'true' ? { samples: monitor.samples, probes: monitor.probes } : undefined,
  };
  if (one('out')) writeFileSync(one('out')!, `${JSON.stringify(report, null, 2)}\n`);
  console.log(markdown(report));
  return exit || (monitor.tripped ? 3 : 0);
}

/** Recorrido mínimo de todos los escenarios (CI, contra el servidor del e2e). */
async function smoke(ctx: Ctx, statePath: string): Promise<number> {
  if (ctx.state.users.length === 0) {
    ctx.state = await setup(ctx, { users: 3, quotaBytes: 12_000_000, prefix: 'humo' });
    saveState(statePath, ctx.state);
  }
  const phase = async (name: string, seconds: number, fn: () => Promise<void>) => {
    ctx.log(`humo: ${name}`);
    const done = startPhase(ctx, seconds * 1000);
    try {
      await fn();
    } catch (error) {
      ctx.rec.note(`${name}: ${String(error)}`);
    } finally {
      done();
    }
  };
  await phase('mezcla', ctx.n('mix-seconds', 15), () =>
    mix(ctx, { testers: 3, thinkMs: 200, smallMaxKiB: 256, largeMiB: 3 }),
  );
  await phase('subidas', 6, () =>
    uploadSaturation(ctx, { users: 2, streams: 5, fileMiB: 2, chunksPerRequest: 1 }),
  );
  await phase('bajadas', 6, () =>
    downloadSaturation(ctx, { users: 2, streams: 9, fileMiB: 2, visitors: 3, reset: false }),
  );
  ctx.stopAt = Number.MAX_SAFE_INTEGER;
  ctx.stop = new AbortController();
  await abuse(ctx, ['brute', 'quota']);
  // Criterio: ningún 5xx inesperado ni errores de red; los 429/503 son los topes funcionando.
  const bad: string[] = [];
  for (const [op, s] of Object.entries(ctx.rec.summary())) {
    for (const [status, times] of Object.entries(s.statuses)) {
      const code = Number(status.split(' ')[0]);
      const expectedBusy = status.includes('server_busy');
      if ((code >= 500 && !expectedBusy) || code === 0) bad.push(`${op}: ${status} ×${times}`);
    }
  }
  const f = ctx.rec.facts as Record<string, { first429AtAttempt?: number; refusal?: string }>;
  if (!f.bruteSingleIp?.first429AtAttempt) bad.push('la fuerza bruta no recibió 429');
  if (!f.quotaFill?.refusal?.includes('quota_exceeded')) bad.push(`cuota: ${f.quotaFill?.refusal}`);
  for (const note of ctx.rec.notes) bad.push(`nota: ${note}`);
  ctx.rec.facts.smokeProblems = bad;
  return bad.length ? 1 : 0;
}

function markdown(r: {
  scenario: string;
  durationSec: number;
  aborted: string | null;
  ops: ReturnType<Recorder['summary']>;
  facts: Record<string, unknown>;
  notes: string[];
  monitor: ReturnType<Monitor['report']>;
}): string {
  const lines = [
    `## ${r.scenario} (${r.durationSec} s)${r.aborted ? ` — PARADO: ${r.aborted}` : ''}`,
    '',
    '| Operación | n | p50 | p95 | p99 | máx (ms) | /s | Mbps | Estados |',
    '| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |',
  ];
  for (const [op, s] of Object.entries(r.ops)) {
    const st = Object.entries(s.statuses)
      .map(([k, v]) => `${k}×${v}`)
      .join(', ');
    lines.push(
      `| ${op} | ${s.count} | ${s.p50} | ${s.p95} | ${s.p99} | ${s.max} | ${s.perSec} | ${mbps(s.bytesPerSec)} | ${st} |`,
    );
  }
  lines.push(
    '',
    '```json',
    JSON.stringify({ monitor: r.monitor, facts: r.facts, notes: r.notes }, null, 2),
    '```',
  );
  return lines.join('\n');
}

main().then(
  (code) => process.exit(code),
  (error: unknown) => {
    console.error(error);
    process.exit(1);
  },
);
