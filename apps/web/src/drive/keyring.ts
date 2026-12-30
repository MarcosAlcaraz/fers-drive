/**
 * Llavero de contactos (change 10, docs/criptografia.md §2.7 y §7.7): claves públicas de las
 * personas con las que se comparte, fijadas la primera vez que se usan (TOFU) y guardadas cifradas
 * en `enc_prefs` con K_prefs (solo el worker tiene la MK). Si el servidor sirve otras claves para un
 * contacto ya fijado, se avisa y no se usan sin una aceptación explícita.
 */
import {
  PREFS_MAX_BYTES,
  type PrefsResponse,
  type PublicIdentity,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { ApiError, api, get } from '../api';
import { getCrypto } from '../crypto/instance';

export type TrustStatus = 'new' | 'pinned' | 'verified' | 'changed';

export interface Contact {
  username: string;
  pkSign: string;
  pkEnc: string;
  fingerprint: string;
  verified: boolean;
  pinnedAt: string;
}

/**
 * Rotación que esta cuenta se comprometió a hacer: revocó, sacó algo del alcance de un grant o la
 * pidió a mano. Solo se borra cuando la rotación se comprueba aplicada (o el dueño la descarta).
 */
export interface RotationIntent {
  /** Grants revocados localmente en ese subárbol: nunca se re-sellan aunque el servidor los traiga. */
  revoked: string[];
  reason: 'revoke' | 'move' | 'manual';
  at: string;
}

/** Grant creado (o re-sellado) por esta cuenta: lo que el cliente sabe sin preguntar al servidor. */
export interface GrantRecord {
  nodeId: string;
  granteeId: string;
}

interface Prefs {
  v: 3;
  contacts: Record<string, Contact>;
  rotations: Record<string, RotationIntent>;
  grants: Record<string, GrantRecord>;
  /**
   * Enlaces revocados y solicitudes borradas por esta cuenta (change 11): nunca se vuelven a
   * re-envolver ni a usar aunque el servidor los traiga de vuelta (sobrevive a borrar intenciones).
   */
  gone: string[];
  /**
   * Suelos de epoch (D-032): por nodo raíz de una rotación propia comprobada, la epoch que quedó.
   * Una menor es una reversión del servidor y no se usa (ni para leer ni para escribir).
   */
  epochs: Record<string, number>;
  /** Mayor epoch vista (con la firma del dueño verificada) de cada grant recibido. */
  grantEpochs: Record<string, number>;
  /**
   * Importaciones iniciadas por esta cuenta (change 17): solo se abren y aceptan nodos sellados de
   * una de ellas, abierta y bajo su carpeta raíz (ancla elegida por el navegador); lo que el
   * servidor selle con otro id, fuera de esa carpeta o después de cerrarla no se acepta.
   */
  imports: ImportAnchor[];
}

/**
 * Importación propia: id y carpeta raíz (elegidos aquí), carpeta destino, cuándo empezó y si ya
 * está cerrada.
 */
export interface ImportAnchor {
  id: string;
  root: string;
  /** Carpeta donde se creó la raíz: mientras la raíz esté sin aceptar, debe colgar de ella. */
  dest: string;
  /** Inicio (ms): pasado `IMPORT_ANCHOR_TTL_MS` la importación se da por cerrada. */
  startedAt: number;
  /** Terminada y aceptada entera, o cerrada a mano: nada más de ella se abre ni se acepta. */
  closed: boolean;
}

/**
 * Vida máxima de una importación abierta en el llavero (30 días): de sobra para leer un disco
 * entero al ritmo por defecto, más los 7 días que el servidor guarda el estado de un trabajo
 * fallido para reanudarlo. Pasado ese tiempo, lo que siga sin aceptar ya no se acepta.
 */
export const IMPORT_ANCHOR_TTL_MS = 30 * 24 * 60 * 60_000;

/** ¿Sigue abierta? (no cerrada y dentro de su vida máxima). */
export function importAnchorOpen(a: ImportAnchor, now = Date.now()): boolean {
  return !a.closed && now >= a.startedAt - 60_000 && now - a.startedAt < IMPORT_ANCHOR_TTL_MS;
}

/** Tope de `imports` (las más antiguas salen). */
const IMPORTS_MAX = 500;

/**
 * Tope de `gone`. Al llegar solo salen los que ya no protegen nada; si no hay ninguno, no se anota y
 * se lanza `gone_full`: olvidar uno que protege permitiría al servidor resucitarlo.
 */
export const GONE_MAX = 5000;

export interface TrustInfo {
  status: TrustStatus;
  fingerprint: string;
  /** Huella fijada antes (solo con `changed`). */
  previous?: string;
  /** El nombre de usuario ya estaba fijado con otro id (posible suplantación). */
  usernameReused?: boolean;
}

const empty = (): Prefs => ({
  v: 3,
  contacts: {},
  rotations: {},
  grants: {},
  gone: [],
  epochs: {},
  grantEpochs: {},
  imports: [],
});

/** Mapa `id → epoch` válido (enteros no negativos). */
function parseEpochs(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [id, e] of Object.entries(value as Record<string, unknown>)) {
    if (typeof e === 'number' && Number.isSafeInteger(e) && e >= 0) out[id] = e;
  }
  return out;
}

