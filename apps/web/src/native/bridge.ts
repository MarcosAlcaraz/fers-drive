/**
 * Puente con la app nativa (change 21, docs/puente-nativo.md). La app Android abre la web de cada
 * cuenta en un WebView y expone `window.fersDriveNative` solo en el documento de nivel superior del
 * origen del servidor. Aquí se envuelve con una API tipada: detección, peticiones con respuesta
 * correlacionada por `id` (tope de peticiones en vuelo y caducidad de 30 s), avisos sin respuesta y
 * eventos validados con zod. Sin el objeto nativo, nada de esto se activa: la web se comporta
 * exactamente igual que en un navegador.
 *
 * Nunca se registran nombres ni contenidos de archivos (ni en la consola ni en errores).
 */
import { z } from 'zod';

/** Versión del contrato de mensajes. */
export const BRIDGE_VERSION = 1;
/** Trozo de claro por mensaje (guardar y leer archivos compartidos). */
export const NATIVE_CHUNK_BYTES = 512 * 1024;
/** Caducidad de cada petición. */
export const REQUEST_TIMEOUT_MS = 30_000;
/**
 * Caducidad larga para `save.begin` e `incoming.read`, que pueden esperar a un diálogo de permisos
 * o a que un proveedor en la nube descargue el archivo.
 */
export const LONG_REQUEST_TIMEOUT_MS = 120_000;
/** Respuestas tardías que se siguen esperando tras caducar (p. ej. para liberar un `handle`). */
export const MAX_LATE = 16;
export const LATE_TTL_MS = 10 * 60_000;
/** Peticiones esperando respuesta a la vez. */
export const MAX_IN_FLIGHT = 8;
/** Tope de un mensaje recibido (un trozo de 512 KiB en base64 más el sobre cabe de sobra). */
export const MAX_MESSAGE_CHARS = 1_000_000;
/** Archivos por lote compartido y lotes pendientes de atender. */
export const MAX_INCOMING_FILES = 200;
export const MAX_PENDING_BATCHES = 4;
/** Avisos de actividad de subida: como mucho uno por segundo. */
export const ACTIVITY_INTERVAL_MS = 1000;

/** Sufijo del user agent del WebView de la app: ` FersDriveAndroid/<semver>`. */
const UA_SUFFIX = / FersDriveAndroid\/(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

/** Lo que inyecta Android (`WebViewCompat.addWebMessageListener`). */
export interface NativePort {
  postMessage(message: string): void;
  onmessage: ((event: { data: unknown }) => void) | null;
}

declare global {
  interface Window {
    fersDriveNative?: NativePort;
  }
}

export class NativeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'NativeError';
  }
}

// --- Esquemas ------------------------------------------------------------------------------

const idSchema = z.string().min(1).max(64);
const errorSchema = z.union([
  z.string().max(200),
  z.looseObject({ code: z.string().max(64), message: z.string().max(500).optional() }),
]);
const responseSchema = z.looseObject({
  v: z.literal(BRIDGE_VERSION),
  id: idSchema,
  ok: z.boolean(),
  result: z.unknown().optional(),
  error: errorSchema.optional(),
});
const eventSchema = z.looseObject({
  v: z.literal(BRIDGE_VERSION),
  type: z.literal('event'),
  event: z.string().min(1).max(64),
});

export const helloSchema = z.object({
  appVersion: z.string().min(1).max(64),
  platform: z.literal('android'),
  features: z.array(z.string().max(64)).max(64),
});
export type NativeHello = z.infer<typeof helloSchema>;

export const saveBeginSchema = z.object({ handle: z.string().min(1).max(128) });
export const saveEndSchema = z.object({ ok: z.literal(true) });
export const ackSchema = z.unknown();
export const incomingReadSchema = z.object({
  dataB64: z
    .string()
    .max(Math.ceil(NATIVE_CHUNK_BYTES / 3) * 4)
    .regex(/^[A-Za-z0-9+/]*={0,2}$/),
  eof: z.boolean(),
});

