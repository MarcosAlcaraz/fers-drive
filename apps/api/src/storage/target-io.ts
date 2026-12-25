import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import type {
  ByteRange,
  ObjectFile,
  ObjectStat,
  SpaceInfo,
  StorageBackend,
  WriteResult,
  WriteSource,
} from './backend.js';
import { StorageError } from './errors.js';

/** Plazo por defecto de una llamada al disco de un destino antes de darlo por colgado. */
export const TARGET_IO_TIMEOUT_MS = 60_000;
/** Llamadas simultáneas por destino (cada una puede ocupar un hilo del pool de libuv). */
/** Espera de turno de las lecturas interactivas (`FD_STORAGE_IO_INTERACTIVE_WAIT_SEC`). */
export const TARGET_IO_INTERACTIVE_WAIT_MS = 8_000;
export const TARGET_IO_CONCURRENCY = 2;
/**
 * Llamadas simultáneas a discos de destinos en total (D-035): `UV_THREADPOOL_SIZE` es 8 y lo
 * comparten argon2 (2 a la vez, D-033), `crypto`, zlib y el resto. Las llamadas colgadas siguen
 * contando hasta que responden: como mucho estas pueden quedar retenidas a la vez.
 */
export const TARGET_IO_GLOBAL_CONCURRENCY = 6;
/** Trozo de las escrituras en streaming y de los flujos de lectura (una llamada por trozo). */
export const TARGET_IO_PIECE_BYTES = 1024 * 1024;

type Waiter = { resolve: () => void; reject: (e: unknown) => void; key: string };

/**
 * E/S de los destinos de almacenamiento (change 18, D-035), como `SourceIo` del change 17 pero por
 * destino: un disco USB con problemas de alimentación puede desaparecer o colgarse, y cada llamada
 * de `fs` sin respuesta ocupa un hilo del pool de libuv (compartido con argon2, `crypto` y el resto
 * de la app). Garantías:
 * - por destino, como mucho `concurrency` llamadas en vuelo, y en total `globalConcurrency`; una
 *   llamada colgada sigue ocupando su turno hasta que responde (así el tope es real);
 * - la espera de turno tiene plazo (si vence, la llamada falla sin marcar el destino: puede ser otro
 *   el que retiene los turnos) y la llamada, ya en marcha, el suyo: nada espera indefinidamente;
 * - si vence el plazo de una llamada ya en marcha, el destino queda «colgado» (`unavailable`): no
 *   recibe más llamadas (las que esperaban turno fallan ya) hasta que todas las colgadas respondan;
 * - las escrituras en streaming, los flujos de lectura y la copia en el mismo destino se hacen por
 *   trozos, cada uno una llamada con turno y plazo: nunca retienen un turno mientras esperan a la
 *   red y una operación grande que avanza nunca se toma por un disco colgado (solo el barrido de
 *   temporales usa el plazo largo, `longTimeoutMs`).
 * Una llamada colgada no se puede cancelar (riesgo residual documentado en D-035).
 */
export class TargetIo {
  timeoutMs: number;
  longTimeoutMs: number;
  /** Espera de turno de las lecturas interactivas (descargas): corta, para responder «ocupado» ya. */
  interactiveWaitMs: number;
  concurrency: number;
  globalConcurrency: number;
  private readonly active = new Map<string, number>();
  private globalActive = 0;
  private readonly queue: Waiter[] = [];
  private readonly stuck = new Map<string, number>();
  /** Aviso al quedar colgado un destino (para el registro). */
  onStuck: ((key: string) => void) | null = null;

  constructor(
    opts: {
      timeoutMs?: number;
      longTimeoutMs?: number;
      interactiveWaitMs?: number;
      concurrency?: number;
      globalConcurrency?: number;
    } = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? TARGET_IO_TIMEOUT_MS;
    this.longTimeoutMs = opts.longTimeoutMs ?? this.timeoutMs * 10;
    this.interactiveWaitMs = Math.min(
      opts.interactiveWaitMs ?? TARGET_IO_INTERACTIVE_WAIT_MS,
      this.timeoutMs,
    );
    this.concurrency = opts.concurrency ?? TARGET_IO_CONCURRENCY;
    this.globalConcurrency = opts.globalConcurrency ?? TARGET_IO_GLOBAL_CONCURRENCY;
  }

  isStuck(key: string): boolean {
    return this.stuck.has(key);
  }

  /** Llamadas en vuelo (incluidas las colgadas): para pruebas y diagnóstico. */
  inFlight(key?: string): number {
    return key === undefined ? this.globalActive : (this.active.get(key) ?? 0);
  }