/**
 * Máximo contador del llavero visto en este dispositivo y el hash del blob con ese contador
 * (anti-reversión y anti-bifurcación, A2). Formato `contador:sha256hex`. Un dispositivo nuevo (o
 * sin almacenamiento local) no tiene referencia: ahí no hay protección (documentado, D-025).
 */
const counterKey = (userId: string) => `fd.prefsCounter.${userId}`;
interface Seen {
  counter: number;
  hash: string | null;
}
function seenCounter(userId: string): Seen {
  try {
    const raw = localStorage.getItem(counterKey(userId)) ?? '0';
    const [c, h] = raw.split(':');
    const n = Number(c);
    if (!Number.isSafeInteger(n) || n <= 0) return { counter: 0, hash: null };
    return { counter: n, hash: h && /^[0-9a-f]{64}$/.test(h) ? h : null };
  } catch {
    return { counter: 0, hash: null };
  }
}
function rememberCounter(userId: string, counter: number, hash: string): void {
  try {
    const seen = seenCounter(userId);
    if (counter > seen.counter || (counter === seen.counter && !seen.hash)) {
      localStorage.setItem(counterKey(userId), `${counter}:${hash}`);
    }
  } catch {
    // Sin almacenamiento local no hay protección entre sesiones (documentado).
  }
}
/** SHA-256 (WebCrypto) del blob cifrado tal como lo guarda el servidor. */
async function blobHash(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes as BufferSource);
  return [...new Uint8Array(digest)].map((x) => x.toString(16).padStart(2, '0')).join('');
}

function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/** Anota `id` en `gone`; si no cabe, a costa de los más antiguos de `spent`, o lanza `gone_full`. */
function addGone(prefs: Prefs, id: string, spent: ReadonlySet<string>): void {
  if (prefs.gone.includes(id)) return;
  const over = prefs.gone.length - GONE_MAX + 1;
  if (over > 0) {
    const out = new Set(prefs.gone.filter((x) => spent.has(x)).slice(0, over));
    prefs.gone = prefs.gone.filter((x) => !out.has(x));
  }
  if (prefs.gone.length >= GONE_MAX) throw coded('gone_full');
  prefs.gone.push(id);
}

