/**
 * Límite de intentos en memoria (ventana fija por clave). Suficiente para una instancia de un solo
 * proceso, que es el despliegue soportado; se reinicia al reiniciar la API (documentado en el
 * design del change 03). Las claves son `regla:ip`, `regla:usuario` o `regla:usuario|ip`; un
 * usuario inexistente cuenta igual que uno real, así que el límite no revela qué cuentas existen.
 *
 * Memoria acotada: como mucho `maxEntries` claves **por regla** (el prefijo `regla:` de la clave;
 * change 15): llenar las claves de una regla anónima (p. ej. por enlace) no deja sin sitio a las
 * de login. Las caducadas se purgan con un temporizador. Cuando la parte de una regla está llena
 * de claves vigentes (D-033):
 *
 * - Regla pura por IP (`perIp`): se expulsa la clave usada hace más tiempo (LRU), saltando las
 *   bloqueadas. Expulsar el contador de una IP solo «devuelve» intentos a quien ya controla tantas
 *   IP como la tabla, así que nunca se falla cerrado: un atacante con 20 000 /64 ya no deja a
 *   nadie sin entrar.
 * - Regla por víctima (usuario, usuario+IP, enlace…): expulsar su contador permitiría borrar el de
 *   la víctima inundando la tabla. Se purgan las caducadas y, si sigue llena, se expulsa un lote
 *   de las claves con **menos intentos** que no estén bloqueadas ni tengan intentos apartados (las
 *   del atacante tienen 1; el contador de una víctima atacada, muchos). Solo si todas están
 *   bloqueadas se rechaza la clave nueva (429).
 *
 * Intentos de credenciales (change 15): `reserve` aparta un intento antes de la primera espera
 * (`await`) y `release` lo devuelve al terminar; los apartados cuentan como usados al comprobar,
 * así que N intentos en paralelo no pasan todos la comprobación antes de que se cuente el primero.
 */
export interface LimitRule {
  max: number;
  windowMs: number;
  /**
   * Bloqueo progresivo (change 15): al agotar el cupo, la clave queda bloqueada `windowMs` desde
   * ese momento, y cada bloqueo siguiente de la misma clave dura el doble, hasta `maxLockMs`. El
   * historial se olvida tras `decayMs` sin bloqueos nuevos (por defecto 24 h) o al reiniciarlo.
   */
  progressive?: { maxLockMs: number; decayMs?: number };
  /**
   * Regla pura por IP (la clave es solo la IP): con la tabla llena expulsa la clave menos reciente
   * en vez de fallar cerrado y, en IPv6, cuenta además por /48 (D-033).
   */
  perIp?: boolean;
}

/** Un bloqueo vigente (para el panel de admin). */
export interface ActiveLock {
  key: string;
  until: number;
  strikes: number;
}

export interface LimitResult {
  ok: boolean;
  retryAfterSec: number;
}

export interface RateLimiterOptions {
  now?: () => number;
  maxEntries?: number;
  /** Intervalo de purga en ms (0 = sin temporizador; se purga a mano con `prune`). */
  pruneIntervalMs?: number;
}

interface Entry {
  count: number;
  resetAt: number;
  locked?: boolean;
  strikes?: number;
}

const FULL_RETRY_SEC = 60;
/** Claves bloqueadas que se saltan como mucho al buscar la menos reciente (LRU). */
const LRU_SCAN = 64;