  private canStart(key: string): boolean {
    return (
      (this.active.get(key) ?? 0) < this.concurrency && this.globalActive < this.globalConcurrency
    );
  }

  private take(key: string): void {
    this.active.set(key, (this.active.get(key) ?? 0) + 1);
    this.globalActive++;
  }

  private release(key: string): void {
    const n = (this.active.get(key) ?? 1) - 1;
    if (n <= 0) this.active.delete(key);
    else this.active.set(key, n);
    this.globalActive--;
    this.pump();
  }

  /** Da turno, en orden de llegada, a los que ya pueden empezar (otro destino no bloquea a este). */
  private pump(): void {
    for (let i = 0; i < this.queue.length;) {
      const w = this.queue[i]!;
      if (this.stuck.has(w.key)) {
        this.queue.splice(i, 1);
        w.reject(new StorageError('unavailable', 'storage target is not responding'));
        continue;
      }
      if (!this.canStart(w.key)) {
        i++;
        continue;
      }
      this.queue.splice(i, 1);
      this.take(w.key);
      w.resolve();
    }
  }

  private markStuck(key: string): void {
    this.stuck.set(key, (this.stuck.get(key) ?? 0) + 1);
    this.onStuck?.(key);
    this.pump();
  }

  private unstick(key: string): void {
    const n = (this.stuck.get(key) ?? 1) - 1;
    if (n <= 0) this.stuck.delete(key);
    else this.stuck.set(key, n);
  }

  /**
   * Ejecuta `fn` con turno y plazo (`timeoutMs` para la llamada y, salvo `waitMs`, otro tanto para
   * conseguir turno; `'long'` = plazo largo). Falla con `busy` si no hay turno a tiempo, y con
   * `unavailable` si el destino está colgado o si vence el plazo (en ese caso queda colgado).
   */
  async run<T>(
    key: string,
    fn: () => Promise<T>,
    timeoutMs: number | 'long' = this.timeoutMs,
    opts: { waitMs?: number } = {},
  ): Promise<T> {
    if (this.stuck.has(key)) {
      throw new StorageError('unavailable', 'storage target is not responding');
    }
    const limit = timeoutMs === 'long' ? this.longTimeoutMs : timeoutMs;
    if (this.canStart(key) && !this.queue.some((w) => w.key === key)) {
      this.take(key);
    } else {
      await new Promise<void>((resolve, reject) => {
        const w: Waiter = { resolve: () => (clearTimeout(timer), resolve()), reject, key };
        // Sin turno a tiempo: `busy` (reintentable), sin marcar el destino: puede ser carga normal
        // u otro destino el que retiene los turnos globales.
        const timer = setTimeout(() => {
          const i = this.queue.indexOf(w);
          if (i >= 0) this.queue.splice(i, 1);
          reject(new StorageError('busy', 'storage io queue timed out'));
        }, opts.waitMs ?? limit);
        w.reject = (e) => {
          clearTimeout(timer);
          reject(e);
        };
        this.queue.push(w);
      });
    }
    let op: Promise<T>;
    try {
      op = fn();
    } catch (error) {
      this.release(key);
      throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = Symbol('expired');
    const timeout = new Promise<typeof expired>((r) => {
      timer = setTimeout(() => r(expired), limit);
    });
    let out: T | typeof expired;
    try {
      out = await Promise.race([op, timeout]);
    } catch (error) {
      clearTimeout(timer);
      this.release(key);
      throw error;
    }
    clearTimeout(timer);
    if (out !== expired) {
      this.release(key);
      return out as T;
    }
    // Colgada: sigue ocupando su turno (y el hilo) hasta que responda.
    this.markStuck(key);
    const settle = () => {
      this.unstick(key);
      this.release(key);
    };
    op.then(settle, settle);
    throw new StorageError('unavailable', 'storage target timed out');
  }
}

/**
 * Backend con la E/S de un destino pasada por `TargetIo`: cada llamada a `fs` tiene turno y plazo.
 * Las escrituras en streaming se hacen por trozos (cada uno, una escritura acotada) y los flujos de
 * lectura leen por trozos con plazo (`openFile`), así que la espera a la red nunca retiene un turno
 * y un disco que se cuelga a mitad de un flujo se detecta.
 */
export class GuardedBackend implements StorageBackend {
  private interactiveView: GuardedBackend | null = null;

  constructor(
    readonly raw: StorageBackend,
    private readonly io: TargetIo,
    private readonly key: string,
    /** Espera de turno propia (vista interactiva); por defecto, la del plazo de la llamada. */
    private readonly waitMs?: number,
  ) {}

