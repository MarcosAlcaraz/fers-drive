/**
 * Actividad reciente del usuario en este dispositivo (change 12): qué archivos abrió o subió. Se
 * guarda solo en local y cifrada con K_local (ver `localVault.ts`), nunca en el servidor: así el
 * servidor no aprende qué abre el usuario más allá de las descargas que ya ve. No se sincroniza
 * entre dispositivos (decisión D-027).
 */
import type { LocalVault } from './localVault';

export type ActivityKind = 'open' | 'upload';

export interface ActivityEvent {
  id: string;
  at: number;
  kind: ActivityKind;
}

/** Tope de entradas guardadas (las más recientes). */
export const ACTIVITY_MAX = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class RecentActivity {
  private readonly events = new Map<string, ActivityEvent>();
  private readonly listeners = new Set<() => void>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private loaded: Promise<void> | null = null;

  constructor(
    private readonly vault: LocalVault | null,
    private readonly saveDelayMs = 1000,
  ) {}

  /** Carga lo guardado (una vez). Los eventos registrados antes se conservan. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      const raw = (await this.vault?.load('recent').catch(() => null)) as {
        v?: unknown;
        events?: unknown;
      } | null;
      if (!raw || raw.v !== 1 || !Array.isArray(raw.events)) return;
      for (const e of raw.events as unknown[]) {
        if (!Array.isArray(e)) continue;
        const [id, at, kind] = e as [unknown, unknown, unknown];
        if (typeof id !== 'string' || !UUID.test(id)) continue;
        if (typeof at !== 'number' || !Number.isFinite(at)) continue;
        if (kind !== 'open' && kind !== 'upload') continue;
        const prev = this.events.get(id);
        if (!prev || prev.at < at) this.events.set(id, { id, at, kind });
      }
      this.trim();
      this.emit();
    })();
    return this.loaded;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  record(id: string, kind: ActivityKind, at = Date.now()): void {
    this.events.set(id, { id, at, kind });
    this.trim();
    this.emit();
    this.scheduleSave();
  }

  get(id: string): ActivityEvent | undefined {
    return this.events.get(id);
  }

  list(): ActivityEvent[] {
    return [...this.events.values()].sort((a, b) => b.at - a.at);
  }

  /** Olvida elementos que ya no existen (tras sincronizar). */
  prune(exists: (id: string) => boolean): void {
    let changed = false;
    for (const id of this.events.keys()) {
      if (!exists(id)) {
        this.events.delete(id);
        changed = true;
      }
    }
    if (changed) this.scheduleSave();
  }

  private trim(): void {
    if (this.events.size <= ACTIVITY_MAX) return;
    const keep = this.list().slice(0, ACTIVITY_MAX);
    this.events.clear();
    for (const e of keep) this.events.set(e.id, e);
  }

  private scheduleSave(): void {
    if (!this.vault || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.flush();
    }, this.saveDelayMs);
  }

  async flush(): Promise<void> {
    if (!this.vault) return;
    await this.load();
    const events = this.list().map((e) => [e.id, e.at, e.kind]);
    await this.vault.save('recent', { v: 1, events }).catch(() => undefined);
  }

  dispose(): void {
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.listeners.clear();
  }
}
