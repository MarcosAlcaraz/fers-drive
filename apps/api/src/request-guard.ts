import { Transform, pipeline } from 'node:stream';
import type {
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  RouteOptions,
  onRequestHookHandler,
  preParsingHookHandler,
} from 'fastify';
import type { ApiErrorCode } from '@fers-drive/shared';
import { v6Prefix48 } from './auth/client-ip.js';
import { HttpError } from './http.js';

/**
 * Guarda de cuerpos y tiempos de petición (D-033). Se instala antes de registrar las rutas y se
 * aplica a todas (también a las que añadan changes posteriores) desde un hook `onRoute`, más un
 * `onRequest` de la app para lo que no tiene ruta propia:
 *
 * 0. **Sin ruta, sin cuerpo.** Una petición con cuerpo a una ruta inexistente (404), a una ruta sin
 *    guarda o con un método que no lleva cuerpo (GET, HEAD, OPTIONS) se rechaza antes de leerlo,
 *    cerrando la conexión: el manejador de 404 y la web nunca analizan un cuerpo.
 * 1. **Autenticación antes del cuerpo.** Una ruta cuyo `bodyLimit` supera el global tiene que
 *    declarar en `config.bodyAuth` quién puede mandarlo (`full`, `admin` —con TOTP, como
 *    `requireAdmin`— o una función, p. ej. un token de subida anónima). Se comprueba en el
 *    `onRequest` de la ruta (después de resolver la sesión y antes de leer un byte del cuerpo); si
 *    falta la declaración, la app no arranca.
 * 2. **Solo binario donde toca.** `config.binaryOnly` rechaza (415) cualquier tipo que no sea
 *    `application/octet-stream` antes de leerlo.
 * 3. **Cuerpos sin sesión pequeños y repartidos.** Sin sesión completa, un cuerpo debe declarar su
 *    longitud (411), no pasar de `anonBodyLimit` (413) y llegar en `anonBodyTimeoutMs`; cada IP
 *    (y cada /48) tiene un tope de cuerpos sin sesión en vuelo.
 * 4. **Presupuesto de memoria por lo que llega, ponderado.** Los cuerpos que se leen enteros
 *    apartan presupuesto a medida que llegan sus bytes (no por la longitud declarada: un socket
 *    parado no aparta nada), con un peso que cubre lo que ocupan al analizarlos (`JSON_WEIGHT`); el
 *    analizador JSON aparta además el coste de cada elemento antes de `JSON.parse`. Topes: total,
 *    sin sesión y por usuario; por encima, 503 `server_busy` con `retryAfter`.
 * 5. **Elementos del JSON acotados.** Antes de `JSON.parse`, un recorrido sin reservar memoria
 *    cuenta contenedores y comas y mide la profundidad; por encima del tope de la ruta
 *    (`config.jsonMaxTokens`, por defecto `DEFAULT_JSON_TOKENS`), 413 sin analizar.
 * 6. **Concurrencia.** `config.concurrency` limita las peticiones de una ruta: por usuario desde que
 *    empiezan (la siguiente, 503) y en total desde que su cuerpo ha llegado entero hasta la
 *    respuesta (espera breve en cola; un cuerpo lento no ocupa el turno de los demás). Cada usuario
 *    tiene además un tope de cuerpos grandes en vuelo.
 * 7. **Tiempos.** Un cuerpo normal tiene `bodyTimeoutMs` para llegar entero; uno grande o en
 *    streaming (`config.streamBody`) debe llegar a un ritmo mínimo mientras el servidor lo esté
 *    esperando. Si no, se cierra el socket.
 */

export type BodyAuth = 'full' | 'admin' | ((request: FastifyRequest) => boolean);

declare module 'fastify' {
  interface FastifyContextConfig {
    /** Quién puede mandar el cuerpo de esta ruta; se comprueba antes de leerlo (D-033). */
    bodyAuth?: BodyAuth;
    /** Solo `application/octet-stream`: cualquier otro tipo se rechaza antes de leerlo. */
    binaryOnly?: boolean;
    /** El cuerpo se procesa en streaming (nunca entero en memoria): ritmo mínimo, sin presupuesto. */
    streamBody?: boolean;
    /** Elementos (contenedores + comas) máximos del JSON de esta ruta. */
    jsonMaxTokens?: number;
    /** Peticiones con cuerpo a la vez en esta ruta: en total y por usuario. */
    concurrency?: { global: number; perUser: number };
  }
}

