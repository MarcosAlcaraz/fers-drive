import { execFileSync } from 'node:child_process';
/**
 * Cliente HTTP de un «navegador» simulado: tarro de cookies, cabeceras anti-CSRF (`x-fd-csrf`,
 * `Origin` = URL pública), IP de cliente simulada por la cabecera del proxy de confianza y registro
 * de cada petición en un `Recorder`.
 */
import { HttpFailure, type Recorder, errorName } from './stats.js';

export interface Target {
  /** URL base de la instancia (p. ej. http://127.0.0.1:3000). */
  base: string;
  /** Cabecera con la IP del cliente que la instancia acepta del proxy (`cf-connecting-ip`, …). */
  ipHeader: string;
}

export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface Res {
  status: number;
  headers: Headers;
  json: Record<string, unknown> | null;
  bytes: number;
  body?: Uint8Array;
  ms: number;
}

export interface ReqOptions {
  body?: unknown;
  raw?: Uint8Array;
  headers?: Record<string, string>;
  /** Estados que no son error para quien llama (por defecto 2xx). */
  expect?: number[];
  /** Guardar el cuerpo binario de la respuesta (si no, solo se cuentan los bytes). */
  keepBody?: boolean;
  /** Etiqueta del registro (por defecto, el método y la ruta sin ids). */
  op?: string;
  signal?: AbortSignal;
  /** No registrar (sondas internas). */
  silent?: boolean;
}

const DEBUG = process.env.FD_LOAD_DEBUG === '1';
const ID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;

/** Nombre de operación estable: `GET /api/blobs/:id`. */
export function opName(method: string, path: string): string {
  return `${method} ${path.split('?')[0]!.replace(ID, ':id')}`;
}

export class Client {
  private readonly cookies = new Map<string, string>();
  constructor(
    readonly target: Target,
    readonly rec: Recorder,
    /** IP simulada del cliente. */
    public ip: string,
  ) {}

