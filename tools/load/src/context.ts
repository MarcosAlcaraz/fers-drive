/** Estado compartido de una ejecución: instancia, cuentas creadas y parámetros del escenario. */
import { readFileSync, writeFileSync } from 'node:fs';
import type { UserCreds } from './account.js';
import { Client, type Target, freshIp, sleep } from './http.js';
import type { Recorder } from './stats.js';

export interface State {
  base: string;
  admin: UserCreds;
  /** Testers normales. */
  users: UserCreds[];
  /** Cuenta con cuota pequeña (llenado de cuota). */
  quotaUser?: UserCreds & { quotaBytes: number };
  /** Cuenta para llenar el número de nodos y el árbol de un enlace. */
  nodesUser?: UserCreds;
}

export function loadState(path: string): State {
  return JSON.parse(readFileSync(path, 'utf8')) as State;
}

export function saveState(path: string, state: State): void {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
}

export interface Ctx {
  target: Target;
  rec: Recorder;
  state: State;
  /** Comando de la CLI de administración (`… node dist/cli.js`). */
  adminCli?: string;
  /** Parámetros numéricos del escenario (`--testers 10`…). */
  n: (name: string, fallback: number) => number;
  /** Fecha (ms) en la que termina el escenario. */
  stopAt: number;
  /** Corta peticiones en curso al terminar o si el vigilante salta. */
  stop: AbortController;
  log: (msg: string) => void;
}

/**
 * Empieza una fase de `ms`: un controlador nuevo que corta las peticiones en curso al acabar (o si
 * el vigilante salta: `abortAll`). Los clientes creados durante la fase usan su señal.
 */
export function startPhase(ctx: Ctx, ms: number): () => void {
  ctx.stop = new AbortController();
  ctx.stopAt = Date.now() + ms;
  const stop = ctx.stop;
  const timer = setTimeout(() => stop.abort(), ms + 2000);
  return () => clearTimeout(timer);
}

export const running = (ctx: Ctx) => !ctx.stop.signal.aborted && Date.now() < ctx.stopAt;

/** Cliente con una IP simulada nueva (cada usuario o visitante, la suya). */
export function newClient(ctx: Ctx, ip?: string): Client {
  const c = new Client(ctx.target, ctx.rec, ip ?? freshIp());
  c.stopSignal = ctx.stop.signal;
  return c;
}

/** Espera `ms` o hasta que acabe el escenario. */
export async function pause(ctx: Ctx, ms: number): Promise<void> {
  const left = ctx.stopAt - Date.now();
  if (left <= 0 || ctx.stop.signal.aborted) return;
  await Promise.race([
    sleep(Math.min(ms, left)),
    new Promise((r) => ctx.stop.signal.addEventListener('abort', r, { once: true })),
  ]);
}

/** Elige una clave según pesos. */
export function weighted<K extends string>(weights: Record<K, number>): K {
  const entries = Object.entries(weights) as [K, number][];
  const total = entries.reduce((a, [, w]) => a + w, 0);
  let r = Math.random() * total;
  for (const [k, w] of entries) {
    r -= w;
    if (r <= 0) return k;
  }
  return entries[entries.length - 1]![0];
}

export const randInt = (min: number, max: number) =>
  min + Math.floor(Math.random() * (max - min + 1));