function parsePrefs(value: unknown): Prefs {
  const out = empty();
  if (!value || typeof value !== 'object') return out;
  const contacts = (value as { contacts?: unknown }).contacts;
  if (contacts && typeof contacts === 'object') {
    for (const [id, c] of Object.entries(contacts as Record<string, Partial<Contact>>)) {
      if (
        c &&
        typeof c.pkSign === 'string' &&
        typeof c.pkEnc === 'string' &&
        typeof c.fingerprint === 'string'
      ) {
        out.contacts[id] = {
          username: String(c.username ?? ''),
          pkSign: c.pkSign,
          pkEnc: c.pkEnc,
          fingerprint: c.fingerprint,
          verified: c.verified === true,
          pinnedAt: String(c.pinnedAt ?? ''),
        };
      }
    }
  }
  const rotations = (value as { rotations?: unknown }).rotations;
  if (rotations && typeof rotations === 'object') {
    for (const [id, r] of Object.entries(rotations as Record<string, Partial<RotationIntent>>)) {
      if (!r || typeof r !== 'object') continue;
      out.rotations[id] = {
        revoked: Array.isArray(r.revoked) ? r.revoked.filter((x) => typeof x === 'string') : [],
        reason: r.reason === 'move' || r.reason === 'manual' ? r.reason : 'revoke',
        at: String(r.at ?? ''),
      };
    }
  }
  const grants = (value as { grants?: unknown }).grants;
  if (grants && typeof grants === 'object') {
    for (const [id, g] of Object.entries(grants as Record<string, Partial<GrantRecord>>)) {
      if (g && typeof g.nodeId === 'string' && typeof g.granteeId === 'string') {
        out.grants[id] = { nodeId: g.nodeId, granteeId: g.granteeId };
      }
    }
  }
  const gone = (value as { gone?: unknown }).gone;
  if (Array.isArray(gone)) {
    out.gone = gone.filter((x): x is string => typeof x === 'string');
  }
  out.epochs = parseEpochs((value as { epochs?: unknown }).epochs);
  out.grantEpochs = parseEpochs((value as { grantEpochs?: unknown }).grantEpochs);
  const imports = (value as { imports?: unknown }).imports;
  if (Array.isArray(imports)) {
    out.imports = imports
      .filter(
        (x): x is ImportAnchor =>
          typeof x === 'object' &&
          x !== null &&
          typeof (x as ImportAnchor).id === 'string' &&
          typeof (x as ImportAnchor).root === 'string' &&
          typeof (x as ImportAnchor).dest === 'string' &&
          Number.isFinite((x as ImportAnchor).startedAt) &&
          typeof (x as ImportAnchor).closed === 'boolean',
      )
      .map((x) => ({
        id: x.id,
        root: x.root,
        dest: x.dest,
        startedAt: x.startedAt,
        closed: x.closed,
      }))
      .slice(-IMPORTS_MAX);
  }
  return out;
}

export class Keyring {
  private prefs: Prefs | null = null;
  private version = 0;
  private counter = 0;
  private userId = '';
  private loading: Promise<void> | null = null;
  /** Escrituras y recargas en serie (D-032, L1): nunca compiten entre sí en esta pestaña. */
  private queue: Promise<unknown> = Promise.resolve();
  private refreshing: Promise<void> | null = null;
  /** Tamaño del último sobre (bytes): cerca del tope, cualquier escritura fallaría (L2). */
  private size = 0;
  /** Último fallo al anotar un suelo de epoch (se muestra; los suelos locales siguen valiendo). */
  floorWriteError: string | null = null;

  /** El servidor anunció otra versión del llavero (en `/api/sync`). */
  private stale = false;

  /** Versión del llavero que anuncia el servidor: si no es la cargada, se releerá. */
  noteVersion(version: number): void {
    if (this.prefs && version !== this.version) this.stale = true;
  }

  /** ¿Está cargado? Sin llavero no se conocen los suelos: nada se escribe ni se guarda en caché. */
  get loaded(): boolean {
    return this.prefs !== null;
  }

  /** El llavero cifrado ocupa más del 80 % del tope de `enc_prefs`. */
  get nearLimit(): boolean {
    return this.size > PREFS_MAX_BYTES * 0.8;
  }