export class RateLimiter {
  /** Claves por regla (prefijo antes de `:`); en las reglas por IP, en orden de uso (LRU). */
  private readonly groups = new Map<string, Map<string, Entry>>();
  private readonly strikes = new Map<string, { n: number; expiresAt: number }>();
  /** Intentos apartados (en curso) por clave. */
  private readonly pending = new Map<string, number>();
  /** Se llama cada vez que una regla progresiva bloquea una clave. */
  onLock: ((key: string, lockMs: number, strikes: number) => void) | null = null;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: RateLimiterOptions = {}) {
    this.now = opts.now ?? Date.now;
    this.maxEntries = opts.maxEntries ?? 20_000;
    const interval = opts.pruneIntervalMs ?? 60_000;
    if (interval > 0) {
      this.timer = setInterval(() => this.prune(), interval);
      this.timer.unref();
    }
  }

  get size(): number {
    let n = 0;
    for (const g of this.groups.values()) n += g.size;
    return n;
  }

  private static groupName(key: string): string {
    const i = key.indexOf(':');
    return i < 0 ? '' : key.slice(0, i);
  }

  private group(key: string, create: true): Map<string, Entry>;
  private group(key: string, create?: false): Map<string, Entry> | undefined;
  private group(key: string, create = false): Map<string, Entry> | undefined {
    const name = RateLimiter.groupName(key);
    let g = this.groups.get(name);
    if (!g && create) {
      g = new Map();
      this.groups.set(name, g);
    }
    return g;
  }

  private getEntry(key: string): Entry | undefined {
    return this.group(key)?.get(key);
  }

  private deleteEntry(key: string): boolean {
    const g = this.group(key);
    if (!g?.delete(key)) return false;
    if (g.size === 0) this.groups.delete(RateLimiter.groupName(key));
    return true;
  }

  private current(key: string, now: number): Entry | undefined {
    const entry = this.getEntry(key);
    return entry && entry.resetAt > now ? entry : undefined;
  }

  private retry(resetAt: number, now: number): number {
    return Math.max(1, Math.ceil((resetAt - now) / 1000));
  }

  /**
   * Deja sitio para una clave nueva en su regla. Devuelve false solo si no hay nada expulsable
   * (regla por víctima con todas sus claves bloqueadas o con intentos apartados).
   */
  /** Tope de claves de la regla de `key`: las de /48 (D-033) tienen la octava parte. */
  private capFor(key: string): number {
    const name = RateLimiter.groupName(key);
    return name.endsWith('/48') ? Math.max(1, Math.floor(this.maxEntries / 8)) : this.maxEntries;
  }

  private makeRoom(key: string, rule: LimitRule, now: number): boolean {
    const g = this.group(key);
    const cap = this.capFor(key);
    if (!g || g.size < cap) return true;
    if (rule.perIp) {
      // LRU: la primera del mapa es la usada hace más tiempo (cada uso la mueve al final).
      let victim: string | undefined;
      let scanned = 0;
      for (const [k, e] of g) {
        if (e.resetAt <= now || !e.locked) {
          victim = k;
          break;
        }
        victim ??= k;
        if (++scanned >= LRU_SCAN) break;
      }
      if (victim !== undefined) g.delete(victim);
      return true;
    }
    // Por víctima: primero las caducadas; si no basta, un lote de las de menos intentos.
    for (const [k, e] of g) if (e.resetAt <= now) g.delete(k);
    if (g.size < cap) return true;
    const batch = Math.max(1, Math.floor(cap / 16));
    const evictable = (k: string, e: Entry) => !e.locked && !this.pending.has(k);
    const CAP = 64;
    const histogram = new Array<number>(CAP + 1).fill(0);
    for (const [k, e] of g) if (evictable(k, e)) histogram[Math.min(e.count, CAP)]! += 1;
    let threshold = -1;
    let acc = 0;
    for (let c = 0; c <= CAP; c++) {
      acc += histogram[c]!;
      if (acc > 0) threshold = c;
      if (acc >= batch) break;
    }
    if (threshold < 0) return false;
    let removed = 0;
    for (const [k, e] of g) {
      if (removed >= batch) break;
      if (evictable(k, e) && Math.min(e.count, CAP) <= threshold) {
        g.delete(k);
        removed++;
      }
    }
    return removed > 0;
  }

  /** Cuenta un intento y dice si está permitido. */
  hit(key: string, rule: LimitRule): LimitResult {
    const now = this.now();
    let entry = this.current(key, now);
    if (!entry) {
      const exists = this.getEntry(key) !== undefined;
      if (!exists && !this.makeRoom(key, rule, now)) {
        return { ok: false, retryAfterSec: FULL_RETRY_SEC };
      }
      entry = { count: 0, resetAt: now + rule.windowMs };
      const g = this.group(key, true);
      g.delete(key);
      g.set(key, entry);
    } else if (rule.perIp) {
      // Uso reciente: al final del orden LRU.
      const g = this.group(key, true);
      g.delete(key);
      g.set(key, entry);
    }
    entry.count += 1;
    if (rule.progressive && entry.count === rule.max && !entry.locked) {
      this.lock(key, entry, rule, now);
    }
    const ok = entry.count <= rule.max;
    return { ok, retryAfterSec: ok ? 0 : this.retry(entry.resetAt, now) };
  }

  private lock(key: string, entry: Entry, rule: LimitRule, now: number): void {
    const progressive = rule.progressive!;
    const prev = this.strikes.get(key);
    const n = prev && prev.expiresAt > now ? prev.n + 1 : 1;
    const lockMs = Math.min(rule.windowMs * 2 ** Math.min(n - 1, 30), progressive.maxLockMs);
    entry.locked = true;
    entry.strikes = n;
    entry.resetAt = now + lockMs;
    if (this.strikes.size < this.maxEntries * 5 || this.strikes.has(key)) {
      this.strikes.set(key, { n, expiresAt: now + lockMs + (progressive.decayMs ?? 86400_000) });
    }
    try {
      this.onLock?.(key, lockMs, n);
    } catch {
      // el aviso nunca impide el bloqueo
    }
  }

  /** Bloqueos progresivos vigentes. */
  activeLocks(): ActiveLock[] {
    const now = this.now();
    const out: ActiveLock[] = [];
    for (const g of this.groups.values()) {
      for (const [key, entry] of g) {
        if (entry.locked && entry.resetAt > now) {
          out.push({ key, until: entry.resetAt, strikes: entry.strikes ?? 1 });
        }
      }
    }
    return out.sort((a, b) => b.until - a.until);
  }

  /** Dice si la clave ya agotó su cupo, sin contar un intento. */
  check(key: string, rule: LimitRule): LimitResult {
    const now = this.now();
    const entry = this.current(key, now);
    const used = (entry?.count ?? 0) + (this.pending.get(key) ?? 0);
    if (used >= rule.max) {
      return {
        ok: false,
        retryAfterSec: entry ? this.retry(entry.resetAt, now) : Math.ceil(rule.windowMs / 1000),
      };
    }
    return { ok: true, retryAfterSec: 0 };
  }

  /**
   * Aparta un intento si queda cupo (contando los ya apartados). Si devuelve `ok`, hay que llamar
   * a `release` al terminar, y a `hit` antes si el intento falló.
   */
  reserve(key: string, rule: LimitRule): LimitResult {
    const result = this.check(key, rule);
    if (!result.ok) return result;
    if (this.getEntry(key) === undefined && !this.makeRoom(key, rule, this.now())) {
      return { ok: false, retryAfterSec: FULL_RETRY_SEC };
    }
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    return result;
  }

  release(key: string): void {
    const n = (this.pending.get(key) ?? 0) - 1;
    if (n <= 0) this.pending.delete(key);
    else this.pending.set(key, n);
  }

  /** Olvida contadores e historial de las claves que cumplan el predicado (desbloqueo en bloque). */
  resetWhere(predicate: (key: string) => boolean): number {
    let n = 0;
    for (const g of [...this.groups.values()]) {
      for (const key of [...g.keys()]) {
        if (predicate(key) && this.deleteEntry(key)) n++;
      }
    }
    for (const key of [...this.strikes.keys()]) if (predicate(key)) this.strikes.delete(key);
    return n;
  }

  /** Olvida una clave (p. ej. el contador por usuario tras un login correcto). */
  reset(key: string, opts: { strikes?: boolean } = {}): void {
    this.deleteEntry(key);
    if (opts.strikes) this.strikes.delete(key);
  }

  prune(): void {
    const now = this.now();
    for (const [name, g] of [...this.groups]) {
      for (const [key, entry] of g) if (entry.resetAt <= now) g.delete(key);
      if (g.size === 0) this.groups.delete(name);
    }
    for (const [key, s] of this.strikes) if (s.expiresAt <= now) this.strikes.delete(key);
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}

