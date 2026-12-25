import {
  type AccessModeState,
  type MaintenanceMessage,
  accessModeStateSchema,
} from '@fers-drive/shared';
import type { FastifyRequest } from 'fastify';
import { HttpError } from './http.js';
import type { SettingsStore } from './settings.js';

export const ACCESS_MODE_SETTING_KEY = 'access_mode';

const OPEN: AccessModeState = { mode: 'open', message: null, since: null };

/**
 * Modo «solo admin» (change 15): un interruptor para cerrar rápido la instancia a los testers sin
 * reiniciar nada. Se guarda en `instance_settings` y se cachea en memoria: el panel lo cambia al
 * momento y la CLI (otro proceso) en como mucho `refreshMs`.
 */
export class AccessModeStore {
  private state: AccessModeState = OPEN;
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly refreshHooks: Array<() => Promise<void>> = [];

  constructor(
    private readonly settings: SettingsStore,
    private readonly now: () => number = Date.now,
  ) {}

  get current(): AccessModeState {
    return this.state;
  }

  get adminOnly(): boolean {
    return this.state.mode === 'admin_only';
  }

  async load(): Promise<AccessModeState> {
    const parsed = accessModeStateSchema.safeParse(
      await this.settings.get(ACCESS_MODE_SETTING_KEY),
    );
    this.state = parsed.success ? parsed.data : OPEN;
    return this.state;
  }

  async set(
    mode: AccessModeState['mode'],
    message: MaintenanceMessage | null,
  ): Promise<AccessModeState> {
    const next: AccessModeState = {
      mode,
      message: message && (message.es || message.en) ? message : null,
      since: new Date(this.now()).toISOString(),
    };
    await this.settings.set(ACCESS_MODE_SETTING_KEY, next);
    this.state = next;
    return next;
  }

  /** Algo más que releer en cada refresco (p. ej. la petición de desbloqueo de la CLI). */
  onRefresh(hook: () => Promise<void>): void {
    this.refreshHooks.push(hook);
  }

  /** Relee el modo y ejecuta los ganchos (lo hace el temporizador; público para las pruebas). */
  async refresh(): Promise<void> {
    await this.load().catch(() => undefined);
    for (const hook of this.refreshHooks) await hook().catch(() => undefined);
  }

  start(refreshMs: number): void {
    if (refreshMs <= 0 || this.timer) return;
    this.timer = setInterval(() => void this.refresh(), refreshMs);
    this.timer.unref();
  }

  close(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Error que recibe quien no es admin mientras el modo está activo. */
  error(): HttpError {
    return new HttpError(503, 'maintenance', { message: this.state.message });
  }

  /** Lanza el error si el modo está activo y el usuario no es admin. */
  assertAllowed(role: string | null | undefined): void {
    if (this.adminOnly && role !== 'admin') throw this.error();
  }
}

/** Rutas sin sesión que siguen respondiendo en modo «solo admin» (las demás comprueban el rol). */
const ALWAYS_OPEN = new Set([
  'GET /api/health',
  'GET /api/instance',
  'GET /api/auth/config',
  'GET /api/notice',
  'GET /api/about',
  'POST /api/auth/prelogin',
  'POST /api/auth/logout',
]);

/**
 * Decide en el `onRequest` (con la sesión ya resuelta) si la petición se corta por el modo
 * «solo admin»: cualquier sesión que no sea de un admin y todas las rutas públicas de enlaces y
 * solicitudes. Login, recuperación y enlaces de alta lo comprueban dentro de la ruta, después de
 * validar la credencial (no revelan quién es admin a quien no la tiene).
 */
export function enforceAccessMode(store: AccessModeStore, request: FastifyRequest): void {
  if (!store.adminOnly) return;
  // Patrón de la ruta encontrada, nunca la URL cruda: find-my-way decodifica la ruta, así que
  // `/%61pi/nodes` llega al manejador de `/api/nodes` aunque la URL no empiece por `/api/` (M1).
  // Sin ruta (404) no hay nada que proteger.
  const path = request.routeOptions.url ?? '';
  if (!path.startsWith('/api/')) return;
  if (ALWAYS_OPEN.has(`${request.method} ${path}`)) return;
  if (request.auth) {
    store.assertAllowed(request.auth.user.role);
    return;
  }
  if (path.startsWith('/api/public/')) throw store.error();
}