const incomingFileSchema = z.object({
  token: z.string().min(1).max(256),
  name: z.string().min(1).max(1024),
  mime: z.string().max(255),
  size: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
});
export const incomingFilesSchema = z.object({
  batch: z.string().min(1).max(128),
  files: z.array(incomingFileSchema).min(1).max(MAX_INCOMING_FILES),
});
export type IncomingFile = z.infer<typeof incomingFileSchema>;
export type IncomingBatch = z.infer<typeof incomingFilesSchema>;

/** Versión nueva de la app, o null si no hay ninguna. */
export const updateAvailableSchema = z.object({
  version: z
    .string()
    .max(64)
    .regex(/^\d+\.\d+\.\d+$/)
    .nullable(),
});

const b64Key = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
/** La app acaba de iniciar la sesión y espera entregar las claves (una vez, 60 s). */
export const loginCompletedSchema = z.object({ nonce: b64Key, remember: z.boolean() });
/** El usuario prefiere el formulario web, o la app no puede mostrar el suyo. */
export const loginDismissedSchema = z.object({});
/** Caja sellada con la MK: 2 + 48 de sobre y 162 de carga, en base64url. */
const loginClaimSchema = z.object({ sealed: z.string().regex(/^[A-Za-z0-9_-]{283}$/) });
/** Función que anuncian las apps con inicio de sesión propio. */
export const NATIVE_LOGIN = 'native-login';
/** Y las que además tienen alta, configuración y recuperación propias. */
export const NATIVE_ACCOUNT = 'native-account';

/** Lo que se pide a la app: iniciar sesión, usar un enlace de alta o recuperar la cuenta. */
export type NativeAccess =
  | { mode: 'login'; expired: boolean }
  | { mode: 'invite' | 'setup'; token: string }
  | { mode: 'recover' };

/** Eventos conocidos (el resto se ignora). */
const EVENTS = {
  'incoming.files': incomingFilesSchema,
  'update.available': updateAvailableSchema,
  'login.completed': loginCompletedSchema,
  'login.dismissed': loginDismissedSchema,
} as const;
export type NativeEventName = keyof typeof EVENTS;
type EventPayload<E extends NativeEventName> = z.infer<(typeof EVENTS)[E]>;

export type NativeSaveMode = 'download' | 'open' | 'share';

/** Peticiones web→nativo. */
interface Requests {
  hello: Record<string, never>;
  'save.begin': { name: string; mime: string; size: number; mode: NativeSaveMode };
  'save.chunk': { handle: string; seq: number; dataB64: string };
  'save.end': { handle: string };
  'save.abort': { handle: string };
  'accounts.open': Record<string, never>;
  'update.open': Record<string, never>;
  'login.open': { expired: boolean };
  'account.open': { mode: 'invite' | 'setup' | 'recover'; token?: string };
  'login.claim': { nonce: string; pk: string };
  'login.finish': { nonce: string; ok: boolean };
  'session.changed': {
    state: 'signed_in' | 'signed_out';
    username?: string;
    serverName?: string;
  };
  'upload.activity': { active: boolean; done: number; total: number };
  'incoming.read': { token: string; offset: number; length: number };
  'incoming.done': { batch: string };
  'external.open': { url: string };
}
export type RequestType = keyof Requests;

// --- Base64 --------------------------------------------------------------------------------

