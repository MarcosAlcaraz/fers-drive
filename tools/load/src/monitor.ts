/**
 * Mediciones durante un escenario: memoria y CPU del servidor (cgroup del contenedor o /proc del
 * proceso), conexiones a la BD, estado del host (CPU, iowait, memoria, carga, E/S por disco) y
 * sondas suaves a los servicios vecinos del host con un vigilante que para el escenario si se
 * degradan.
 */
import { type ChildProcess, execSync, fork } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runCommand } from './http.js';
import { summarize } from './stats.js';

export interface MonitorOptions {
  /** Contenedor Docker del servidor (se lee su cgroup v2). */
  container?: string;
  /** Prefijo del comando docker (p. ej. `sudo -n docker`; palabras sin comillas, sin shell). */
  dockerCmd?: string;
  /** PID del proceso del servidor (alternativa sin Docker). */
  pid?: number;
  /** Comando de shell (lo da el operador) que imprime el número de conexiones a la BD. */
  dbCmd?: string;
  /** Sondas: nombre → URL (GET; se espera 2xx). */
  probes?: Record<string, string>;
  /** p95 de referencia de cada sonda (ms), para el vigilante. */
  baseline?: Record<string, number>;
  /** Discos de /proc/diskstats a seguir (p. ej. vda, sdb). */
  disks?: string[];
  sampleMs?: number;
  probeMs?: number;
}

export interface Sample {
  t: number;
  serverMemMiB?: number;
  serverAnonMiB?: number;
  serverCpuPct?: number;
  dbConnections?: number;
  hostCpuPct?: number;
  hostIowaitPct?: number;
  hostMemAvailMiB?: number;
  load1?: number;
  disks?: Record<string, { readMBs: number; writeMBs: number; utilPct: number }>;
}

/** Muestras de la ventana del vigilante (una cada 2 s: 60 s). */
export const WATCH_WINDOW = 30;

export interface ProbeSample {
  t: number;
  name: string;
  ms: number;
  status: number;
}

function readCpu() {
  const line = readFileSync('/proc/stat', 'utf8').split('\n')[0]!.trim().split(/\s+/).slice(1);
  const v = line.map(Number);
  const idle = v[3]! + v[4]!;
  const total = v.reduce((a, x) => a + x, 0);
  return { idle, iowait: v[4]!, total };
}

function readDisks(names: string[]) {
  const out: Record<string, { r: number; w: number; io: number }> = {};
  for (const line of readFileSync('/proc/diskstats', 'utf8').split('\n')) {
    const f = line.trim().split(/\s+/);
    if (names.includes(f[2]!)) out[f[2]!] = { r: Number(f[5]), w: Number(f[9]), io: Number(f[12]) };
  }
  return out;
}

function meminfoMiB(key: string): number | undefined {
  const m = new RegExp(`^${key}:\\s+(\\d+)`, 'm').exec(readFileSync('/proc/meminfo', 'utf8'));
  return m ? Math.round(Number(m[1]) / 1024) : undefined;
}

export class Monitor {
  readonly samples: Sample[] = [];
  readonly probes: ProbeSample[] = [];
  private timers: NodeJS.Timeout[] = [];
  private cgroup: string | null = null;
  private child: ChildProcess | null = null;
  private prev: {
    t: number;
    cpu: ReturnType<typeof readCpu>;
    disks: ReturnType<typeof readDisks>;
    serverCpuUsec?: number;
  } | null = null;
  /** Motivo por el que el vigilante pidió parar (o null). */
  tripped: string | null = null;
  private readonly onTrip = new Set<(reason: string) => void>();

  constructor(private readonly opts: MonitorOptions) {}