export interface RequestGuardOptions {
  /** `bodyLimit` global de la app. */
  defaultBodyLimit: number;
  /** Cuerpo máximo sin sesión completa (salvo `bodyAuth`). */
  anonBodyLimit: number;
  /**
   * Bolsas del presupuesto ponderado, separadas (el total es su suma): con sesión, por usuario
   * dentro de ella, sin sesión, una reserva para las rutas de `/api/auth/` sin sesión (cuando la de
   * sin sesión está llena) y la del análisis con turno global (rotaciones).
   */
  userPoolBytes: number;
  perUserBytes: number;
  anonPoolBytes: number;
  loginPoolBytes: number;
  gatedPoolBytes: number;
  /** Cuerpos sin sesión en vuelo por IP (IPv4 o /64) y por /48, contados desde su primer byte. */
  anonBodiesPerIp: number;
  anonBodiesPer48: number;
  /** Cuerpos grandes (por encima del `bodyLimit` global) en vuelo por usuario. */
  bigBodiesPerUser: number;
  /** Tiempo para recibir un cuerpo normal entero, con sesión y sin ella. */
  bodyTimeoutMs: number;
  anonBodyTimeoutMs: number;
  /** Sin bytes nuevos durante este tiempo (con el servidor esperando), se corta: con y sin sesión. */
  stallMs: number;
  anonStallMs: number;
  /** Plazo total de un cuerpo grande que se lee entero (rotación). */
  bigBodyDeadlineMs: number;
  /** Ritmo mínimo de un cuerpo grande o en streaming, medido por ventanas. */
  minBodyBytesPerSec: number;
  minBodyWindowMs: number;
  /** Usuario con sesión completa (o null); `admin` solo si además tiene TOTP. */
  sessionUser: (request: FastifyRequest) => { id: string; admin: boolean } | null;
  /** Clave de IP del cliente (IPv4 o `…::/64`) para el tope por IP. */
  ipKey?: (request: FastifyRequest) => string;
  log?: (request: FastifyRequest, reason: string) => void;
}

const MiB = 1024 * 1024;

export const DEFAULT_GUARD = {
  anonBodyLimit: 64 * 1024,
  userPoolBytes: 256 * MiB,
  perUserBytes: 72 * MiB,
  anonPoolBytes: 64 * MiB,
  loginPoolBytes: 16 * MiB,
  gatedPoolBytes: 288 * MiB,
  anonBodiesPerIp: 4,
  anonBodiesPer48: 16,
  bigBodiesPerUser: 2,
  bodyTimeoutMs: 30_000,
  anonBodyTimeoutMs: 10_000,
  stallMs: 5_000,
  anonStallMs: 3_000,
  bigBodyDeadlineMs: 120_000,
  minBodyBytesPerSec: 8 * 1024,
  minBodyWindowMs: 30_000,
} satisfies Partial<RequestGuardOptions>;

/**
 * Peso total de un byte de JSON: trozos recibidos, texto concatenado y cadenas del resultado (un
 * texto con caracteres fuera de Latin-1 ocupa 2 bytes por carácter en V8). Se cobra en dos veces:
 * `JSON_RECV_WEIGHT` al llegar y el resto al analizar (con el turno, si la ruta lo tiene). Los
 * objetos se cobran aparte por elemento (`TOKEN_COST`).
 */
export const JSON_WEIGHT = 6;
export const JSON_RECV_WEIGHT = 2;
/** Peso de un byte de binario leído entero (trozos + Buffer final). */
export const BINARY_WEIGHT = 2;
/** Coste en memoria de cada elemento (contenedor o valor) del JSON ya analizado. */
export const TOKEN_COST = 96;
/** Elementos máximos de un JSON si la ruta no dice otra cosa. */
export const DEFAULT_JSON_TOKENS = 10_000;
/** Profundidad máxima de un JSON. */
export const MAX_JSON_DEPTH = 32;