  get root(): string {
    return this.raw.root;
  }

  /**
   * El mismo destino con la espera de turno corta de las lecturas interactivas (descargas): si el
   * disco está muy cargado, la petición recibe `busy` (503 reintentable) en segundos.
   */
  interactive(): GuardedBackend {
    this.interactiveView ??= new GuardedBackend(
      this.raw,
      this.io,
      this.key,
      this.io.interactiveWaitMs,
    );
    return this.interactiveView;
  }

  private run<T>(fn: () => Promise<T>, timeout?: number | 'long'): Promise<T> {
    return this.io.run(this.key, fn, timeout, { waitMs: this.waitMs });
  }

  init(): Promise<void> {
    return this.run(() => this.raw.init());
  }
  createTemp(): Promise<string> {
    return this.run(() => this.raw.createTemp());
  }

  async writeAt(
    tempId: string,
    offset: number,
    source: WriteSource,
    opts: { sha256?: string; maxBytes?: number; limit?: number } = {},
  ): Promise<WriteResult> {
    if (source instanceof Uint8Array) {
      return this.run(() => this.raw.writeAt(tempId, offset, source, opts));
    }
    // Streaming: se agrupa en trozos y cada uno es una escritura acotada con su plazo.
    const max = opts.maxBytes ?? Number.MAX_SAFE_INTEGER;
    const limit = opts.limit ?? Number.MAX_SAFE_INTEGER;
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('invalid offset');
    if (offset > limit) throw new StorageError('too_large');
    const hash = createHash('sha256');
    let written = 0;
    let parts: Uint8Array[] = [];
    let partBytes = 0;
    const flush = async () => {
      if (partBytes === 0) return;
      const piece = parts.length === 1 ? parts[0]! : Buffer.concat(parts, partBytes);
      parts = [];
      partBytes = 0;
      const at = offset + written;
      await this.run(() => this.raw.writeAt(tempId, at, piece, { limit }));
      written += piece.byteLength;
    };
    for await (const chunk of source) {
      // Se comprueba antes de escribir: nunca se escribe fuera del límite.
      if (
        written + partBytes + chunk.byteLength > max ||
        offset + written + partBytes + chunk.byteLength > limit
      ) {
        throw new StorageError('too_large');
      }
      hash.update(chunk);
      parts.push(chunk);
      partBytes += chunk.byteLength;
      if (partBytes >= TARGET_IO_PIECE_BYTES) await flush();
    }
    await flush();
    if (written === 0) await this.run(() => this.raw.writeAt(tempId, offset, new Uint8Array(0)));
    const sha256 = hash.digest('hex');
    if (opts.sha256 !== undefined && opts.sha256.toLowerCase() !== sha256) {
      throw new StorageError('integrity', 'sha256 mismatch');
    }
    return { bytes: written, sha256 };
  }

  syncTemp(tempId: string): Promise<void> {
    return this.run(() => this.raw.syncTemp(tempId));
  }
  tempSize(tempId: string): Promise<number> {
    return this.run(() => this.raw.tempSize(tempId));
  }
  commit(tempId: string, objectId: string, expectedSize: number): Promise<void> {
    return this.run(() => this.raw.commit(tempId, objectId, expectedSize));
  }
  commitReplace(tempId: string, objectId: string, expectedSize: number): Promise<void> {
    return this.run(() => this.raw.commitReplace(tempId, objectId, expectedSize));
  }
  removeTemp(tempId: string): Promise<void> {
    return this.run(() => this.raw.removeTemp(tempId));
  }
  stat(objectId: string): Promise<ObjectStat | null> {
    return this.run(() => this.raw.stat(objectId));
  }
  openFile(objectId: string): Promise<ObjectFile> {
    return this.run(() => this.raw.openFile(objectId));
  }

  /**
   * Flujo de lectura por trozos, cada uno una llamada con turno y plazo: si el disco se cuelga a
   * mitad, el trozo vence, el destino queda colgado y el flujo falla con `unavailable`.
   */
  async openRead(objectId: string, range?: ByteRange): Promise<{ stream: Readable; size: number }> {
    const file = await this.openFile(objectId);
    if (range && (range.start < 0 || range.end < range.start || range.end >= file.size)) {
      await this.closeFile(file);
      throw new RangeError('range outside the object');
    }
    let pos = range ? range.start : 0;
    const end = range ? range.end + 1 : file.size;
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      void this.closeFile(file);
    };
    const stream = new Readable({
      highWaterMark: TARGET_IO_PIECE_BYTES,
      read: () => {
        if (pos >= end) {
          close();
          stream.push(null);
          return;
        }
        const n = Math.min(TARGET_IO_PIECE_BYTES, end - pos);
        const at = pos;
        this.run(() => file.read(at, n)).then(
          (buf) => {
            if (buf.length === 0) {
              close();
              stream.destroy(new StorageError('integrity', 'object shorter than expected'));
              return;
            }
            pos += buf.length;
            stream.push(buf);
          },
          (error: unknown) => {
            close();
            stream.destroy(error instanceof Error ? error : new Error(String(error)));
          },
        );
      },
      destroy: (error, cb) => {
        close();
        cb(error);
      },
    });
    return { stream, size: file.size };
  }

