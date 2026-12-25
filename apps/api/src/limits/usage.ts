import { Readable } from 'node:stream';
import type { Server } from 'node:http';
import {
  type LimitsPolicy,
  PACE_SLICE_BYTES,
  type UserLimits,
  effectiveUserLimits,
  subjectShare,
} from '@fers-drive/shared';
import type { FastifyReply } from 'fastify';
import type { RateLimiter } from '../auth/rate-limit.js';
import { HttpError } from '../http.js';
import { FairBandwidth, FairSemaphore, TokenBucket, sleep } from './bucket.js';
import { ANON_SUBJECT, type UsageMetrics } from './metrics.js';
import type { LimitsStore } from './policy.js';

/** Quien transfiere: un usuario con sesión o un visitante/remitente anónimo de un enlace o solicitud. */
export type Subject =
  | { kind: 'user'; id: string; role: 'admin' | 'user' }
  | { kind: 'anon'; key: string; ownerId: string };

export type Direction = 'up' | 'down';

/** Esperas sugeridas en `Retry-After` (s). */
export const RETRY_UPLOAD_CONCURRENCY = 2;
export const RETRY_TRANSFER_CONCURRENCY = 2;
export const RETRY_SERVER_BUSY = 5;
/** Porción máxima por espera de la cubeta: trozos más grandes se reparten en varias. */
const MAX_SLICE = PACE_SLICE_BYTES;
/**
 * Copias en el servidor: se apuntan como E/S en la cubeta de subida del usuario y en la global,
 * con la deuda acotada (segundos de su tasa) para no dejar parados los sockets de las demás
 * transferencias más que su tiempo de inactividad. Con deuda pendiente, `429` con `Retry-After`.
 */
const COPY_MAX_DEBT_USER_SEC = 20;
const COPY_MAX_DEBT_GLOBAL_SEC = 5;
const COPY_RETRY_THRESHOLD_MS = 1000;
/** Como mucho un evento de abuso por sujeto y hora. */
const ABUSE_REPORT_MS = 3600_000;
const MAX_BUCKETS = 20_000;

export interface UsageControlDeps {
  store: LimitsStore;
  metrics: UsageMetrics;
  limiter: RateLimiter;
  now?: () => number;
  /** Se llama cuando un sujeto supera el umbral de 429 por hora (como mucho una vez por hora). */
  onAbuse?: (subject: string, count: number) => void;
}

interface Active {
  controller: AbortController;
  /** Sesión que la empezó (para cortar las de las demás sesiones al cambiar la contraseña). */
  sessionId: string | null;
  subject: Subject;
  direction: Direction;
  upload: boolean;
}

/** Una transferencia admitida: su hueco se libera al cerrarse la respuesta. */
export interface Transfer {
  readonly signal: AbortSignal;
  /** Cuerpo de subida con el ritmo aplicado (en streaming, sin acumular) y contado en métricas. */
  shapeUpload(body: AsyncIterable<Uint8Array>): AsyncIterable<Uint8Array>;
  /** Stream de bajada con el ritmo aplicado y contado en métricas. */
  shapeDownload(stream: Readable): Readable;
  /** Cuenta y limita bytes ya recibidos de una vez (cuerpos pequeños como las miniaturas). */
  charge(bytes: number): Promise<void>;
}

const subjectKey = (s: Subject) => (s.kind === 'user' ? s.id : `anon:${s.key}`);
const metricsSubject = (s: Subject) => (s.kind === 'user' ? s.id : ANON_SUBJECT);

/**
 * Límites de uso por usuario y protección del servidor (change 14), todo en memoria del proceso y
 * leyendo la política de la caché de `LimitsStore` en cada uso (cambios en caliente):
 *
 * - peticiones por minuto y altas de nodos por minuto (ventana fija, como los demás límites);
 * - subidas simultáneas por usuario: `429 upload_concurrency` inmediato;
 * - transferencias simultáneas globales y anónimas: turno justo por sujeto con espera máxima,
 *   después `429 server_busy`;
 * - ancho de banda por usuario (subida y bajada), anónimo (por enlace, por dueño y total) y global
 *   (subida y bajada, repartido por turnos entre sujetos), aplicado trozo a trozo en streaming.
 */