/**
 * Segundo nivel de las reglas por IP en IPv6 (D-033): además del /64, cada /48 tiene un cupo de
 * `IPV6_48_FACTOR` veces el de la regla. Un /48 (p. ej. uno gratuito de un túnel) son 65 536 /64:
 * sin este nivel, cada uno tendría su cupo entero.
 */
export const IPV6_48_FACTOR = 16;

const MIN = 60_000;
const HOUR = 60 * MIN;

/**
 * Reglas por defecto. Las de `*User` y `*UserIp` solo cuentan credenciales fallidas, después del
 * límite por IP y de Turnstile: el bloqueo por usuario (para cualquier IP) tiene un umbral alto
 * para que bloquear a otro cueste muchas IP; el de usuario+IP es el freno normal.
 */
export const DEFAULT_LIMITS = {
  preloginIp: { max: 60, windowMs: 15 * MIN, perIp: true },
  loginIp: { max: 30, windowMs: 15 * MIN, perIp: true },
  // Bloqueo progresivo (change 15): cada bloqueo seguido de la misma clave dura el doble, con un
  // máximo. El de usuario (para cualquier IP) tiene un techo bajo para que un atacante no pueda
  // dejar a otro sin entrar durante días; el de usuario+IP y el de IP pueden crecer más.
  loginUserIp: { max: 10, windowMs: 15 * MIN, progressive: { maxLockMs: 24 * HOUR } },
  loginUser: { max: 50, windowMs: 15 * MIN, progressive: { maxLockMs: 2 * HOUR } },
  totpIp: { max: 30, windowMs: 15 * MIN, perIp: true },
  totpUser: { max: 10, windowMs: 15 * MIN, progressive: { maxLockMs: 2 * HOUR } },
  recoverIp: { max: 10, windowMs: 60 * MIN, perIp: true },
  recoverUserIp: { max: 5, windowMs: 60 * MIN, progressive: { maxLockMs: 24 * HOUR } },
  recoverUser: { max: 20, windowMs: 60 * MIN, progressive: { maxLockMs: 4 * HOUR } },
  // Credenciales fallidas de cualquier tipo (contraseña, TOTP, clave de recuperación, contraseña
  // de enlace) desde una IP: frena a quien prueba muchas cuentas o enlaces a la vez.
  authFailIp: {
    max: 40,
    windowMs: 15 * MIN,
    progressive: { maxLockMs: 24 * HOUR },
    perIp: true,
  },
  // Enlaces de alta (invitación/configuración): el token tiene 256 bits, así que el límite solo
  // frena el ruido; 60/h deja registrarse a varios testers tras el mismo NAT (change 15).
  linkIp: { max: 60, windowMs: 60 * MIN, perIp: true },
  reauthUser: { max: 10, windowMs: 15 * MIN },
  // Subidas (change 05): altas de subidas/copias y peticiones de trozos (≤ 50 MB cada una).
  uploadsCreateUser: { max: 600, windowMs: MIN },
  uploadChunksUser: { max: 1200, windowMs: MIN },
  // Miniaturas y vistas previas (change 13): subidas de derivados cifrados (≤ 2 MiB cada una).
  derivativesUser: { max: 600, windowMs: MIN },
  // Mantenimiento manual (purga y retención de todo el servidor): caro, de uso ocasional.
  maintenanceUser: { max: 5, windowMs: 15 * MIN },
  // Importación (change 17): explorar la fuente y recorrer una selección entera (caro).
  importBrowseUser: { max: 600, windowMs: MIN },
  importScanUser: { max: 30, windowMs: 15 * MIN },
  // Compartir (change 10): búsquedas exactas en el directorio (frena enumerar nombres) y cambios
  // de grants/rotaciones.
  directoryUser: { max: 60, windowMs: 15 * MIN },
  sharesUser: { max: 300, windowMs: 15 * MIN },
  // `quota_exceeded` sin cifras a un editor en la carpeta de otro (B3): cada uno revela un bit de
  // la cuota libre del dueño; al agotarlo, el usuario no puede reservar en ningún sitio un rato.
  quotaProbeUser: { max: 20, windowMs: 15 * MIN },
  // Enlaces y solicitudes (change 11). Dueño: altas, cambios y revocaciones.
  linksUser: { max: 300, windowMs: 15 * MIN },
  // Visitantes sin sesión: consultar un enlace o solicitud (frena sondear ids) y probar el secreto
  // o la contraseña (fallos por IP+enlace y por enlace: el segundo bloquea el enlace un rato, una
  // denegación de servicio aceptada frente a adivinar la contraseña).
  publicLookupIp: { max: 120, windowMs: 15 * MIN, perIp: true },
  linkAuthIp: { max: 30, windowMs: 15 * MIN, perIp: true },
  linkAuthLinkIp: { max: 5, windowMs: 15 * MIN, progressive: { maxLockMs: 24 * HOUR } },
  linkAuthLink: { max: 30, windowMs: 15 * MIN, progressive: { maxLockMs: 2 * HOUR } },
  // Blobs y miniaturas de un enlace, por IP y por enlace (D-033: antes 3000 y 6000 por minuto;
  // una galería pide una miniatura por archivo visible, no miles por minuto).
  linkFetchIp: { max: 600, windowMs: MIN, perIp: true },
  linkFetchLink: { max: 1200, windowMs: MIN },
  // Páginas del árbol de un enlace (cada una recorre el subárbol, acotado a `FD_LINK_MAX_NODES`):
  // un árbol entero son ≤ 20 páginas de 1000 nodos.
  linkTreeIp: { max: 60, windowMs: MIN, perIp: true },
  linkTreeLink: { max: 120, windowMs: MIN },
  // Remitentes: sesiones (tras Turnstile), archivos nuevos y peticiones de trozos por IP.
  requestSessionIp: { max: 20, windowMs: 60 * MIN, perIp: true },
  // Fallos de reqAuth (el fragmento no cuadra) por IP.
  requestAuthIp: { max: 30, windowMs: 15 * MIN, perIp: true },
  requestUploadIp: { max: 100, windowMs: 15 * MIN, perIp: true },
  requestChunksIp: { max: 1200, windowMs: MIN, perIp: true },
} satisfies Record<string, LimitRule>;

export type Limits = { [K in keyof typeof DEFAULT_LIMITS]: LimitRule };