const BUDGET_RETRY_SEC = 2;
const NO_BODY_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const GUARDED = Symbol('fd.guarded');
const ACCOUNT = Symbol('fd.bodyAccount');
const GATE = Symbol('fd.parseGate');
const BODY_DONE = Symbol('fd.bodyDone');
const FIRST_BYTE = Symbol('fd.firstByte');
/** Espera máxima por el turno de análisis de una ruta con `concurrency.global`. */
export const PARSE_GATE_WAIT_MS = 10_000;
const PARSE_GATE_QUEUE = 8;

/** Semáforo con cola acotada y espera máxima. */
class Gate {
  private active = 0;
  private readonly queue: Array<(ok: boolean) => void> = [];

  constructor(private readonly max: number) {}

  /** Resuelve con la función que libera, o null si la cola está llena o vence la espera. */
  acquire(waitMs: number): Promise<(() => void) | null> {
    const release = this.releaser();
    if (this.active < this.max) {
      this.active++;
      return Promise.resolve(release);
    }
    if (this.queue.length >= PARSE_GATE_QUEUE) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiter = (ok: boolean) => {
        clearTimeout(timer);
        resolve(ok ? release : null);
      };
      const timer = setTimeout(() => {
        const i = this.queue.indexOf(waiter);
        if (i >= 0) this.queue.splice(i, 1);
        resolve(null);
      }, waitMs);
      timer.unref();
      this.queue.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.queue.shift();
      if (next) next(true);
      else this.active--;
    };
  }
}

interface PendingGate {
  gate: Gate;
  hold: (release: () => void) => void;
}

function hasBody(request: FastifyRequest): boolean {
  const len = request.headers['content-length'];
  if (len !== undefined) return len !== '0';
  return request.headers['transfer-encoding'] !== undefined;
}

function contentLength(request: FastifyRequest): number | null {
  const raw = request.headers['content-length'];
  return typeof raw === 'string' && /^\d{1,15}$/.test(raw) ? Number(raw) : null;
}

function baseType(request: FastifyRequest): string {
  const raw = request.headers['content-type'];
  return (typeof raw === 'string' ? raw : '').split(';')[0]!.trim().toLowerCase();
}

/** Rechazo antes de leer el cuerpo: se cierra la conexión para no seguir recibiéndolo. */
function reject(
  reply: FastifyReply,
  status: number,
  code: ApiErrorCode,
  details?: Record<string, unknown>,
): never {
  reply.header('connection', 'close');
  throw new HttpError(status, code, details);
}

/**
 * `503 server_busy` de la guarda: siempre antes de ejecutar el manejador, así que repetir la
 * petición es seguro. `phase: 'pre'` se lo dice al cliente (el turno de Argon2 no lo lleva).
 */
export function busyError(): HttpError {
  return new HttpError(503, 'server_busy', { retryAfter: BUDGET_RETRY_SEC, phase: 'pre' });
}

function busy(reply: FastifyReply): never {
  reply.header('connection', 'close');
  throw busyError();
}

/** Contadores con tope por clave; `take` devuelve la función que libera, o null si no cabe. */
class Counter {
  private readonly map = new Map<string, number>();

  take(key: string, max: number): (() => void) | null {
    const n = this.map.get(key) ?? 0;
    if (n >= max) return null;
    this.map.set(key, n + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.map.get(key) ?? 1) - 1;
      if (left <= 0) this.map.delete(key);
      else this.map.set(key, left);
    };
  }

  get(key: string): number {
    return this.map.get(key) ?? 0;
  }
}

export type Pool = 'user' | 'anon' | 'login' | 'gated';

/** Lo que una petición tiene apartado del presupuesto; se devuelve entero al terminar. */
export class BodyAccount {
  /** Bytes del cuerpo recibidos (sin ponderar). */
  received = 0;
  private readonly held: Record<Pool, number> = { user: 0, anon: 0, login: 0, gated: 0 };
  private closed = false;

  constructor(
    private readonly budget: BodyBudget,
    readonly user: string | null,
    /** Sin sesión en una ruta de `/api/auth/`: puede usar la reserva de login. */
    private readonly login: boolean,
  ) {}

  get bytes(): number {
    return this.held.user + this.held.anon + this.held.login + this.held.gated;
  }

