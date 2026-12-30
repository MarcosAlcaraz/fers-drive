/**
 * Árbol de «Mi unidad» en el hilo principal (change 04). Sincroniza con `GET /api/sync` y
 * descifra nombres en el worker: aquí solo hay handles opacos de NK, sobres y nombres en claro
 * (que nunca salen del navegador). El explorador (change 06) lee de aquí con cachés síncronas
 * (`peekName`, `peekMeta`) para no volver a descifrar en cada render.
 */
import {
  type FileVersion,
  type IncomingShare,
  type KeysResponse,
  type NodeSharesResponse,
  type OutgoingShare,
  type OwnerFileRequest,
  type OwnerLink,
  type PublicIdentity,
  type RotationPlan,
  type ShareRole,
  type SharedTreeResponse,
  type SyncNode,
  type SyncResponse,
  type Usage,
  type AcceptImportResponse,
  type ImportJob,
  IMPORT_ACCEPT_BATCH,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { ApiError, api, get, post } from '../api';
import type { KeyHandle, NkOrigin, VersionInfo } from '../crypto/protocol';
import { getCrypto } from '../crypto/instance';
import { EpochMarks } from './epochMarks';
import {
  GONE_MAX,
  type GrantRecord,
  type ImportAnchor,
  Keyring,
  type TrustInfo,
  importAnchorOpen,
} from './keyring';

import { keepBothName, safeName } from './naming';

export { keepBothName, safeName };

const b = toBase64Url;

export interface DriveItem {
  id: string;
  parentId: string | null;
  type: SyncNode['type'];
  name: string | null;
  starred: boolean;
  trashed: boolean;
}

/** Tope de seguridad de los recorridos de padres en el cliente. */
const MAX_WALK = 4096;
/** Pasadas máximas de una aceptación de importación (≥ profundidad máxima de la fuente). */
const IMPORT_ACCEPT_ROUNDS = 256;
/** Nodos máximos que se aceptan en una pasada. */
const IMPORT_ACCEPT_ROUND_MAX = 20_000;

/** Un nodo importado listo para aceptar (cuerpo de `POST /api/admin/imports/:id/accept`). */
interface AcceptItem {
  id: string;
  keyEpoch: number;
  parentKeyEpoch: number;
  wrappedKey: string;
  encMeta: string;
  versions: { id: string; wrappedCvk: string }[];
}

export function newId(): string {
  return crypto.randomUUID();
}

/** Metadatos descifrados de la versión vigente de un archivo. */
export interface FileMeta extends VersionInfo {
  versionId: string;
  versionCreatedAt: string;
}

/** Grant recibido tal como lo usa la web (change 10). */
export interface ReceivedShare extends IncomingShare {
  /** Cae dentro de otro grant recibido (no se lista arriba en «Compartido conmigo»). */
  nested: boolean;
  /** Estado de las claves del propietario en el llavero; `changed` bloquea el grant. */
  trust: TrustInfo;
}

/** Grant que una rotación no mantuvo, y por qué (Baja 3: la web lo muestra tal cual). */
export interface DroppedGrant {
  shareId: string;
  username: string;
  nodeId: string;
  /** `identity`: alguna de sus dos claves no es la fijada en el llavero (o no va bien firmada). */
  reason: 'identity' | 'signature' | 'epoch' | 'revoked' | 'undecryptable' | 'quarantined';
}

/** Algo que no se puede descifrar al rotar y lo que le pasaría si el dueño sigue. */
export interface UnreadableItem {
  id: string;
  /** Último nombre que se pudo leer aquí. */
  name: string | null;
  /** Carpetas desde «Mi unidad» (sin ella); `null` en las que tampoco se lean. */
  path: (string | null)[];
  folder: boolean;
  /** Va a la papelera con lo que lleva dentro; si no, se queda donde está con el nombre `rename`. */
  apart: boolean;
  inside: string[];
  rename: string | null;
}

/** ¿Es la misma lista que se enseñó? Lo que pasaría y también los nombres y las rutas. */
function sameUnreadable(a: readonly UnreadableItem[], b: readonly UnreadableItem[]): boolean {
  const key = (list: readonly UnreadableItem[]) =>
    JSON.stringify(
      list
        .map((u) =>
          JSON.stringify([u.id, u.apart, [...u.inside].sort(), u.name, u.path, u.folder, u.rename]),
        )
        .sort(),
    );
  return key(a) === key(b);
}

/** Opciones de un enlace público (change 11). */
export interface LinkOptions {
  password?: string | null;
  expiresAt?: string | null;
  maxDownloads?: number | null;
}

/** Opciones de una solicitud de archivos (change 11). */
export interface RequestOptions {
  title: string;
  askName: boolean;
  expiresAt: string;
  maxFiles: number;
  maxBytes: number;
}

/** URL pública: el secreto va en el fragmento, que el navegador nunca envía al servidor. */
export function publicUrl(kind: 's' | 'r', id: string, fragment: string): string {
  return `${window.location.origin}/${kind}/${id}#${fragment}`;
}

export interface PendingRotationsResult {
  done: number;
  /** Las marca el servidor, sin intención local: el dueño decide. */
  unconfirmed: string[];
  /** Intención local sobre algo que el servidor ya no muestra (se conserva). */
  missing: string[];
  failed: { id: string; code: string }[];
  dropped: DroppedGrant[];
}

/** Error con código para los mensajes de la web. */
function kdfWire(k: { memKiB: number; iterations: number; salt: Uint8Array }) {
  return {
    alg: 'argon2id13' as const,
    memKiB: k.memKiB,
    iterations: k.iterations,
    parallelism: 1 as const,
    salt: b(k.salt),
  };
}

function coded(code: string): Error {
  return Object.assign(new Error(code), { code });
}

/**
 * Map/Set que avisan de cada cambio: el camino de claves (`keyPath`) depende de ellos y se guarda
 * en memoria solo mientras no cambien (D-032).
 */
class TrackedMap<K, V> extends Map<K, V> {
  onChange: () => void = () => undefined;
  override set(key: K, value: V): this {
    this.onChange();
    return super.set(key, value);
  }
  override delete(key: K): boolean {
    this.onChange();
    return super.delete(key);
  }
  override clear(): void {
    this.onChange();
    super.clear();
  }
}

class TrackedSet<T> extends Set<T> {
  onChange: () => void = () => undefined;
  override add(value: T): this {
    this.onChange();
    return super.add(value);
  }
  override delete(value: T): boolean {
    this.onChange();
    return super.delete(value);
  }
  override clear(): void {
    this.onChange();
    super.clear();
  }
}

export class DriveStore {
  /** Versión del estado del que depende el camino de claves (cambia con cada modificación). */
  private stateVersion = 0;
  private readonly bump = (): void => {
    this.stateVersion++;
  };
  private tracked<T extends TrackedMap<unknown, unknown> | TrackedSet<unknown>>(c: T): T {
    c.onChange = this.bump;
    return c;
  }
  readonly nodes = this.tracked(new TrackedMap<string, SyncNode>());
  private rootIdValue: string | null = null;
  get rootId(): string | null {
    return this.rootIdValue;
  }
  set rootId(id: string | null) {
    this.bump();
    this.rootIdValue = id;
  }
  /** Llavero de contactos (claves públicas fijadas, cifrado en `enc_prefs`). */
  readonly keyring = new Keyring();
  /** Grants recibidos por id. */
  readonly received = this.tracked(new TrackedMap<string, ReceivedShare>());
  /** Nodo raíz de un grant recibido → id del grant. */
  private readonly grantByNode = this.tracked(new TrackedMap<string, string>());
  /** Nodos de otros propietarios (compartidos conmigo). */
  private readonly foreign = this.tracked(new TrackedSet<string>());
  private since = 0;
  private readonly keys = new Map<string, Promise<KeyHandle>>();
  private readonly names = new Map<string, Promise<string | null>>();
  /** Remitente declarado en `enc_meta` por quien subió el archivo a una solicitud (B4). */
  private readonly senders = new Map<string, { path: string; sender: string }>();
  private readonly resolvedNames = new Map<string, string | null>();
  /** Último nombre descifrado de cada nodo (se muestra mientras se descifra el sobre nuevo). */
  private readonly lastNames = new Map<string, { path: string; name: string | null }>();
  /** Mayor epoch abierta por este dispositivo de cada nodo propio y grant (D-032, M2). */
  readonly epochMarks = new EpochMarks();
  private readonly metas = new Map<string, Promise<FileMeta | null>>();
  private readonly resolvedMetas = new Map<string, FileMeta | null>();
  private batchDepth = 0;
  private readonly listeners = new Set<() => void>();
  /** Solicitudes de archivos propias (change 11), por id. */
  readonly fileRequests = this.tracked(new TrackedMap<string, OwnerFileRequest>());
  /** sk_req abiertas (handle en el worker) por solicitud y copia del dueño. */
  private readonly requestKeys = new Map<
    string,
    Promise<{ req: KeyHandle; fragment: string; title: string | null }>
  >();
  private adopting = false;
  /** Solicitudes que se están borrando: ya constan en `gone`, pero aún se acepta lo recibido. */
  private readonly deleting = new Set<string>();
  /** Último nombre enseñado de algo ilegible: la misma lista no cambia por volver a mirarla. */
  private readonly shownNames = new Map<string, { path: string; name: string }>();
  private droppedListener: ((dropped: DroppedGrant[]) => void) | null = null;
  private unreported: DroppedGrant[] = [];

  /**
   * Accesos que descartó una rotación que nadie pidió por su nombre (mover, restaurar, completar una
   * pendiente antes de escribir) o que falló después de aplicarse. Los de antes de escuchar, al
   * empezar.
   */
  onDropped(fn: (dropped: DroppedGrant[]) => void): () => void {
    this.droppedListener = fn;
    this.reportDropped(this.unreported.splice(0));
    return () => {
      if (this.droppedListener === fn) this.droppedListener = null;
    };
  }

  private reportDropped(dropped: DroppedGrant[]): void {
    if (dropped.length === 0) return;
    if (this.droppedListener) this.droppedListener(dropped);
    else this.unreported.push(...dropped);
  }

  /** Enlace o solicitud que se quitó desde esta cuenta (salvo la que se está borrando ahora). */
  private async goneIds(): Promise<Set<string>> {
    const gone = await this.keyring.goneIds();
    for (const id of this.deleting) gone.delete(id);
    return gone;
  }

  /** Avisos de cambios del árbol (sincronización hecha). */
  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  /** Agrupa varias operaciones con una sola sincronización al final (selección múltiple). */
  async batch<T>(fn: () => Promise<T>): Promise<T> {
    this.batchDepth++;
    try {
      return await fn();
    } finally {
      this.batchDepth--;
      if (this.batchDepth === 0) await this.sync().catch(() => undefined);
    }
  }

  private async afterChange(): Promise<void> {
    if (this.batchDepth === 0) await this.sync();
  }

  private syncing: Promise<void> | null = null;
  private nextSync: Promise<void> | null = null;

  /**
   * Trae los cambios desde la última sincronización (todas las páginas). De una en una: dos a la vez
   * podrían aplicar tarde una respuesta antigua y hacer retroceder el árbol y el cursor. Quien llega con
   * una en marcha comparte la siguiente, que ya ve lo que acaba de cambiar.
   */
  sync(): Promise<void> {
    if (!this.syncing) {
      this.syncing = this.runSync().finally(() => {
        this.syncing = null;
      });
      return this.syncing;
    }
    this.nextSync ??= this.syncing
      .catch(() => undefined)
      .then(() => {
        this.nextSync = null;
        return this.sync();
      });
    return this.nextSync;
  }

  private async runSync(): Promise<void> {
    if (!this.rootId) {
      const keys = await get<KeysResponse>('/api/me/keys');
      this.rootId = keys.root?.id ?? null;
    }
    if (this.rootId) this.epochMarks.bind(this.rootId);
    for (;;) {
      const page = await get<SyncResponse>(`/api/sync?since=${this.since}&limit=1000`);
      for (const node of page.nodes) this.nodes.set(node.id, node);
      for (const t of page.tombstones) this.nodes.delete(t.id);
      this.since = page.nextSince;
      if (page.prefsVersion !== undefined) this.keyring.noteVersion(page.prefsVersion);
      if (!page.hasMore) break;
    }
    // Lo compartido conmigo no impide ver lo propio si falla.
    await this.syncShared().catch(() => undefined);
    await get<OwnerFileRequest[]>('/api/requests').then(
      (list) => {
        this.fileRequests.clear();
        for (const r of list) this.fileRequests.set(r.id, r);
      },
      () => undefined,
    );
    // Rotaciones que el servidor marca (defensa en profundidad: lo que manda es la intención local).
    await get<{ nodeIds: string[] }>('/api/rotations/pending').then(
      (r) => {
        this.serverPending = new Set(r.nodeIds);
      },
      () => undefined,
    );
    this.pruneCaches();
    this.emit();
    // Archivos recibidos por solicitudes: se aceptan (NK re-envuelta por la carpeta) en segundo
    // plano; mientras, se abren con sk_req.
    if (!this.adopting && this.pendingReceived().length > 0) void this.adoptPending();
  }

  /**
   * Grants recibidos y sus árboles (completos: no hay sincronización incremental de lo compartido,
   * documentado en el design del change 10). Las claves del propietario se comprueban contra el
   * llavero (A2): un dueño nuevo NO se fija solo; su grant queda «pendiente de aceptar» (con su
   * huella) y no se abre ni se escribe en él hasta aceptarlo. Si cambiaron, queda bloqueado. Si el
   * llavero no es de fiar (reversión), no se abre nada.
   */
  async syncShared(): Promise<void> {
    const list = await get<(IncomingShare & { nested: boolean })[]>('/api/shares/received');
    const seen = new Set<string>();
    const received = new Map<string, ReceivedShare>();
    this.keyringError = null;
    try {
      // Siempre se relee si cambió (M2): otra pestaña u otro dispositivo pudo subir un suelo.
      await this.keyring.refresh();
    } catch (error) {
      this.keyringError = (error as { code?: string }).code ?? 'keyring_rollback';
    }
    // Nodos de cada grant, por separado: el `parentId` solo se acepta si el padre llegó en la
    // lista del MISMO grant (Media 4), nunca de otro grant ni de lo propio.
    const perGrant: { share: ReceivedShare; nodes: Map<string, SyncNode> }[] = [];
    for (const share of list) {
      let trust: TrustInfo;
      if (this.keyringError) {
        trust = { status: 'changed', fingerprint: '' };
      } else {
        try {
          trust = await this.keyring.check(share.owner);
        } catch {
          trust = { status: 'changed', fingerprint: '' };
        }
      }
      const entry = { ...share, trust };
      received.set(share.id, entry);
      if (trust.status !== 'pinned' && trust.status !== 'verified') continue;
      const nodes = new Map<string, SyncNode>();
      let after: string | undefined;
      for (;;) {
        const page = await get<SharedTreeResponse>(
          `/api/shares/received/${share.id}/nodes?limit=1000${after ? `&after=${after}` : ''}`,
        );
        for (const node of page.nodes) nodes.set(node.id, node);
        if (!page.hasMore || page.nodes.length === 0) break;
        after = page.nodes[page.nodes.length - 1]!.id;
      }
      perGrant.push({ share: entry, nodes });
    }
    // Por nodo: la copia de un grant donde su padre llegó en ese mismo grant (y del mismo dueño
    // que el grant propio del nodo, si es la raíz de otro); si no hay ninguna, sin padre.
    const chosen = new Map<string, SyncNode>();
    const rootGrant = new Map<string, ReceivedShare>();
    for (const { share } of perGrant) rootGrant.set(share.node.id, share);
    for (const { share, nodes } of perGrant) {
      for (const node of nodes.values()) {
        // Nunca se pisa un nodo propio (colgado de mi raíz) con uno «compartido».
        if (this.nodes.has(node.id) && !this.foreign.has(node.id) && this.isOwn(node.id)) continue;
        const nestedOwner = rootGrant.get(node.id)?.owner.id;
        const parentOk =
          node.id !== share.node.id &&
          node.parentId !== null &&
          nodes.has(node.parentId) &&
          (nestedOwner === undefined || nestedOwner === share.owner.id);
        if (parentOk) chosen.set(node.id, node);
        else if (!chosen.has(node.id)) chosen.set(node.id, { ...node, parentId: null });
        seen.add(node.id);
      }
    }
    for (const [id, node] of chosen) this.nodes.set(id, node);
    for (const id of this.foreign) if (!seen.has(id)) this.nodes.delete(id);
    this.foreign.clear();
    for (const id of seen) this.foreign.add(id);
    this.received.clear();
    this.grantByNode.clear();
    for (const [id, share] of received) {
      this.received.set(id, share);
      if (share.trust.status === 'pinned' || share.trust.status === 'verified') {
        this.grantByNode.set(share.node.id, id);
      }
    }
  }

  /** Nodos propios con una rotación pendiente según el servidor (última sincronización). */
  private serverPending = new Set<string>();

  /** Error del llavero (p. ej. `keyring_rollback`): lo compartido queda bloqueado. */
  keyringError: string | null = null;

  /** Grants de dueños aún no aceptados: se muestran con su huella para aceptarlos. */
  pendingShares(): ReceivedShare[] {
    return [...this.received.values()].filter((s) => s.trust.status === 'new');
  }

  /** Acepta (fija) las claves del dueño de un grant pendiente o con claves cambiadas. */
  async acceptOwner(share: ReceivedShare, verified = false): Promise<void> {
    const trust = await this.keyring.check(share.owner);
    await this.keyring.pin(share.owner, trust.fingerprint, verified);
    await this.sync();
  }

  /** ¿Cuelga de mi raíz? */
  private isOwn(id: string): boolean {
    const { chain, cycle } = this.ancestry(id);
    return !cycle && chain.length > 0 && chain[chain.length - 1]!.id === this.rootId;
  }

  /** ¿Es de otro propietario (compartido conmigo)? */
  isForeign(id: string): boolean {
    return this.foreign.has(id);
  }

  /**
   * Grants que se muestran en «Compartido conmigo»: los aceptados que no caen dentro de otro
   * recibido (tras cortar los `parentId`, son los que quedan como raíz).
   */
  sharedRoots(): SyncNode[] {
    return [...this.grantByNode.keys()].flatMap((id) => {
      const n = this.nodes.get(id);
      return n && n.parentId === null && this.foreign.has(id) ? [n] : [];
    });
  }

  /** Grants bloqueados porque las claves del propietario cambiaron. */
  blockedShares(): ReceivedShare[] {
    return [...this.received.values()].filter((s) => s.trust.status === 'changed');
  }

  /** Grant recibido cuyo nodo raíz es `id`. */
  receivedFor(id: string): ReceivedShare | undefined {
    const shareId = this.grantByNode.get(id);
    return shareId ? this.received.get(shareId) : undefined;
  }

  /**
   * Rol efectivo sobre un nodo: `owner` para lo propio; para lo compartido, el mayor de los grants
   * recibidos en el nodo y sus ancestros. El servidor aplica lo mismo; aquí solo decide qué mostrar.
   */
  role(id: string): 'owner' | ShareRole | null {
    if (!this.foreign.has(id)) return this.nodes.has(id) ? 'owner' : null;
    let role: ShareRole | null = null;
    for (const n of this.ancestry(id).chain) {
      const share = this.receivedFor(n.id);
      if (share?.role === 'editor') return 'editor';
      if (share) role = 'reader';
    }
    return role;
  }

  canWrite(id: string): boolean {
    const role = this.role(id);
    return role === 'owner' || role === 'editor';
  }

  /** Mover o tirar a la papelera: propietario, o editor por un grant de una carpeta superior. */
  canStructure(id: string): boolean {
    const node = this.nodes.get(id);
    if (!node || node.parentId === null) return false;
    if (!this.foreign.has(id)) return true;
    return this.ancestry(id)
      .chain.slice(1)
      .some((n) => this.receivedFor(n.id)?.role === 'editor');
  }

  /**
   * Propietario de un nodo compartido conmigo: el del grant propio del nodo (el más cercano en su
   * cadena, que es el que da su clave), no el del más alto (Media 4).
   */
  ownerOf(id: string): PublicIdentity | null {
    for (const n of this.ancestry(id).chain) {
      const share = this.receivedFor(n.id);
      if (share) return share.owner;
    }
    return null;
  }

  /** Raíz del grant recibido más alto que contiene `id` (para mover dentro de lo compartido). */
  sharedRootOf(id: string): string | null {
    let top: string | null = null;
    for (const n of this.ancestry(id).chain) if (this.receivedFor(n.id)) top = n.id;
    return top;
  }

  // --- Camino de claves (D-032) ----------------------------------------------------------------

  /**
   * Descriptor del camino de claves de UN nodo: todo lo que decide cómo se abre su NK. Origen
   * (propio, o el grant recibido más cercano), si es mi raíz, tipo, padre, forma de envolver y su
   * referencia, epoch y sobre; en la raíz de un grant recibido, el grant entero (id, rol, epoch,
   * sobre, firma y claves del dueño); y la fuente externa de la clave según `wrapKind`
   * (`wrapSource`). Las cachés de claves, nombres y metadatos se indexan por la cadena de estos
   * descriptores (`keyPath`): si el servidor cambia cualquiera de ellos, nada de lo que se abrió por
   * el camino anterior se reutiliza.
   */
  keyPathDescriptor(id: string): string | null {
    const n = this.nodes.get(id);
    if (!n) return null;
    const foreign = this.foreign.has(id);
    const parts: string[] = [
      foreign ? `f:${this.nearestGrant(id) ?? '-'}` : 'o',
      id === this.rootId ? 'root' : '-',
      n.type,
      n.parentId ?? '-',
      n.wrapKind,
      n.wrapRef ?? '-',
      String(n.keyEpoch),
      n.wrappedKey,
    ];
    const grant = foreign ? this.receivedFor(id) : undefined;
    if (grant) {
      parts.push(
        'g',
        grant.id,
        grant.role,
        String(grant.keyEpoch),
        grant.sealedKey,
        grant.signature,
        grant.owner.id,
        grant.owner.pkSign,
        grant.owner.pkEnc,
        grant.trust.status,
      );
    }
    parts.push(...this.wrapSource(n));
    return parts.join('|');
  }

  /**
   * De dónde sale la NK de un nodo envuelto por algo que no es su padre ni la MK. Un `wrapKind`
   * nuevo (p. ej. `sealed_import`) añade aquí los campos de su fuente.
   */
  private wrapSource(n: SyncNode): string[] {
    if (n.wrapKind === 'sealed_request') {
      const req = n.wrapRef ? this.fileRequests.get(n.wrapRef) : undefined;
      return req
        ? ['req', req.id, req.folderId, String(req.keyEpoch), req.ownerKey, req.pkReq]
        : ['req', '-'];
    }
    if (n.wrapKind === 'sealed_import') {
      // Change 17: la importación anotada en el llavero (raíz, destino, inicio, cierre) y la cadena
      // de carpetas hasta la raíz: moverlo, mover un ancestro o cerrar la importación cambia el
      // camino. Además `key()` vuelve a comprobar el ancla en cada uso (cierre por tiempo).
      const a = n.wrapRef ? this.keyring.peekImportAnchor(n.wrapRef) : undefined;
      const { chain, cycle } = this.ancestry(n.id);
      return a
        ? [
            'imp',
            a.id,
            a.root,
            a.dest,
            String(a.startedAt),
            a.closed ? 'closed' : 'open',
            cycle ? 'cycle' : chain.map((c) => c.id).join('/'),
          ]
        : ['imp', '-'];
    }
    return [];
  }

  /** ¿Se abre la NK de `id` con la de su padre? (Ni raíz, ni grant recibido, ni sobre sellado.) */
  private derivesFromParent(n: SyncNode): boolean {
    return (
      n.parentId !== null &&
      n.wrapKind === 'parent' &&
      !(this.foreign.has(n.id) && this.receivedFor(n.id))
    );
  }

  /** Generación de cada descriptor visto: cambia (y nunca se repite) si el descriptor cambia. */
  private readonly pathGen = new Map<string, { desc: string; gen: number }>();
  private pathCounter = 0;
  private pathMemo: { version: number; map: Map<string, string | null> } = {
    version: -1,
    map: new Map(),
  };

  /**
   * Camino de claves completo de `id`: las generaciones de su descriptor y de los de cada padre
   * del que se deriva su NK, hasta la raíz, el grant o el sobre sellado. Es la clave de las
   * cachés. `null` si el nodo no existe o hay un ciclo. `memo` evita recalcular en un lote.
   */
  keyPath(id: string, memo?: Map<string, string | null>, depth = 0): string | null {
    if (!memo) {
      // Sin lote: la memoria compartida, válida mientras no cambie nada de lo que se lee aquí.
      if (this.pathMemo.version !== this.stateVersion) {
        this.pathMemo = { version: this.stateVersion, map: new Map() };
      }
      memo = this.pathMemo.map;
    }
    if (memo.has(id)) return memo.get(id)!;
    const n = this.nodes.get(id);
    const desc = this.keyPathDescriptor(id);
    if (!n || desc === null || depth > MAX_WALK) return null;
    memo.set(id, null); // un ciclo de padres vuelve aquí y da null
    let entry = this.pathGen.get(id);
    if (entry?.desc !== desc) {
      entry = { desc, gen: ++this.pathCounter };
      this.pathGen.set(id, entry);
    }
    let path: string | null = String(entry.gen);
    if (this.derivesFromParent(n)) {
      const up = this.keyPath(n.parentId!, memo, depth + 1);
      path = up === null ? null : `${path}.${up}`;
    }
    memo.set(id, path);
    return path;
  }

  /** Raíz del grant recibido más cercano en la cadena de `id` (su NK sale de ese grant). */
  private nearestGrant(id: string): string | null {
    for (const a of this.ancestry(id).chain) {
      const g = this.receivedFor(a.id);
      if (g) return g.id;
    }
    return null;
  }

  /**
   * Origen que debe tener la NK de `id` en el worker (D-032): `own` para lo propio y
   * `grant:<id>` para lo recibido. Las operaciones que cifran lo exigen (`scope`).
   */
  scopeOf(id: string): NkOrigin {
    if (!this.foreign.has(id)) return 'own';
    return `grant:${this.nearestGrant(id) ?? '-'}`;
  }

  /**
   * Suelos de epoch (MEDIUM-1, D-032): un nodo propio por debajo de la epoch que esta cuenta
   * comprobó al rotarlo, o un grant por debajo de la mayor epoch vista de ese grant, es una
   * reversión del servidor (quizá compinchado con alguien revocado). Lanza `key_rollback`.
   * `peek` usa solo el llavero ya cargado (lecturas); las escrituras lo cargan antes.
   */
  private checkEpochFloor(id: string): void {
    const n = this.nodes.get(id);
    if (!n) return;
    if (!this.foreign.has(id)) {
      const floor = Math.max(this.keyring.epochFloor(id), this.epochMarks.node(id));
      if (n.keyEpoch < floor) throw coded('key_rollback');
      return;
    }
    const g = this.receivedFor(id);
    if (g) {
      const floor = Math.max(this.keyring.grantEpochFloor(g.id), this.epochMarks.grant(g.id));
      if (g.keyEpoch < floor) throw coded('key_rollback');
    }
    const floor = this.epochMarks.node(id);
    if (n.keyEpoch < floor) throw coded('key_rollback');
  }

  /** Suelos de toda la cadena de `id` con lo que ya se sabe (sin esperar). */
  private checkChainFloors(id: string): void {
    for (const n of this.ancestry(id).chain) this.checkEpochFloor(n.id);
  }

  /**
   * Antes de escribir: relee el llavero si cambió (M2) y comprueba los suelos de toda la cadena. Sin
   * llavero no se escribe (`keyring_*` o el error de red): sin él no se conocen los suelos.
   */
  private async assertEpochFloors(id: string): Promise<void> {
    await this.keyring.refresh();
    this.checkChainFloors(id);
  }

  /** Anota la epoch con la que se abrió de verdad una NK (AAD con epoch o grant firmado). */
  private markOpened(id: string, epoch: number): void {
    if (epoch > 0) this.epochMarks.raiseNode(id, epoch);
  }

  /** NK de un nodo en el worker: la raíz con la MK, el resto con la NK del padre. */
  key(id: string, seen: ReadonlySet<string> = new Set()): Promise<KeyHandle> {
    const node = this.nodes.get(id);
    if (!node) return Promise.reject(new Error('unknown node'));
    // Un servidor malicioso podría devolver un ciclo de padres: nunca recursión infinita.
    if (seen.has(id) || seen.size > MAX_WALK) return Promise.reject(new Error('tree cycle'));
    try {
      // Toda la cadena, también con la NK en caché (revisión del PR #20, M1).
      this.checkChainFloors(id);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    // D-032: la caché se indexa por el camino de claves completo, no solo por el sobre.
    const path = this.keyPath(id);
    if (path === null) return Promise.reject(new Error('tree cycle'));
    const cacheKey = `${id}#${path}`;
    // Sin llavero no se conocen sus suelos: se puede leer, pero no se guarda en caché (M1).
    const cacheable = this.keyring.loaded;
    let pending = cacheable ? this.keys.get(cacheKey) : undefined;
    if (!pending) {
      pending = (async () => {
        const foreign = this.foreign.has(id);
        const share = foreign ? this.receivedFor(id) : undefined;
        if (share) {
          // Raíz de un grant recibido: la NK llega sellada y firmada por el propietario.
          const { nk } = await getCrypto().call('openGrant', {
            grantId: share.id,
            nodeId: id,
            role: share.role,
            epoch: share.keyEpoch,
            sealed: fromBase64Url(share.sealedKey),
            signature: fromBase64Url(share.signature),
            ownerPkSign: fromBase64Url(share.owner.pkSign),
          });
          // Firmado por el dueño: desde ahora, una epoch menor de este grant es una reversión.
          if (share.keyEpoch > 0) this.epochMarks.raiseGrant(share.id, share.keyEpoch);
          if (share.keyEpoch > this.keyring.grantEpochFloor(share.id)) {
            void this.keyring.recordGrantEpoch(share.id, share.keyEpoch).catch(() => this.emit());
          }
          return nk;
        }
        if (node.wrapKind === 'sealed_import') {
          // Importación sin aceptar (change 17): NK sellada hacia mi pk_enc. Solo de una
          // importación que inicié yo (anotada en el llavero), abierta y con el nodo bajo su raíz:
          // el servidor no puede colar otra. El worker la marca como sellada (nunca cifra nada).
          if (foreign || !node.wrapRef || !(await this.openImportFor(id, node.wrapRef))) {
            throw new Error('no key path');
          }
          return (
            await getCrypto().call('openSealedImportNode', {
              nodeId: id,
              importId: node.wrapRef,
              sealed: fromBase64Url(node.wrappedKey),
            })
          ).nk;
        }
        if (node.wrapKind === 'sealed_request') {
          // Archivo de una solicitud sin aceptar (change 11): NK sellada hacia pk_req; solo el
          // dueño la abre, con su sk_req (copia cifrada con su MK). La solicitud debe ser de la
          // carpeta en la que está el archivo.
          // Solo archivos (una solicitud no crea otra cosa) de una solicitud viva (no borrada aquí).
          const req = node.wrapRef ? this.fileRequests.get(node.wrapRef) : undefined;
          if (foreign || node.type !== 'file' || !req || req.folderId !== node.parentId) {
            throw new Error('no key path');
          }
          const opened = await this.requestKey(req);
          return (
            await getCrypto().call('openSealedRequestNode', {
              req: opened.req,
              nodeId: id,
              requestId: req.id,
              sealed: fromBase64Url(node.wrappedKey),
            })
          ).nk;
        }
        if (node.parentId === null) {
          // Solo mi raíz se abre con la MK; un nodo recibido sin grant propio no tiene clave.
          if (foreign || id !== this.rootId || node.wrapKind !== 'master') {
            throw new Error('no key path');
          }
          return (
            await getCrypto().call('openRootKey', {
              nodeId: id,
              wrappedKey: fromBase64Url(node.wrappedKey),
            })
          ).nk;
        }
        // Cualquier otra forma de envolver (o `master` fuera de la raíz) no tiene camino aquí.
        if (node.wrapKind !== 'parent') throw new Error('no key path');
        // M1: la NK del padre sale del mismo origen (propio o el mismo árbol recibido).
        if (this.foreign.has(node.parentId) !== foreign) throw new Error('mixed key path');
        // Change 17: bajo un nodo importado sin aceptar (NK que conoce el servidor) no hay hijos
        // envueltos por el padre; uno así lo coló el servidor y no se usa (cuarentena).
        if (this.nodes.get(node.parentId)?.wrapKind === 'sealed_import') {
          throw new Error('no key path');
        }
        const parent = await this.key(node.parentId, new Set([...seen, id]));
        const { nk } = await getCrypto().call('unwrapNodeKey', {
          parent,
          childId: id,
          parentId: node.parentId,
          epoch: node.keyEpoch,
          wrapped: fromBase64Url(node.wrappedKey),
        });
        this.markOpened(id, node.keyEpoch);
        return nk;
      })();
      if (cacheable) {
        pending.catch(() => this.keys.delete(cacheKey));
        this.keys.set(cacheKey, pending);
      }
    }
    if (node.wrapKind === 'sealed_import') {
      // También con la NK en caché: la importación debe seguir abierta (cierre por tiempo o desde
      // otro dispositivo) y el nodo bajo su raíz.
      const cached = pending;
      return (async () => {
        if (!node.wrapRef || !(await this.openImportFor(id, node.wrapRef))) {
          throw new Error('no key path');
        }
        return cached;
      })();
    }
    return pending;
  }

  /**
   * Quita de las cachés lo abierto por caminos de claves que ya no son los vigentes (o de nodos que
   * ya no están). No hace falta para la seguridad (esas entradas ya no se alcanzan), solo para no
   * acumularlas.
   */
  private pruneCaches(): void {
    const memo = new Map<string, string | null>();
    const live = (k: string): string | null => {
      const id = k.slice(0, k.indexOf('#'));
      const path = this.keyPath(id, memo);
      return path === null ? null : `${id}#${path}`;
    };
    for (const k of this.keys.keys()) if (live(k) !== k) this.keys.delete(k);
    for (const map of [this.names, this.resolvedNames, this.metas, this.resolvedMetas]) {
      for (const k of map.keys()) {
        const prefix = live(k);
        if (prefix === null || !k.startsWith(`${prefix}:`)) map.delete(k);
      }
    }
    for (const id of this.pathGen.keys()) if (!this.nodes.has(id)) this.pathGen.delete(id);
  }

  /** Nombre descifrado (null si no se puede abrir: nunca se muestra el sobre). */
  name(id: string): Promise<string | null> {
    const node = this.nodes.get(id);
    if (!node) return Promise.resolve(null);
    const cacheKey = this.nameKey(id);
    if (cacheKey === null) return Promise.resolve(null);
    let pending = this.names.get(cacheKey);
    if (!pending) {
      pending = this.key(id)
        .then((nk) =>
          getCrypto().call('decryptNodeName', {
            nk,
            nodeId: id,
            encMeta: fromBase64Url(node.encMeta),
          }),
        )
        .then((r) => {
          // Texto libre del remitente (sin verificar): se enseña como tal, nunca como identidad.
          this.rememberSender(id, cacheKey, r.sender, r.name);
          return r.name;
        })
        .catch(() => null)
        .then((name) => {
          this.resolvedNames.set(cacheKey, name);
          this.lastNames.set(id, { path: this.pathOfKey(cacheKey), name });
          return name;
        });
      this.names.set(cacheKey, pending);
    }
    return pending;
  }

  /**
   * Nombres de muchos nodos a la vez (índice de búsqueda, change 12). Los hijos de una carpeta por
   * el camino normal de `key()` (envueltos por su padre, del mismo origen, sin grant propio) van en
   * una sola llamada al worker con la NK del padre; el resto (raíces, grants recibidos, archivos
   * de solicitudes) por `name()`, con las mismas reglas de siempre. Rellena las cachés de nombres.
   */
  async decryptNames(ids: readonly string[]): Promise<Map<string, string | null>> {
    const out = new Map<string, string | null>();
    const byParent = new Map<string, SyncNode[]>();
    const single: string[] = [];
    const memo = new Map<string, string | null>();
    for (const id of ids) {
      const node = this.nodes.get(id);
      if (!node) continue;
      const key = this.nameKey(id, memo);
      if (key === null) {
        out.set(id, null);
        continue;
      }
      const known = this.resolvedNames.get(key);
      if (known !== undefined) {
        out.set(id, known);
        continue;
      }
      const foreign = this.foreign.has(id);
      let floorOk = true;
      try {
        this.checkEpochFloor(id);
      } catch {
        floorOk = false;
      }
      // Por debajo de su suelo de epoch va por `name()`, que lo rechaza (D-032).
      const batchable =
        floorOk &&
        this.derivesFromParent(node) &&
        this.nodes.has(node.parentId!) &&
        this.foreign.has(node.parentId!) === foreign &&
        // Como en `key()`: bajo un nodo importado sin aceptar no hay hijos envueltos por el padre.
        this.nodes.get(node.parentId!)?.wrapKind !== 'sealed_import' &&
        !this.names.has(key);
      if (!batchable) {
        single.push(id);
        continue;
      }
      const group = byParent.get(node.parentId!);
      if (group) group.push(node);
      else byParent.set(node.parentId!, [node]);
    }
    const c = getCrypto();
    for (const [parentId, children] of byParent) {
      let parent: KeyHandle;
      try {
        parent = await this.key(parentId);
      } catch {
        for (const n of children) out.set(n.id, this.storeName(n, null, undefined, memo));
        continue;
      }
      const { names } = await c.call('decryptChildNames', {
        parent,
        parentId,
        children: children.map((n) => ({
          childId: n.id,
          epoch: n.keyEpoch,
          wrapped: fromBase64Url(n.wrappedKey),
          encMeta: fromBase64Url(n.encMeta),
        })),
      });
      children.forEach((n, i) => {
        const r = names[i] ?? null;
        out.set(n.id, this.storeName(n, r?.name ?? null, r?.sender, memo));
      });
    }
    await Promise.all(
      single.map(async (id) => {
        out.set(id, await this.name(id));
      }),
    );
    return out;
  }

  /**
   * Camino de claves del nombre de un nodo, para la huella del índice de búsqueda: origen (propio
   * o el grant recibido más cercano), padre, sobre de la NK, forma de envolver y epoch; en la raíz
   * de un grant, el grant entero (id, rol, sobre sellado, firma y claves del dueño). Si el servidor
   * mueve un nodo a otro árbol o cambia cómo se abre su NK, la huella cambia y el nombre se vuelve
   * a descifrar por `key()`/`name()` con sus reglas.
   */
  nameContext(id: string): string {
    // Los descriptores de toda la cadena de la que sale la NK (los mismos que `keyPath`, pero
    // estables entre sesiones: la huella se guarda en el índice local).
    const parts: string[] = [];
    const seen = new Set<string>();
    for (let n = this.nodes.get(id); n;) {
      if (seen.has(n.id) || seen.size > MAX_WALK) return '';
      seen.add(n.id);
      parts.push(this.keyPathDescriptor(n.id) ?? '');
      n = this.derivesFromParent(n) ? this.nodes.get(n.parentId!) : undefined;
    }
    return parts.join('<');
  }

  /** Guarda en las cachés un nombre descifrado fuera de `name()`. */
  private storeName(
    node: SyncNode,
    name: string | null,
    sender: string | undefined,
    memo?: Map<string, string | null>,
  ): string | null {
    const key = this.nameKey(node.id, memo);
    if (key === null) return null;
    this.rememberSender(node.id, key, sender, name);
    if (name !== null) this.markOpened(node.id, node.keyEpoch);
    this.resolvedNames.set(key, name);
    this.lastNames.set(node.id, { path: this.pathOfKey(key), name });
    this.names.set(key, Promise.resolve(name));
    return name;
  }

  /**
   * Nodos en la papelera (ellos o un ancestro) en una pasada O(n) con memoria; con un ciclo de
   * padres, por prudencia, sí. Para no recorrer la cadena de cada nodo con árboles grandes.
   */
  trashedSet(): Set<string> {
    const memo = new Map<string, boolean>();
    const visit = (start: string): boolean => {
      const path: string[] = [];
      const onPath = new Set<string>();
      let result = false;
      for (let id: string | null = start; id !== null;) {
        const known = memo.get(id);
        if (known !== undefined) {
          result = known;
          break;
        }
        const n = this.nodes.get(id);
        if (!n) break;
        if (onPath.has(id) || path.length > MAX_WALK) {
          result = true;
          break;
        }
        if (n.trashedAt) {
          result = true;
          memo.set(id, true);
          break;
        }
        path.push(id);
        onPath.add(id);
        id = n.parentId;
      }
      for (const id of path) memo.set(id, result);
      return result;
    };
    const out = new Set<string>();
    for (const id of this.nodes.keys()) if (visit(id)) out.add(id);
    return out;
  }

  /** Nombre del remitente que declaró quien subió el archivo por una solicitud (sin verificar). */
  senderOf(id: string): string | null {
    if (this.foreign.has(id)) return null;
    const s = this.senders.get(id);
    return s && s.path === this.keyPath(id) ? s.sender : null;
  }

  /** Camino de claves contenido en una clave de caché `id#camino:…`. */
  private pathOfKey(key: string): string {
    const start = key.indexOf('#') + 1;
    return key.slice(start, key.indexOf(':', start));
  }

  /** Remitente declarado (texto libre), ligado al camino con que se descifró (L5). */
  private rememberSender(
    id: string,
    key: string,
    sender: string | undefined,
    name: string | null,
  ): void {
    if (typeof sender === 'string' && sender.trim()) {
      this.senders.set(id, { path: this.pathOfKey(key), sender: sender.trim().slice(0, 200) });
    } else if (name !== null) {
      this.senders.delete(id);
    }
  }

  /** Clave de la caché de nombres: camino de claves completo (D-032) y sobre del nombre. */
  private nameKey(id: string, memo?: Map<string, string | null>): string | null {
    const node = this.nodes.get(id);
    const path = node ? this.keyPath(id, memo) : null;
    return node && path !== null ? `${id}#${path}:${node.encMeta}` : null;
  }

  /** Clave de la caché de metadatos: camino de claves completo (D-032) y versión vigente. */
  private metaKey(id: string): string | null {
    const node = this.nodes.get(id);
    if (!node || node.type !== 'file' || !node.currentVersionId) return null;
    const path = this.keyPath(id);
    return path === null ? null : `${id}#${path}:${node.currentVersionId}`;
  }

  /**
   * Nombre ya descifrado, sin esperar: `undefined` si aún no se ha pedido o está en curso, `null`
   * si no se puede descifrar.
   */
  peekName(id: string): string | null | undefined {
    const key = this.nameKey(id);
    return key === null ? null : this.resolvedNames.get(key);
  }

  /** Último nombre conocido (aunque el sobre haya cambiado después). */
  lastName(id: string): string | null | undefined {
    // Solo del mismo camino de claves (L5): un nombre abierto por otro camino no se enseña.
    const last = this.lastNames.get(id);
    return last && last.path === this.keyPath(id) ? last.name : undefined;
  }

  /**
   * Metadatos (`enc_vmeta`: tamaño exacto, mime, mtime) de la versión vigente. Abre la versión en
   * el worker y libera la CVK al momento. null si no se puede (sin versión, fallo).
   */
  meta(id: string): Promise<FileMeta | null> {
    const node = this.nodes.get(id);
    const cacheKey = this.metaKey(id);
    if (!node || cacheKey === null) return Promise.resolve(null);
    let pending = this.metas.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const version = await this.currentVersion(id);
        const epoch = this.nodes.get(id)?.keyEpoch ?? node.keyEpoch; // pudo sincronizar
        const c = getCrypto();
        const { cvk, meta } = await c.call('openVersion', {
          nk: await this.key(id),
          nodeId: id,
          versionId: version.id,
          blobId: version.blobId,
          epoch,
          wrappedCvk: fromBase64Url(version.wrappedCvk),
          encVmeta: fromBase64Url(version.encVmeta),
        });
        await c.call('releaseKey', { handle: cvk }).catch(() => undefined);
        return { ...meta, versionId: version.id, versionCreatedAt: version.createdAt };
      })()
        .catch(() => null)
        .then((m) => {
          this.resolvedMetas.set(cacheKey, m);
          return m;
        });
      this.metas.set(cacheKey, pending);
    }
    return pending;
  }

  peekMeta(id: string): FileMeta | null | undefined {
    const key = this.metaKey(id);
    return key === null ? null : this.resolvedMetas.get(key);
  }

  /** Todas las versiones completas de un archivo, de la más reciente a la más antigua. */
  versions(id: string): Promise<FileVersion[]> {
    return get<FileVersion[]>(`/api/nodes/${id}/versions`);
  }

  /** Uso y cuota del usuario según el servidor (incluye subidas en curso). */
  usageInfo(): Promise<Usage> {
    return get<Usage>('/api/me/usage');
  }

  /** Marca una versión antigua como vigente (el servidor mueve el puntero, sin claves). */
  async restoreVersion(id: string, versionId: string): Promise<void> {
    this.upsert(await post<SyncNode>(`/api/nodes/${id}/versions/${versionId}/restore`));
    this.emit();
  }

  /** Elimina una versión antigua (nunca la vigente). */
  async deleteVersion(id: string, versionId: string): Promise<void> {
    this.upsert(await api<SyncNode>('DELETE', `/api/nodes/${id}/versions/${versionId}`));
    this.emit();
  }

  /** Bytes cifrados de todos los nodos propios (incluida la papelera: cuentan para la cuota). */
  usage(): number {
    let total = 0;
    for (const n of this.nodes.values()) if (!this.foreign.has(n.id)) total += n.cipherBytes;
    return total;
  }

  /** Archivos visibles (fuera de la papelera) de todo el árbol. */
  allFiles(): SyncNode[] {
    return [...this.nodes.values()].filter(
      (n) => n.type === 'file' && n.currentVersionId !== null && !this.isTrashed(n.id),
    );
  }

  /** Elementos destacados fuera de la papelera. */
  starred(): SyncNode[] {
    return [...this.nodes.values()].filter(
      (n) =>
        n.starred &&
        // Lo propio sin la raíz; lo compartido conmigo también en su raíz (change 12).
        (n.parentId !== null || this.foreign.has(n.id)) &&
        (n.type === 'folder' || n.currentVersionId !== null) &&
        !this.isTrashed(n.id),
    );
  }

  /**
   * Cadena desde el nodo hacia la raíz (incluido el nodo). Se corta con un conjunto de visitados:
   * con un ciclo de padres (servidor malicioso o datos corruptos) devuelve `cycle: true`.
   */
  ancestry(id: string): { chain: SyncNode[]; cycle: boolean } {
    const chain: SyncNode[] = [];
    const seen = new Set<string>();
    for (let n = this.nodes.get(id); n; n = n.parentId ? this.nodes.get(n.parentId) : undefined) {
      if (seen.has(n.id) || seen.size > MAX_WALK) return { chain, cycle: true };
      seen.add(n.id);
      chain.push(n);
    }
    return { chain, cycle: false };
  }

  /** ¿Está el nodo, o algún ancestro, en la papelera? (Con un ciclo, por prudencia, sí.) */
  isTrashed(id: string): boolean {
    const { chain, cycle } = this.ancestry(id);
    return cycle || chain.some((n) => Boolean(n.trashedAt));
  }

  /**
   * Hijos visibles de una carpeta. Los archivos sin versión vigente (subida sin terminar) no se
   * listan: aparecen en la bandeja de subidas.
   */
  children(parentId: string): SyncNode[] {
    // M1: nunca mezclar lo propio con lo recibido bajo una misma carpeta.
    const foreign = this.foreign.has(parentId);
    return [...this.nodes.values()].filter(
      (n) =>
        n.parentId === parentId &&
        this.foreign.has(n.id) === foreign &&
        !n.trashedAt &&
        (n.type === 'folder' || n.currentVersionId !== null),
    );
  }

  /** Todos los hijos (incluidas subidas sin terminar), para detectar nombres duplicados. */
  allChildren(parentId: string): SyncNode[] {
    const foreign = this.foreign.has(parentId);
    return [...this.nodes.values()].filter(
      (n) => n.parentId === parentId && !n.trashedAt && this.foreign.has(n.id) === foreign,
    );
  }

  /** Nombres descifrados de los hijos de una carpeta → nodo. */
  async childNames(parentId: string): Promise<Map<string, SyncNode>> {
    const out = new Map<string, SyncNode>();
    for (const n of this.allChildren(parentId)) {
      const name = await this.name(n.id);
      if (name !== null && !out.has(name)) out.set(name, n);
    }
    return out;
  }

  /** Inserta o actualiza un nodo devuelto por la API (sin esperar a la siguiente sincronización). */
  upsert(node: SyncNode): void {
    // Lo creado dentro de una carpeta compartida conmigo es del propietario de esa carpeta.
    if (node.parentId && this.foreign.has(node.parentId)) this.foreign.add(node.id);
    this.nodes.set(node.id, node);
  }

  forget(id: string): void {
    this.nodes.delete(id);
  }

  /**
   * Versión vigente (completa) de un archivo, o una concreta con `versionId`. La vigente es la del
   * árbol, no la que el servidor marque aquí: si no coinciden (otro dispositivo la acaba de cambiar) se
   * sincroniza una vez, y si siguen sin coincidir no se abre una versión antigua como si fuera la actual.
   */
  async currentVersion(id: string, versionId?: string): Promise<FileVersion> {
    for (let attempt = 0; ; attempt++) {
      const versions = await get<FileVersion[]>(`/api/nodes/${id}/versions`);
      const found = versions.find((v) => (versionId ? v.id === versionId : v.current));
      if (!found) throw new ApiError(404, 'not_found');
      if (versionId || found.id === this.nodes.get(id)?.currentVersionId) return found;
      if (attempt > 0) throw new ApiError(409, 'version_changed');
      await this.sync();
    }
  }

  /** Subárbol visible (sin papelera) de una carpeta, con rutas relativas descifradas. */
  async walk(
    folderId: string,
    prefix = '',
    seen: Set<string> = new Set(),
  ): Promise<{ node: SyncNode; path: string }[]> {
    if (seen.has(folderId) || seen.size > MAX_WALK * 16) throw new Error('tree cycle');
    seen.add(folderId);
    const out: { node: SyncNode; path: string }[] = [];
    // Los nombres van cifrados: el servidor no puede impedir dos iguales en una carpeta. En una
    // ruta (zip) se desambiguan como «nombre (1).ext».
    const taken = new Set<string>();
    for (const child of this.children(folderId)) {
      const raw = safeName((await this.name(child.id)) ?? child.id);
      const name = taken.has(raw) ? keepBothName(raw, taken) : raw;
      taken.add(name);
      const path = prefix ? `${prefix}/${name}` : name;
      out.push({ node: child, path });
      if (child.type === 'folder') out.push(...(await this.walk(child.id, path, seen)));
    }
    return out;
  }

  /** Crea una carpeta y la añade al árbol local sin sincronizar todo (subidas de carpetas). */
  async createFolderQuick(parentId: string, name: string): Promise<SyncNode> {
    await this.ensureWritable(parentId);
    const id = newId();
    const r = await getCrypto().call('createChildNode', {
      parent: await this.key(parentId),
      parentId,
      childId: id,
      epoch: 0,
      name,
      scope: this.scopeOf(parentId),
    });
    try {
      const node = await post<SyncNode>('/api/nodes', {
        id,
        parentId,
        encMeta: b(r.encMeta),
        wrappedKey: b(r.wrappedKey),
        parentKeyEpoch: this.nodes.get(parentId)?.keyEpoch,
      });
      this.upsert(node);
      return node;
    } finally {
      await getCrypto()
        .call('releaseKey', { handle: r.nk })
        .catch(() => undefined);
    }
  }

  /**
   * Copia un archivo (D-018): nodo nuevo con NK nueva y nombre `name`, misma CVK re-envuelta para
   * la versión nueva, y el servidor copia el blob. Las carpetas se copian recorriéndolas.
   */
  async copy(id: string, parentId: string, name: string): Promise<SyncNode> {
    const node = this.nodes.get(id);
    if (!node) throw new Error('unknown node');
    if (node.type === 'folder') {
      const folder = await this.createFolderQuick(parentId, name);
      for (const child of this.children(id)) {
        await this.copy(child.id, folder.id, (await this.name(child.id)) ?? child.id);
      }
      return folder;
    }
    try {
      return await this.copyFile(id, parentId, name);
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'version_changed') throw error;
      // El origen cambió entre abrir su clave y copiarlo: una vez más, con la versión nueva.
      await this.sync();
      return this.copyFile(id, parentId, name);
    }
  }

  private async copyFile(id: string, parentId: string, name: string): Promise<SyncNode> {
    await this.ensureWritable(parentId);
    // La CVK de un archivo recibido sin aceptar la eligió otro (quizá el servidor): no se reutiliza
    // para una copia propia (D-032; el worker tampoco re-envuelve una CVK de origen sellado).
    this.assertAccepted(id);
    const version = await this.currentVersion(id);
    // Después de `currentVersion`, que puede sincronizar.
    const node = this.nodes.get(id);
    if (!node) throw new Error('unknown node');
    const crypto_ = getCrypto();
    const { cvk } = await crypto_.call('unwrapContentKey', {
      nk: await this.key(id),
      versionId: version.id,
      nodeId: id,
      epoch: node.keyEpoch,
      wrapped: fromBase64Url(version.wrappedCvk),
    });
    const newNodeId = newId();
    const versionId = newId();
    const scope = this.scopeOf(parentId);
    const child = await crypto_.call('createChildNode', {
      parent: await this.key(parentId),
      parentId,
      childId: newNodeId,
      epoch: 0,
      name,
      scope,
    });
    try {
      const { wrappedCvk } = await crypto_.call('rewrapContentKey', {
        cvk,
        nk: child.nk,
        versionId,
        nodeId: newNodeId,
        epoch: 0,
        scope,
      });
      const created = await post<SyncNode>(`/api/nodes/${id}/copy`, {
        id: newNodeId,
        parentId,
        encMeta: b(child.encMeta),
        wrappedKey: b(child.wrappedKey),
        versionId,
        wrappedCvk: b(wrappedCvk),
        parentKeyEpoch: this.nodes.get(parentId)?.keyEpoch,
        sourceVersionId: version.id,
      });
      this.upsert(created);
      return created;
    } finally {
      for (const handle of [cvk, child.nk]) {
        await crypto_.call('releaseKey', { handle }).catch(() => undefined);
      }
    }
  }

  /** Nodos puestos directamente en la papelera. */
  trashed(): SyncNode[] {
    return [...this.nodes.values()].filter((n) => n.trashedAt && !this.foreign.has(n.id));
  }

  /** Carpetas a las que se puede mover `id` (ni ella misma, ni su subárbol, ni la papelera). */
  moveTargets(id: string): SyncNode[] {
    const inside = (candidate: SyncNode): boolean => {
      const { chain, cycle } = this.ancestry(candidate.id);
      return cycle || chain.some((n) => n.id === id);
    };
    // Lo propio se mueve entre carpetas propias; lo compartido, dentro de su grant y donde se pueda
    // escribir (el servidor exige lo mismo).
    const foreign = this.foreign.has(id);
    const root = foreign ? this.sharedRootOf(id) : null;
    return [...this.nodes.values()].filter(
      (n) =>
        n.type === 'folder' &&
        this.foreign.has(n.id) === foreign &&
        (!foreign || (this.canWrite(n.id) && this.sharedRootOf(n.id) === root)) &&
        !inside(n) &&
        !this.isTrashed(n.id) &&
        n.id !== this.nodes.get(id)?.parentId,
    );
  }

  async createFolder(parentId: string, name: string): Promise<void> {
    if (!this.nodes.has(parentId)) throw new Error('unknown parent');
    await this.ensureWritable(parentId);
    const parent = this.nodes.get(parentId)!;
    const id = newId();
    const r = await getCrypto().call('createChildNode', {
      parent: await this.key(parentId),
      parentId,
      childId: id,
      epoch: 0,
      name,
      scope: this.scopeOf(parentId),
    });
    try {
      await post('/api/nodes', {
        id,
        parentId,
        encMeta: b(r.encMeta),
        wrappedKey: b(r.wrappedKey),
        parentKeyEpoch: parent.keyEpoch,
      });
    } finally {
      await getCrypto()
        .call('releaseKey', { handle: r.nk })
        .catch(() => undefined);
    }
    await this.afterChange();
  }

  async rename(id: string, name: string): Promise<void> {
    await this.ensureWritable(id);
    const { encMeta } = await getCrypto().call('encryptNodeName', {
      nk: await this.key(id),
      nodeId: id,
      name,
      scope: this.scopeOf(id),
    });
    await api('PATCH', `/api/nodes/${id}`, {
      encMeta: b(encMeta),
      keyEpoch: this.nodes.get(id)?.keyEpoch,
    });
    await this.afterChange();
  }

  private async rewrap(id: string, newParentId: string): Promise<string> {
    this.assertAccepted(id);
    // Nunca re-envolver una NK revertida, ni bajo un padre revertido (revisión del PR #20, M1).
    await this.assertEpochFloors(id);
    await this.assertEpochFloors(newParentId);
    const node = this.nodes.get(id)!;
    const scope = this.scopeOf(id);
    const parentScope = this.scopeOf(newParentId);
    // Mover nunca cambia de origen (M1): lo propio entre lo propio y lo recibido dentro del mismo
    // dueño (grants anidados del mismo dueño). El worker lo comprueba también con los handles.
    if (
      (scope === 'own') !== (parentScope === 'own') ||
      (scope !== 'own' && this.ownerOf(id)?.id !== this.ownerOf(newParentId)?.id)
    ) {
      throw coded('forbidden');
    }
    const { wrappedKey } = await getCrypto().call('rewrapNodeKey', {
      nk: await this.key(id),
      newParent: await this.key(newParentId),
      childId: id,
      newParentId,
      epoch: node.keyEpoch,
      scope,
      parentScope,
    });
    return b(wrappedKey);
  }

  async move(id: string, newParentId: string): Promise<void> {
    if (!this.nodes.has(id)) throw new Error('unknown node');
    await this.ensureWritable(id);
    await this.ensureWritable(newParentId);
    const patch = async () => {
      const node = this.nodes.get(id)!;
      await api('PATCH', `/api/nodes/${id}`, {
        parentId: newParentId,
        expectedParentId: node.parentId,
        wrappedKey: await this.rewrap(id, newParentId),
        keyEpoch: node.keyEpoch,
        parentKeyEpoch: this.nodes.get(newParentId)?.keyEpoch,
      });
    };
    if (this.foreign.has(id)) {
      await patch();
      await this.afterChange();
      return;
    }
    await this.withAccessCheck(id, newParentId, patch);
  }

  async setStar(id: string, starred: boolean): Promise<void> {
    await api(starred ? 'PUT' : 'DELETE', `/api/nodes/${id}/star`);
    await this.afterChange();
  }

  async trash(id: string): Promise<void> {
    await post(`/api/nodes/${id}/trash`);
    await this.afterChange();
  }

  /** Restaura; si su carpeta sigue en la papelera, a la raíz (re-envolviendo la NK). */
  async restore(id: string): Promise<'original' | 'root'> {
    try {
      await post(`/api/nodes/${id}/restore`, { keyEpoch: this.nodes.get(id)?.keyEpoch });
      await this.afterChange();
      return 'original';
    } catch (error) {
      if (!(error instanceof ApiError) || error.code !== 'parent_unavailable' || !this.rootId)
        throw error;
    }
    const rootId = this.rootId;
    // Restaurar a la raíz escribe con la NK del nodo: mismas comprobaciones que mover (M1).
    await this.ensureWritable(id);
    await this.ensureWritable(rootId);
    await this.withAccessCheck(id, rootId, async () => {
      await post(`/api/nodes/${id}/restore`, {
        parentId: rootId,
        wrappedKey: await this.rewrap(id, rootId),
        keyEpoch: this.nodes.get(id)?.keyEpoch,
        parentKeyEpoch: this.nodes.get(rootId)?.keyEpoch,
      });
    });
    return 'root';
  }

  // --- Compartir (change 10) ------------------------------------------------------------------

  /** Grants del nodo (directos y heredados) y si tiene una rotación pendiente. */
  shares(id: string): Promise<NodeSharesResponse> {
    return get<NodeSharesResponse>(`/api/nodes/${id}/shares`);
  }

  /** Busca a alguien por su nombre de usuario exacto y comprueba sus claves con el llavero. */
  async lookup(username: string): Promise<{ identity: PublicIdentity; trust: TrustInfo }> {
    const identity = await get<PublicIdentity>(
      `/api/users/lookup?username=${encodeURIComponent(username)}`,
    );
    return { identity, trust: await this.keyring.check(identity) };
  }

  /**
   * Comparte `id` con `identity`: sella la NK del nodo para su `pk_enc` y firma el grant. Las
   * claves deben estar fijadas en el llavero (o aceptadas ahora: `accept`), nunca con un cambio
   * sin aceptar.
   */
  async share(
    id: string,
    identity: PublicIdentity,
    role: ShareRole,
    opts: { accept?: boolean; verified?: boolean } = {},
  ): Promise<void> {
    const node = this.nodes.get(id);
    if (!node || this.foreign.has(id)) throw coded('forbidden');
    this.assertAccepted(id);
    const trust = await this.keyring.check(identity);
    if (trust.status === 'changed' && !opts.accept) throw coded('contact_key_changed');
    if (trust.status === 'new' || trust.status === 'changed' || opts.verified) {
      await this.keyring.pin(identity, trust.fingerprint, Boolean(opts.verified));
    }
    await this.ensureWritable(id);
    const grantId = newId();
    // El grant consta en el llavero antes de existir en el servidor (Media 3): así el cliente
    // sabe, sin preguntar, quién pierde el acceso al mover algo.
    await this.keyring.recordGrants({ [grantId]: { nodeId: id, granteeId: identity.id } });
    const { sealed, signature } = await getCrypto().call('sealGrant', {
      nk: await this.key(id),
      grantId,
      nodeId: id,
      granteeId: identity.id,
      role,
      epoch: node.keyEpoch,
      granteeKeyVersion: identity.keyVersion,
      recipientPkEnc: fromBase64Url(identity.pkEnc),
    });
    try {
      await post(`/api/nodes/${id}/shares`, {
        id: grantId,
        granteeId: identity.id,
        role,
        keyEpoch: node.keyEpoch,
        granteeKeyVersion: identity.keyVersion,
        sealedKey: b(sealed),
        signature: b(signature),
      });
    } catch (error) {
      await this.keyring.forgetGrants([grantId]).catch(() => undefined);
      throw error;
    }
    await this.afterChange();
  }

  /**
   * Cambia el rol (firma nueva sobre el mismo sobre). Bajar a lector no exige rotar. Las claves del
   * destinatario deben seguir siendo las fijadas (la firma cubre su `pk_enc`). El sobre lo sirve el
   * servidor: debe ser de la epoch vigente y llevar ya la firma propia.
   */
  async changeRole(share: OutgoingShare, role: ShareRole): Promise<void> {
    const trust = await this.keyring.check(share.grantee);
    if (trust.status !== 'pinned' && trust.status !== 'verified') {
      throw coded('contact_key_changed');
    }
    // Otra pestaña pudo rotar la carpeta: el árbol, al día antes de comparar.
    await this.sync();
    // Un acceso quitado no se vuelve a firmar aunque el servidor lo traiga: consta en el llavero hasta
    // rotar, y después lo delata su epoch.
    await this.keyring.refresh();
    if ((await this.keyring.revokedShareIds()).includes(share.id)) throw coded('not_found');
    await this.ensureWritable(share.nodeId);
    if (share.keyEpoch !== this.nodes.get(share.nodeId)?.keyEpoch) throw coded('rotation_stale');
    const { signature } = await getCrypto().call('resignGrant', {
      grantId: share.id,
      nodeId: share.nodeId,
      granteeId: share.grantee.id,
      role: share.role,
      newRole: role,
      epoch: share.keyEpoch,
      granteeKeyVersion: share.granteeKeyVersion,
      recipientPkEnc: fromBase64Url(share.grantee.pkEnc),
      sealed: fromBase64Url(share.sealedKey),
      signature: fromBase64Url(share.signature),
    });
    await api('PATCH', `/api/shares/${share.id}`, {
      role,
      keyEpoch: share.keyEpoch,
      signature: b(signature),
    });
  }

  /**
   * Quita un acceso y rota las claves del subárbol. Antes de pedirlo, la intención de rotar (y el
   * grant revocado) queda anotada en el llavero cifrado (A1): así una rotación pendiente se retoma
   * sin preguntar solo si la pidió esta cuenta, y el grant revocado nunca se vuelve a sellar aunque
   * el servidor lo siga trayendo. Se rota siempre, diga lo que diga el servidor (`rotationRequired`).
   */
  async removeShare(share: OutgoingShare): Promise<{ rotated: boolean; dropped: DroppedGrant[] }> {
    await this.keyring.recordIntent(share.nodeId, 'revoke', share.id);
    await api<{ rotationRequired: boolean }>('DELETE', `/api/shares/${share.id}`);
    await this.keyring.forgetGrants([share.id]);
    const r = await this.rotate(share.nodeId);
    return { rotated: true, dropped: r.dropped };
  }

  /**
   * Dejar de tener acceso a algo compartido conmigo. No rota (B2): quien sale ya tenía las NK; si
   * el dueño quiere, puede rotar desde su diálogo «Compartir».
   */
  async leaveShare(shareId: string): Promise<void> {
    await api('DELETE', `/api/shares/${shareId}`);
    // Salir es decisión propia: sus suelos ya no hacen falta (L2).
    this.epochMarks.forget([], [shareId]);
    await this.keyring.forgetFloors([], [shareId]).catch(() => undefined);
    await this.sync();
  }

  // --- Enlaces públicos (change 11) ------------------------------------------------------------

  links(nodeId: string): Promise<OwnerLink[]> {
    return get<OwnerLink[]>(`/api/nodes/${nodeId}/links`);
  }

  /**
   * Crea un enlace público de solo lectura. El enlace consta en el llavero (como un grant) antes
   * de existir en el servidor: mover algo fuera de su alcance obliga a rotar.
   */
  async createLink(
    nodeId: string,
    opts: LinkOptions = {},
  ): Promise<{ link: OwnerLink; url: string }> {
    const node = this.nodes.get(nodeId);
    if (!node || this.foreign.has(nodeId) || node.parentId === null) throw coded('forbidden');
    await this.ensureWritable(nodeId);
    const linkId = newId();
    await this.keyring.recordGrants({ [linkId]: { nodeId, granteeId: `link:${linkId}` } });
    try {
      const cur = this.nodes.get(nodeId)!;
      const creds = await getCrypto().call('createLink', {
        nk: await this.key(nodeId),
        linkId,
        nodeId,
        epoch: cur.keyEpoch,
        ...(opts.password ? { password: opts.password } : {}),
      });
      const link = await post<OwnerLink>(`/api/nodes/${nodeId}/links`, {
        id: linkId,
        keyEpoch: cur.keyEpoch,
        wrappedNk: b(creds.wrappedNk),
        ownerCopy: b(creds.ownerCopy),
        linkAuth: b(creds.linkAuth),
        password: creds.password ? kdfWire(creds.password) : null,
        expiresAt: opts.expiresAt ?? null,
        maxDownloads: opts.maxDownloads ?? null,
      });
      await this.afterChange();
      return { link, url: publicUrl('s', linkId, creds.fragment) };
    } catch (error) {
      await this.keyring.forgetGrants([linkId]).catch(() => undefined);
      throw error;
    }
  }

  /**
   * URL de un enlace propio (el secreto sale de su copia cifrada con mi MK). Solo de un enlace no
   * revocado aquí y de la epoch vigente del nodo (M1): uno de antes de una rotación no sirve.
   */
  async linkUrl(link: OwnerLink): Promise<string> {
    const node = this.nodes.get(link.nodeId);
    if (!node || link.keyEpoch !== node.keyEpoch || (await this.keyring.goneIds()).has(link.id)) {
      throw coded('stale_key');
    }
    const { fragment } = await getCrypto().call('openLinkOwnerCopy', {
      linkId: link.id,
      nodeId: link.nodeId,
      epoch: node.keyEpoch,
      ownerCopy: fromBase64Url(link.ownerCopy),
    });
    return publicUrl('s', link.id, fragment);
  }

  /** Cambia caducidad, tope de descargas o contraseña (`null` la quita) de un enlace. */
  async updateLink(link: OwnerLink, opts: LinkOptions): Promise<OwnerLink> {
    const body: Record<string, unknown> = {};
    if (opts.expiresAt !== undefined) body.expiresAt = opts.expiresAt;
    if (opts.maxDownloads !== undefined) body.maxDownloads = opts.maxDownloads;
    if (opts.password !== undefined) {
      await this.ensureWritable(link.nodeId);
      const node = this.nodes.get(link.nodeId);
      if (!node) throw coded('not_found');
      if ((await this.keyring.goneIds()).has(link.id)) throw coded('forbidden');
      // El worker abre la copia del dueño solo con la epoch vigente del nodo (M1).
      const creds = await getCrypto().call('relinkCredentials', {
        nk: await this.key(link.nodeId),
        linkId: link.id,
        nodeId: link.nodeId,
        epoch: node.keyEpoch,
        ownerCopy: fromBase64Url(link.ownerCopy),
        ...(opts.password ? { password: opts.password } : {}),
      });
      body.credentials = {
        keyEpoch: node.keyEpoch,
        wrappedNk: b(creds.wrappedNk),
        ownerCopy: b(creds.ownerCopy),
        linkAuth: b(creds.linkAuth),
        password: creds.password ? kdfWire(creds.password) : null,
      };
    }
    return api<OwnerLink>('PATCH', `/api/links/${link.id}`, body);
  }

  /**
   * Revoca un enlace: la intención (con el id revocado, que nunca se vuelve a re-envolver) queda
   * en el llavero antes de borrarlo, y se rota el subárbol: quien tuviera la URL conocía la NK.
   */
  async revokeLink(link: OwnerLink): Promise<{ dropped: DroppedGrant[] }> {
    // Además, en `gone`: aunque se borre la intención, el id nunca vuelve a re-envolverse.
    await this.keyring.recordIntent(link.nodeId, 'revoke', link.id, {
      spent: await this.spentGone(),
    });
    // El nodo del enlace lo dice el servidor: solo vale como prueba si es el que anoté al crearlo.
    const mine = (await this.keyring.grants())[link.id]?.nodeId === link.nodeId;
    await api('DELETE', `/api/links/${link.id}`).catch((error: unknown) => {
      // Ya no estaba: se rota igualmente.
      if (!(error instanceof ApiError) || error.status !== 404) throw error;
    });
    await this.keyring.forgetGrants([link.id]);
    const r = await this.rotate(link.nodeId);
    // Con el nodo ya rotado su copia no abre. Si se cortó antes, cuenta como que aún protege.
    const node = this.nodes.get(link.nodeId);
    if (node && mine) this.epochMarks.rememberGone(link.id, link.nodeId, node.keyEpoch - 1);
    return { dropped: r.dropped };
  }

  /**
   * De lo anotado en `gone`, lo que ya no protege nada: su nodo tiene claves posteriores comprobadas,
   * con las que su copia no abre, o lo eliminé yo para siempre desde este navegador. Que el servidor
   * deje de mostrarlo no prueba nada, y lo que no conste aquí sí protege. Solo hace falta con la
   * lista llena.
   */
  private async spentGone(): Promise<Set<string>> {
    await this.keyring.load();
    if ((await this.keyring.goneIds()).size < GONE_MAX) return new Set();
    await this.sync();
    await this.keyring.refresh();
    const spent = new Set<string>();
    for (const [id, { node, epoch, purged }] of this.epochMarks.goneMarks()) {
      const floor = Math.max(this.keyring.epochFloor(node), this.epochMarks.node(node));
      if (floor > epoch || (purged && !this.nodes.has(node))) spent.add(id);
    }
    return spent;
  }

  // --- Solicitudes de archivos (change 11) -----------------------------------------------------

  requestsFor(folderId: string): OwnerFileRequest[] {
    return [...this.fileRequests.values()].filter((r) => r.folderId === folderId);
  }

  /**
   * Abre la sk_req de una solicitud propia (comprobada contra su pk_req) una vez por copia. Solo de
   * una solicitud no borrada aquí (B1) y de la epoch vigente de su carpeta (M1): una copia de antes
   * de una rotación (p. ej. de una solicitud que el servidor resucita) no se usa.
   */
  requestKey(
    req: OwnerFileRequest,
  ): Promise<{ req: KeyHandle; fragment: string; title: string | null }> {
    const cacheKey = `${req.id}:${req.ownerKey}:${req.keyEpoch}`;
    let pending = this.requestKeys.get(cacheKey);
    if (!pending) {
      pending = (async () => {
        const folder = this.nodes.get(req.folderId);
        if (!folder || this.foreign.has(req.folderId) || folder.keyEpoch !== req.keyEpoch) {
          throw coded('stale_key');
        }
        if ((await this.goneIds()).has(req.id)) throw coded('forbidden');
        return getCrypto().call('openRequestOwner', {
          requestId: req.id,
          folderId: req.folderId,
          epoch: folder.keyEpoch,
          pkReq: fromBase64Url(req.pkReq),
          ownerKey: fromBase64Url(req.ownerKey),
          encTitle: fromBase64Url(req.encTitle),
        });
      })();
      pending.catch(() => this.requestKeys.delete(cacheKey));
      this.requestKeys.set(cacheKey, pending);
    }
    return pending;
  }

  async requestUrl(req: OwnerFileRequest): Promise<string> {
    return publicUrl('r', req.id, (await this.requestKey(req)).fragment);
  }

  async createRequest(
    folderId: string,
    opts: RequestOptions,
  ): Promise<{ request: OwnerFileRequest; url: string }> {
    const node = this.nodes.get(folderId);
    if (!node || node.type !== 'folder' || this.foreign.has(folderId)) throw coded('forbidden');
    const id = newId();
    const out = await getCrypto().call('createRequest', {
      requestId: id,
      folderId,
      epoch: node.keyEpoch,
      title: opts.title,
    });
    const request = await post<OwnerFileRequest>(`/api/nodes/${folderId}/requests`, {
      id,
      keyEpoch: node.keyEpoch,
      pkReq: b(out.pkReq),
      ownerKey: b(out.ownerKey),
      encTitle: b(out.encTitle),
      reqAuth: b(out.reqAuth),
      askName: opts.askName,
      expiresAt: opts.expiresAt,
      maxFiles: opts.maxFiles,
      maxBytes: opts.maxBytes,
    });
    this.fileRequests.set(request.id, request);
    this.emit();
    return { request, url: publicUrl('r', id, out.fragment) };
  }

  async closeRequest(id: string): Promise<void> {
    const r = await post<OwnerFileRequest>(`/api/requests/${id}/close`);
    this.fileRequests.set(r.id, r);
    this.emit();
  }

  /**
   * Borra una solicitud: antes acepta lo recibido (sin sk_req ya no se podría abrir). Lo primero es
   * anotarla en `gone` (B1): si no cabe, no se toca nada, y si el servidor la resucita, ni se abre ni
   * se acepta nada con ella. Solo se quita de ahí si consta que no se borró: el servidor lo dice
   * (`request_pending`), o el borrado no llegó a pedirse y la solicitud sigue estando.
   */
  async deleteRequest(id: string): Promise<void> {
    const fresh = await this.keyring.recordGone(id, await this.spentGone());
    if (fresh) this.deleting.add(id);
    let sent = false;
    try {
      await this.closeRequest(id);
      const req = this.fileRequests.get(id);
      let proven = false;
      // Si ya constaba, quizá se borró: no se acepta nada con ella y decide el servidor.
      if (fresh) {
        await this.adoptPending(id);
        if (this.pendingReceived(id).length > 0) throw coded('request_pending');
        // Su carpeta y su epoch las dice el servidor; van en el AAD de mi copia.
        if (req) {
          proven = await this.requestKey(req).then(
            () => true,
            () => false,
          );
        }
      }
      sent = true;
      await api('DELETE', `/api/requests/${id}`).catch((error: unknown) => {
        if (!(error instanceof ApiError) || error.status !== 404) throw error;
      });
      this.fileRequests.delete(id);
      await this.afterChange();
      if (req && proven) {
        const epoch = Math.max(req.keyEpoch, this.nodes.get(req.folderId)?.keyEpoch ?? 0);
        this.epochMarks.rememberGone(id, req.folderId, epoch);
      }
    } catch (error) {
      const refused =
        sent && error instanceof ApiError && error.code === 'request_pending'
          ? true
          : fresh && !sent && (await this.requestExists(id));
      // Si no se puede quitar, se queda: al volver a borrarla lo dirá el servidor.
      if (refused) await this.keyring.releaseGone(id).catch(() => undefined);
      throw error;
    } finally {
      this.deleting.delete(id);
    }
  }

  private async requestExists(id: string): Promise<boolean> {
    return get<OwnerFileRequest[]>('/api/requests').then(
      (list) => list.some((r) => r.id === id),
      () => false,
    );
  }

  /** Archivos propios recibidos por solicitudes y aún sin aceptar. */
  pendingReceived(requestId?: string): SyncNode[] {
    return [...this.nodes.values()].filter(
      (n) =>
        n.wrapKind === 'sealed_request' &&
        n.type === 'file' &&
        !this.foreign.has(n.id) &&
        (!requestId || n.wrapRef === requestId),
    );
  }

  /**
   * Acepta lo recibido como una rotación del archivo (§2.9, A1): la NK sellada la eligió el
   * remitente (o el servidor), así que se sustituye por una nueva envuelta por la carpeta, con
   * `enc_meta` re-cifrado y todas las CVK re-envueltas, en una sola petición. Cuarentena (no se
   * acepta): lo que no sea un archivo hoja con una sola versión completa, o de una solicitud
   * borrada aquí. No con una rotación pendiente en la cadena (la NK de la carpeta es vieja).
   */
  async adoptPending(requestId?: string): Promise<number> {
    if (this.adopting) return 0;
    this.adopting = true;
    let done = 0;
    try {
      const gone = await this.goneIds();
      for (const node of this.pendingReceived(requestId)) {
        if (node.wrapRef && gone.has(node.wrapRef)) continue;
        try {
          await this.adoptOne(node);
          done++;
        } catch {
          // Se reintenta en la próxima sincronización.
        }
      }
    } finally {
      this.adopting = false;
    }
    if (done > 0) this.emit();
    return done;
  }

  /** Acepta un archivo recibido (ver `adoptPending`); lanza si no se puede. */
  private async adoptOne(node: SyncNode): Promise<void> {
    const pending = () => coded('request_pending');
    if (node.type !== 'file' || !node.parentId || !node.wrapRef) throw pending();
    if ((await this.goneIds()).has(node.wrapRef)) throw pending();
    const req = this.fileRequests.get(node.wrapRef);
    if (!req || req.folderId !== node.parentId) throw pending();
    if ([...this.nodes.values()].some((n) => n.parentId === node.id)) throw pending();
    const { local, server } = await this.pendingOnChain(node.parentId);
    if (local.length > 0 || server.length > 0) throw coded('rotation_pending');
    const parent = this.nodes.get(node.parentId);
    if (!parent) throw pending();
    // La carpeta que recibe la NK nueva no puede estar revertida (D-032).
    await this.assertEpochFloors(node.parentId);
    const versions = await get<FileVersion[]>(`/api/nodes/${node.id}/versions`);
    if (versions.length !== 1) throw pending();
    const opened = await this.requestKey(req);
    const out = await getCrypto().call('rekeySealedFile', {
      req: opened.req,
      requestId: req.id,
      nodeId: node.id,
      parentId: node.parentId,
      keyEpoch: node.keyEpoch,
      wrappedKey: fromBase64Url(node.wrappedKey),
      encMeta: fromBase64Url(node.encMeta),
      parent: await this.key(node.parentId),
      versions: versions.map((v) => ({ id: v.id, wrappedCvk: fromBase64Url(v.wrappedCvk) })),
    });
    const sent = {
      keyEpoch: node.keyEpoch,
      parentKeyEpoch: parent.keyEpoch,
      wrappedKey: b(out.wrappedKey),
      encMeta: b(out.encMeta),
      versions: out.versions.map((v) => ({ id: v.id, wrappedCvk: b(v.wrappedCvk) })),
    };
    const updated = await post<SyncNode>(`/api/nodes/${node.id}/adopt`, sent);
    // D-032: la respuesta solo vale si es exactamente lo enviado (sobre nuevo, epoch + 1, misma
    // carpeta, envuelto por ella). Si no, se vuelve a pedir el árbol: un servidor malicioso podría
    // decir «aceptado» y seguir sirviendo el sobre sellado con otra forma de envolver.
    if (
      updated?.id !== node.id ||
      updated.wrappedKey !== sent.wrappedKey ||
      updated.keyEpoch !== out.keyEpoch ||
      updated.parentId !== node.parentId ||
      updated.wrapKind !== 'parent'
    ) {
      await this.sync().catch(() => undefined);
      throw coded('adopt_unverified');
    }
    this.nodes.set(updated.id, {
      ...node,
      parentId: node.parentId,
      wrappedKey: sent.wrappedKey,
      encMeta: sent.encMeta,
      keyEpoch: out.keyEpoch,
      wrapKind: 'parent',
      wrapRef: null,
      changeSeq: updated.changeSeq,
      updatedAt: updated.updatedAt,
    });
  }

  // --- Importaciones (change 17) ----------------------------------------------------------------

  private readonly acceptingImports = new Map<string, Promise<number>>();

  /** Nodos propios importados y aún sin aceptar (de una importación o de todas). */
  pendingImported(importId?: string): SyncNode[] {
    return [...this.nodes.values()].filter(
      (n) =>
        n.wrapKind === 'sealed_import' &&
        !this.foreign.has(n.id) &&
        (!importId || n.wrapRef === importId),
    );
  }

  /**
   * Inicia una importación: el id lo genera el navegador y queda anotado en el llavero (cifrado con
   * la MK) ANTES de pedirla. Solo los nodos de importaciones anotadas se abren y se aceptan.
   */
  async startImport(input: {
    source: string;
    paths: string[];
    destParentId: string;
    rootName: string;
  }): Promise<ImportJob> {
    this.assertAccepted(input.destParentId);
    if (this.foreign.has(input.destParentId)) throw coded('forbidden');
    const id = crypto.randomUUID();
    const rootNodeId = crypto.randomUUID();
    await this.keyring.recordImport(id, rootNodeId, input.destParentId);
    // El ancla forma parte del camino de claves de sus nodos (`wrapSource`).
    this.bump();
    const job = await post<ImportJob>('/api/admin/imports', { id, rootNodeId, ...input });
    await this.sync().catch(() => undefined);
    return job;
  }

  /** ¿Es una importación iniciada por esta cuenta y aún abierta? */
  async isOwnImport(importId: string): Promise<boolean> {
    const anchor = (await this.keyring.importAnchors()).get(importId);
    return Boolean(anchor && importAnchorOpen(anchor));
  }

  /** Importaciones propias aún abiertas (para el panel). */
  async openImportIds(): Promise<Set<string>> {
    const out = new Set<string>();
    for (const [id, a] of await this.keyring.importAnchors()) if (importAnchorOpen(a)) out.add(id);
    return out;
  }

  /**
   * Cierra a mano una importación: lo que siga sin aceptar ya no se abre ni se acepta (queda como
   * indescifrable y se puede borrar).
   */
  async closeImport(importId: string): Promise<void> {
    await this.keyring.closeImport(importId);
    // Cambia el camino de claves de sus nodos: nada de lo abierto antes se reutiliza.
    this.bump();
    this.pruneCaches();
    this.emit();
  }

  /**
   * Estados de trabajos vistos (panel, sondeo o fin de una aceptación): una importación terminada
   * (completada o cancelada) sin nada pendiente se cierra en el llavero.
   */
  async observeImportJobs(jobs: readonly ImportJob[]): Promise<void> {
    const open = await this.openImportIds();
    for (const job of jobs) {
      if (!open.has(job.id)) continue;
      if (job.status !== 'completed' && job.status !== 'cancelled') continue;
      if (job.pendingNodes > 0 || this.pendingImported(job.id).length > 0) continue;
      await this.keyring.closeImport(job.id);
      this.bump();
    }
  }

  /**
   * Ancla de la importación `importId` si `id` puede ser suyo: importación propia y abierta, y `id`
   * es su carpeta raíz o cuelga de ella. Un nodo sellado con un id real de importación pero en otro
   * sitio (o después de cerrarla) no se abre ni se acepta.
   */
  private async openImportFor(id: string, importId: string): Promise<ImportAnchor | null> {
    const anchor = (await this.keyring.importAnchors()).get(importId);
    if (!anchor || !importAnchorOpen(anchor)) return null;
    return this.isUnderImportAnchor(id, anchor) ? anchor : null;
  }

  /** `id` es la raíz de la importación o cuelga de ella, y la raíz sin aceptar está en su destino. */
  private isUnderImportAnchor(id: string, anchor: ImportAnchor): boolean {
    const root = this.nodes.get(anchor.root);
    if (!root || this.foreign.has(root.id)) return false;
    if (root.wrapKind === 'sealed_import' && root.parentId !== anchor.dest) return false;
    const { chain, cycle } = this.ancestry(id);
    return !cycle && chain.some((n) => n.id === anchor.root);
  }

  /**
   * Acepta lo importado (§2.10): de arriba abajo y por lotes atómicos, cada nodo cuyo padre ya está
   * aceptado recibe una NK nueva envuelta por el padre, `enc_meta` re-cifrado y sus CVK
   * re-envueltas (solo por esta vía: una CVK abierta con una NK sellada no cifra ni se re-envuelve
   * en el worker). Cuarentena (no se acepta): un archivo sin exactamente una versión completa, una
   * carpeta con versión, o lo de una importación que no inicié yo. Devuelve cuántos aceptó.
   */
  acceptImport(
    importId: string,
    onProgress?: (done: number, total: number) => void,
    opts: { rotating?: string } = {},
  ): Promise<number> {
    const key = `${importId}:${opts.rotating ?? ''}`;
    const running = this.acceptingImports.get(key);
    if (running) return running;
    const task = this.runAcceptImport(importId, onProgress, opts).finally(() =>
      this.acceptingImports.delete(key),
    );
    this.acceptingImports.set(key, task);
    return task;
  }

  private async runAcceptImport(
    importId: string,
    onProgress: ((done: number, total: number) => void) | undefined,
    opts: { rotating?: string },
  ): Promise<number> {
    const anchor = (await this.keyring.importAnchors()).get(importId);
    if (!anchor || !importAnchorOpen(anchor)) throw coded('import_pending');
    let done = 0;
    const skipped = new Set<string>();
    // Una pasada por nivel (y las de archivos que terminan de escribirse): acotado aunque el
    // servidor no deje de ofrecer nodos.
    for (let round = 0; round < IMPORT_ACCEPT_ROUNDS; round++) {
      await this.sync();
      // D-032: suelos de epoch al día antes de envolver nada con la NK de una carpeta.
      await this.keyring.refresh();
      const pending = this.pendingImported(importId).filter((n) => !skipped.has(n.id));
      onProgress?.(done, done + pending.length);
      const ready = pending.filter((n) => {
        // Solo lo que cuelga de la carpeta raíz anotada en el llavero.
        if (!this.isUnderImportAnchor(n.id, anchor)) return false;
        // Antes de rotar (L1): solo lo del subárbol que se rota.
        if (opts.rotating && !this.ancestry(n.id).chain.some((a) => a.id === opts.rotating)) {
          return false;
        }
        const p = n.parentId ? this.nodes.get(n.parentId) : undefined;
        if (!p || this.foreign.has(p.id)) return false;
        if (p.wrapKind !== 'parent' && p.wrapKind !== 'master') return false;
        // Un archivo aún escribiéndose (sin versión vigente) se acepta en una pasada posterior.
        return n.type === 'folder' || Boolean(n.currentVersionId);
      });
      if (ready.length === 0) break;
      // Tope de nodos por pasada: un servidor que ofrece millones no bloquea el navegador.
      ready.length = Math.min(ready.length, IMPORT_ACCEPT_ROUND_MAX);
      for (let i = 0; i < ready.length; i += IMPORT_ACCEPT_BATCH) {
        const batch: { node: SyncNode; item: AcceptItem }[] = [];
        for (const n of ready.slice(i, i + IMPORT_ACCEPT_BATCH)) {
          const item = await this.prepareImportAccept(importId, n, opts).catch(() => null);
          // No abre con mi clave o con el contexto esperado, o no tiene la forma esperada:
          // cuarentena.
          if (item) batch.push({ node: n, item });
          else skipped.add(n.id);
        }
        if (batch.length === 0) continue;
        const accepted = await this.postImportAccept(importId, batch, skipped);
        done += accepted;
        onProgress?.(done, done + pending.length - accepted);
      }
    }
    await this.maybeCloseImport(importId);
    if (done > 0) this.emit();
    return done;
  }

  private async prepareImportAccept(
    importId: string,
    n: SyncNode,
    opts: { rotating?: string },
  ): Promise<AcceptItem | null> {
    const parent = this.nodes.get(n.parentId!)!;
    // Como `adoptOne`: ni con una rotación pendiente en la cadena (la NK de la carpeta es vieja)
    // ni con la carpeta por debajo de su suelo de epoch (D-032). Salvo, justo antes de rotar
    // `opts.rotating`, las intenciones locales de ese nodo o de debajo: esa misma rotación da NK
    // nuevas a lo aceptado. Una por encima de él (no la resuelve esta rotación) o marcada solo por
    // el servidor bloquea igual (L1).
    const { local, server } = await this.pendingOnChain(parent.id);
    if (server.length > 0) return null;
    if (local.length > 0) {
      const inside = opts.rotating ? this.subtreeChain(parent.id, opts.rotating) : null;
      if (!inside || local.some((id) => !inside.has(id))) return null;
    }
    this.checkChainFloors(parent.id);
    const versions =
      n.type === 'file' ? await get<FileVersion[]>(`/api/nodes/${n.id}/versions`) : [];
    if (
      (n.type === 'file' && versions.length !== 1) ||
      (n.type === 'folder' && n.currentVersionId)
    ) {
      return null;
    }
    const out = await getCrypto().call('rekeySealedImport', {
      importId,
      nodeId: n.id,
      parentId: parent.id,
      keyEpoch: n.keyEpoch,
      wrappedKey: fromBase64Url(n.wrappedKey),
      encMeta: fromBase64Url(n.encMeta),
      parent: await this.key(parent.id),
      versions: versions.map((v) => ({ id: v.id, wrappedCvk: fromBase64Url(v.wrappedCvk) })),
    });
    if (out.keyEpoch !== n.keyEpoch + 1) return null;
    return {
      id: n.id,
      keyEpoch: n.keyEpoch,
      parentKeyEpoch: parent.keyEpoch,
      wrappedKey: b(out.wrappedKey),
      encMeta: b(out.encMeta),
      versions: out.versions.map((v) => ({ id: v.id, wrappedCvk: b(v.wrappedCvk) })),
    };
  }

  /**
   * Envía un lote; si el servidor rechaza alguno (409), parte el lote en dos y reintenta cada mitad
   * hasta aislar el nodo culpable, que queda en cuarentena. Devuelve cuántos se aceptaron.
   */
  private async postImportAccept(
    importId: string,
    batch: { node: SyncNode; item: AcceptItem }[],
    skipped: Set<string>,
  ): Promise<number> {
    let reply: AcceptImportResponse;
    try {
      reply = await post<AcceptImportResponse>(`/api/admin/imports/${importId}/accept`, {
        nodes: batch.map((x) => x.item),
      });
    } catch (error) {
      if (!(error instanceof ApiError) || error.status !== 409) throw error;
      if (batch.length === 1) {
        skipped.add(batch[0]!.item.id);
        return 0;
      }
      const half = Math.ceil(batch.length / 2);
      return (
        (await this.postImportAccept(importId, batch.slice(0, half), skipped)) +
        (await this.postImportAccept(importId, batch.slice(half), skipped))
      );
    }
    return this.applyAcceptReply(batch, reply, skipped);
  }

  /**
   * D-032, como `adoptOne`: cada nodo de la respuesta debe ser exactamente lo enviado (sobre nuevo,
   * epoch + 1, misma carpeta, envuelto por ella). Solo esos se dan por aceptados en memoria; si
   * falta alguno o no cuadra, se vuelve a pedir el árbol y ese nodo no se cuenta (un servidor
   * malicioso podría decir «aceptado» y seguir sirviendo el sobre sellado).
   */
  private async applyAcceptReply(
    batch: { node: SyncNode; item: AcceptItem }[],
    reply: AcceptImportResponse | null | undefined,
    skipped: Set<string>,
  ): Promise<number> {
    const got = new Map<string, SyncNode>();
    for (const n of Array.isArray(reply?.nodes) ? reply.nodes : []) {
      if (n && typeof n.id === 'string') got.set(n.id, n);
    }
    const gotCvk = new Map<string, string>();
    for (const v of Array.isArray(reply?.versions) ? reply.versions : []) {
      if (v && typeof v.id === 'string') gotCvk.set(`${v.nodeId}/${v.id}`, v.wrappedCvk);
    }
    let ok = 0;
    let mismatch = false;
    for (const { node, item } of batch) {
      const u = got.get(item.id);
      if (
        !u ||
        u.wrappedKey !== item.wrappedKey ||
        u.encMeta !== item.encMeta ||
        u.keyEpoch !== item.keyEpoch + 1 ||
        u.parentId !== node.parentId ||
        u.wrapKind !== 'parent' ||
        u.wrapRef !== null ||
        u.type !== node.type ||
        // También las CVK re-envueltas: las que se enviaron, tal cual.
        item.versions.some((v) => gotCvk.get(`${item.id}/${v.id}`) !== v.wrappedCvk)
      ) {
        mismatch = true;
        skipped.add(item.id);
        continue;
      }
      // Objeto nuevo (nunca se modifica un SyncNode en su sitio): el camino de claves cambia.
      this.nodes.set(node.id, {
        ...node,
        parentId: node.parentId,
        wrappedKey: item.wrappedKey,
        encMeta: item.encMeta,
        keyEpoch: item.keyEpoch + 1,
        wrapKind: 'parent',
        wrapRef: null,
        changeSeq: u.changeSeq,
        updatedAt: u.updatedAt,
      });
      ok++;
    }
    if (mismatch) await this.sync().catch(() => undefined);
    return ok;
  }

  /**
   * Ids de la cadena de `id` desde él hasta `root` incluido (los descendientes-o-él de `root` en
   * esa cadena); null si `id` no cuelga de `root`.
   */
  private subtreeChain(id: string, root: string): Set<string> | null {
    const out = new Set<string>();
    const { chain, cycle } = this.ancestry(id);
    if (cycle) return null;
    for (const n of chain) {
      out.add(n.id);
      if (n.id === root) return out;
    }
    return null;
  }

  /** Terminada (completada o cancelada) y sin nada pendiente: se cierra en el llavero. */
  private async maybeCloseImport(importId: string): Promise<void> {
    if (this.pendingImported(importId).length > 0) return;
    const job = await get<ImportJob>(`/api/admin/imports/${importId}`).catch(() => null);
    if (job && job.id === importId) await this.observeImportJobs([job]);
  }

  /** Al abrir una carpeta importada (o que contiene importaciones): se aceptan en segundo plano. */
  autoAcceptImports(folderId: string): void {
    const ids = new Set<string>();
    for (const n of this.ancestry(folderId).chain) {
      if (n.wrapKind === 'sealed_import' && n.wrapRef) ids.add(n.wrapRef);
    }
    for (const n of this.children(folderId)) {
      if (n.wrapKind === 'sealed_import' && n.wrapRef) ids.add(n.wrapRef);
    }
    for (const id of ids) void this.acceptImport(id).catch(() => undefined);
  }

  /**
   * Restos de importaciones cerradas (L4): nodos sellados sin aceptar de una importación que ya no
   * está abierta en el llavero (cerrada a mano, terminada o caducada). Ya no se abren ni se
   * aceptan, y bloquean rotar sus carpetas (`import_pending`) aunque estén en la papelera: hay que
   * borrarlos para siempre. Opcionalmente solo los de `importId` o los de dentro de `underId`.
   */
  async leftoverImported(opts: { importId?: string; underId?: string } = {}): Promise<SyncNode[]> {
    const anchors = await this.keyring.importAnchors();
    return this.pendingImported(opts.importId).filter((n) => {
      const a = n.wrapRef ? anchors.get(n.wrapRef) : undefined;
      if (a && importAnchorOpen(a)) return false;
      return !opts.underId || this.ancestry(n.id).chain.some((c) => c.id === opts.underId);
    });
  }

  /**
   * Borra para siempre los restos de importaciones cerradas (papelera + purga de los más altos de
   * cada rama, que se llevan lo de debajo). Devuelve cuántos nodos se borraron y cuántas ramas no
   * se pudieron borrar.
   */
  async purgeLeftoverImports(
    opts: { importId?: string; underId?: string } = {},
  ): Promise<{ purged: number; failed: number }> {
    await this.sync();
    const left = await this.leftoverImported(opts);
    const ids = new Set(left.map((n) => n.id));
    const tops = left.filter((n) => !n.parentId || !ids.has(n.parentId));
    let purged = 0;
    let failed = 0;
    for (const n of tops) {
      try {
        if (!this.nodes.get(n.id)?.trashedAt) {
          await post(`/api/nodes/${n.id}/trash`).catch((error: unknown) => {
            // Ya en la papelera (él o una carpeta de encima): se intenta purgar igual.
            if (!(error instanceof ApiError) || error.code !== 'trashed') throw error;
          });
        }
        await api('DELETE', `/api/nodes/${n.id}`);
        purged += left.filter((x) => this.ancestry(x.id).chain.some((c) => c.id === n.id)).length;
      } catch {
        failed++;
      }
    }
    await this.afterChange();
    return { purged, failed };
  }

  /** Acepta las importaciones con nodos dentro de `nodeId` (antes de rotar su subárbol). */
  private async acceptImportsUnder(nodeId: string): Promise<void> {
    const ids = new Set<string>();
    for (const n of this.pendingImported()) {
      if (n.wrapRef && this.ancestry(n.id).chain.some((a) => a.id === nodeId)) ids.add(n.wrapRef);
    }
    for (const id of ids) {
      if (await this.isOwnImport(id)) await this.acceptImport(id, undefined, { rotating: nodeId });
    }
  }

  /**
   * Rota las claves del subárbol de `nodeId` (§2.7). El plan viene del servidor, que no es de
   * fiar (A1):
   * - la raíz del plan debe ser `nodeId`;
   * - cada destinatario debe estar en el llavero (uno «nuevo» es un error) y con sus dos claves
   *   fijadas: con cualquiera distinta, su acceso no se renueva y sale en `dropped`;
   * - el worker solo re-sella los grants que llevan MI firma sobre su rol, epoch vigente y la
   *   `pk_enc` actual del destinatario, y nunca los revocados aquí (`excludeShareIds`).
   * Antes de nada queda anotada la intención (si no lo estaba): no se borra hasta comprobar, tras
   * sincronizar, que el servidor guardó lo enviado (Media 2). Mientras, no se escribe en el
   * subárbol con la NK antigua (`ensureWritable`).
   * Si hay elementos indescifrables (M3) se lanza `rotation_blocked` con la lista en `unreadable`,
   * salvo que sea justo la que el dueño aceptó (`accepted`). Entonces pasan a la papelera con su NK
   * antigua (D-025) o, si solo es el nombre, se quedan con uno provisional.
   */
  async rotate(
    nodeId: string,
    opts: { accepted?: readonly UnreadableItem[] } = {},
  ): Promise<{ dropped: DroppedGrant[]; quarantined: number }> {
    if (this.foreign.has(nodeId)) throw coded('forbidden');
    if (!(await this.keyring.intents())[nodeId]) await this.keyring.recordIntent(nodeId, 'manual');
    let result: { dropped: DroppedGrant[]; quarantined: number };
    let covered: string[];
    let expected: { id: string; parentId: string; keyEpoch: number; wrappedKey: string }[];
    let rotatedShares: Record<string, GrantRecord>;
    let droppedIds: string[];
    for (let attempt = 0; ; attempt++) {
      await this.sync();
      // Change 17: lo importado sin aceptar no se rota (no lo envuelve el padre); se acepta antes.
      await this.acceptImportsUnder(nodeId);
      const plan = await get<RotationPlan>(`/api/nodes/${nodeId}/rotation`);
      // LOW-1 (D-032): la raíz del plan es el nodo pedido, cuelga del padre que veo y con el mismo
      // sobre y epoch que acabo de sincronizar; si no, el servidor me hace rotar otra cosa.
      const local = this.nodes.get(nodeId);
      const planRoot = plan.nodes.find((n) => n.id === nodeId);
      if (
        plan.rootId !== nodeId ||
        !local ||
        !planRoot ||
        local.parentId === null ||
        plan.parentId !== local.parentId ||
        planRoot.parentId !== local.parentId ||
        planRoot.wrappedKey !== local.wrappedKey ||
        planRoot.keyEpoch !== local.keyEpoch
      ) {
        throw coded('rotation_stale');
      }
      // Ni desde un estado revertido (la cadena y el propio nodo, D-032).
      await this.assertEpochFloors(nodeId);
      // Tampoco los de dentro: una carpeta ya rotada por su cuenta no vuelve a su clave de antes.
      for (const n of plan.nodes) {
        const floor = Math.max(this.keyring.epochFloor(n.id), this.epochMarks.node(n.id));
        if (n.keyEpoch < floor) throw coded('key_rollback');
      }
      const revoked = await this.keyring.revokedShareIds();
      // Con cualquiera de sus dos claves distinta de la fijada no se le renueva nada, aunque el
      // grant lleve mi firma (que solo cubre la de cifrado).
      const changed = new Set<string>();
      for (const s of plan.shares) {
        if (revoked.includes(s.id)) continue;
        const status = await this.keyring.check(s.grantee).then(
          (trust) => trust.status,
          (error: unknown) => {
            if ((error as { code?: string }).code !== 'invalid_signature') throw error;
            return 'changed' as const;
          },
        );
        // A quien no está en mi llavero no se le sella nada, ni se le quita sin que yo lo vea.
        if (status === 'new') throw coded('contact_unknown');
        if (status !== 'pinned' && status !== 'verified') changed.add(s.id);
      }
      // Enlaces revocados y solicitudes borradas aquí, para siempre (M1, B1).
      const gone = [...(await this.goneIds())];
      // Un servidor anterior al change 11 no los manda: sin enlaces ni solicitudes.
      const planLinks = plan.links ?? [];
      const planRequests = plan.requests ?? [];
      const out = await getCrypto().call('rotateSubtree', {
        rootId: plan.rootId,
        parentId: plan.parentId,
        parent: await this.key(plan.parentId),
        nodes: plan.nodes.map((n) => ({
          id: n.id,
          parentId: n.parentId,
          keyEpoch: n.keyEpoch,
          wrappedKey: fromBase64Url(n.wrappedKey),
          encMeta: fromBase64Url(n.encMeta),
          wrapKind: n.wrapKind,
          wrapRef: n.wrapRef,
        })),
        versions: plan.versions.map((v) => ({
          id: v.id,
          nodeId: v.nodeId,
          wrappedCvk: fromBase64Url(v.wrappedCvk),
        })),
        shares: plan.shares.map((s) => ({
          id: s.id,
          nodeId: s.nodeId,
          granteeId: s.grantee.id,
          role: s.role,
          keyEpoch: s.keyEpoch,
          granteeKeyVersion: s.granteeKeyVersion,
          recipientPkEnc: fromBase64Url(s.grantee.pkEnc),
          sealed: fromBase64Url(s.sealedKey),
          signature: fromBase64Url(s.signature),
        })),
        excludeShareIds: [...revoked, ...changed],
        // Enlaces y solicitudes (change 11): solo sobreviven los cifrados con mi MK para la epoch
        // vigente y no revocados aquí; los demás se borran.
        links: planLinks.map((l) => ({
          id: l.id,
          nodeId: l.nodeId,
          keyEpoch: l.keyEpoch,
          ownerCopy: fromBase64Url(l.ownerCopy),
        })),
        requests: planRequests.map((r) => ({
          id: r.id,
          folderId: r.folderId,
          keyEpoch: r.keyEpoch,
          pkReq: fromBase64Url(r.pkReq),
          ownerKey: fromBase64Url(r.ownerKey),
        })),
        excludeLinkIds: [...revoked, ...gone],
        excludeRequestIds: [...revoked, ...gone],
      });
      // Cuarentena (M3): nodos cuya NK no abre y archivos con alguna versión ilegible; solo las
      // entradas más altas (su subárbol va con ellas).
      const bad = out.undecryptable;
      const versionNode = new Map(plan.versions.map((v) => [v.id, v.nodeId]));
      const planParent = new Map(plan.nodes.map((n) => [n.id, n.parentId]));
      const candidates = new Set([
        ...bad.nodes,
        ...bad.versions.map((v) => versionNode.get(v)!).filter(Boolean),
      ]);
      const under = (id: string, set: ReadonlySet<string>): boolean => {
        let cur = id === plan.rootId ? undefined : planParent.get(id);
        for (let i = 0; cur && i <= plan.nodes.length; i++) {
          if (set.has(cur)) return true;
          cur = cur === plan.rootId ? undefined : planParent.get(cur);
        }
        return false;
      };
      const top = [...candidates].filter((id) => !under(id, candidates));
      const topSet = new Set(top);
      const inQ = (id: string) => topSet.has(id) || under(id, topSet);
      const inside = new Map<string, string[]>(top.map((id) => [id, []]));
      for (const n of plan.nodes) {
        if (topSet.has(n.id) || !inQ(n.id)) continue;
        let up = planParent.get(n.id)!;
        while (!topSet.has(up)) up = planParent.get(up)!;
        inside.get(up)!.push(n.id);
      }
      const unreadable = [
        ...top.map((id) => ({ id, apart: true, inside: inside.get(id)!, rename: null })),
        ...bad.names
          .filter((n) => !inQ(n.id))
          .map((n) => ({ id: n.id, apart: false, inside: [], rename: n.name })),
      ];
      const items: UnreadableItem[] = [];
      for (const u of unreadable) items.push({ ...u, ...(await this.describe(u.id, planParent)) });
      if (items.length > 0 && !sameUnreadable(items, opts.accepted ?? [])) {
        throw Object.assign(coded('rotation_blocked'), { unreadable: items });
      }
      const quarantine: { id: string; wrappedKey?: string }[] = [];
      for (const id of top) {
        // Archivo legible con una versión ilegible: su NK antigua, re-envuelta para mi raíz.
        let wrappedKey: string | undefined;
        if (!bad.nodes.includes(id) && this.rootId) {
          wrappedKey = await this.rewrap(id, this.rootId).catch(() => undefined);
        }
        quarantine.push(wrappedKey ? { id, wrappedKey } : { id });
      }
      const shareInfo = new Map(plan.shares.map((s) => [s.id, s]));
      const dropped: DroppedGrant[] = [
        ...out.dropped
          .filter((d) => !inQ(shareInfo.get(d.id)!.nodeId))
          .map((d) => ({
            shareId: d.id,
            reason: changed.has(d.id) ? ('identity' as const) : d.reason,
          })),
        ...plan.shares
          .filter((s) => inQ(s.nodeId))
          .map((s) => ({ shareId: s.id, reason: 'quarantined' as const })),
      ].map((d) => ({
        ...d,
        username: shareInfo.get(d.shareId)?.grantee.username ?? '?',
        nodeId: shareInfo.get(d.shareId)?.nodeId ?? '',
      }));
      const nodesOut = out.nodes.filter((n) => !inQ(n.id));
      const outLinks = out.links ?? [];
      const outRequests = out.requests ?? [];
      const linkNode = new Map(planLinks.map((l) => [l.id, l.nodeId]));
      const requestFolder = new Map(planRequests.map((r) => [r.id, r.folderId]));
      const sharesOut = out.shares.filter((x) => !inQ(shareInfo.get(x.id)!.nodeId));
      try {
        const res = await post<{ quarantined: number; dropped: number }>(
          `/api/nodes/${nodeId}/rotation`,
          {
            nodes: nodesOut.map((n) => ({
              id: n.id,
              parentId: n.parentId,
              keyEpoch: n.keyEpoch,
              wrappedKey: b(n.wrappedKey),
              encMeta: b(n.encMeta),
            })),
            versions: out.versions
              .filter((v) => !inQ(versionNode.get(v.id)!))
              .map((v) => ({ id: v.id, wrappedCvk: b(v.wrappedCvk) })),
            shares: sharesOut.map((x) => ({
              id: x.id,
              sealedKey: b(x.sealedKey),
              signature: b(x.signature),
            })),
            dropShares: out.dropped
              .map((d) => d.id)
              .filter((id) => !inQ(shareInfo.get(id)!.nodeId)),
            // Los de nodos en cuarentena los borra el servidor con ellos.
            links: outLinks
              .filter((l) => !inQ(linkNode.get(l.id)!))
              .map((l) => ({ id: l.id, wrappedNk: b(l.wrappedNk), ownerCopy: b(l.ownerCopy) })),
            dropLinks: (out.droppedLinks ?? [])
              .map((d) => d.id)
              .filter((id) => !inQ(linkNode.get(id)!)),
            requests: outRequests
              .filter((r) => !inQ(requestFolder.get(r.id)!))
              .map((r) => ({ id: r.id, ownerKey: b(r.ownerKey) })),
            dropRequests: (out.droppedRequests ?? [])
              .map((d) => d.id)
              .filter((id) => !inQ(requestFolder.get(id)!)),
            quarantine,
          },
        );
        result = { dropped, quarantined: res.quarantined };
        covered = plan.nodes.map((n) => n.id);
        expected = nodesOut.map((n) => ({
          id: n.id,
          parentId: n.parentId,
          keyEpoch: n.keyEpoch + 1,
          wrappedKey: b(n.wrappedKey),
        }));
        rotatedShares = Object.fromEntries(
          sharesOut.map((x) => {
            const info = shareInfo.get(x.id)!;
            return [x.id, { nodeId: info.nodeId, granteeId: info.grantee.id }];
          }),
        );
        droppedIds = [
          ...dropped.map((d) => d.shareId),
          ...planLinks
            .filter((l) => !outLinks.some((x) => x.id === l.id) || inQ(l.nodeId))
            .map((l) => l.id),
        ];
        break;
      } catch (error) {
        if (!(error instanceof ApiError) || error.code !== 'rotation_stale' || attempt >= 2) {
          throw error;
        }
      }
    }
    try {
      await this.confirmRotation(nodeId, expected, rotatedShares, droppedIds, covered);
    } catch (error) {
      // El servidor ya los quitó y la próxima rotación no los verá: se avisa aunque esto falle.
      this.reportDropped(result.dropped);
      throw error;
    }
    return result;
  }

  /** Comprueba que el servidor guardó la rotación enviada y la anota en el llavero. */
  private async confirmRotation(
    nodeId: string,
    expected: { id: string; parentId: string; keyEpoch: number; wrappedKey: string }[],
    rotatedShares: Record<string, GrantRecord>,
    droppedIds: string[],
    covered: string[],
  ): Promise<void> {
    await this.sync();
    // Media 2 / D-032: un 200 no basta. Cada nodo rotado debe tener ahora exactamente la epoch
    // nueva, el padre y el sobre que se enviaron. Si no (también si se movió entre medias), la
    // intención sigue en pie, no se escribe con la NK antigua y la siguiente escritura vuelve a rotar.
    const unverified = expected.filter((e) => {
      const cur = this.nodes.get(e.id);
      return (
        !cur ||
        cur.keyEpoch !== e.keyEpoch ||
        cur.parentId !== e.parentId ||
        cur.wrappedKey !== e.wrappedKey
      );
    });
    if (unverified.length > 0) {
      throw Object.assign(coded('rotation_unverified'), { nodes: unverified.map((e) => e.id) });
    }
    // Suelo de epoch (MEDIUM-1): desde ahora, servir la raíz con una epoch menor es una reversión.
    const rotatedRoot = expected.find((e) => e.id === nodeId);
    if (rotatedRoot) {
      // Primero la marca local (la ven ya las demás pestañas), luego el llavero (otros dispositivos).
      this.epochMarks.raiseNode(nodeId, rotatedRoot.keyEpoch);
      this.epochMarks.flush();
      await this.keyring.recordEpochs({ [nodeId]: rotatedRoot.keyEpoch });
    }
    await this.keyring.recordGrants(rotatedShares);
    await this.keyring.forgetGrants(droppedIds);
    await this.keyring.clearIntents(covered);
  }

  /** Lo que se sabe de algo ilegible, para que el dueño lo reconozca (`parents`: los del plan). */
  private async describe(
    id: string,
    parents: ReadonlyMap<string, string>,
  ): Promise<Pick<UnreadableItem, 'name' | 'path' | 'folder'>> {
    const name = async (x: string) => {
      const last = this.lastName(x);
      const at = this.keyPath(x);
      const shown = this.shownNames.get(x);
      const known =
        (await this.name(x)) ?? last ?? (shown && shown.path === at ? shown.name : null);
      if (known !== null && at !== null) this.shownNames.set(x, { path: at, name: known });
      return known;
    };
    const path: (string | null)[] = [];
    let at = parents.get(id);
    for (let i = 0; at && at !== this.rootId && i < MAX_WALK; i++) {
      path.unshift(await name(at));
      at = parents.get(at) ?? this.nodes.get(at)?.parentId ?? undefined;
    }
    const folder = this.nodes.get(id)?.type === 'folder' || [...parents.values()].includes(id);
    return { name: await name(id), path, folder };
  }

  /**
   * Rotaciones pendientes. Solo se retoman solas las que esta cuenta anotó en su llavero (revocó,
   * sacó algo o la pidió, A1); las demás (el servidor dice que hay que rotar, p. ej. porque se
   * reinició la cuenta de un destinatario) se devuelven para que el dueño las confirme. Una
   * intención sobre algo que el servidor ya no muestra NO se borra (Media 1): se devuelve en
   * `missing` hasta que el dueño la descarte (`discardIntent`). Un fallo no corta el bucle
   * (Baja 4): se sigue con las demás y se resume en `failed`.
   */
  async runPendingRotations(): Promise<PendingRotationsResult> {
    const intents = await this.keyring.intents();
    const r: PendingRotationsResult = {
      done: 0,
      unconfirmed: [],
      missing: [],
      failed: [],
      dropped: [],
    };
    // También las anotadas que el servidor «olvidó»: la intención es mía.
    for (const id of new Set([...this.serverPending, ...Object.keys(intents)])) {
      if (!intents[id]) {
        if (this.nodes.has(id) && !this.foreign.has(id)) r.unconfirmed.push(id);
        continue;
      }
      if (!this.nodes.has(id) || this.foreign.has(id)) {
        r.missing.push(id);
        continue;
      }
      try {
        const out = await this.rotate(id);
        r.dropped.push(...out.dropped);
        r.done++;
      } catch (error) {
        r.failed.push({ id, code: (error as { code?: string }).code ?? 'unknown' });
      }
    }
    return r;
  }

  /** Intenciones de rotación anotadas en el llavero cuyo nodo el servidor ya no muestra. */
  async missingRotations(): Promise<string[]> {
    const intents = await this.keyring.intents();
    return Object.keys(intents).filter((id) => !this.nodes.has(id) || this.foreign.has(id));
  }

  /** El dueño descarta explícitamente una intención de rotación (Media 1). */
  async discardIntent(id: string): Promise<void> {
    await this.keyring.clearIntents([id]);
  }

  /**
   * Nodos de la cadena de `id` (incluido) con una rotación pendiente: los anotados en el llavero
   * (`local`) y los que marca el servidor sin constar aquí.
   */
  private async pendingOnChain(id: string): Promise<{ local: string[]; server: string[] }> {
    const intents = await this.keyring.intents();
    const local: string[] = [];
    const server: string[] = [];
    for (const n of this.ancestry(id).chain) {
      if (intents[n.id]) local.push(n.id);
      else if (this.serverPending.has(n.id)) server.push(n.id);
    }
    return { local, server };
  }

  /**
   * Antes de escribir algo propio con la NK de `id` (o de un hijo nuevo): si hay una rotación
   * pendiente en su cadena, no se usa la NK antigua (Baja 4). Las anotadas aquí se completan
   * primero (de la más alta a la más baja); una que solo marca el servidor bloquea la escritura
   * con `rotation_pending_owner` hasta que el dueño la confirme en «Compartir».
   */
  async ensureWritable(id: string): Promise<void> {
    if (!this.nodes.has(id)) return;
    this.assertAccepted(id);
    // D-032: nada se escribe con una NK de una epoch que el servidor ha revertido.
    await this.assertEpochFloors(id);
    if (this.foreign.has(id)) return;
    const { local, server } = await this.pendingOnChain(id);
    if (server.length > 0) throw coded('rotation_pending_owner');
    for (const root of local.reverse()) {
      if ((await this.keyring.intents())[root]) {
        this.reportDropped((await this.rotate(root)).dropped);
      }
    }
  }

  /**
   * ¿Se podría escribir ya en `id` sin hacer nada antes? Como `ensureWritable`, pero nunca lanza una
   * rotación: para lo que llega de listas del servidor (subidas recuperadas al cargar, L4).
   */
  async writableNow(id: string): Promise<boolean> {
    if (!this.nodes.has(id)) return false;
    try {
      this.assertAccepted(id);
      await this.assertEpochFloors(id);
    } catch {
      return false;
    }
    if (this.foreign.has(id)) return true;
    const { local, server } = await this.pendingOnChain(id).catch(() => ({
      local: ['?'],
      server: [],
    }));
    return local.length === 0 && server.length === 0;
  }

  /**
   * Nada propio se cifra con la NK de un archivo recibido sin aceptar (ni de lo que cuelgue de él):
   * esa NK la eligió el remitente o el servidor, que podría hacer fallar `adopt` a propósito. El
   * 409 del servidor solo protege frente a uno honesto; esto, frente a cualquiera (A1).
   */
  assertAccepted(id: string): void {
    for (const n of this.ancestry(id).chain) {
      if (n.wrapKind !== 'parent' && n.wrapKind !== 'master') throw coded('request_pending');
    }
  }

  /** ¿Está `id` (o algo por encima) recibido por una solicitud y sin aceptar? */
  isPendingReceived(id: string): boolean {
    try {
      this.assertAccepted(id);
      return false;
    } catch {
      return true;
    }
  }

  /**
   * Acepta ya un archivo recibido (botón «Aceptar primero»). Lanza el error del servidor o
   * `request_pending` si sigue sin aceptarse (p. ej. en cuarentena o con una rotación pendiente).
   */
  async acceptReceived(id: string): Promise<void> {
    const imported = this.ancestry(id).chain.find((n) => n.wrapKind === 'sealed_import');
    if (imported?.wrapRef) {
      await this.acceptImport(imported.wrapRef);
      if (this.isPendingReceived(id)) throw coded('import_pending');
      this.emit();
      return;
    }
    const node = this.nodes.get(id);
    if (!node || node.wrapKind !== 'sealed_request') return;
    await this.adoptOne(node);
    this.emit();
  }

  /**
   * Destinatarios que tienen acceso heredado a lo que cuelgue de `parentId`, según los grants que
   * esta cuenta creó (llavero, Media 3), no según el servidor.
   */
  private async granteesAbove(parentId: string | null): Promise<Set<string>> {
    const out = new Set<string>();
    if (!parentId) return out;
    const chain = new Set(this.ancestry(parentId).chain.map((n) => n.id));
    for (const g of Object.values(await this.keyring.grants())) {
      if (chain.has(g.nodeId)) out.add(g.granteeId);
    }
    return out;
  }

  /** ¿Pierde alguien el acceso heredado al pasar `id` de su padre actual a `newParentId`? */
  private async losesAccess(id: string, newParentId: string): Promise<boolean> {
    const before = await this.granteesAbove(this.nodes.get(id)?.parentId ?? null);
    if (before.size === 0) return false;
    const after = await this.granteesAbove(newParentId);
    return [...before].some((g) => !after.has(g));
  }

  /**
   * Mover o restaurar algo propio (M2/Media 3): si según el llavero alguien pierde el acceso, la
   * intención se anota ANTES del cambio y se rota después, diga lo que diga el servidor. Si el
   * servidor marca además una rotación (defensa en profundidad), también se hace.
   */
  private async withAccessCheck(
    id: string,
    newParentId: string,
    change: () => Promise<void>,
  ): Promise<void> {
    const lost = await this.losesAccess(id, newParentId);
    const had = Boolean((await this.keyring.intents())[id]);
    if (lost && !had) await this.keyring.recordIntent(id, 'move');
    try {
      await change();
    } catch (error) {
      if (lost && !had) await this.keyring.clearIntents([id]).catch(() => undefined);
      throw error;
    }
    await this.afterChange();
    if (lost || this.serverPending.has(id)) {
      if (!lost) await this.keyring.recordIntent(id, 'move');
      this.reportDropped((await this.rotate(id)).dropped);
    }
  }

  async purge(id: string): Promise<void> {
    // Lo que el dueño borra para siempre ya no necesita rotarse: fuera sus intenciones y grants.
    const gone = new Set(
      [...this.nodes.values()].filter((n) => this.ancestry(n.id).chain.some((c) => c.id === id)),
    );
    const ids = [...gone].map((n) => n.id);
    await api('DELETE', `/api/nodes/${id}`);
    if (!this.foreign.has(id)) {
      const grants = await this.keyring.grants().catch(() => ({}));
      const set = new Set(ids);
      await this.keyring
        .forgetGrants(Object.entries(grants).flatMap(([g, r]) => (set.has(r.nodeId) ? [g] : [])))
        .catch(() => undefined);
      await this.keyring.clearIntents(ids).catch(() => undefined);
      // Purgado por el dueño: sus suelos ya no hacen falta (L2). Nunca por lo que el servidor oculte.
      await this.keyring.forgetFloors(ids, []).catch(() => undefined);
      this.epochMarks.forget(ids, []);
    }
    await this.afterChange();
  }
}
