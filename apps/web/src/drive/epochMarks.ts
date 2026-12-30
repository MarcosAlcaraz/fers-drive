/**
 * Marcas locales de epoch (D-032, revisión del PR #20, M2): la mayor epoch con la que este
 * dispositivo abrió de verdad cada nodo propio y cada grant recibido. La epoch va en el AAD del sobre
 * (o en la firma del grant), así que el servidor no puede inflarla; una menor después es una
 * reversión. Complementan los suelos del llavero: cubren las pestañas y dispositivos que vieron la
 * epoch nueva aunque el servidor les sirva un llavero de antes.
 *
 * Se guardan en `localStorage` (`fd.epochs.<cuenta>`), compartido por las pestañas del navegador:
 * solo ids de nodos y grants, que el servidor ya conoce, y números. Ajustes permite olvidarlas tras
 * restaurar un respaldo de la BD (`forgetRollbackReferences`, D-032).
 */

const PREFIX = 'fd.epochs.';
const GONE_PREFIX = 'fd.gone.';
/** Tope de lo quitado que se recuerda (el de `gone` en el llavero). */
const MAX_GONE = 5000;
/** Tope de entradas (las de epoch 0 no se guardan: no protegen nada). */
const MAX_ENTRIES = 200_000;

interface Stored {
  n: Record<string, number>;
  g: Record<string, number>;
}

/** De qué carpeta y epoch era un enlace o una solicitud que se quitó desde aquí. */
interface GoneMark {
  node: string;
  epoch: number;
  /** El usuario eliminó esa carpeta para siempre desde este navegador. */
  purged?: true;
}

function storage(): Storage | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

function read(ns: string): Stored {
  try {
    const raw = storage()?.getItem(PREFIX + ns);
    const v = raw ? (JSON.parse(raw) as Partial<Stored>) : {};
    return { n: clean(v.n), g: clean(v.g) };
  } catch {
    return { n: {}, g: {} };
  }
}

function clean(value: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!value || typeof value !== 'object') return out;
  for (const [k, e] of Object.entries(value as Record<string, unknown>)) {
    if (typeof e === 'number' && Number.isSafeInteger(e) && e > 0) out[k] = e;
  }
  return out;
}

function readGone(ns: string): Map<string, GoneMark> {
  const out = new Map<string, GoneMark>();
  try {
    const v = JSON.parse(storage()?.getItem(GONE_PREFIX + ns) ?? '{}') as Record<string, unknown>;
    for (const [id, m] of Object.entries(v ?? {})) {
      const { node, epoch, purged } = (m ?? {}) as Partial<GoneMark>;
      if (typeof node === 'string' && Number.isSafeInteger(epoch) && epoch! >= 0) {
        out.set(id, { node, epoch: epoch!, ...(purged === true ? { purged } : {}) });
      }
    }
  } catch {
    // Dañado o sin almacenamiento: lo que no conste sigue protegido en el llavero.
  }
  return out;
}

export class EpochMarks {
  private ns: string | null = null;
  private nodes = new Map<string, number>();
  private grants = new Map<string, number>();
  /** Lo quitado en esta sesión (por si no hay almacenamiento). */
  private gone = new Map<string, GoneMark>();
  private dirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;

  /** Cuenta a la que pertenecen (id de su raíz); vuelve a leer lo que guardaron otras pestañas. */
  bind(ns: string): void {
    if (this.ns !== ns) {
      this.flush();
      this.ns = ns;
      this.nodes = new Map();
      this.grants = new Map();
      this.gone = new Map();
    }
    const stored = read(ns);
    for (const [k, e] of Object.entries(stored.n)) this.raise(this.nodes, k, e, false);
    for (const [k, e] of Object.entries(stored.g)) this.raise(this.grants, k, e, false);
  }

  node(id: string): number {
    return this.nodes.get(id) ?? 0;
  }

  grant(id: string): number {
    return this.grants.get(id) ?? 0;
  }

  raiseNode(id: string, epoch: number): void {
    this.raise(this.nodes, id, epoch, true);
  }

  raiseGrant(id: string, epoch: number): void {
    this.raise(this.grants, id, epoch, true);
  }