  /** Aparta `n` bytes más en su bolsa; false si no caben (no aparta nada). */
  add(n: number): boolean {
    if (this.closed) return false;
    const pools: Pool[] = this.user !== null ? ['user'] : this.login ? ['anon', 'login'] : ['anon'];
    for (const pool of pools) {
      if (this.budget.fits(pool, n, this.user)) {
        this.budget.apply(pool, n, this.user);
        this.held[pool] += n;
        return true;
      }
    }
    return false;
  }

  /** Aparta `n` bytes en la bolsa del análisis con turno (solo con el turno global tomado). */
  addGated(n: number): boolean {
    if (this.closed || !this.budget.fits('gated', n, null)) return false;
    this.budget.apply('gated', n, null);
    this.held.gated += n;
    return true;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pool of Object.keys(this.held) as Pool[]) {
      if (this.held[pool])
        this.budget.apply(pool, -this.held[pool], pool === 'user' ? this.user : null);
      this.held[pool] = 0;
    }
  }
}

/** Presupuesto ponderado de cuerpos en memoria (exportado para métricas y pruebas). */
export class BodyBudget {
  readonly used: Record<Pool, number> = { user: 0, anon: 0, login: 0, gated: 0 };
  readonly perUser = new Map<string, number>();

  constructor(
    private readonly opts: Pick<
      RequestGuardOptions,
      'userPoolBytes' | 'perUserBytes' | 'anonPoolBytes' | 'loginPoolBytes' | 'gatedPoolBytes'
    >,
  ) {}

  get total(): number {
    return this.used.user + this.used.anon + this.used.login + this.used.gated;
  }

  private cap(pool: Pool): number {
    const o = this.opts;
    return pool === 'user'
      ? o.userPoolBytes
      : pool === 'anon'
        ? o.anonPoolBytes
        : pool === 'login'
          ? o.loginPoolBytes
          : o.gatedPoolBytes;
  }

  fits(pool: Pool, n: number, user: string | null): boolean {
    if (this.used[pool] + n > this.cap(pool)) return false;
    if (pool === 'user' && user !== null) {
      return (this.perUser.get(user) ?? 0) + n <= this.opts.perUserBytes;
    }
    return true;
  }

  apply(pool: Pool, n: number, user: string | null): void {
    this.used[pool] += n;
    if (pool === 'user' && user !== null) {
      const left = (this.perUser.get(user) ?? 0) + n;
      if (left <= 0) this.perUser.delete(user);
      else this.perUser.set(user, left);
    }
  }

  open(user: string | null, login = false): BodyAccount {
    return new BodyAccount(this, user, login);
  }
}

/** Cuenta del presupuesto de una petición (la usa el analizador JSON). */
export function bodyAccount(request: FastifyRequest): BodyAccount | undefined {
  return (request as unknown as { [ACCOUNT]?: BodyAccount })[ACCOUNT];
}

/**
 * Recorre un JSON sin reservar memoria: contenedores + comas fuera de cadenas y profundidad
 * máxima. Devuelve el número de elementos o -1 si pasa de `maxTokens` o de `maxDepth`.
 */
export function scanJson(text: string, maxTokens: number, maxDepth = MAX_JSON_DEPTH): number {
  let tokens = 0;
  let depth = 0;
  let inString = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (c === 92 /* \ */) i++;
      else if (c === 34 /* " */) inString = false;
      continue;
    }
    if (c === 34) inString = true;
    else if (c === 123 /* { */ || c === 91 /* [ */) {
      if (++depth > maxDepth || ++tokens > maxTokens) return -1;
    } else if (c === 125 /* } */ || c === 93 /* ] */) depth--;
    else if (c === 44 /* , */ && ++tokens > maxTokens) return -1;
  }
  return tokens;
}

/**
 * Sustituye el analizador JSON de la app (antes de registrar rutas, para que lo hereden todos los
 * ámbitos): tope de elementos y profundidad antes de analizar, el resto del coste del texto y el
 * de cada elemento en el presupuesto, y la protección de prototipos del analizador de Fastify.
 */