  /** Copia con las mismas cookies (otra pestaña del mismo navegador). */
  get cookieHeader(): string {
    return [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
  }

  /** Cierra la sesión local; la cookie de dispositivo conocido se conserva (como el navegador). */
  clearSession(): void {
    for (const k of [...this.cookies.keys()]) if (k.endsWith('fd_session')) this.cookies.delete(k);
  }

  clearCookies(): void {
    this.cookies.clear();
  }

  /** Señal que corta las peticiones en curso al terminar el escenario (no se registran). */
  stopSignal?: AbortSignal;

  hasSession(): boolean {
    return [...this.cookies.keys()].some((k) => k.endsWith('fd_session'));
  }

  async req(method: Method, path: string, opts: ReqOptions = {}): Promise<Res> {
    const op = opts.op ?? opName(method, path);
    const headers: Record<string, string> = {
      accept: 'application/json',
      [this.target.ipHeader]: this.ip,
      ...opts.headers,
    };
    if (method !== 'GET') {
      headers['x-fd-csrf'] = '1';
      headers.origin = new URL(this.target.base).origin;
    }
    const cookie = this.cookieHeader;
    if (cookie) headers.cookie = cookie;
    let body: string | Uint8Array | undefined;
    if (opts.raw) {
      body = opts.raw;
      headers['content-type'] ??= 'application/octet-stream';
    } else if (opts.body !== undefined) {
      body = JSON.stringify(opts.body);
      headers['content-type'] = 'application/json';
    }
    const t0 = performance.now();
    let res: Response;
    try {
      res = await this.fetchOnce(path, method, headers, body, opts.signal);
    } catch (error) {
      const ms = performance.now() - t0;
      if (this.stopSignal?.aborted) throw new HttpFailure(op, 0, 'stopped');
      const code = errorName(error);
      if (!opts.silent) this.rec.add(op, { ms, status: 0, code, bytes: 0 });
      throw new HttpFailure(op, 0, code);
    }
    for (const c of res.headers.getSetCookie()) {
      const [pair] = c.split(';');
      const eq = pair!.indexOf('=');
      const name = pair!.slice(0, eq).trim();
      const value = pair!.slice(eq + 1).trim();
      if (!value || /max-age=0|expires=thu, 01 jan 1970/i.test(c)) this.cookies.delete(name);
      else this.cookies.set(name, value);
    }
    let json: Record<string, unknown> | null = null;
    let bytes = 0;
    let kept: Uint8Array | undefined;
    const type = res.headers.get('content-type') ?? '';
    try {
      if (type.includes('application/json')) {
        const text = await res.text();
        bytes = text.length;
        json = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      } else if (opts.keepBody) {
        kept = new Uint8Array(await res.arrayBuffer());
        bytes = kept.byteLength;
      } else if (res.body) {
        for await (const chunk of res.body) bytes += (chunk as Uint8Array).byteLength;
      }
    } catch (error) {
      const ms = performance.now() - t0;
      if (this.stopSignal?.aborted) throw new HttpFailure(op, res.status, 'stopped');
      const code = `body_${errorName(error)}`;
      if (!opts.silent) this.rec.add(op, { ms, status: res.status, code, bytes });
      throw new HttpFailure(op, res.status, code);
    }
    const ms = performance.now() - t0;
    const ok = opts.expect
      ? opts.expect.includes(res.status)
      : res.status >= 200 && res.status < 300;
    const code = res.status >= 400 ? (json?.error as string | undefined) : undefined;
    // En las subidas cuenta lo enviado; en el resto, lo recibido.
    // (solo si el servidor la aceptó: un 429 se responde sin leer el cuerpo).
    const counted = opts.raw ? (ok ? opts.raw.byteLength : 0) : bytes;
    if (!opts.silent) this.rec.add(op, { ms, status: res.status, code, bytes: counted });
    if (DEBUG) console.error(`${this.ip} ${op} ${res.status} ${code ?? ''} ${Math.round(ms)} ms`);
    if (!ok) {
      const ra = Number(res.headers.get('retry-after') ?? json?.retryAfter);
      throw new HttpFailure(op, res.status, code, Number.isFinite(ra) ? ra : undefined);
    }
    return { status: res.status, headers: res.headers, json, bytes, body: kept, ms };
  }

  /**
   * Un `fetch`, repetido una vez si una conexión reutilizada ya estaba cerrada por el servidor
   * antes de enviar nada (lo mismo hace un navegador). Se cuenta en `facts.socketRetries`.
   */
  private async fetchOnce(
    path: string,
    method: Method,
    headers: Record<string, string>,
    body: string | Uint8Array | undefined,
    signal?: AbortSignal,
  ): Promise<Response> {
    const init = {
      method,
      headers,
      body: body as BodyInit | undefined,
      redirect: 'manual' as const,
      signal: anySignal(signal, this.stopSignal),
    };
    try {
      return await fetch(this.target.base + path, init);
    } catch (error) {
      const code = errorName(error);
      if (code !== 'UND_ERR_SOCKET' && code !== 'ECONNRESET') throw error;
      if (signal?.aborted || this.stopSignal?.aborted) throw error;
      this.rec.facts.socketRetries = Number(this.rec.facts.socketRetries ?? 0) + 1;
      return fetch(this.target.base + path, init);
    }
  }

  get(path: string, opts?: ReqOptions) {
    return this.req('GET', path, opts);
  }
  post(path: string, body: unknown = {}, opts: ReqOptions = {}) {
    return this.req('POST', path, { ...opts, body });
  }
}

function anySignal(...signals: (AbortSignal | undefined)[]): AbortSignal | undefined {
  const list = signals.filter((s): s is AbortSignal => Boolean(s));
  if (list.length <= 1) return list[0];
  return AbortSignal.any(list);
}

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * IP simulada determinista en 198.18.0.0/16 (rango de pruebas de rendimiento, RFC 2544: nunca es
 * una dirección real). `block` (0–15) separa grupos de 4096 direcciones (testers, visitantes…).
 */
export function fakeIp(n: number, block = 0): string {
  const i = (block & 15) * 4096 + (n % 4096);
  return `198.18.${i >> 8}.${i & 255}`;
}

let freshSeq = 0;
/** IP simulada nueva en cada llamada, en 198.19.0.0/16 (vuelve a empezar tras 65 536). */
export function freshIp(): string {
  const i = freshSeq++ % 65536;
  return `198.19.${i >> 8}.${i & 255}`;
}
/**
 * Ejecuta un comando dado como prefijo (`--admin-cli`, `--docker-cmd`: palabras separadas por
 * espacios, sin comillas) más argumentos sueltos, sin shell: un argumento nunca se interpreta.
 */
export function runCommand(prefix: string, args: string[], timeout?: number): string {
  const [file, ...rest] = prefix.trim().split(/\s+/);
  if (!file) throw new Error('comando vacío');
  return execFileSync(file, [...rest, ...args], { encoding: 'utf8', timeout });
}