export function toBase64(bytes: Uint8Array): string {
  let bin = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function fromBase64(b64: string): Uint8Array {
  let bin: string;
  try {
    bin = atob(b64);
  } catch {
    throw new NativeError('invalid_message');
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// --- Puente --------------------------------------------------------------------------------

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BridgeOptions {
  timeoutMs?: number;
  longTimeoutMs?: number;
  maxInFlight?: number;
}

/** Opciones de una petición. */
export interface RequestOptions {
  /** Caducidad propia (por defecto la del puente). */
  timeoutMs?: number;
  /**
   * Si la petición caduca y luego llega una respuesta correcta, se llama con su `result` sin
   * validar (p. ej. para enviar `save.abort` con el `handle` que llegó tarde).
   */
  onLate?: (result: unknown) => void;
}

interface Late {
  onLate: (result: unknown) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Envoltorio del puerto nativo: correlación, caducidad, validación y eventos. */
export class NativeBridge {
  private readonly pending = new Map<string, Pending>();
  private readonly late = new Map<string, Late>();
  private readonly listeners = new Map<string, Set<(payload: unknown) => void>>();
  private seq = 0;
  private readonly timeoutMs: number;
  readonly longTimeoutMs: number;
  private readonly maxInFlight: number;

  constructor(
    private readonly port: NativePort,
    opts: BridgeOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? REQUEST_TIMEOUT_MS;
    this.longTimeoutMs = opts.longTimeoutMs ?? LONG_REQUEST_TIMEOUT_MS;
    this.maxInFlight = opts.maxInFlight ?? MAX_IN_FLIGHT;
    port.onmessage = (event) => this.receive(event?.data);
  }

  get inFlight(): number {
    return this.pending.size;
  }

  /** Petición con respuesta: se resuelve con `result` validado o falla con `NativeError`. */
  request<T extends RequestType, R>(
    type: T,
    payload: Requests[T],
    schema: z.ZodType<R>,
    opts: RequestOptions = {},
  ): Promise<R> {
    if (this.pending.size >= this.maxInFlight) {
      return Promise.reject(new NativeError('too_many_requests'));
    }
    const id = `w${++this.seq}`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        if (opts.onLate) this.trackLate(id, opts.onLate);
        reject(new NativeError('timeout'));
      }, opts.timeoutMs ?? this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.port.postMessage(JSON.stringify({ v: BRIDGE_VERSION, id, type, ...payload }));
      } catch {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new NativeError('unavailable'));
      }
    }).then((result) => {
      const parsed = schema.safeParse(result);
      if (!parsed.success) throw new NativeError('invalid_message');
      return parsed.data;
    });
  }

  /** Aviso sin esperar respuesta (lleva `id`; si el nativo responde, se ignora). */
  notify<T extends RequestType>(type: T, payload: Requests[T]): void {
    const id = `w${++this.seq}`;
    try {
      this.port.postMessage(JSON.stringify({ v: BRIDGE_VERSION, id, type, ...payload }));
    } catch {
      // Sin puerto: el aviso se pierde (no es crítico).
    }
  }

  on<E extends NativeEventName>(event: E, fn: (payload: EventPayload<E>) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    const wrapped = fn as (payload: unknown) => void;
    set.add(wrapped);
    return () => set.delete(wrapped);
  }

  /** Sigue esperando la respuesta tardía de una petición caducada (acotado en número y tiempo). */
  private trackLate(id: string, onLate: (result: unknown) => void): void {
    if (this.late.size >= MAX_LATE) {
      const [oldest] = this.late.keys();
      if (oldest !== undefined) {
        clearTimeout(this.late.get(oldest)!.timer);
        this.late.delete(oldest);
      }
    }
    const timer = setTimeout(() => this.late.delete(id), LATE_TTL_MS);
    this.late.set(id, { onLate, timer });
  }

  /** Corta todas las peticiones en vuelo (al cerrar el puente). */
  dispose(): void {
    for (const l of this.late.values()) clearTimeout(l.timer);
    this.late.clear();
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new NativeError('unavailable'));
      this.pending.delete(id);
    }
    this.port.onmessage = null;
  }

  private receive(raw: unknown): void {
    if (typeof raw !== 'string' || raw.length > MAX_MESSAGE_CHARS) return;
    let data: unknown;
    try {
      data = JSON.parse(raw);
    } catch {
      return;
    }
    const event = eventSchema.safeParse(data);
    if (event.success) {
      const name = event.data.event;
      if (!Object.hasOwn(EVENTS, name)) return;
      const payload = EVENTS[name as NativeEventName].safeParse(event.data);
      if (!payload.success) return;
      for (const fn of this.listeners.get(name) ?? []) {
        try {
          fn(payload.data);
        } catch {
          // Un oyente roto no tumba el puente.
        }
      }
      return;
    }
    const response = responseSchema.safeParse(data);
    if (!response.success) return;
    const p = this.pending.get(response.data.id);
    if (!p) {
      const l = this.late.get(response.data.id);
      if (!l) return;
      this.late.delete(response.data.id);
      clearTimeout(l.timer);
      if (response.data.ok) {
        try {
          l.onLate(response.data.result);
        } catch {
          // Sin efecto en el puente.
        }
      }
      return;
    }
    this.pending.delete(response.data.id);
    clearTimeout(p.timer);
    if (response.data.ok) p.resolve(response.data.result);
    else {
      const err = response.data.error;
      const code = typeof err === 'string' ? err : (err?.code ?? 'native_error');
      p.reject(new NativeError(/^[a-z0-9_.-]{1,64}$/i.test(code) ? code : 'native_error'));
    }
  }
}