export class UsageControl {
  readonly store: LimitsStore;
  readonly metrics: UsageMetrics;
  private readonly limiter: RateLimiter;
  private readonly now: () => number;
  private readonly onAbuse?: (subject: string, count: number) => void;
  private readonly buckets = new Map<string, TokenBucket>();
  private readonly globalUp: FairBandwidth;
  private readonly globalDown: FairBandwidth;
  private readonly slots: FairSemaphore;
  private readonly active = new Set<Active>();
  private readonly uploadsByUser = new Map<string, number>();
  /** Transferencias en curso o esperando turno por sujeto (`subjectKey`). */
  private readonly inflight = new Map<string, number>();
  private anonActive = 0;
  private server: Server | null = null;
  private connections = 0;
  private maxConnections = 0;
  private readonly abuseReported = new Map<string, number>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(deps: UsageControlDeps) {
    this.store = deps.store;
    this.metrics = deps.metrics;
    this.limiter = deps.limiter;
    this.now = deps.now ?? Date.now;
    this.onAbuse = deps.onAbuse;
    this.globalUp = new FairBandwidth(() => this.policy.global.uploadBytesPerSec);
    this.globalDown = new FairBandwidth(() => this.policy.global.downloadBytesPerSec);
    this.slots = new FairSemaphore(
      () => this.policy.global.maxConcurrentTransfers,
      () => subjectShare(this.policy.global.maxConcurrentTransfers),
    );
    this.timer = setInterval(() => this.prune(), 60_000);
    this.timer.unref();
  }