export function installJsonParser(app: FastifyInstance): void {
  const parse = app.getDefaultJsonParser('error', 'error');
  app.removeContentTypeParser(['application/json', 'text/plain']);
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (request, body, done) => {
    const pending = (request as unknown as { [GATE]?: PendingGate })[GATE];
    if (!pending) {
      parseBounded(request, body as string, false, done);
      return;
    }
    void pending.gate.acquire(PARSE_GATE_WAIT_MS).then((release) => {
      if (!release) {
        done(busyError(), undefined);
        return;
      }
      pending.hold(release);
      parseBounded(request, body as string, true, done);
    });
  });

  function parseBounded(
    request: FastifyRequest,
    text: string,
    gated: boolean,
    done: (err: Error | null, body?: unknown) => void,
  ): void {
    const max = request.routeOptions.config?.jsonMaxTokens ?? DEFAULT_JSON_TOKENS;
    const tokens = scanJson(text, max);
    if (tokens < 0) {
      done(new HttpError(413, 'too_large'), undefined);
      return;
    }
    const account = bodyAccount(request);
    if (account) {
      const cost = account.received * (JSON_WEIGHT - JSON_RECV_WEIGHT) + tokens * TOKEN_COST;
      if (!(gated ? account.addGated(cost) : account.add(cost))) {
        done(busyError(), undefined);
        return;
      }
    }
    parse(request, text, done);
  }
}

interface RouteGuard {
  limit: number;
  big: boolean;
  login: boolean;
  bodyAuth: BodyAuth | undefined;
  binaryOnly: boolean;
  streamBody: boolean;
  concurrency: { global: number; perUser: number } | undefined;
  routeKey: string;
}

interface GuardState {
  budget: BodyBudget;
  anonPerIp: Counter;
  bigPerUser: Counter;
  perRoute: Counter;
  gates: Map<string, Gate>;
}

/**
 * Instala la guarda. Debe llamarse antes de registrar rutas (el hook `onRoute` solo ve las que se
 * registran después). Devuelve el presupuesto para inspeccionarlo.
 */
export function installRequestGuard(app: FastifyInstance, opts: RequestGuardOptions): BodyBudget {
  const state: GuardState = {
    budget: new BodyBudget(opts),
    anonPerIp: new Counter(),
    bigPerUser: new Counter(),
    perRoute: new Counter(),
    gates: new Map(),
  };
  installJsonParser(app);

  // 0. Lo que no tiene ruta con guarda (404, la web, estáticos) o no lleva cuerpo no lo lee nadie.
  app.addHook('onRequest', async (request, reply) => {
    if (!hasBody(request)) return;
    const config = request.routeOptions.config as unknown as Record<symbol, unknown> | undefined;
    if (request.is404 || !config?.[GUARDED]) {
      opts.log?.(request, 'unrouted_body');
      reject(reply, 404, 'not_found');
    }
    if (NO_BODY_METHODS.has(request.method)) {
      opts.log?.(request, 'method_body');
      reject(reply, 400, 'invalid_request');
    }
  });

  app.addHook('onRoute', (route: RouteOptions) => {
    const limit = route.bodyLimit ?? opts.defaultBodyLimit;
    const config = (route.config ?? {}) as NonNullable<RouteOptions['config']> &
      Record<symbol, unknown>;
    const big = limit > opts.defaultBodyLimit;
    if (big && !config.bodyAuth) {
      throw new Error(
        `route ${String(route.method)} ${route.url}: bodyLimit ${limit} exceeds the default; declare config.bodyAuth`,
      );
    }
    config[GUARDED] = true;
    route.config = config;
    const guard: RouteGuard = {
      limit,
      big,
      login: route.url.startsWith('/api/auth/'),
      bodyAuth: config.bodyAuth,
      binaryOnly: config.binaryOnly === true,
      streamBody: config.streamBody === true,
      concurrency: config.concurrency,
      routeKey: `${String(route.method)} ${route.url}`,
    };
    route.onRequest = [...asArray(route.onRequest), createGuard(opts, state, guard)];
    route.preParsing = [...asArray(route.preParsing), createCounter(guard)];
    // Con el cuerpo ya recibido y analizado, se sueltan los topes de cuerpos en vuelo.
    route.preValidation = [...asArray(route.preValidation), releaseBodySlots];
  });
  return state.budget;
}

async function releaseBodySlots(request: FastifyRequest): Promise<void> {
  const done = (request as unknown as { [BODY_DONE]?: Array<() => void> })[BODY_DONE];
  if (done) for (const release of done) release();
}

function asArray<T>(value: T | T[] | undefined): T[] {
  return Array.isArray(value) ? value : value ? [value] : [];
}