  /** Pone `fn` en la cola de operaciones del llavero. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async fetch(): Promise<void> {
    const { userId } = await getCrypto().call('accountStatus', {});
    if (!userId) throw coded('locked');
    this.userId = userId;
    const res = await get<PrefsResponse>('/api/me/prefs');
    const seen = seenCounter(userId);
    if (!res.encPrefs) {
      // El servidor «olvidó» un llavero que este dispositivo ya vio: no seguir (A2).
      if (seen.counter > 0) throw coded('keyring_rollback');
      this.version = res.version;
      this.counter = 0;
      this.stale = false;
      this.prefs = empty();
      return;
    }
    const blob = fromBase64Url(res.encPrefs);
    const { counter, prefs } = await getCrypto().call('decryptPrefs', { encPrefs: blob });
    if (counter < seen.counter) throw coded('keyring_rollback');
    const hash = await blobHash(blob);
    // Mismo contador con otro contenido: el servidor bifurcó el llavero (dos versiones válidas con
    // el mismo número). Las escrituras legítimas no pueden coincidir: `expectedVersion` lo impide.
    if (counter === seen.counter && seen.hash && seen.hash !== hash) throw coded('keyring_fork');
    rememberCounter(userId, counter, hash);
    this.version = res.version;
    this.counter = counter;
    this.size = blob.byteLength;
    this.stale = false;
    this.prefs = parsePrefs(prefs);
  }

  /**
   * Vuelve a leer el llavero si el servidor tiene otra versión (D-032, M2): otra pestaña u otro
   * dispositivo pudo anotar suelos de epoch o intenciones. Las mismas comprobaciones de reversión y
   * bifurcación que al cargar (el contador visto se comparte entre pestañas). Si falla, se conserva
   * lo ya cargado (sus suelos siguen valiendo) y se lanza el error.
   */
  refresh(): Promise<void> {
    if (!this.prefs) return this.load();
    // Solo si hay algo nuevo: el servidor anunció otra versión, u otra pestaña de este navegador vio
    // un contador mayor (se comparte en `localStorage`).
    if (!this.stale && seenCounter(this.userId).counter <= this.counter) return Promise.resolve();
    if (!this.refreshing) {
      this.refreshing = this.serial(() => this.fetch()).finally(() => {
        this.refreshing = null;
      });
    }
    return this.refreshing;
  }