  /** Cierra con turno; si el destino no da turno (colgado), sin él: nunca se pierde el descriptor. */
  private async closeFile(file: ObjectFile): Promise<void> {
    await this.run(() => file.close()).catch(() => {
      void file.close().catch(() => undefined);
    });
  }

  remove(objectId: string): Promise<boolean> {
    return this.run(() => this.raw.remove(objectId));
  }
  /**
   * Copia en el mismo destino: reflink si se puede (una llamada); si no, por trozos, cada uno con su
   * turno y plazo, así que una copia grande que avanza nunca se toma por un disco colgado. Con
   * `sha256` (referencia del origen), la copia por trozos se resume al vuelo y no se publica si no
   * coincide (`integrity`).
   */
  async copy(sourceId: string, targetId: string, opts: { sha256?: string } = {}): Promise<void> {
    if (await this.run(() => this.raw.cloneObject(sourceId, targetId))) return;
    const file = await this.openFile(sourceId);
    let temp: string | null = null;
    const hash = opts.sha256 ? createHash('sha256') : null;
    try {
      temp = await this.createTemp();
      const t = temp;
      for (let off = 0; off < file.size; off += TARGET_IO_PIECE_BYTES) {
        const n = Math.min(TARGET_IO_PIECE_BYTES, file.size - off);
        const at = off;
        const buf = await this.run(() => file.read(at, n));
        if (buf.length !== n) throw new StorageError('integrity', 'object changed while copying');
        hash?.update(buf);
        await this.run(() => this.raw.writeAt(t, at, buf, { limit: file.size }));
      }
      if (hash && hash.digest('hex') !== opts.sha256) {
        throw new StorageError('integrity', 'copy does not match the reference');
      }
      await this.commit(t, targetId, file.size);
      temp = null;
    } finally {
      if (temp) await this.removeTemp(temp).catch(() => undefined);
      await this.closeFile(file);
    }
  }
  space(): Promise<SpaceInfo> {
    return this.run(() => this.raw.space());
  }
  sweepTemps(olderThanMs: number, keep?: ReadonlySet<string>, now?: number): Promise<number> {
    return this.run(() => this.raw.sweepTemps(olderThanMs, keep, now), 'long');
  }
  listObjectDirs(prefix: string): Promise<string[]> {
    return this.run(() => this.raw.listObjectDirs(prefix));
  }
  listObjects(prefix: string, sub: string): Promise<string[]> {
    return this.run(() => this.raw.listObjects(prefix, sub));
  }
  cloneObject(sourceId: string, targetId: string): Promise<boolean> {
    return this.run(() => this.raw.cloneObject(sourceId, targetId));
  }
  readMarker(): Promise<string | null> {
    return this.run(() => this.raw.readMarker());
  }
  probeMarker(): Promise<string | null> {
    return this.run(() => this.raw.probeMarker());
  }
  writeMarker(targetId: string): Promise<void> {
    return this.run(() => this.raw.writeMarker(targetId));
  }
  abandon(): Promise<void> {
    return this.run(() => this.raw.abandon());
  }
  device(): Promise<number> {
    return this.run(() => this.raw.device());
  }

  /** Lee `[start, start + length)` entero, por trozos con plazo (migración, verificación). */
  async readRange(objectId: string, start: number, length: number): Promise<Buffer> {
    if (length === 0) return Buffer.alloc(0);
    const file = await this.openFile(objectId);
    try {
      const parts: Buffer[] = [];
      let got = 0;
      while (got < length) {
        const n = Math.min(TARGET_IO_PIECE_BYTES, length - got);
        const at = start + got;
        const buf = await this.run(() => file.read(at, n));
        if (buf.length === 0) break;
        parts.push(buf);
        got += buf.length;
      }
      return Buffer.concat(parts, got);
    } finally {
      await this.closeFile(file);
    }
  }
}
