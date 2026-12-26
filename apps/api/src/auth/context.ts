import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { type SecurityLock, toBase64Url } from '@fers-drive/shared';
import { and, eq, gt, inArray, lt, or, sql } from 'drizzle-orm';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Config } from '../config.js';
import type { Database } from '../db/client.js';
import { AccessModeStore } from '../access-mode.js';
import { auditLog, invitations, sessions, users } from '../db/schema.js';
import { HttpError } from '../http.js';
import type { SettingsStore } from '../settings.js';
import { createPeerTrust, ipRateKey, v6Prefix48 } from './client-ip.js';

export { v6Prefix48 };
import { tokenHash } from './primitives.js';
import { userAgentLabel } from './user-agent.js';
import {
  DEFAULT_LIMITS,
  IPV6_48_FACTOR,
  type LimitRule,
  type Limits,
  RateLimiter,
} from './rate-limit.js';
import {
  type FetchLike,
  type TurnstileAction,
  type TurnstileVerifier,
  createTurnstileVerifier,
} from './turnstile.js';

export type AuthConfig = Pick<
  Config,
  | 'serverSecret'
  | 'totpEncKey'
  | 'publicUrl'
  | 'cookieSecure'
  | 'sessionIdleMs'
  | 'sessionRememberMs'
  | 'sessionMaxMs'
  | 'trustProxy'
  | 'clientIpHeader'
  | 'turnstile'
  | 'brand'
> &
  Partial<Pick<Config, 'importer' | 'pool'>>;

export interface AuthDeps {
  db: Database;
  config: AuthConfig;
  settings: SettingsStore;
  limits?: Partial<Limits>;
  turnstileFetch?: FetchLike;
  now?: () => number;
  /** Intervalo de purga del limitador (0 = sin temporizador, para pruebas). */
  limiterPruneMs?: number;
}

export type UserRow = typeof users.$inferSelect;
export type SessionRow = typeof sessions.$inferSelect;

export interface AuthState {
  session: SessionRow;
  user: UserRow;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth: AuthState | null;
  }
}

/** Una sesión `pending_totp` dura 5 minutos y no se renueva. */
export const PENDING_TOTP_MS = 5 * 60_000;
/** Los enlaces caducados se conservan 30 días para el panel y luego se borran. */
export const INVITATION_RETENTION_MS = 30 * 86400_000;
/** La renovación deslizante de la sesión se escribe como mucho una vez por minuto. */
const TOUCH_INTERVAL_MS = 60_000;

export type AuditEvent =
  | 'login_success'
  | 'login_failed'
  | 'totp_failed'
  | 'logout'
  | 'logout_all'
  | 'password_changed'
  | 'recovery_started'
  | 'recovery_failed'
  | 'recovery_completed'
  | 'recovery_key_rotated'
  | 'registered'
  | 'setup_completed'
  | 'totp_enabled'
  | 'totp_disabled'
  | 'invitation_created'
  | 'invitation_revoked'
  | 'user_disabled'
  | 'user_enabled'
  | 'totp_removed'
  | 'account_reset'
  | 'notice_updated'
  | 'admin_created'
  | 'admin_totp_reset'
  | 'storage_target_created'
  | 'storage_target_updated'
  | 'storage_pool_applied'
  | 'storage_job_started'
  | 'storage_job_cancelled'
  | 'storage_limits_updated'
  | 'storage_policy_updated'
  | 'storage_maintenance_run'
  | 'user_quota_updated'
  | 'uploads_cancelled'
  | 'share_created'
  | 'share_updated'
  | 'share_removed'
  | 'keys_rotated'
  | 'link_created'
  | 'link_updated'
  | 'link_revoked'
  | 'request_created'
  | 'request_closed'
  | 'request_deleted'
  | 'backup_config_updated'
  | 'backup_destination_created'
  | 'backup_destination_updated'
  | 'backup_destination_deleted'
  | 'backup_started'
  | 'backup_restored'
  | 'limits_updated'
  | 'import_unlocked'
  | 'import_unlock_failed'
  | 'import_started'
  | 'import_cancelled'
  | 'import_resumed'
  | 'user_limits_updated'
  | 'abuse_rate_limited'
  // Change 15
  | 'account_locked'
  | 'ip_locked'
  | 'link_locked'
  | 'lock_cleared'
  | 'access_mode_changed'
  | 'session_revoked';