  /**
   * Se quitó desde aquí un enlace o una solicitud de `node`. Su copia va atada a `epoch`: con una
   * mayor ya no abre. El llavero solo guarda los ids, así que esto queda en este navegador.
   */
  rememberGone(id: string, node: string, epoch: number): void {
    this.gone.set(id, { node, epoch });
    const s = storage();
    if (!this.ns || !s) return;
    const all = readGone(this.ns);
    all.delete(id);
    all.set(id, { node, epoch });
    for (const old of all.keys()) {
      if (all.size <= MAX_GONE) break;
      all.delete(old);
    }
    try {
      s.setItem(GONE_PREFIX + this.ns, JSON.stringify(Object.fromEntries(all)));
    } catch {
      // Lleno o sin permiso: en memoria durante la sesión.
    }
  }

  /** Lo quitado desde este navegador (también en otras pestañas), por id. */
  goneMarks(): Map<string, GoneMark> {
    const out = this.ns ? readGone(this.ns) : new Map<string, GoneMark>();
    for (const [id, m] of this.gone) {
      out.set(id, m.purged || !out.get(id)?.purged ? m : { ...m, purged: true });
    }
    return out;
  }

  /** Olvida las de nodos purgados y grants abandonados por decisión del usuario. */
  forget(nodeIds: readonly string[], grantIds: readonly string[]): void {
    for (const id of nodeIds) this.nodes.delete(id);
    for (const id of grantIds) this.grants.delete(id);
    const purged = new Set(nodeIds);
    const all = this.goneMarks();
    for (const [id, m] of all) {
      if (purged.has(m.node)) this.gone.set(id, { ...m, purged: true });
    }
    const s = storage();
    if (!this.ns || !s) return;
    if (purged.size > 0 && all.size > 0) {
      try {
        s.setItem(GONE_PREFIX + this.ns, JSON.stringify(Object.fromEntries(this.goneMarks())));
      } catch {
        // Sin sitio: en memoria durante la sesión.
      }
    }
    const stored = read(this.ns);
    for (const id of nodeIds) delete stored.n[id];
    for (const id of grantIds) delete stored.g[id];
    try {
      s.setItem(PREFIX + this.ns, JSON.stringify(stored));
    } catch {
      // Sin almacenamiento: quedan en memoria.
    }
  }

  private raise(map: Map<string, number>, id: string, epoch: number, persist: boolean): void {
    if (!(epoch > (map.get(id) ?? 0))) return;
    if (!map.has(id) && this.nodes.size + this.grants.size >= MAX_ENTRIES) return;
    map.set(id, epoch);
    if (!persist) return;
    this.dirty = true;
    if (!this.timer) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.flush();
      }, 500);
    }
  }

  /** Escribe en `localStorage`, combinando con lo de otras pestañas (siempre el máximo). */
  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const s = storage();
    if (!this.dirty || !this.ns || !s) return;
    this.dirty = false;
    const stored = read(this.ns);
    for (const [k, e] of this.nodes) if (e > (stored.n[k] ?? 0)) stored.n[k] = e;
    for (const [k, e] of this.grants) if (e > (stored.g[k] ?? 0)) stored.g[k] = e;
    try {
      s.setItem(PREFIX + this.ns, JSON.stringify(stored));
    } catch {
      // Lleno o sin permiso: siguen en memoria durante la sesión.
    }
  }
}

/**
 * Olvida las referencias anti-reversión de este navegador: las marcas de epoch y el contador del
 * llavero visto (`fd.prefsCounter.*`, A2). Solo para después de restaurar un respaldo de la BD
 * (D-032): ahí las epochs y el llavero vuelven atrás de verdad y, sin esto, lo afectado queda
 * bloqueado con `key_rollback`/`keyring_rollback`. Ajustes lo pide con confirmación explícita.
 */
export function forgetRollbackReferences(): void {
  const s = storage();
  if (!s) return;
  for (const key of Object.keys(s)) {
    if ([PREFIX, GONE_PREFIX, 'fd.prefsCounter.'].some((p) => key.startsWith(p))) {
      s.removeItem(key);
    }
  }
}
