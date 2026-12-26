/**
 * Motor de subidas (change 05, docs/criptografia.md §2.11). Cada archivo se cifra en el worker por
 * grupos de trozos de 1 MiB (hasta 32 por petición, 47 como máximo) que se suben con
 * `PUT /api/uploads/:id/chunks` y su SHA-256. Mientras una petición viaja se cifra la siguiente.
 * Reanudable: tras recargar, `GET /api/uploads` dice qué falta; el usuario vuelve a elegir el
 * archivo (se comprueban nombre, tamaño y fecha) y se suben solo los trozos que faltan.
 *
 * Aquí solo hay handles opacos de claves; el contenido en claro no sale del worker y los nombres en
 * claro no salen del navegador.
 */
import {
  type CreateFileResponse,
  type SyncNode,
  type UploadState,
  UPLOAD_CHUNKS_PER_REQUEST,
  UPLOAD_CHUNK_BYTES,
  chunkCountForPlain,
  cipherSizeForPlain,
  fromBase64Url,
  missingRanges,
  toBase64Url,
} from '@fers-drive/shared';
import {
  ApiError,
  GATEWAY_REDIRECT,
  api,
  assertNotGatewayRedirect,
  get,
  post,
  retryAfterOf,
} from '../api';
import { getCrypto } from '../crypto/instance';
import type { KeyHandle } from '../crypto/protocol';
import { type DriveStore, keepBothName, newId } from '../drive/store';

export type UploadStatus =
  'queued' | 'uploading' | 'paused' | 'done' | 'error' | 'cancelled' | 'needs_file';

/** Vista de una subida para la bandeja (sin claves ni archivos). */
export interface UploadTask {
  id: string;
  name: string;
  size: number;
  sent: number;
  status: UploadStatus;
  error: string | null;
  /** La subida viene de una sesión anterior y espera a que se vuelva a elegir el archivo. */
  resumed: boolean;
  /** Esperando turno por un límite del servidor (`429` con `Retry-After`, change 14). */
  waiting: boolean;
}

export type UploadTarget =
  { kind: 'new'; parentId: string; name: string } | { kind: 'version'; nodeId: string };

/**
 * Archivo que no es un `File` del navegador (change 21: compartido desde la app nativa). Se lee por
 * rangos al cifrar cada grupo de trozos, sin cargarlo entero en memoria.
 */
export interface RemoteFile {
  readonly remote: true;
  readonly name: string;
  readonly size: number;
  readonly type: string;
  readonly lastModified: number;
  /** Bytes `[start, end)` del archivo. */
  readRange(start: number, end: number): Promise<Blob>;
}

export type UploadFile = File | RemoteFile;

export const isRemoteFile = (f: UploadFile): f is RemoteFile =>
  (f as Partial<RemoteFile>).remote === true;

export interface UploadRequest {
  file: UploadFile;
  target: UploadTarget;
}

interface Job extends UploadTask {
  file: UploadFile | null;
  target: UploadTarget;
  upload: UploadState | null;
  cvk: KeyHandle | null;
  mtime: number | null;
  /** Nombre del archivo de origen (de `enc_vmeta`) para comprobar el archivo reelegido. */
  srcName: string | null;
  abort: AbortController | null;
  /** Subida anterior que se cancela al crear esta (archivo reelegido distinto). */
  replaces: string | null;
}

const MAX_ATTEMPTS = 6;
/**
 * Esperas por `429` (límite de subidas simultáneas, ancho de banda o servidor ocupado) que no
 * cuentan como intentos fallidos: el servidor dice cuánto esperar y la subida sigue después. Con
 * este tope (≈ 1 h con `Retry-After` de 2–5 s) una subida no queda esperando para siempre.
 */
const MAX_LIMIT_WAITS = 1200;
/** Objetivo de duración de cada petición: el número de trozos se adapta a la velocidad medida. */
const TARGET_REQUEST_MS = 15_000;

const sleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        reject(new DOMException('aborted', 'AbortError'));
      },
      { once: true },
    );
  });

const isAbort = (e: unknown) => e instanceof DOMException && e.name === 'AbortError';

/** Errores que merecen reintento con espera: red, 5xx, 429 y una subida momentáneamente ocupada. */
function retryable(e: unknown): boolean {
  if (!(e instanceof ApiError) || e.code === GATEWAY_REDIRECT) return false;
  return (
    e.status === 0 ||
    e.status >= 500 ||
    e.status === 429 ||
    e.code === 'upload_busy' ||
    e.code === 'checksum_mismatch'
  );
}