// --- Estado global (un puente por documento) -----------------------------------------------

interface NativeState {
  /** `hello` respondido: la app nativa está lista. */
  hello: NativeHello | null;
  /** Versión nueva de la app que se puede instalar. */
  update: string | null;
}

let bridge: NativeBridge | null = null;
let state: NativeState = { hello: null, update: null };
let started: Promise<NativeHello | null> | null = null;
const stateListeners = new Set<() => void>();
const pendingBatches: IncomingBatch[] = [];
const batchListeners = new Set<() => void>();

function setState(next: Partial<NativeState>) {
  state = { ...state, ...next };
  for (const fn of stateListeners) fn();
}

/** Puerto nativo si este documento es el de nivel superior dentro de la app; si no, null. */
function detectPort(win: Window = window): NativePort | null {
  try {
    if (win.top !== win.self) return null;
  } catch {
    return null;
  }
  const port: unknown = win.fersDriveNative;
  // Contra el «DOM clobbering»: un elemento con id/name `fersDriveNative` o un iframe (Window) no
  // son el puerto; solo un objeto con `postMessage` invocable.
  if (!port || typeof port !== 'object') return null;
  if (typeof Window !== 'undefined' && port instanceof Window) return null;
  try {
    // Una ventana de otro contexto (iframe) no es `instanceof Window` de este, pero se apunta a sí
    // misma en `window`; si acceder lanza (otro origen), tampoco es el puerto.
    if ((port as { window?: unknown }).window === port) return null;
  } catch {
    return null;
  }
  if (typeof Element !== 'undefined' && port instanceof Element) return null;
  if (typeof HTMLCollection !== 'undefined' && port instanceof HTMLCollection) return null;
  if (typeof (port as { postMessage?: unknown }).postMessage !== 'function') return null;
  if (!UA_SUFFIX.test(win.navigator.userAgent)) return null;
  return port as NativePort;
}

/** ¿Se está dentro de la app nativa (documento de nivel superior, objeto y user agent)? */
export function isNativeApp(): boolean {
  return detectPort() !== null;
}

/** Versión de la app y funciones que anuncia, o null si no hay app o aún no respondió `hello`. */
export function nativeCapabilities(): NativeHello | null {
  return state.hello;
}

/** Puente listo (tras `hello`), o null en un navegador normal. */
export function nativeBridge(): NativeBridge | null {
  return state.hello ? bridge : null;
}

/** Versión nueva de la app anunciada por ella, o null (siempre null en un navegador). */
export function nativeUpdate(): string | null {
  return state.hello ? state.update : null;
}

export function subscribeNative(fn: () => void): () => void {
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}

/**
 * Arranca el puente si hay app nativa: crea el envoltorio, escucha lotes compartidos y envía
 * `hello`. Idempotente; en un navegador normal devuelve null sin tocar nada.
 */