  /** Cuenta las conexiones abiertas del servidor HTTP (gauge de métricas). */
  trackServer(server: Server, maxConnections: number): void {
    this.server = server;
    this.maxConnections = maxConnections;
    server.on('connection', (socket) => {
      this.connections++;
      socket.once('close', () => {
        this.connections = Math.max(0, this.connections - 1);
      });
    });
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  get policy(): LimitsPolicy {
    return this.store.current;
  }

  limitsFor(user: { id: string; role: 'admin' | 'user' }): UserLimits {
    return effectiveUserLimits(this.policy, user);
  }

  /** Tras guardar la política: reparte huecos si subió la capacidad. */
  policyChanged(): void {
    this.slots.drain();
  }

  // --- Ritmo de peticiones -------------------------------------------------------------------

  private window(rule: string, key: string, max: number | null): void {
    if (max === null) return;
    const result = this.limiter.hit(`${rule}:${key}`, { max, windowMs: 60_000 });
    if (!result.ok) {
      throw new HttpError(429, 'rate_limited', { retryAfter: result.retryAfterSec, limit: rule });
    }
  }

  /** Peticiones por minuto de un usuario con sesión. */
  checkRequest(user: { id: string; role: 'admin' | 'user' }): void {
    this.window('requests', user.id, this.limitsFor(user).requestsPerMinute);
  }

  /** Altas de nodos por minuto. */
  limitNodes(user: { id: string; role: 'admin' | 'user' }): void {
    this.window('nodes', user.id, this.limitsFor(user).nodeCreatesPerMinute);
  }

  // --- Métricas de peticiones ----------------------------------------------------------------

  /** Cuenta una respuesta de la API para métricas (y detecta abuso por 429). */
  recordResponse(subject: string, status: number, userId?: string): void {
    this.metrics.record(subject, 'requests');
    if (userId) this.metrics.touch(userId);
    if (status !== 429) return;
    this.metrics.record(subject, 'limited');
    const count = this.metrics.lastHour(subject).limited;
    if (count < this.policy.global.abuseRateLimitedPerHour) return;
    const now = this.now();
    const last = this.abuseReported.get(subject) ?? 0;
    if (now - last < ABUSE_REPORT_MS) return;
    this.abuseReported.set(subject, now);
    this.onAbuse?.(subject, count);
  }

  // --- Transferencias ------------------------------------------------------------------------

  stats() {
    return {
      activeTransfers: this.slots.active,
      queuedTransfers: this.slots.waiting,
      anonActiveTransfers: this.anonActive,
      openConnections: this.connections,
      maxConnections: this.server ? this.maxConnections : 0,
    };
  }

  activeUploads(userId: string): number {
    return this.uploadsByUser.get(userId) ?? 0;
  }

  activeTransfers(userId: string): number {
    let n = 0;
    for (const a of this.active) if (a.subject.kind === 'user' && a.subject.id === userId) n++;
    return n;
  }

  /**
   * Corta las transferencias en curso de un usuario (deshabilitado, reiniciado, sesiones cerradas
   * o contraseña cambiada) y, con `links`, también las anónimas de sus enlaces y solicitudes.
   */
  abortUser(userId: string, opts: { links?: boolean; exceptSession?: string } = {}): number {
    let n = 0;
    for (const a of this.active) {
      const own =
        a.subject.kind === 'user' &&
        a.subject.id === userId &&
        (opts.exceptSession === undefined || a.sessionId !== opts.exceptSession);
      const anon = opts.links && a.subject.kind === 'anon' && a.subject.ownerId === userId;
      if (own || anon) {
        a.controller.abort(new HttpError(401, 'unauthorized'));
        n++;
      }
    }
    return n;
  }

  /** Corta las transferencias de una sola sesión (cerrada desde Ajustes, change 15). */
  abortSession(userId: string, sessionId: string): number {
    let n = 0;
    for (const a of this.active) {
      if (a.subject.kind === 'user' && a.subject.id === userId && a.sessionId === sessionId) {
        a.controller.abort(new HttpError(401, 'unauthorized'));
        n++;
      }
    }
    return n;
  }

  /** Tope de transferencias en curso o esperando de un sujeto. */
  private subjectCap(subject: Subject): number {
    if (subject.kind === 'anon') return this.policy.anon.perLinkConcurrentTransfers;
    const max = this.limitsFor(subject).maxConcurrentTransfers;
    // Sin tope propio (admin): la cola del sujeto se acota igualmente a 2× su parte del global.
    return max ?? 2 * subjectShare(this.policy.global.maxConcurrentTransfers);
  }

  /**
   * Admite una transferencia: comprueba las transferencias y subidas simultáneas del sujeto y el
   * tope anónimo, espera turno en el tope global y ata la liberación al cierre de la respuesta. Si
   * el cliente ya se fue (la respuesta se cerró antes de llegar aquí), no se admite.
   */
  async begin(
    reply: FastifyReply,
    subject: Subject,
    direction: Direction,
    opts: { upload?: boolean } = {},
  ): Promise<Transfer> {
    const policy = this.policy;
    const key = subjectKey(subject);
    const upload = Boolean(opts.upload) && subject.kind === 'user';
    const raw = reply.raw;
    // Solo la respuesta y el socket: la petición se destruye sola al leer el cuerpo entero.
    const gone = () => raw.destroyed || !!raw.socket?.destroyed;
    // El `close` de la respuesta ya pudo emitirse (cliente cortado mientras se consultaba la BD):
    // sin esta comprobación el hueco no se liberaría nunca.
    if (gone()) throw new HttpError(400, 'invalid_request', { reason: 'client_closed' });
    if ((this.inflight.get(key) ?? 0) >= this.subjectCap(subject)) {
      throw new HttpError(429, 'transfer_concurrency', {
        retryAfter: RETRY_TRANSFER_CONCURRENCY,
        limit: subject.kind === 'user' ? 'user' : 'link',
      });
    }
    if (upload && subject.kind === 'user') {
      const max = this.limitsFor(subject).uploadConcurrency;
      const current = this.uploadsByUser.get(subject.id) ?? 0;
      if (max !== null && current >= max) {
        throw new HttpError(429, 'upload_concurrency', {
          retryAfter: RETRY_UPLOAD_CONCURRENCY,
          limit: 'upload_concurrency',
        });
      }
    }
    if (subject.kind === 'anon' && this.anonActive >= policy.anon.maxConcurrentTransfers) {
      throw new HttpError(429, 'server_busy', { retryAfter: RETRY_SERVER_BUSY, limit: 'anon' });
    }
    // Se apunta antes de esperar: dos peticiones simultáneas no pasan juntas el tope.
    this.inflight.set(key, (this.inflight.get(key) ?? 0) + 1);
    if (upload && subject.kind === 'user') {
      this.uploadsByUser.set(subject.id, (this.uploadsByUser.get(subject.id) ?? 0) + 1);
    }
    if (subject.kind === 'anon') this.anonActive++;
    const controller = new AbortController();
    const sessionId = reply.request.auth?.session.id ?? null;
    const entry: Active = { controller, sessionId, subject, direction, upload };
    let holding = false;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.active.delete(entry);
      if (holding) {
        holding = false;
        this.slots.release(key);
      }
      const left = (this.inflight.get(key) ?? 1) - 1;
      if (left <= 0) this.inflight.delete(key);
      else this.inflight.set(key, left);
      if (upload && subject.kind === 'user') {
        const n = (this.uploadsByUser.get(subject.id) ?? 1) - 1;
        if (n <= 0) this.uploadsByUser.delete(subject.id);
        else this.uploadsByUser.set(subject.id, n);
      }
      if (subject.kind === 'anon') this.anonActive = Math.max(0, this.anonActive - 1);
    };
    // Si el cliente se va mientras espera turno, se deja de esperar; al cerrarse, se libera.
    const onClose = () => {
      controller.abort(new Error('client closed'));
      release();
    };
    raw.once('close', onClose);
    raw.once('finish', release);
    this.active.add(entry);
    try {
      holding = await this.slots.acquire(
        key,
        policy.global.queueTimeoutSec * 1000,
        controller.signal,
      );
    } catch (error) {
      release();
      throw error;
    }
    if (!holding) {
      release();
      throw new HttpError(429, 'server_busy', { retryAfter: RETRY_SERVER_BUSY, limit: 'global' });
    }
    if (released) {
      // La respuesta se cerró mientras esperaba: `release` ya corrió sin el hueco; devolverlo.
      holding = false;
      this.slots.release(key);
      throw new HttpError(400, 'invalid_request', { reason: 'client_closed' });
    }
    if (gone()) {
      release();
      throw new HttpError(400, 'invalid_request', { reason: 'client_closed' });
    }
    return this.transfer(subject, direction, controller.signal);
  }