  load(): Promise<void> {
    if (this.prefs) return Promise.resolve();
    if (!this.loading) {
      this.loading = this.fetch().finally(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  contact(userId: string): Contact | undefined {
    return this.prefs?.contacts[userId];
  }

  /**
   * Comprueba la firma de las claves de un contacto (`pk_enc` firmada por `pk_sign`) y las compara
   * con las fijadas (por id y por nombre de usuario). Lanza `invalid_signature` si la firma no
   * cuadra.
   */
  async check(identity: PublicIdentity): Promise<TrustInfo> {
    await this.load();
    const { fingerprint } = await getCrypto().call('verifyContact', {
      userId: identity.id,
      pkEnc: fromBase64Url(identity.pkEnc),
      pkSign: fromBase64Url(identity.pkSign),
      pkSig: fromBase64Url(identity.pkSig),
    });
    const pinned = this.contact(identity.id);
    if (!pinned) {
      // Un nombre ya conocido con otro id: el servidor podría estar suplantando a esa persona.
      const sameName = Object.entries(this.prefs?.contacts ?? {}).find(
        ([id, c]) => id !== identity.id && c.username === identity.username,
      );
      if (sameName) {
        return {
          status: 'changed',
          fingerprint,
          previous: sameName[1].fingerprint,
          usernameReused: true,
        };
      }
      return { status: 'new', fingerprint };
    }
    if (pinned.pkSign !== identity.pkSign || pinned.pkEnc !== identity.pkEnc) {
      return { status: 'changed', fingerprint, previous: pinned.fingerprint };
    }
    return { status: pinned.verified ? 'verified' : 'pinned', fingerprint };
  }

  /** Fija (o acepta de nuevo) las claves de un contacto; `verified` si se comparó la huella. */
  async pin(identity: PublicIdentity, fingerprint: string, verified: boolean): Promise<void> {
    await this.update((prefs) => {
      const prev = prefs.contacts[identity.id];
      const same = prev && prev.pkSign === identity.pkSign && prev.pkEnc === identity.pkEnc;
      // Aceptar a alguien con un nombre ya usado por otro id sustituye a ese contacto.
      for (const [id, c] of Object.entries(prefs.contacts)) {
        if (id !== identity.id && c.username === identity.username) delete prefs.contacts[id];
      }
      prefs.contacts[identity.id] = {
        username: identity.username,
        pkSign: identity.pkSign,
        pkEnc: identity.pkEnc,
        fingerprint,
        verified: verified || Boolean(same && prev.verified),
        pinnedAt: same ? prev.pinnedAt : new Date().toISOString(),
      };
    });
  }

  async setVerified(userId: string, verified: boolean): Promise<void> {
    await this.update((prefs) => {
      const c = prefs.contacts[userId];
      if (c) c.verified = verified;
    });
  }

  // --- Rotaciones comprometidas (A1) ---------------------------------------------------------

  /** Rotaciones que esta cuenta se comprometió a hacer (solo esas se hacen sin preguntar). */
  async intents(): Promise<Record<string, RotationIntent>> {
    await this.load();
    return { ...(this.prefs?.rotations ?? {}) };
  }

  /** Grants revocados localmente (en cualquier subárbol pendiente): nunca se re-sellan. */
  async revokedShareIds(): Promise<string[]> {
    const all = await this.intents();
    return [...new Set(Object.values(all).flatMap((r) => r.revoked))];
  }

  /**
   * Anota que hay que rotar `nodeId` (antes de revocar o de sacar algo de lo compartido). Con
   * `gone`, `shareId` es un enlace y queda además en `gone`, en la misma escritura: si no cabe
   * (`gone_full`) no se anota nada.
   */
  async recordIntent(
    nodeId: string,
    reason: RotationIntent['reason'],
    shareId?: string,
    gone?: { spent: ReadonlySet<string> },
  ) {
    await this.update((prefs) => {
      if (shareId && gone) addGone(prefs, shareId, gone.spent);
      const cur = prefs.rotations[nodeId] ?? { revoked: [], reason, at: new Date().toISOString() };
      if (shareId && !cur.revoked.includes(shareId)) cur.revoked.push(shareId);
      prefs.rotations[nodeId] = cur;
    });
  }

  /** Enlaces revocados y solicitudes borradas aquí (permanente, change 11). */
  async goneIds(): Promise<Set<string>> {
    await this.load();
    return new Set(this.prefs?.gone ?? []);
  }

  /**
   * Anota `id` en `gone`. `spent`: los que ya no protegen nada, por si hace falta sitio. Devuelve
   * `false` si ya constaba (de un intento anterior o de otro dispositivo).
   */
  async recordGone(id: string, spent: ReadonlySet<string>): Promise<boolean> {
    await this.load();
    if (this.prefs?.gone.includes(id)) return false;
    let added = false;
    await this.update((prefs) => {
      added = !prefs.gone.includes(id);
      addGone(prefs, id, spent);
    });
    return added;
  }

  /** Quita `id` de `gone`: solo si consta que no llegó a borrarse. */
  async releaseGone(id: string): Promise<void> {
    await this.update((prefs) => {
      prefs.gone = prefs.gone.filter((x) => x !== id);
    });
  }

  /** Importaciones iniciadas por esta cuenta (change 17), por id. */
  async importAnchors(): Promise<Map<string, ImportAnchor>> {
    await this.load();
    return new Map((this.prefs?.imports ?? []).map((a) => [a.id, { ...a }]));
  }

  /** Ancla de una importación con el llavero ya cargado (sin esperar; camino de claves). */
  peekImportAnchor(id: string): ImportAnchor | undefined {
    const a = this.prefs?.imports.find((x) => x.id === id);
    return a ? { ...a } : undefined;
  }

  /** Anota una importación (id, carpeta raíz y destino) antes de pedirla al servidor. */
  async recordImport(
    id: string,
    root: string,
    dest: string,
    startedAt = Date.now(),
  ): Promise<void> {
    await this.load();
    if (this.prefs?.imports.some((a) => a.id === id)) return;
    await this.update((prefs) => {
      prefs.imports.push({ id, root, dest, startedAt, closed: false });
      prefs.imports = prefs.imports.slice(-IMPORTS_MAX);
    });
  }

  /** Cierra una importación terminada y aceptada entera: nada más de ella se acepta. */
  async closeImport(id: string): Promise<void> {
    await this.load();
    const a = this.prefs?.imports.find((x) => x.id === id);
    if (!a || a.closed) return;
    await this.update((prefs) => {
      for (const x of prefs.imports) if (x.id === id) x.closed = true;
    });
  }

  // --- Grants propios (Media 3) --------------------------------------------------------------

  /** Grants que esta cuenta creó o re-selló (no depende de lo que diga el servidor). */
  async grants(): Promise<Record<string, GrantRecord>> {
    await this.load();
    return { ...(this.prefs?.grants ?? {}) };
  }

  async recordGrants(records: Record<string, GrantRecord>): Promise<void> {
    await this.load();
    const cur = this.prefs?.grants ?? {};
    const changed = Object.entries(records).some(
      ([id, g]) => cur[id]?.nodeId !== g.nodeId || cur[id]?.granteeId !== g.granteeId,
    );
    if (!changed) return;
    await this.update((prefs) => Object.assign(prefs.grants, records));
  }

  async forgetGrants(shareIds: readonly string[]): Promise<void> {
    await this.load();
    if (!shareIds.some((id) => this.prefs?.grants[id])) return;
    await this.update((prefs) => {
      for (const id of shareIds) delete prefs.grants[id];
    });
  }

  async clearIntents(nodeIds: readonly string[]): Promise<void> {
    await this.load();
    if (!nodeIds.some((id) => this.prefs?.rotations[id])) return;
    await this.update((prefs) => {
      for (const id of nodeIds) delete prefs.rotations[id];
    });
  }

  // --- Suelos de epoch (D-032) -----------------------------------------------------------------

  /** Epoch mínima aceptable de un nodo propio (0 si no consta o el llavero no está cargado). */
  epochFloor(nodeId: string): number {
    return this.prefs?.epochs[nodeId] ?? 0;
  }

  /** Epoch mínima aceptable de un grant recibido (0 si no consta o no está cargado). */
  grantEpochFloor(grantId: string): number {
    return this.prefs?.grantEpochs[grantId] ?? 0;
  }

  /** Anota la epoch comprobada tras rotar (solo sube). */
  async recordEpochs(floors: Record<string, number>): Promise<void> {
    await this.load();
    const raise = Object.entries(floors).filter(([id, e]) => e > this.epochFloor(id));
    if (raise.length === 0) return;
    await this.update((prefs) => {
      for (const [id, e] of raise) prefs.epochs[id] = Math.max(prefs.epochs[id] ?? 0, e);
    });
  }

  /** Anota la mayor epoch vista de un grant recibido (solo sube). Los fallos quedan visibles. */
  async recordGrantEpoch(grantId: string, epoch: number): Promise<void> {
    await this.load();
    if (epoch <= this.grantEpochFloor(grantId)) return;
    try {
      await this.update((prefs) => {
        prefs.grantEpochs[grantId] = Math.max(prefs.grantEpochs[grantId] ?? 0, epoch);
      });
      this.floorWriteError = null;
    } catch (error) {
      this.floorWriteError = (error as { code?: string }).code ?? 'keyring_write';
      throw error;
    }
  }

  /**
   * Olvida suelos de lo que esta cuenta ya no tiene por decisión propia (L2): nodos que purgó y
   * grants de los que salió. Nunca por lo que el servidor deja de mostrar.
   */
  async forgetFloors(nodeIds: readonly string[], grantIds: readonly string[]): Promise<void> {
    await this.load();
    const p = this.prefs;
    if (!p) return;
    if (!nodeIds.some((id) => id in p.epochs) && !grantIds.some((id) => id in p.grantEpochs)) {
      return;
    }
    await this.update((prefs) => {
      for (const id of nodeIds) delete prefs.epochs[id];
      for (const id of grantIds) delete prefs.grantEpochs[id];
    });
  }

  /** Cambio con concurrencia optimista: ante un 409 (otra pestaña), recarga y lo aplica de nuevo. */
  private update(change: (prefs: Prefs) => void): Promise<void> {
    return this.serial(() => this.updateNow(change));
  }

  private async updateNow(change: (prefs: Prefs) => void): Promise<void> {
    for (let attempt = 0; attempt < 5; attempt++) {
      await this.load();
      const next = parsePrefs(JSON.parse(JSON.stringify(this.prefs)));
      change(next);
      const counter = this.counter + 1;
      const { encPrefs } = await getCrypto().call('encryptPrefs', { prefs: next, counter });
      try {
        const res = await api<{ version: number }>('PUT', '/api/me/prefs', {
          encPrefs: toBase64Url(encPrefs),
          expectedVersion: this.version,
        });
        this.prefs = next;
        this.version = res.version;
        this.counter = counter;
        this.size = encPrefs.byteLength;
        if (this.nearLimit) console.warn('enc_prefs cerca del tope (D-032)');
        rememberCounter(this.userId, counter, await blobHash(encPrefs));
        return;
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'conflict') throw error;
        // Otra pestaña u otro dispositivo escribió: se relee sin vaciar lo cargado (los suelos
        // siguen valiendo mientras tanto).
        await this.fetch();
      }
    }
    throw new ApiError(409, 'conflict');
  }
}