export function initNativeBridge(
  opts: BridgeOptions & {
    /** Solo pruebas: un puerto dado sin detección (p. ej. las de navegador corren en un iframe). */
    testPort?: NativePort;
  } = {},
): Promise<NativeHello | null> {
  if (started) return started;
  const port = opts.testPort ?? detectPort();
  if (!port) return (started = Promise.resolve(null));
  bridge = new NativeBridge(port, opts);
  bridge.on('incoming.files', (batch) => {
    if (pendingBatches.some((b) => b.batch === batch.batch)) return;
    if (pendingBatches.length >= MAX_PENDING_BATCHES) {
      // Demasiados lotes sin atender: este se rechaza enseguida para que el nativo lo libere.
      bridge?.notify('incoming.done', { batch: batch.batch });
      return;
    }
    pendingBatches.push(batch);
    for (const fn of batchListeners) fn();
  });
  // Puede llegar antes que la respuesta a `hello`: se guarda y se muestra al completarse.
  bridge.on('update.available', ({ version }) => setState({ update: version }));
  installExternalLinks();
  started = bridge
    .request('hello', {}, helloSchema)
    .then((hello) => {
      setState({ hello });
      return hello;
    })
    .catch(() => null);
  return started;
}

/** Solo pruebas: vuelve al estado inicial. */
export function resetNativeBridgeForTests(): void {
  bridge?.dispose();
  bridge = null;
  started = null;
  pendingBatches.length = 0;
  batchListeners.clear();
  activity.last = null;
  activity.sentAt = 0;
  activity.queued = null;
  if (activity.timer) clearTimeout(activity.timer);
  activity.timer = null;
  uninstallExternalLinks?.();
  uninstallExternalLinks = null;
  setState({ hello: null, update: null });
}

// --- Lotes compartidos ---------------------------------------------------------------------

/** Saca el siguiente lote compartido pendiente (o null). */
export function takeIncomingBatch(): IncomingBatch | null {
  return pendingBatches.shift() ?? null;
}

export function hasIncomingBatch(): boolean {
  return pendingBatches.length > 0;
}

export function subscribeIncoming(fn: () => void): () => void {
  batchListeners.add(fn);
  return () => batchListeners.delete(fn);
}

export function incomingDone(batch: string): void {
  nativeBridge()?.notify('incoming.done', { batch });
}

/**
 * Nombre de un archivo compartido apto para el árbol: sin separadores ni caracteres de control,
 * sin caracteres de formato invisibles (Cf: incluye los de anulación y aislamiento bidireccional
 * U+202A–U+202E y U+2066–U+2069, que permiten disfrazar extensiones), sin espacios en los extremos
 * y con 255 caracteres como mucho.
 */
export function cleanIncomingName(name: string): string {
  const cleaned = name
    .replace(/\p{Cf}/gu, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f/\\]/g, '_')
    .trim();
  const short = [...cleaned].slice(0, 255).join('');
  return short === '' || short === '.' || short === '..' ? 'archivo' : short;
}

// --- Sesión, cuentas y actividad -----------------------------------------------------------

/** Cambio de sesión para la lista de cuentas de la app (sin claves, tokens ni archivos). */
export function reportSession(
  next: { state: 'signed_in'; username: string; serverName: string } | { state: 'signed_out' },
): void {
  nativeBridge()?.notify('session.changed', next);
}

/** Pide a la app que muestre su selector de cuentas. */
export async function openAccounts(): Promise<void> {
  const b = nativeBridge();
  if (!b) throw new NativeError('unavailable');
  await b.request('accounts.open', {}, ackSchema);
}

/** Pide a la app que abra la página de su versión nueva (la dirección la pone la app). */
export async function openUpdate(): Promise<void> {
  const b = nativeBridge();
  if (!b) throw new NativeError('unavailable');
  await b.request('update.open', {}, ackSchema);
}

/** Pide a la app que muestre su pantalla; falla si no puede (entonces se usa el formulario web). */
export async function openNativeAccess(access: NativeAccess): Promise<void> {
  const b = nativeBridge();
  if (!b) throw new NativeError('unavailable');
  if (access.mode === 'login') {
    await b.request('login.open', { expired: access.expired }, ackSchema);
  } else {
    await b.request('account.open', access, ackSchema);
  }
}