  /**
   * Copia en el servidor (sin red): cuenta como E/S en la cubeta de subida del usuario y en la
   * global. Con deuda pendiente de una copia anterior responde `429 rate_limited` (`limit: copy`)
   * con `Retry-After` en vez de bloquear la petición.
   */
  chargeCopy(user: { id: string; role: 'admin' | 'user' }, bytes: number): void {
    const rate = this.limitsFor(user).uploadBytesPerSec;
    const bucket = rate === null ? null : this.bucket(`u:up:${user.id}`);
    const wait = Math.max(bucket && rate ? bucket.reserve(0, rate) : 0, this.globalUp.debtMs());
    if (wait > COPY_RETRY_THRESHOLD_MS) {
      throw new HttpError(429, 'rate_limited', {
        retryAfter: Math.ceil(wait / 1000),
        limit: 'copy',
      });
    }
    if (bucket && rate) bucket.reserve(Math.min(bytes, rate * COPY_MAX_DEBT_USER_SEC), rate);
    const global = this.policy.global.uploadBytesPerSec;
    if (global !== null) this.globalUp.charge(Math.min(bytes, global * COPY_MAX_DEBT_GLOBAL_SEC));
  }

  /**
   * E/S de un trabajo en segundo plano (importación, change 17): espera su turno en el tope global
   * de subida (repartido por turnos con los usuarios), en porciones. Sin tope global, pasa ya.
   */
  async paceBackground(key: string, bytes: number, signal?: AbortSignal): Promise<void> {
    for (let left = bytes; left > 0; left -= MAX_SLICE) {
      await this.globalUp.take(`bg:${key}`, Math.min(MAX_SLICE, left), signal);
    }
  }

  private bucket(key: string): TokenBucket {
    let b = this.buckets.get(key);
    if (!b) {
      if (this.buckets.size >= MAX_BUCKETS) this.prune();
      b = new TokenBucket(this.now);
      this.buckets.set(key, b);
    }
    return b;
  }