/** Reglas cuyo bloqueo se muestra en el panel y se audita (change 15). */
const LOCK_RULES: Record<string, 'user' | 'ip' | 'user_ip' | 'link'> = {
  loginUser: 'user',
  totpUser: 'user',
  recoverUser: 'user',
  loginUserIp: 'user_ip',
  recoverUserIp: 'user_ip',
  authFailIp: 'ip',
  linkAuthLinkIp: 'link',
  linkAuthLink: 'link',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** IP enmascarada para el panel: sin el último octeto (IPv4) o solo el principio del /64. */
export function maskIpKey(key: string): string {
  const v4 = /^(\d+\.\d+\.\d+)\.\d+$/.exec(key);
  if (v4) return `${v4[1]}.x`;
  if (key.endsWith('::/64')) {
    const groups = key.slice(0, -5).split(':');
    return `${groups.slice(0, 2).join(':')}:…/64`;
  }
  return '…';
}

/** Aparta intentos de credenciales y los cuenta como fallo o los devuelve (change 15, M2). */
export class CredentialAttempt {
  private readonly keys: Array<{ full: string; rule: LimitRule }> = [];
  private released = false;

  constructor(
    private readonly ctx: AuthContext,
    rules: Array<[keyof Limits, string]>,
  ) {
    this.add(rules);
  }

  /** Aparta más reglas (síncrono: llamar antes del siguiente `await`); 429 si alguna está agotada. */
  add(rules: Array<[keyof Limits, string]>): void {
    const added: string[] = [];
    for (const [name, key] of rules) {
      for (const { full, rule } of this.ctx.expandLimit(name, key)) {
        const result = this.ctx.limiter.reserve(full, rule);
        if (!result.ok) {
          for (const k of added) this.ctx.limiter.release(k);
          this.keys.splice(this.keys.length - added.length, added.length);
          throw new HttpError(429, 'rate_limited', { retryAfter: result.retryAfterSec });
        }
        added.push(full);
        this.keys.push({ full, rule });
      }
    }
  }

  /** El intento falló: cuenta en todas las reglas apartadas (puede bloquear). */
  fail(): void {
    for (const { full, rule } of this.keys) this.ctx.limiter.hit(full, rule);
  }

  /** Devuelve los apartados (siempre, en `finally`). */
  release(): void {
    if (this.released) return;
    this.released = true;
    for (const { full } of this.keys) this.ctx.limiter.release(full);
  }
}

/** Reglas por usuario (nombre tecleado o id) que borra `locks clear --user`. */
const USER_LOCK_RULES = new Set([
  'loginUser',
  'loginUserIp',
  'totpUser',
  'recoverUser',
  'recoverUserIp',
]);

/** Ajuste que la CLI incrementa para pedir al proceso de la app que quite bloqueos (M3). */
export const LOCKS_CLEAR_SETTING_KEY = 'locks_clear';
export interface LocksClearRequest {
  generation: number;
  username: string | null;
  /** `locks clear --all` (D-033): también los límites de ritmo, no solo los bloqueos. */
  all?: boolean;
  at: string;
}

function turnstileHostname(config: AuthConfig): string | null {
  const origin = config.turnstile?.origin ?? config.publicUrl ?? null;
  if (!origin) return null;
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Cookie de «dispositivo conocido»: tras un login completo, evita el bloqueo por nombre (M3). Su
 * MAC incluye la época de seguridad del usuario (D-033): cambiar la contraseña, recuperar la
 * cuenta, cerrar todas las sesiones o desactivarla invalida todas las cookies emitidas.
 */
const KNOWN_DEVICE_MS = 90 * 86400_000;

/** Lo que la cookie de dispositivo conocido necesita del usuario. */
export interface DeviceSubject {
  id: string;
  securityEpoch: number;
}

export class AuthContext {
  readonly db: Database;
  readonly config: AuthConfig;
  readonly settings: SettingsStore;
  readonly limits: Limits;
  readonly limiter: RateLimiter;
  readonly turnstile: TurnstileVerifier;
  readonly now: () => number;
  readonly cookieName: string;
  /** Modo «solo admin» (change 15). */
  readonly accessMode: AccessModeStore;
  private readonly peerTrusted: (peer: string | undefined) => boolean;
  /** Clave del proceso para los ids opacos de los bloqueos (no revelan la clave del limitador). */
  private readonly lockIdKey: Buffer;
  /** Clave de la cookie de dispositivo conocido (derivada de FD_SERVER_SECRET). */
  private readonly deviceKey: Buffer;
  readonly deviceCookieName: string;
  private locksClearGeneration: number | null = null;

  constructor(deps: AuthDeps) {
    this.db = deps.db;
    this.config = deps.config;
    this.settings = deps.settings;
    this.limits = { ...DEFAULT_LIMITS, ...deps.limits };
    this.now = deps.now ?? Date.now;
    this.limiter = new RateLimiter({ now: this.now, pruneIntervalMs: deps.limiterPruneMs });
    this.limiter.onLock = (key, lockMs, strikes) => void this.onLock(key, lockMs, strikes);
    this.lockIdKey = randomBytes(32);
    this.accessMode = new AccessModeStore(deps.settings, this.now);
    this.peerTrusted = createPeerTrust(deps.config.trustProxy);
    this.turnstile = createTurnstileVerifier(
      deps.config.turnstile?.secret ?? null,
      deps.turnstileFetch,
      {
        // Host donde se pinta el widget: el origen dedicado o, en compatibilidad, el de la app.
        hostname: turnstileHostname(deps.config),
      },
    );
    // `__Host-` obliga a Secure, Path=/ y sin Domain: la cookie no se comparte con subdominios.
    this.cookieName = deps.config.cookieSecure ? '__Host-fd_session' : 'fd_session';
    this.deviceCookieName = deps.config.cookieSecure ? '__Host-fd_device' : 'fd_device';
    this.deviceKey = createHmac('sha256', deps.config.serverSecret)
      .update('fd/known-device/v1')
      .digest();
    this.accessMode.onRefresh(() => this.checkLocksClear());
  }

  /** Aparta intentos de credenciales (ver `CredentialAttempt`). */
  attempt(rules: Array<[keyof Limits, string]>): CredentialAttempt {
    return new CredentialAttempt(this, rules);
  }

  private deviceMac(user: DeviceSubject, exp: number): string {
    return createHmac('sha256', this.deviceKey)
      .update(`v2|${user.id}|${user.securityEpoch}|${exp}`)
      .digest()
      .subarray(0, 18)
      .toString('base64url');
  }

  /** Marca el navegador como dispositivo conocido de la cuenta (tras un login completo). */
  setKnownDevice(reply: FastifyReply, user: DeviceSubject): void {
    const exp = Math.floor((this.now() + KNOWN_DEVICE_MS) / 1000);
    // `__Host-` exige Path=/ (y Secure, sin Domain).
    reply.setCookie(this.deviceCookieName, `${user.id}.${exp}.${this.deviceMac(user, exp)}`, {
      path: '/',
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'strict',
      maxAge: Math.floor(KNOWN_DEVICE_MS / 1000),
    });
  }

  /** ¿Trae la petición una cookie de dispositivo conocido válida para este usuario? */
  isKnownDevice(request: FastifyRequest, user: DeviceSubject): boolean {
    const raw = request.cookies?.[this.deviceCookieName];
    if (!raw || raw.length > 200) return false;
    const [id, expRaw, mac] = raw.split('.');
    if (id !== user.id || !expRaw || !mac || !/^\d{1,12}$/.test(expRaw)) return false;
    const exp = Number(expRaw);
    if (exp * 1000 <= this.now()) return false;
    const expected = Buffer.from(this.deviceMac(user, exp));
    const given = Buffer.from(mac);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /**
   * Quita bloqueos: todos los de credenciales o solo los de una cuenta (nombre y id). Lo usa la
   * CLI a través de `instance_settings` (otro proceso; el limitador vive en este).
   */
  async clearLocks(username: string | null, opts: { all?: boolean } = {}): Promise<number> {
    // `--all`: todos los contadores de todas las reglas (también los de ritmo por IP).
    if (opts.all) return this.limiter.resetWhere(() => true);
    if (username === null) {
      return this.limiter.resetWhere(
        (full) => LOCK_RULES[this.splitLockKey(full).rule] !== undefined,
      );
    }
    const userId = await this.userIdFor(username);
    return this.limiter.resetWhere((full) => {
      const { rule, key } = this.splitLockKey(full);
      if (!USER_LOCK_RULES.has(rule)) return false;
      return (
        key === username || key.startsWith(`${username}|`) || (userId !== null && key === userId)
      );
    });
  }

  /** Lee la petición de desbloqueo de la CLI (en el bucle de refresco del modo de acceso). */
  async checkLocksClear(): Promise<void> {
    const raw = (await this.settings.get(LOCKS_CLEAR_SETTING_KEY)) as LocksClearRequest | null;
    const generation = typeof raw?.generation === 'number' ? raw.generation : 0;
    if (this.locksClearGeneration === null) {
      // Al arrancar no hay bloqueos que quitar: solo se toma nota de la generación vigente.
      this.locksClearGeneration = generation;
      return;
    }
    if (generation === this.locksClearGeneration) return;
    this.locksClearGeneration = generation;
    const username = typeof raw?.username === 'string' ? raw.username : null;
    const all = raw?.all === true;
    const cleared = await this.clearLocks(username, { all });
    const userId = username ? await this.userIdFor(username) : null;
    await this.audit('lock_cleared', null, userId, { source: 'cli', keys: cleared, all }).catch(
      () => undefined,
    );
  }

  /**
   * IP del cliente. La cabecera configurada (p. ej. `cf-connecting-ip`) solo se cree si la petición
   * llega de un proxy de confianza (`FD_TRUST_PROXY`); si no, cualquiera podría falsificarla.
   */
  clientIp(request: FastifyRequest): string {
    const header = this.config.clientIpHeader;
    if (header && this.peerTrusted(request.socket.remoteAddress)) {
      const value = request.headers[header];
      const first = (Array.isArray(value) ? value[0] : value)?.split(',')[0]?.trim();
      if (first && first.length <= 64) return first;
    }
    return request.ip;
  }

  /** Clave de límite de la IP del cliente (IPv6 agrupada por /64). */
  ipKey(request: FastifyRequest): string {
    return ipRateKey(this.clientIp(request));
  }

  private throwLimited(retryAfter: number): never {
    throw new HttpError(429, 'rate_limited', { retryAfter });
  }

  /**
   * Claves del limitador para una regla y una clave: la propia y, en las reglas por IP con una IPv6
   * (clave `…::/64`), la de su /48 con un cupo `IPV6_48_FACTOR` veces mayor y sin bloqueo
   * progresivo (D-033), en su propia regla (`regla/48`).
   */
  expandLimit(name: keyof Limits, key: string): Array<{ full: string; rule: LimitRule }> {
    const rule = this.limits[name] as LimitRule;
    const out = [{ full: `${name}:${key}`, rule }];
    const p48 = rule.perIp ? v6Prefix48(key) : null;
    if (p48) {
      out.push({
        full: `${name}/48:${p48}`,
        rule: { max: rule.max * IPV6_48_FACTOR, windowMs: rule.windowMs, perIp: true },
      });
    }
    return out;
  }

  /** Cuenta un intento; lanza 429 si se supera la regla. */
  limit(rule: keyof Limits, key: string): void {
    // El /48 solo cuenta lo que su /64 dejó pasar: un /64 ya frenado no gasta el cupo de sus
    // vecinos del mismo /48.
    for (const { full, rule: r } of this.expandLimit(rule, key)) {
      const result = this.limiter.hit(full, r);
      if (!result.ok) this.throwLimited(result.retryAfterSec);
    }
  }

  /** Lanza 429 si la regla ya está agotada, sin contar un intento. */
  checkLimit(rule: keyof Limits, key: string): void {
    for (const { full, rule: r } of this.expandLimit(rule, key)) {
      const result = this.limiter.check(full, r);
      if (!result.ok) this.throwLimited(result.retryAfterSec);
    }
  }

  /** Cuenta un fallo sin lanzar (la respuesta ya es el error de credenciales). */
  countFailure(rule: keyof Limits, key: string): void {
    for (const { full, rule: r } of this.expandLimit(rule, key)) {
      if (!this.limiter.hit(full, r).ok) break;
    }
  }

  close(): void {
    this.limiter.close();
    this.accessMode.close();
  }

  /**
   * Borra sesiones caducadas y enlaces caducados hace más de 30 días (el panel muestra los
   * recientes como «caducada»). Devuelve cuántas filas borró.
   */
  async sweep(): Promise<{ sessions: number; invitations: number }> {
    const now = this.now();
    const s = await this.db
      .delete(sessions)
      .where(
        or(
          lt(sessions.expiresAt, new Date(now)),
          lt(sessions.createdAt, new Date(now - this.config.sessionMaxMs)),
        ),
      )
      .returning({ id: sessions.id });
    const i = await this.db
      .delete(invitations)
      .where(lt(invitations.expiresAt, new Date(now - INVITATION_RETENTION_MS)))
      .returning({ id: invitations.id });
    return { sessions: s.length, invitations: i.length };
  }

  /** Olvida el contador; con `strikes`, también el historial de bloqueos progresivos. */
  resetLimit(rule: keyof Limits, key: string, opts: { strikes?: boolean } = {}): void {
    this.limiter.reset(`${rule}:${key}`, opts);
  }

  /**
   * Credencial fallida de un usuario existente (contraseña, TOTP o clave de recuperación): suma
   * al contador que se le muestra al entrar (change 15). No se espera: el tiempo de respuesta no
   * debe distinguir usuarios existentes de inexistentes.
   */
  noteFailedCredential(userId: string | null | undefined): void {
    if (!userId) return;
    void this.db
      .update(users)
      .set({
        failedLogins: sql`least(${users.failedLogins} + 1, 1000000)`,
        lastFailedLoginAt: new Date(this.now()),
      })
      .where(eq(users.id, userId))
      .catch(() => undefined);
  }

  private splitLockKey(full: string): { rule: string; key: string } {
    const i = full.indexOf(':');
    return { rule: full.slice(0, i), key: full.slice(i + 1) };
  }

  private async userIdFor(key: string): Promise<string | null> {
    if (UUID_RE.test(key)) return key;
    const [row] = await this.db
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, key))
      .limit(1);
    return row?.id ?? null;
  }

  /** Auditoría de un bloqueo progresivo (sin IP, como el resto de la auditoría). */
  private async onLock(full: string, lockMs: number, strikes: number): Promise<void> {
    const { rule, key } = this.splitLockKey(full);
    const kind = LOCK_RULES[rule];
    if (!kind) return;
    const details = { rule, seconds: Math.round(lockMs / 1000), strikes };
    try {
      if (kind === 'user' || kind === 'user_ip') {
        const username = kind === 'user' ? key : key.slice(0, key.lastIndexOf('|'));
        const userId = await this.userIdFor(username);
        // Solo usuarios existentes: un nombre inventado no deja rastro con nombre.
        if (kind === 'user' || userId) await this.audit('account_locked', null, userId, details);
      } else if (kind === 'ip') {
        await this.audit('ip_locked', null, null, details);
      } else {
        await this.audit('link_locked', null, null, details);
      }
    } catch {
      // la auditoría nunca rompe una petición
    }
  }

  private lockId(full: string): string {
    return createHmac('sha256', this.lockIdKey).update(full).digest('base64url').slice(0, 22);
  }

  /** Bloqueos progresivos vigentes, para el panel de admin (IP enmascaradas). */
  async listLocks(): Promise<SecurityLock[]> {
    const locks = this.limiter
      .activeLocks()
      .map((lock) => ({ lock, ...this.splitLockKey(lock.key) }))
      .filter((l) => LOCK_RULES[l.rule]);
    const ids = [...new Set(locks.map((l) => l.key).filter((k) => UUID_RE.test(k)))];
    const names = new Map<string, string>();
    if (ids.length > 0) {
      const rows = await this.db
        .select({ id: users.id, username: users.username })
        .from(users)
        .where(inArray(users.id, ids));
      for (const row of rows) names.set(row.id, row.username);
    }
    return locks.map(({ lock, rule, key }) => {
      const kind = LOCK_RULES[rule]!;
      let username: string | null = null;
      let ip: string | null = null;
      if (kind === 'user') username = UUID_RE.test(key) ? (names.get(key) ?? null) : key;
      else if (kind === 'user_ip') {
        const at = key.lastIndexOf('|');
        username = key.slice(0, at);
        ip = maskIpKey(key.slice(at + 1));
      } else if (kind === 'ip') ip = maskIpKey(key);
      else if (rule === 'linkAuthLinkIp') ip = maskIpKey(key.slice(key.lastIndexOf('|') + 1));
      return {
        id: this.lockId(lock.key),
        kind,
        rule,
        username,
        ip,
        until: new Date(lock.until).toISOString(),
        strikes: lock.strikes,
      };
    });
  }

  /** Quita un bloqueo (y su historial) por su id opaco. Devuelve la regla o null. */
  clearLock(id: string): string | null {
    for (const lock of this.limiter.activeLocks()) {
      if (this.lockId(lock.key) === id) {
        this.limiter.reset(lock.key, { strikes: true });
        return this.splitLockKey(lock.key).rule;
      }
    }
    return null;
  }

  async requireTurnstile(
    request: FastifyRequest,
    token: string | undefined,
    action: TurnstileAction,
  ): Promise<void> {
    if (!this.turnstile.enabled) return;
    const onFailure = (reason: string) =>
      request.log.warn({ type: 'turnstile_failed', action, code: reason }, 'turnstile rejected');
    if (!(await this.turnstile.verify(token, this.clientIp(request), action, onFailure))) {
      throw new HttpError(400, 'turnstile_failed');
    }
  }

  async audit(
    event: AuditEvent,
    actorId: string | null,
    targetUserId: string | null,
    details?: Record<string, string | number | boolean>,
  ): Promise<void> {
    await this.db
      .insert(auditLog)
      .values({ event, actorId, targetUserId, details: details ?? null });
  }

  private windowMs(stage: SessionRow['stage'], remember: boolean): number {
    if (stage === 'pending_totp') return PENDING_TOTP_MS;
    return remember ? this.config.sessionRememberMs : this.config.sessionIdleMs;
  }

  /** Fin de la ventana deslizante, sin pasar del tope absoluto desde la creación. */
  private expiryFor(stage: SessionRow['stage'], remember: boolean, createdAt: number, now: number) {
    return new Date(
      Math.min(now + this.windowMs(stage, remember), createdAt + this.config.sessionMaxMs),
    );
  }

  /** Crea una sesión, guarda solo el hash del token y pone la cookie. */
  async createSession(
    reply: FastifyReply,
    user: DeviceSubject,
    stage: SessionRow['stage'],
    remember: boolean,
    db: Pick<Database, 'insert'> = this.db,
  ): Promise<void> {
    const token = toBase64Url(randomBytes(32));
    const now = this.now();
    const windowMs = this.windowMs(stage, remember);
    await db.insert(sessions).values({
      userId: user.id,
      tokenHash: tokenHash(token),
      stage,
      sessionSecret: randomBytes(32),
      remember,
      createdAt: new Date(now),
      lastSeen: new Date(now),
      expiresAt: this.expiryFor(stage, remember, now, now),
      uaLabel: userAgentLabel(reply.request?.headers['user-agent']),
    });
    reply.setCookie(this.cookieName, token, {
      path: '/',
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'strict',
      // Sin «recordar» la cookie es de sesión del navegador (además del límite de inactividad).
      ...(remember && stage === 'full' ? { maxAge: Math.floor(windowMs / 1000) } : {}),
    });
    // Autenticación completa: este navegador es un dispositivo conocido de la cuenta (M3).
    if (stage === 'full') this.setKnownDevice(reply, user);
  }

  clearCookie(reply: FastifyReply): void {
    reply.clearCookie(this.cookieName, {
      path: '/',
      httpOnly: true,
      secure: this.config.cookieSecure,
      sameSite: 'strict',
    });
  }

  /** Resuelve la cookie a una sesión vigente de un usuario activo; renueva la inactividad. */
  async resolve(request: FastifyRequest): Promise<AuthState | null> {
    const token = request.cookies[this.cookieName];
    if (!token || token.length !== 43) return null;
    const now = this.now();
    const rows = await this.db
      .select({ session: sessions, user: users })
      .from(sessions)
      .innerJoin(users, eq(users.id, sessions.userId))
      .where(and(eq(sessions.tokenHash, tokenHash(token)), gt(sessions.expiresAt, new Date(now))))
      .limit(1);
    const row = rows[0];
    if (!row || row.user.status !== 'active') return null;
    const createdAt = row.session.createdAt.getTime();
    if (now >= createdAt + this.config.sessionMaxMs) return null;
    if (row.session.stage === 'full' && now - row.session.lastSeen.getTime() > TOUCH_INTERVAL_MS) {
      const expiresAt = this.expiryFor('full', row.session.remember, createdAt, now);
      await this.db
        .update(sessions)
        .set({ lastSeen: new Date(now), expiresAt })
        .where(eq(sessions.id, row.session.id));
      row.session.lastSeen = new Date(now);
      row.session.expiresAt = expiresAt;
    }
    return row;
  }

  requireFull(request: FastifyRequest): AuthState {
    if (!request.auth || request.auth.session.stage !== 'full') {
      throw new HttpError(401, 'unauthorized');
    }
    return request.auth;
  }

  requireAdmin(request: FastifyRequest): AuthState {
    const auth = this.requireFull(request);
    if (auth.user.role !== 'admin') throw new HttpError(403, 'forbidden');
    // TOTP obligatorio para el admin: sin él (p. ej. tras `reset-admin-totp`) no hay panel hasta
    // que lo vuelva a activar desde /api/me/totp/*.
    if (!auth.user.totpEnabled) throw new HttpError(403, 'totp_required');
    return auth;
  }

  /** URL pública de la instancia para enlaces (CLI y admin). */
  publicUrl(request?: FastifyRequest): string {
    if (this.config.publicUrl) return this.config.publicUrl;
    if (request) return `${request.protocol}://${request.host}`;
    return 'http://localhost:3000';
  }
}