  start(): void {
    if (this.opts.container) {
      try {
        const id = runCommand(this.opts.dockerCmd ?? 'docker', [
          'inspect',
          '-f',
          '{{.Id}}',
          this.opts.container,
        ]).trim();
        const candidates = [
          `/sys/fs/cgroup/system.slice/docker-${id}.scope`,
          `/sys/fs/cgroup/docker/${id}`,
        ];
        this.cgroup = candidates.find((p) => existsSync(`${p}/memory.current`)) ?? null;
      } catch {
        this.cgroup = null;
      }
    }
    this.sample();
    this.timers.push(setInterval(() => this.sample(), this.opts.sampleMs ?? 2000));
    if (this.opts.probes && Object.keys(this.opts.probes).length > 0) {
      // Las sondas van en un proceso aparte, sin nada más que hacer: medidas desde el proceso del
      // generador incluirían sus propias esperas del bucle de eventos (cifrado, SHA-256…).
      this.child = fork(fileURLToPath(new URL('./probe-child.js', import.meta.url)), [], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
      });
      this.child.on('message', (m: ProbeSample) => {
        this.probes.push(m);
        this.watch(m.name);
      });
      this.child.send({ probes: this.opts.probes, everyMs: this.opts.probeMs ?? 2000 });
    }
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.child?.kill();
    this.child = null;
  }

  whenTripped(fn: (reason: string) => void): void {
    this.onTrip.add(fn);
  }

  private serverStats(): { mem?: number; anon?: number; cpuUsec?: number } {
    try {
      if (this.cgroup) {
        const mem = Number(readFileSync(`${this.cgroup}/memory.current`, 'utf8'));
        const stat = readFileSync(`${this.cgroup}/memory.stat`, 'utf8');
        const anon = Number(/^anon (\d+)/m.exec(stat)?.[1] ?? NaN);
        const cpu = Number(
          /^usage_usec (\d+)/m.exec(readFileSync(`${this.cgroup}/cpu.stat`, 'utf8'))?.[1] ?? NaN,
        );
        return { mem: mem / 2 ** 20, anon: anon / 2 ** 20, cpuUsec: cpu };
      }
      if (this.opts.pid) {
        const status = readFileSync(`/proc/${this.opts.pid}/status`, 'utf8');
        const rss = Number(/^VmRSS:\s+(\d+)/m.exec(status)?.[1] ?? NaN) / 1024;
        const stat = readFileSync(`/proc/${this.opts.pid}/stat`, 'utf8');
        const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        const ticks = Number(fields[11]) + Number(fields[12]);
        return { mem: rss, anon: rss, cpuUsec: (ticks / 100) * 1e6 };
      }
    } catch {
      // el proceso pudo terminar
    }
    return {};
  }

  private sample(): void {
    const t = Date.now();
    const cpu = readCpu();
    const disks = readDisks(this.opts.disks ?? []);
    const server = this.serverStats();
    const s: Sample = {
      t,
      serverMemMiB: server.mem !== undefined ? Math.round(server.mem) : undefined,
      serverAnonMiB: server.anon !== undefined ? Math.round(server.anon) : undefined,
      hostMemAvailMiB: meminfoMiB('MemAvailable'),
      load1: Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]),
    };
    if (this.prev) {
      const dt = (t - this.prev.t) / 1000;
      const total = cpu.total - this.prev.cpu.total || 1;
      s.hostCpuPct = Math.round((100 * (total - (cpu.idle - this.prev.cpu.idle))) / total);
      s.hostIowaitPct = Math.round((100 * (cpu.iowait - this.prev.cpu.iowait)) / total);
      if (server.cpuUsec !== undefined && this.prev.serverCpuUsec !== undefined) {
        s.serverCpuPct = Math.round(((server.cpuUsec - this.prev.serverCpuUsec) / 1e6 / dt) * 100);
      }
      s.disks = {};
      for (const [name, d] of Object.entries(disks)) {
        const p = this.prev.disks[name];
        if (!p) continue;
        s.disks[name] = {
          readMBs: Math.round(((d.r - p.r) * 512) / 1e6 / dt),
          writeMBs: Math.round(((d.w - p.w) * 512) / 1e6 / dt),
          utilPct: Math.min(100, Math.round((d.io - p.io) / 10 / dt)),
        };
      }
    }
    if (this.opts.dbCmd) {
      try {
        s.dbConnections = Number(execSync(this.opts.dbCmd, { encoding: 'utf8', timeout: 5000 }));
      } catch {
        // sin dato
      }
    }
    this.prev = { t, cpu, disks, serverCpuUsec: server.cpuUsec };
    this.samples.push(s);
  }

  /**
   * Vigilante: con referencia, para si una sonda falla o si el p95 de sus últimas 30 muestras
   * (60 s) supera el doble del de referencia (con un suelo de 10 ms: el loopback tiene variaciones
   * de pocos ms que no son degradación). Con 30 muestras el p95 es la segunda peor: un pico suelto
   * (también los hay sin carga) no basta; dos en un minuto, sí.
   */
  private watch(name: string): void {
    if (this.tripped || !this.opts.baseline) return;
    const mine = this.probes.filter((p) => p.name === name);
    const last = mine[mine.length - 1]!;
    if (last.status < 200 || last.status >= 300) {
      this.trip(`${name}: respuesta ${last.status || 'sin respuesta'}`);
      return;
    }
    const base = this.opts.baseline[name];
    if (base === undefined || mine.length < WATCH_WINDOW) return;
    const p95 = summarize(mine.slice(-WATCH_WINDOW).map((p) => p.ms)).p95;
    const limit = Math.max(2 * base, base + 10);
    if (p95 > limit) {
      this.trip(
        `${name}: p95 ${p95.toFixed(1)} ms > ${limit.toFixed(1)} ms (referencia ${base.toFixed(1)} ms)`,
      );
    }
  }

  private trip(reason: string): void {
    this.tripped = reason;
    for (const fn of this.onTrip) fn(reason);
  }

  report() {
    const probeNames = [...new Set(this.probes.map((p) => p.name))];
    const probes: Record<string, unknown> = {};
    for (const name of probeNames) {
      const mine = this.probes.filter((p) => p.name === name);
      const s = summarize(mine.map((p) => p.ms));
      const errors = mine.filter((p) => p.status < 200 || p.status >= 300).length;
      probes[name] = {
        count: s.count,
        errors,
        p50: +s.p50.toFixed(1),
        p95: +s.p95.toFixed(1),
        p99: +s.p99.toFixed(1),
        max: +s.max.toFixed(1),
      };
    }
    const pick = (f: (s: Sample) => number | undefined) =>
      this.samples.map(f).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    const agg = (xs: number[]) =>
      xs.length
        ? {
            avg: Math.round(xs.reduce((a, x) => a + x, 0) / xs.length),
            p95: Math.round(summarize(xs).p95),
            max: Math.max(...xs),
          }
        : null;
    const disks: Record<string, unknown> = {};
    for (const d of this.opts.disks ?? []) {
      disks[d] = {
        writeMBs: agg(pick((s) => s.disks?.[d]?.writeMBs)),
        readMBs: agg(pick((s) => s.disks?.[d]?.readMBs)),
        utilPct: agg(pick((s) => s.disks?.[d]?.utilPct)),
      };
    }
    const mem = pick((s) => s.serverMemMiB);
    const anon = pick((s) => s.serverAnonMiB);
    return {
      probes,
      server: {
        memMiB: agg(mem),
        anonMiB: agg(anon),
        anonStartMiB: anon[0] ?? null,
        anonEndMiB: anon[anon.length - 1] ?? null,
        cpuPct: agg(pick((s) => s.serverCpuPct)),
      },
      db: { connections: agg(pick((s) => s.dbConnections)) },
      host: {
        cpuPct: agg(pick((s) => s.hostCpuPct)),
        iowaitPct: agg(pick((s) => s.hostIowaitPct)),
        memAvailMiB: agg(pick((s) => s.hostMemAvailMiB)),
        load1x100: agg(pick((s) => (s.load1 !== undefined ? s.load1 * 100 : undefined))),
        disks,
      },
      tripped: this.tripped,
    };
  }
}