export interface UploaderOptions {
  /** Archivos que se suben a la vez. */
  concurrency?: number;
  /** Trozos por petición al empezar (luego se adapta, hasta 32). */
  initialChunksPerRequest?: number;
}

export class UploadManager {
  private readonly jobs: Job[] = [];
  private readonly listeners = new Set<() => void>();
  private readonly concurrency: number;
  private running = 0;
  private chunksPerRequest: number;
  private snapshotCache: UploadTask[] | null = null;
  private readonly completeListeners = new Set<(node: SyncNode) => void>();
  /**
   * Tras completar un archivo (change 13): genera sus miniaturas desde el `File` local. Recibe la
   * CVK de la versión y debe liberarla. Sin gancho, la CVK se libera al momento.
   */
  afterComplete:
    | ((input: {
        file: File;
        node: SyncNode;
        name: string;
        versionId: string;
        blobId: string;
        cvk: KeyHandle;
      }) => Promise<void>)
    | null = null;

  constructor(
    private readonly store: DriveStore,
    opts: UploaderOptions = {},
  ) {
    this.concurrency = opts.concurrency ?? 2;
    this.chunksPerRequest = opts.initialChunksPerRequest ?? 4;
  }

  /** Aviso al terminar cada archivo (para refrescar la vista). */
  onComplete(fn: (node: SyncNode) => void): () => void {
    this.completeListeners.add(fn);
    return () => this.completeListeners.delete(fn);
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Instantánea estable (para `useSyncExternalStore`). */
  snapshot(): UploadTask[] {
    this.snapshotCache ??= this.jobs.map((j) => ({
      id: j.id,
      name: j.name,
      size: j.size,
      sent: j.sent,
      status: j.status,
      error: j.error,
      resumed: j.resumed,
      waiting: j.waiting,
    }));
    return this.snapshotCache;
  }

  private emit(): void {
    this.snapshotCache = null;
    for (const fn of this.listeners) fn();
  }

  private job(id: string): Job | undefined {
    return this.jobs.find((j) => j.id === id);
  }

  /** Encola las subidas y devuelve sus ids (para seguirlas, p. ej. un lote compartido). */
  enqueue(requests: UploadRequest[]): string[] {
    const ids: string[] = [];
    for (const r of requests) {
      const id = newId();
      ids.push(id);
      this.jobs.push({
        id,
        name: r.target.kind === 'new' ? r.target.name : r.file.name,
        size: r.file.size,
        sent: 0,
        status: 'queued',
        error: null,
        resumed: false,
        waiting: false,
        file: r.file,
        target: r.target,
        upload: null,
        cvk: null,
        mtime: r.file.lastModified,
        srcName: r.file.name,
        abort: null,
        replaces: null,
      });
    }
    this.emit();
    this.pump();
    return ids;
  }

  /** Estado de una subida (o undefined si ya no está en la lista). */
  statusOf(id: string): UploadStatus | undefined {
    return this.job(id)?.status;
  }

  /** Recupera las subidas sin terminar de sesiones anteriores (requiere el árbol sincronizado). */
  async restore(): Promise<void> {
    const pending = await get<UploadState[]>('/api/uploads');
    for (const up of pending) {
      if (this.jobs.some((j) => j.upload?.id === up.id)) continue;
      const node = this.store.nodes.get(up.nodeId);
      if (!node) continue;
      // D-032 (LOW-3, L4): solo se ofrece reanudar donde se podría escribir ya. Una subida de un
      // archivo recibido sin aceptar o de otra epoch nunca podrá terminarse: se cancela en el
      // servidor. Con una rotación pendiente o una epoch revertida solo se omite (sin lanzar nada
      // desde una lista del servidor al cargar la página); se ofrecerá cuando se pueda.
      if (this.store.isPendingReceived(up.nodeId) || up.keyEpoch !== node.keyEpoch) {
        await this.deleteUpload(up).catch(() => undefined);
        continue;
      }
      if (!(await this.store.writableNow(up.nodeId))) continue;
      try {
        const { cvk, meta } = await getCrypto().call('openVersion', {
          nk: await this.store.key(up.nodeId),
          nodeId: up.nodeId,
          versionId: up.versionId,
          blobId: up.blobId,
          epoch: up.keyEpoch,
          wrappedCvk: fromBase64Url(up.wrappedCvk),
          encVmeta: fromBase64Url(up.encVmeta),
        });
        const name = (await this.store.name(up.nodeId)) ?? '?';
        const done = up.received.reduce((acc, [a, b]) => acc + (b - a), 0);
        this.jobs.push({
          id: newId(),
          name,
          size: meta.size,
          sent: Math.min(meta.size, done * UPLOAD_CHUNK_BYTES),
          status: 'needs_file',
          error: null,
          resumed: true,
          waiting: false,
          file: null,
          target:
            up.kind === 'file' && node.parentId
              ? { kind: 'new', parentId: node.parentId, name }
              : { kind: 'version', nodeId: up.nodeId },
          upload: up,
          cvk,
          mtime: meta.mtime ?? null,
          srcName: meta.srcName ?? null,
          abort: null,
          replaces: null,
        });
      } catch (e) {
        // Una subida que no se puede abrir no se ofrece. Si es ilegible de verdad (no un fallo
        // pasajero), tampoco se podría terminar: se cancela en el servidor.
        if ((e as { code?: string } | null)?.code === 'decrypt_failed') {
          await this.deleteUpload(up).catch(() => undefined);
        }
      }
    }
    this.emit();
  }

  /**
   * El usuario vuelve a elegir el archivo de una subida recuperada. Si nombre, tamaño y fecha
   * coinciden, se reanuda; si no, se sube como versión nueva (CVK nueva) del mismo archivo y la
   * subida anterior se cancela.
   */
  provideFile(id: string, file: File): 'resumed' | 'new_version' {
    const job = this.job(id);
    if (!job || job.status !== 'needs_file' || !job.upload) throw new Error('no such upload');
    // Se compara con el nombre del archivo de origen (el nodo puede llamarse «x (1).ext»); las
    // subidas sin él (anteriores) se comparan con el nombre del nodo.
    const same =
      file.name === (job.srcName ?? job.name) &&
      file.size === job.size &&
      file.lastModified === job.mtime;
    job.file = file;
    if (!same) {
      job.replaces = job.upload.id;
      job.target = { kind: 'version', nodeId: job.upload.nodeId };
      job.upload = null;
      this.releaseCvk(job);
      job.size = file.size;
      job.mtime = file.lastModified;
      job.srcName = file.name;
      job.sent = 0;
    }
    job.status = 'queued';
    job.error = null;
    this.emit();
    this.pump();
    return same ? 'resumed' : 'new_version';
  }

  pause(id: string): void {
    const job = this.job(id);
    if (!job || (job.status !== 'uploading' && job.status !== 'queued')) return;
    job.status = 'paused';
    job.abort?.abort();
    this.emit();
  }

  resume(id: string): void {
    const job = this.job(id);
    if (!job || (job.status !== 'paused' && job.status !== 'error') || !job.file) return;
    job.status = 'queued';
    job.error = null;
    this.emit();
    this.pump();
  }

  retry(id: string): void {
    this.resume(id);
  }

  async cancel(id: string): Promise<void> {
    const job = this.job(id);
    if (!job || job.status === 'done' || job.status === 'cancelled') return;
    job.status = 'cancelled';
    job.abort?.abort();
    this.emit();
    const upload = job.upload;
    job.upload = null;
    this.releaseCvk(job);
    if (upload) await this.deleteUpload(upload);
  }

  private async deleteUpload(upload: UploadState): Promise<void> {
    // Puede estar ocupada un instante (una petición en vuelo): se reintenta.
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        await api('DELETE', `/api/uploads/${upload.id}`);
        break;
      } catch (e) {
        if (e instanceof ApiError && e.code === 'not_found') break;
        if (!retryable(e)) break;
        await sleep(500 * 2 ** attempt);
      }
    }
    if (upload.kind === 'file') this.store.forget(upload.nodeId);
  }

  /**
   * Alta con reintentos. Si un intento anterior llegó al servidor pero se perdió la respuesta, el
   * reintento da 409: se adopta la subida que ya existe con ese nodo y esa versión.
   */
  private async createWithRetry<T>(
    nodeId: string,
    versionId: string,
    fn: () => Promise<T>,
  ): Promise<T | { upload: UploadState }> {
    let attempts = 0;
    try {
      return await this.withRetry(undefined, () => {
        attempts++;
        return fn();
      });
    } catch (e) {
      if (attempts > 1 && e instanceof ApiError && e.code === 'conflict') {
        const pending = await get<UploadState[]>('/api/uploads');
        const mine = pending.find((u) => u.versionId === versionId && u.nodeId === nodeId);
        if (mine) return { upload: mine };
      }
      throw e;
    }
  }

  /** Quita de la bandeja las terminadas y canceladas. */
  clearFinished(): void {
    for (let i = this.jobs.length - 1; i >= 0; i--) {
      if (this.jobs[i]!.status === 'done' || this.jobs[i]!.status === 'cancelled') {
        this.jobs.splice(i, 1);
      }
    }
    this.emit();
  }

  private releaseCvk(job: Job): void {
    if (job.cvk) {
      void getCrypto()
        .call('releaseKey', { handle: job.cvk })
        .catch(() => undefined);
      job.cvk = null;
    }
  }

  private pump(): void {
    while (this.running < this.concurrency) {
      const job = this.jobs.find((j) => j.status === 'queued');
      if (!job) return;
      job.status = 'uploading';
      this.running++;
      this.emit();
      void this.process(job).finally(() => {
        this.running--;
        this.pump();
      });
    }
  }

  private async process(job: Job): Promise<void> {
    const abort = new AbortController();
    job.abort = abort;
    try {
      if (!job.upload) {
        await this.create(job);
        // Cancelada mientras se creaba: `cancel()` no tenía aún la subida; se borra ya.
        if (job.status === 'cancelled') {
          const created = job.upload as UploadState | null;
          job.upload = null;
          this.releaseCvk(job);
          if (created) await this.deleteUpload(created);
          return;
        }
      } else {
        // Reanudar también es escribir con la NK del nodo (D-032, LOW-3).
        const prev = job.upload;
        await this.store.ensureWritable(prev.nodeId);
        const node = this.store.nodes.get(prev.nodeId);
        if (!node || node.keyEpoch !== prev.keyEpoch) throw new ApiError(409, 'stale_key');
        const fresh = await get<UploadState>(`/api/uploads/${prev.id}`);
        // La subida debe seguir siendo la misma (nodo, versión, blob y epoch).
        if (
          fresh.nodeId !== prev.nodeId ||
          fresh.versionId !== prev.versionId ||
          fresh.blobId !== prev.blobId ||
          fresh.keyEpoch !== prev.keyEpoch
        ) {
          throw new ApiError(409, 'conflict');
        }
        job.upload = fresh;
      }
      await this.sendMissing(job, abort.signal);
      const done = await this.withRetry(abort.signal, () =>
        post<{ node: SyncNode }>(`/api/uploads/${job.upload!.id}/complete`),
      );
      this.store.upsert(done.node);
      job.status = 'done';
      job.sent = job.size;
      const finished = job.upload!;
      job.upload = null;
      // Un archivo remoto (app nativa) no se relee para las miniaturas: se generan bajo demanda.
      if (this.afterComplete && job.cvk && job.file && !isRemoteFile(job.file)) {
        const file = job.file;
        const cvk = job.cvk;
        job.cvk = null;
        void this.afterComplete({
          file,
          node: done.node,
          name: job.target.kind === 'new' ? job.target.name : file.name,
          versionId: finished.versionId,
          blobId: finished.blobId,
          cvk,
        }).catch(() => undefined);
      }
      this.releaseCvk(job);
      for (const fn of this.completeListeners) fn(done.node);
    } catch (e) {
      if (job.status === 'paused' || job.status === 'cancelled') return;
      if (isAbort(e)) return;
      job.status = 'error';
      job.error = errorCodeOf(e);
      if (e instanceof ApiError && e.code === 'not_found' && job.upload) {
        // La subida ya no existe (caducó o se canceló en otra pestaña): reintentar empieza de cero.
        job.upload = null;
        this.releaseCvk(job);
        job.sent = 0;
      }
    } finally {
      job.abort = null;
      this.emit();
    }
  }

  /** Crea el nodo (si es nuevo) y la versión con su CVK, `enc_vmeta` y cabecera. */
  private async create(job: Job): Promise<void> {
    const file = job.file!;
    const c = getCrypto();
    const versionId = newId();
    const blobId = newId();
    const meta = {
      size: file.size,
      mtime: file.lastModified,
      mime: file.type || undefined,
      srcName: file.name,
    };
    const versionBase = { id: versionId, blobId, cipherSize: cipherSizeForPlain(file.size) };
    if (job.target.kind === 'new') {
      const { parentId, name } = job.target;
      // Nunca con la NK antigua de un subárbol con rotación pendiente (change 10, Baja 4).
      await this.store.ensureWritable(parentId);
      const nodeId = newId();
      const scope = this.store.scopeOf(parentId);
      const child = await c.call('createChildNode', {
        parent: await this.store.key(parentId),
        parentId,
        childId: nodeId,
        epoch: 0,
        name,
        scope,
      });
      try {
        const prep = await c.call('prepareVersion', {
          nk: child.nk,
          nodeId,
          versionId,
          blobId,
          epoch: 0,
          meta,
          scope,
        });
        job.cvk = prep.cvk;
        const res = await this.createWithRetry(nodeId, versionId, () =>
          post<CreateFileResponse>('/api/files', {
            id: nodeId,
            parentId,
            encMeta: toBase64Url(child.encMeta),
            wrappedKey: toBase64Url(child.wrappedKey),
            parentKeyEpoch: this.store.nodes.get(parentId)?.keyEpoch,
            version: {
              ...versionBase,
              keyEpoch: 0,
              wrappedCvk: toBase64Url(prep.wrappedCvk),
              encVmeta: toBase64Url(prep.encVmeta),
              header: toBase64Url(prep.header),
            },
          }),
        );
        if ('node' in res) this.store.upsert(res.node);
        job.upload = res.upload;
      } finally {
        await c.call('releaseKey', { handle: child.nk }).catch(() => undefined);
      }
    } else {
      const { nodeId } = job.target;
      if (!this.store.nodes.has(nodeId)) throw new ApiError(404, 'not_found');
      await this.store.ensureWritable(nodeId);
      const node = this.store.nodes.get(nodeId)!;
      const prep = await c.call('prepareVersion', {
        nk: await this.store.key(nodeId),
        nodeId,
        versionId,
        blobId,
        epoch: node.keyEpoch,
        meta,
        scope: this.store.scopeOf(nodeId),
      });
      job.cvk = prep.cvk;
      const res = await this.createWithRetry(nodeId, versionId, () =>
        post<{ upload: UploadState }>(`/api/nodes/${nodeId}/versions`, {
          ...versionBase,
          keyEpoch: node.keyEpoch,
          wrappedCvk: toBase64Url(prep.wrappedCvk),
          encVmeta: toBase64Url(prep.encVmeta),
          header: toBase64Url(prep.header),
        }),
      );
      job.upload = res.upload;
    }
    if (job.replaces) {
      const old = job.replaces;
      job.replaces = null;
      await api('DELETE', `/api/uploads/${old}`).catch(() => undefined);
    }
  }

  /**
   * Sube los trozos que faltan: cifra un grupo mientras el anterior viaja (como mucho dos grupos en
   * memoria) y adapta el tamaño del grupo para que cada petición dure ~15 s.
   */
  private async sendMissing(job: Job, signal: AbortSignal): Promise<void> {
    const upload = job.upload!;
    const file = job.file!;
    if (chunkCountForPlain(file.size) !== upload.totalChunks) {
      throw Object.assign(new Error('file_mismatch'), { code: 'file_mismatch' });
    }
    const missing = missingRanges(upload.received, upload.totalChunks);
    const received = upload.totalChunks - missing.reduce((acc, [a, b]) => acc + (b - a), 0);
    job.sent = Math.min(file.size, received * UPLOAD_CHUNK_BYTES);
    this.emit();
    const groups = (function* (self: UploadManager) {
      for (const [a, b] of missing) {
        for (let i = a; i < b;) {
          const count = Math.min(self.chunksPerRequest, b - i);
          yield [i, count] as const;
          i += count;
        }
      }
    })(this);
    const encrypt = async (g: readonly [number, number]) => {
      if (!isRemoteFile(file)) {
        return getCrypto().call('encryptFileChunks', {
          cvk: job.cvk!,
          blobId: upload.blobId,
          file,
          from: g[0],
          count: g[1],
          totalChunks: upload.totalChunks,
        });
      }
      // Remoto: solo los bytes de este grupo, con su posición y el tamaño total.
      const offset = g[0] * UPLOAD_CHUNK_BYTES;
      const end = Math.min(file.size, (g[0] + g[1]) * UPLOAD_CHUNK_BYTES);
      const part = await file.readRange(offset, end);
      return getCrypto().call('encryptFileChunks', {
        cvk: job.cvk!,
        blobId: upload.blobId,
        file: part,
        base: { offset, size: file.size },
        from: g[0],
        count: g[1],
        totalChunks: upload.totalChunks,
      });
    };
    let current = groups.next();
    let pending = current.done ? null : encrypt(current.value);
    while (!current.done && pending) {
      const group = current.value;
      const { data, sha256 } = await pending;
      if (signal.aborted) throw new DOMException('aborted', 'AbortError');
      current = groups.next();
      pending = current.done ? null : encrypt(current.value);
      pending?.catch(() => undefined);
      const started = performance.now();
      await this.withRetry(
        signal,
        () => this.put(upload.id, group[0], group[1], data, sha256, signal),
        job,
      );
      this.adapt(data.byteLength, performance.now() - started);
      job.sent = Math.min(file.size, job.sent + group[1] * UPLOAD_CHUNK_BYTES);
      this.emit();
    }
  }

  private adapt(bytes: number, ms: number): void {
    if (ms <= 0) return;
    const perChunkMs = ms / Math.max(1, bytes / UPLOAD_CHUNK_BYTES);
    const ideal = Math.floor(TARGET_REQUEST_MS / perChunkMs);
    this.chunksPerRequest = Math.max(1, Math.min(UPLOAD_CHUNKS_PER_REQUEST, ideal));
  }

  private async put(
    uploadId: string,
    from: number,
    count: number,
    data: Uint8Array,
    sha256: string,
    signal: AbortSignal,
  ): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`/api/uploads/${uploadId}/chunks?from=${from}&count=${count}`, {
        method: 'PUT',
        headers: {
          'content-type': 'application/octet-stream',
          'x-fd-sha256': sha256,
          'x-fd-csrf': '1',
        },
        body: data as Uint8Array<ArrayBuffer>,
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'manual',
        signal,
      });
    } catch (e) {
      if (isAbort(e)) throw e;
      throw new ApiError(0, 'network');
    }
    assertNotGatewayRedirect(res);
    if (!res.ok) {
      const body = (await res.json().catch(() => null)) as {
        error?: string;
        retryAfter?: number;
      } | null;
      throw new ApiError(
        res.status,
        body?.error ?? 'internal',
        body?.retryAfter ?? retryAfterOf(res),
      );
    }
  }

  /**
   * Reintenta con espera exponencial (o `Retry-After`) los errores transitorios. Un `429` con
   * `Retry-After` es un límite del servidor, no un fallo: se espera lo indicado sin gastar intentos
   * y la bandeja lo muestra como «esperando turno».
   */
  private async withRetry<T>(
    signal: AbortSignal | undefined,
    fn: () => Promise<T>,
    job?: Job,
  ): Promise<T> {
    let limitWaits = 0;
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await fn();
        this.setWaiting(job, false);
        return result;
      } catch (e) {
        if (isAbort(e) || !retryable(e)) throw e;
        const retryAfter = e instanceof ApiError ? e.retryAfter : undefined;
        const limited = e instanceof ApiError && e.status === 429 && retryAfter !== undefined;
        if (limited && limitWaits < MAX_LIMIT_WAITS) {
          limitWaits++;
          attempt--;
          this.setWaiting(job, true);
        } else if (attempt >= MAX_ATTEMPTS) {
          this.setWaiting(job, false);
          throw e;
        }
        const wait = retryAfter ? retryAfter * 1000 : Math.min(30_000, 500 * 2 ** attempt);
        await sleep(wait, signal);
      }
    }
  }

  private setWaiting(job: Job | undefined, waiting: boolean): void {
    if (!job || job.waiting === waiting) return;
    job.waiting = waiting;
    this.emit();
  }
}

export { keepBothName };

/**
 * Código de error para la bandeja. Un `quota_exceeded` sin cifras es el de la cuota de otro
 * propietario (subiendo a una carpeta compartida, change 10): mensaje propio.
 */
export function errorCodeOf(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === 'quota_exceeded' && typeof e.data?.quotaBytes !== 'number') {
      return 'quota_exceeded_owner';
    }
    return e.code;
  }
  return (e as { code?: string } | null)?.code ?? 'generic';
}