/** Lo que hay que hacer con el primer byte del cuerpo (topes sin sesión por IP). */
type FirstByte = () => boolean;

function createGuard(
  opts: RequestGuardOptions,
  state: GuardState,
  route: RouteGuard,
): onRequestHookHandler {
  return async function guard(request, reply) {
    if (!hasBody(request)) return;
    const releases: Array<() => void> = [];
    const hold = (release: (() => void) | null): boolean => {
      if (!release) return false;
      releases.push(release);
      return true;
    };
    reply.raw.once('close', () => {
      for (const release of releases) release();
    });
    // Topes de cuerpos en vuelo: se sueltan al llegar el cuerpo (o al cerrar, si no llega).
    const bodySlots: Array<() => void> = [];
    (request as unknown as { [BODY_DONE]?: Array<() => void> })[BODY_DONE] = bodySlots;
    const holdBody = (release: (() => void) | null): boolean => {
      if (!hold(release)) return false;
      bodySlots.push(release!);
      return true;
    };
    const type = baseType(request);
    const binary = type === 'application/octet-stream';
    // 2. Solo binario: el JSON de una ruta de trozos no llega al analizador.
    if (route.binaryOnly && !binary) {
      opts.log?.(request, 'content_type');
      reject(reply, 415, 'unsupported_media_type');
    }
    const user = opts.sessionUser(request);
    // 1. Autenticación antes del cuerpo.
    let authorized = false;
    if (route.bodyAuth) {
      const a = route.bodyAuth;
      authorized =
        a === 'full'
          ? user !== null
          : a === 'admin'
            ? user?.admin === true
            : (() => {
                try {
                  return a(request);
                } catch {
                  return false;
                }
              })();
      if (!authorized) {
        opts.log?.(request, 'body_auth');
        reject(reply, 401, 'unauthorized');
      }
    }
    const length = contentLength(request);
    const anon = user === null && !authorized;
    // 3. Sin sesión: longitud declarada y cuerpo pequeño.
    if (anon) {
      if (length === null) reject(reply, 411, 'length_required');
      if (length > opts.anonBodyLimit) {
        opts.log?.(request, 'anon_body');
        reject(reply, 413, 'too_large');
      }
    }
    if (length !== null && length > route.limit) reject(reply, 413, 'too_large');
    // Los topes por IP se toman con el primer byte: un socket que solo manda cabeceras no ocupa nada.
    if (anon && opts.ipKey) {
      const ip = opts.ipKey(request);
      const p48 = v6Prefix48(ip);
      const first: FirstByte = () => {
        if (
          !holdBody(state.anonPerIp.take(ip, opts.anonBodiesPerIp)) ||
          (p48 !== null && !holdBody(state.anonPerIp.take(p48, opts.anonBodiesPer48)))
        ) {
          opts.log?.(request, 'anon_ip_bodies');
          return false;
        }
        return true;
      };
      (request as unknown as { [FIRST_BYTE]?: FirstByte })[FIRST_BYTE] = first;
    }
    // 6. Concurrencia de la ruta y cuerpos grandes por usuario.
    if (route.concurrency) {
      const { global, perUser } = route.concurrency;
      if (!hold(state.perRoute.take(`${route.routeKey}|${user?.id ?? 'anon'}`, perUser))) {
        opts.log?.(request, 'route_concurrency');
        busy(reply);
      }
      let gate = state.gates.get(route.routeKey);
      if (!gate) state.gates.set(route.routeKey, (gate = new Gate(global)));
      // El turno global se pide en el analizador, con el cuerpo ya recibido.
      (request as unknown as { [GATE]?: PendingGate })[GATE] = {
        gate,
        hold: (release) => {
          if (reply.raw.writableFinished || reply.raw.destroyed) release();
          else hold(release);
        },
      };
    }
    const streamed = route.streamBody && binary;
    if (
      route.big &&
      !streamed &&
      user &&
      !holdBody(state.bigPerUser.take(user.id, opts.bigBodiesPerUser))
    ) {
      opts.log?.(request, 'big_bodies');
      busy(reply);
    }
    // 4. Presupuesto: se aparta a medida que llegan los bytes (en `preParsing`).
    if (!streamed) {
      const account = state.budget.open(user?.id ?? null, user === null && route.login);
      (request as unknown as { [ACCOUNT]?: BodyAccount })[ACCOUNT] = account;
      releases.push(() => account.close());
    }
    // 7. Tiempos del cuerpo.
    watchBody(request, reply, opts, {
      deadlineMs: streamed
        ? null
        : route.big
          ? opts.bigBodyDeadlineMs
          : anon
            ? opts.anonBodyTimeoutMs
            : opts.bodyTimeoutMs,
      stallMs: streamed ? null : anon ? opts.anonStallMs : opts.stallMs,
      rate: route.big || streamed,
    });
  };
}