/** Pide las claves del inicio de sesión recién hecho en la app, selladas para `pk`. */
export async function claimNativeLogin(nonce: string, pk: string): Promise<string> {
  const b = nativeBridge();
  if (!b) throw new NativeError('unavailable');
  return (await b.request('login.claim', { nonce, pk }, loginClaimSchema)).sealed;
}

/** La web tiene las claves. Solo si la app lo acepta (no lo había anulado) vale la sesión. */
export async function confirmNativeLogin(nonce: string): Promise<void> {
  const b = nativeBridge();
  if (!b) throw new NativeError('unavailable');
  await b.request('login.finish', { nonce, ok: true }, ackSchema);
}

/** La web no pudo abrir la cuenta: la app también cierra la sesión. */
export function rejectNativeLogin(nonce: string): void {
  nativeBridge()?.notify('login.finish', { nonce, ok: false });
}

interface Activity {
  active: boolean;
  done: number;
  total: number;
}
const activity: {
  last: Activity | null;
  sentAt: number;
  queued: Activity | null;
  timer: ReturnType<typeof setTimeout> | null;
} = { last: null, sentAt: 0, queued: null, timer: null };

function sendActivity(a: Activity) {
  activity.last = a;
  activity.sentAt = Date.now();
  nativeBridge()?.notify('upload.activity', a);
}

/**
 * Actividad de subida para la notificación de primer plano de la app: como mucho un aviso por
 * segundo, sin repetir el mismo estado y entregando siempre el último.
 */
export function reportUploadActivity(next: Activity): void {
  if (!nativeBridge()) return;
  activity.queued = next;
  if (activity.timer) return;
  const flush = () => {
    const q = activity.queued;
    activity.queued = null;
    const l = activity.last;
    if (q && !(l && l.active === q.active && l.done === q.done && l.total === q.total)) {
      sendActivity(q);
    }
  };
  const wait = activity.sentAt + ACTIVITY_INTERVAL_MS - Date.now();
  if (wait <= 0) {
    flush();
    return;
  }
  activity.timer = setTimeout(() => {
    activity.timer = null;
    flush();
  }, wait);
}

// --- Enlaces externos ----------------------------------------------------------------------

let uninstallExternalLinks: (() => void) | null = null;

/**
 * Dentro de la app, un enlace https a otro origen (p. ej. el código fuente) se abre en el navegador del
 * sistema con `external.open` en vez de navegar el WebView fuera del servidor.
 */
function installExternalLinks(): void {
  if (uninstallExternalLinks || typeof document === 'undefined') return;
  const onClick = (e: MouseEvent) => {
    if (e.defaultPrevented || e.button !== 0) return;
    const target = e.target instanceof Element ? e.target.closest('a[href]') : null;
    if (!(target instanceof HTMLAnchorElement)) return;
    const url = externalUrl(target.href);
    if (!url) return;
    const b = nativeBridge();
    if (!b) return;
    e.preventDefault();
    // Si la app rechaza la URL (`url_not_allowed`) o no responde, el toque no se queda sin
    // efecto: se abre como en un navegador y la política de navegación de la app decide.
    void b.request('external.open', { url }, ackSchema).catch(() => {
      window.open(url, '_blank', 'noopener');
    });
  };
  document.addEventListener('click', onClick, true);
  uninstallExternalLinks = () => document.removeEventListener('click', onClick, true);
}

/**
 * URL https de otro origen, o null (mismo origen, `http:`, `blob:`, `mailto:`…). Un enlace `http:`
 * sigue su camino normal (la app decide qué hacer con esa navegación).
 */
export function externalUrl(href: string): string | null {
  let url: URL;
  try {
    url = new URL(href, location.href);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:') return null;
  if (url.origin === location.origin) return null;
  return url.href.length <= 2048 ? url.href : null;
}