  /** Cubetas que aplican a `subject` en `direction` con su tasa vigente. */
  private rates(subject: Subject, direction: Direction): [string, number][] {
    const policy = this.policy;
    const out: [string, number][] = [];
    if (subject.kind === 'user') {
      const l = this.limitsFor(subject);
      const rate = direction === 'up' ? l.uploadBytesPerSec : l.downloadBytesPerSec;
      if (rate !== null) out.push([`u:${direction}:${subject.id}`, rate]);
    } else {
      const a = policy.anon;
      if (a.perLinkBytesPerSec !== null) out.push([`l:${subject.key}`, a.perLinkBytesPerSec]);
      if (a.perOwnerBytesPerSec !== null) out.push([`o:${subject.ownerId}`, a.perOwnerBytesPerSec]);
      if (a.totalBytesPerSec !== null) out.push(['anon', a.totalBytesPerSec]);
    }
    return out;
  }

  private unlimited(subject: Subject, direction: Direction): boolean {
    const global =
      direction === 'up'
        ? this.policy.global.uploadBytesPerSec
        : this.policy.global.downloadBytesPerSec;
    return global === null && this.rates(subject, direction).length === 0;
  }

  /** Espera lo necesario para que `bytes` pasen todas las cubetas y el turno global. */
  private async pace(
    subject: Subject,
    direction: Direction,
    bytes: number,
    signal: AbortSignal,
  ): Promise<void> {
    for (let left = bytes; left > 0; left -= MAX_SLICE) {
      const n = Math.min(MAX_SLICE, left);
      let wait = 0;
      for (const [key, rate] of this.rates(subject, direction)) {
        wait = Math.max(wait, this.bucket(key).reserve(n, rate));
      }
      if (wait > 0) await sleep(wait, signal);
      const global = direction === 'up' ? this.globalUp : this.globalDown;
      await global.take(subjectKey(subject), n, signal);
    }
  }

  private transfer(subject: Subject, direction: Direction, signal: AbortSignal): Transfer {
    const msubject = metricsSubject(subject);
    const field = direction === 'up' ? 'bytesUp' : 'bytesDown';
    const record = (n: number) => this.metrics.record(msubject, field, n);
    const pace = (n: number) =>
      this.unlimited(subject, direction) ? undefined : this.pace(subject, direction, n, signal);
    return {
      signal,
      shapeUpload: (body) =>
        (async function* () {
          // Un corte (usuario deshabilitado) interrumpe también la espera del siguiente trozo, y
          // cualquier error posterior al corte se informa como el motivo del corte.
          const aborted = new Promise<never>((_, reject) => {
            if (signal.aborted) reject(signal.reason);
            else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
          aborted.catch(() => undefined);
          const it = body[Symbol.asyncIterator]();
          try {
            for (;;) {
              const next = await Promise.race([it.next(), aborted]);
              if (next.done) return;
              const chunk = next.value;
              const p = pace(chunk.byteLength);
              if (p) await Promise.race([p, aborted]);
              record(chunk.byteLength);
              yield chunk;
            }
          } catch (error) {
            if (signal.aborted) throw signal.reason;
            throw error;
          } finally {
            void it.return?.()?.catch?.(() => undefined);
          }
        })(),
      shapeDownload: (stream) => {
        if (this.unlimited(subject, direction) && subject.kind === 'user') {
          // Sin topes al empezar: el stream tal cual (sin coste), solo contado.
          stream.on('data', (chunk: Buffer) => record(chunk.length));
          signal.addEventListener('abort', () => stream.destroy(signal.reason as Error), {
            once: true,
          });
          return stream;
        }
        const out = Readable.from(
          (async function* () {
            for await (const chunk of stream as AsyncIterable<Buffer>) {
              const p = pace(chunk.length);
              if (p) await p;
              record(chunk.length);
              yield chunk;
            }
          })(),
          { objectMode: false },
        );
        signal.addEventListener('abort', () => out.destroy(signal.reason as Error), {
          once: true,
        });
        return out;
      },
      charge: async (bytes) => {
        const p = pace(bytes);
        if (p) await p;
        record(bytes);
      },
    };
  }

  /** Olvida cubetas llenas (sin deuda): la memoria queda acotada a las que están en uso. */
  prune(): void {
    for (const [key, b] of this.buckets) {
      if (b.idle()) this.buckets.delete(key);
    }
    const now = this.now();
    for (const [s, at] of this.abuseReported) {
      if (now - at > ABUSE_REPORT_MS) this.abuseReported.delete(s);
    }
  }
}