/** Cuenta los bytes del cuerpo a medida que llegan y los aparta del presupuesto ponderados. */
function createCounter(route: RouteGuard): preParsingHookHandler {
  return async function counter(request, reply, payload) {
    const account = bodyAccount(request);
    const type = baseType(request);
    if (!account || (route.streamBody && type === 'application/octet-stream')) {
      return payload;
    }
    const weight = type === 'application/json' ? JSON_RECV_WEIGHT : BINARY_WEIGHT;
    let first = (request as unknown as { [FIRST_BYTE]?: FirstByte })[FIRST_BYTE];
    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        if (first) {
          const ok = first();
          first = undefined;
          if (!ok) {
            reply.header('connection', 'close');
            callback(busyError());
            return;
          }
        }
        if (!account.add(chunk.length * weight)) {
          reply.header('connection', 'close');
          callback(busyError());
          return;
        }
        account.received += chunk.length;
        callback(null, chunk);
      },
    });
    pipeline(payload, meter, () => undefined);
    return meter;
  };
}

interface BodyTimes {
  /** Plazo total desde las cabeceras, o null. */
  deadlineMs: number | null;
  /** Sin bytes nuevos (con el servidor esperando) durante este tiempo, se corta; o null. */
  stallMs: number | null;
  /** Ritmo mínimo por ventana de `minBodyWindowMs`. */
  rate: boolean;
}

function watchBody(
  request: FastifyRequest,
  reply: FastifyReply,
  opts: RequestGuardOptions,
  times: BodyTimes,
): void {
  const raw = request.raw;
  const socket = raw.socket as typeof raw.socket | undefined;
  // Solo con un socket real (no en `inject`) y un cuerpo aún por recibir.
  if (!socket || typeof socket.destroy !== 'function' || raw.complete !== false) return;
  const abort = (reason: string) => {
    if (raw.complete) return;
    opts.log?.(request, reason);
    socket.destroy();
    clearInterval(timer);
  };
  const started = Date.now();
  const minWindowBytes = Math.round((opts.minBodyBytesPerSec * opts.minBodyWindowMs) / 1000);
  let lastRead = socket.bytesRead;
  let lastProgress = started;
  let windowStart = started;
  let windowRead = socket.bytesRead;
  const tick = Math.max(
    50,
    Math.min(1000, (times.stallMs ?? 1000) / 2, times.rate ? opts.minBodyWindowMs : 1000),
  );
  let lastTick = started;
  const timer = setInterval(() => {
    if (raw.complete) return clearInterval(timer);
    const now = Date.now();
    // Si el bucle de eventos estuvo ocupado (un análisis grande), el socket no se ha podido leer:
    // ese rato no cuenta como cliente parado.
    const lagged = now - lastTick > tick * 2;
    lastTick = now;
    if (times.deadlineMs !== null && now - started >= times.deadlineMs) {
      return abort('body_timeout');
    }
    const read = socket.bytesRead;
    // Con datos ya recibidos sin consumir, quien espera es el servidor (turno, ancho de banda):
    // el cliente no tiene la culpa.
    const serverWaiting = raw.readableLength > 0;
    if (read !== lastRead || serverWaiting || lagged) {
      lastRead = read;
      lastProgress = now;
    } else if (times.stallMs !== null && now - lastProgress >= times.stallMs) {
      return abort('body_stalled');
    }
    if (times.rate && now - windowStart >= opts.minBodyWindowMs) {
      const delta = read - windowRead;
      windowStart = now;
      windowRead = read;
      if (!serverWaiting && delta < minWindowBytes) return abort('body_slow');
    }
  }, tick);
  timer.unref();
  reply.raw.once('close', () => clearInterval(timer));
}
