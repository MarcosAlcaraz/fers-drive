/**
 * Miniaturas de la cuadrícula y vistas previas (change 13, D-028). Para cada archivo visible:
 * 1. si su versión vigente tiene el derivado, el worker de cripto lo pide y lo descifra con la clave
 *    derivada de la CVK, y aquí se crea una URL `blob:` (imagen WebP/JPEG verificada);
 * 2. si no lo tiene y se puede escribir en el archivo (dueño o editor de un archivo aceptado), se
 *    genera bajo demanda desde el contenido (topes por tipo) y se sube cifrado;
 * 3. si no, null: la vista muestra el icono del tipo.
 * Las URL viven en una caché en memoria acotada (LRU); nada se guarda en disco.
 */
import { type FileVersion, fromBase64Url } from '@fers-drive/shared';
import { ApiError, assertNotGatewayRedirect } from '../api';
import { getCrypto } from '../crypto/instance';
import type { DerivativeKind, KeyHandle } from '../crypto/protocol';
import { type FileSource, openFile } from '../transfer/download';
import { generateDerivatives, verifyDerivativeImage } from './generate';
import {
  DERIVATIVE_EDGES,
  PREVIEW_LIMITS,
  type ThumbSourceKind,
  maxSourceBytes,
  thumbSourceOf,
} from './limits';
import type { RenderedDerivatives } from './render';

/** URL `blob:` lista para un `<img>`, o null si no hay (o no se puede descifrar). */
export type ThumbUrl = string | null;

export interface ThumbOptions {
  /** Versión vigente sin pedir nada (para la clave de caché). */
  versionOf(id: string): string | null;
  /**
   * Camino de claves del nodo (D-032): forma parte de la clave de caché, para que una imagen
   * descifrada por otro camino (p. ej. de un archivo sellado o recibido al que el servidor apunta
   * un archivo propio) nunca se enseñe como la de este nodo. `null`: sin camino, no se muestra.
   */
  pathOf?(id: string): string | null;
  /** ¿Se puede generar y subir el derivado de este archivo? (dueño o editor, archivo aceptado). */
  canGenerate?(id: string): boolean;
  /** URL de streaming de un vídeo (SW, change 05), para generar su fotograma bajo demanda. */
  mediaUrl?(id: string): Promise<{ url: string; close(): void } | null>;
  /** Usuario de la sesión: los SVG solo se rasterizan bajo demanda si los subió él (B4). */
  selfId?: string;
  /** Dónde recordar entre sesiones qué versiones no se pueden generar (por defecto `localStorage`). */
  skipStore?: SkipStore;
  /** Entradas máximas de la caché de URL. */
  maxEntries?: number;
  /** Peticiones a la vez. */
  concurrency?: number;
}

const DEFAULT_MAX = 400;

/** Versiones cuya generación falló o no aplica: no se reintenta (B3). */
export interface SkipStore {
  has(versionId: string): boolean;
  add(versionId: string): void;
  delete(versionId: string): void;
}

const SKIP_KEY = 'fd.thumbs.skip';
const SKIP_MAX = 5000;

/**
 * Lista persistente en `localStorage` (solo ids de versión, que el servidor ya conoce; ningún
 * nombre ni contenido). Acotada: se olvidan las más antiguas.
 */
export function localSkipStore(
  storage: Storage | null = globalThis.localStorage ?? null,
): SkipStore {
  let ids: string[] = [];
  try {
    const raw = storage?.getItem(SKIP_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (Array.isArray(parsed)) ids = parsed.filter((x): x is string => typeof x === 'string');
  } catch {
    ids = [];
  }
  const set = new Set(ids);
  const save = () => {
    try {
      storage?.setItem(SKIP_KEY, JSON.stringify([...set]));
    } catch {
      // Sin espacio o sin permiso: queda en memoria.
    }
  };
  return {
    has: (id) => set.has(id),
    add: (id) => {
      if (set.has(id)) return;
      set.add(id);
      while (set.size > SKIP_MAX) set.delete(set.values().next().value as string);
      save();
    },
    delete: (id) => {
      if (set.delete(id)) save();
    },
  };
}

/** Sube un derivado ya cifrado (`PUT /api/versions/:id/derivatives/:kind`). */
async function putDerivative(versionId: string, kind: DerivativeKind, cipher: Uint8Array) {
  let res: Response;
  try {
    res = await fetch(`/api/versions/${versionId}/derivatives/${kind}`, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream', 'x-fd-csrf': '1' },
      body: cipher as Uint8Array<ArrayBuffer>,
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'manual',
    });
  } catch {
    throw new ApiError(0, 'network');
  }
  assertNotGatewayRedirect(res);
  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new ApiError(res.status, body?.error ?? 'internal');
  }
}

/** Cifra y sube miniatura y vista previa de una versión con su CVK (que sigue en el worker). */
export async function uploadDerivatives(
  versionId: string,
  blobId: string,
  cvk: KeyHandle,
  rendered: RenderedDerivatives,
): Promise<void> {
  const c = getCrypto();
  for (const kind of ['thumb', 'preview'] as const) {
    const { cipher } = await c.call('encryptDerivative', {
      cvk,
      blobId,
      kind,
      image: rendered[kind],
    });
    await putDerivative(versionId, kind, cipher);
  }
}

/** Los primeros `max` bytes de un stream (y lo cancela). */
async function readPrefix(stream: ReadableStream<Uint8Array>, max: number): Promise<Blob> {
  const reader = stream.getReader();
  const parts: Uint8Array<ArrayBuffer>[] = [];
  let got = 0;
  try {
    while (got < max) {
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value as Uint8Array<ArrayBuffer>);
      got += value.byteLength;
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return new Blob(parts).slice(0, max);
}

export class ThumbnailService {
  /** `versionId:kind` → URL o null. Orden de inserción = LRU. */
  private readonly cache = new Map<string, ThumbUrl>();
  private readonly inflight = new Map<string, Promise<ThumbUrl>>();
  /** Versiones cuya generación ya falló o no aplica (no se reintenta, tampoco en otra sesión). */
  private readonly noGenerate: SkipStore;
  /** Fallos pasajeros (red, cuota): no se reintentan en esta sesión, pero sí en la siguiente. */
  private readonly failedNow = new Set<string>();
  private readonly listeners = new Set<() => void>();
  private active = 0;
  private readonly waiting: (() => void)[] = [];
  private genChain: Promise<unknown> = Promise.resolve();
  private readonly max: number;
  private readonly concurrency: number;

  constructor(
    private readonly source: FileSource,
    private readonly opts: ThumbOptions,
  ) {
    this.max = opts.maxEntries ?? DEFAULT_MAX;
    this.noGenerate = opts.skipStore ?? localSkipStore();
    this.concurrency = opts.concurrency ?? 3;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn();
  }

  /** Clave de caché: nodo, camino de claves, versión y tipo (D-032; no solo la versión). */
  private key(id: string, kind: DerivativeKind): string | null {
    const v = this.opts.versionOf(id);
    if (!v) return null;
    const path = this.opts.pathOf ? this.opts.pathOf(id) : '-';
    return path === null ? null : `${id}#${path}:${v}:${kind}`;
  }

  /** Sin esperar: URL, null (no hay) o undefined (sin pedir aún). */
  peek(id: string, kind: DerivativeKind = 'thumb'): ThumbUrl | undefined {
    const k = this.key(id, kind);
    if (!k) return null;
    const v = this.cache.get(k);
    if (v !== undefined) {
      // Recién usada: al final.
      this.cache.delete(k);
      this.cache.set(k, v);
    }
    return v;
  }

  private remember(k: string, url: ThumbUrl): void {
    const previous = this.cache.get(k);
    if (previous && previous !== url) URL.revokeObjectURL(previous);
    this.cache.delete(k);
    this.cache.set(k, url);
    while (this.cache.size > this.max) {
      const [oldest, old] = this.cache.entries().next().value as [string, ThumbUrl];
      this.cache.delete(oldest);
      if (old) URL.revokeObjectURL(old);
    }
  }

  private async slot<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active++;
    try {
      return await fn();
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  /** Miniatura (o vista previa) de la versión vigente de `id`. */
  load(id: string, kind: DerivativeKind = 'thumb'): Promise<ThumbUrl> {
    const k = this.key(id, kind);
    if (!k) return Promise.resolve(null);
    const cached = this.cache.get(k);
    if (cached !== undefined) return Promise.resolve(cached);
    let pending = this.inflight.get(k);
    if (!pending) {
      pending = this.slot(() => this.fetchOrGenerate(id, kind))
        .catch(() => null)
        .then((url) => {
          this.inflight.delete(k);
          this.remember(k, url);
          this.emit();
          return url;
        });
      this.inflight.set(k, pending);
    }
    return pending;
  }

  private async withCvk<T>(id: string, version: FileVersion, fn: (cvk: KeyHandle) => Promise<T>) {
    const node = this.source.nodes.get(id);
    if (!node) throw new Error('unknown node');
    const c = getCrypto();
    const { cvk } = await c.call('unwrapContentKey', {
      nk: await this.source.key(id),
      versionId: version.id,
      nodeId: id,
      epoch: node.keyEpoch,
      wrapped: fromBase64Url(version.wrappedCvk),
    });
    try {
      return await fn(cvk);
    } finally {
      await c.call('releaseKey', { handle: cvk }).catch(() => undefined);
    }
  }

  private async fetchOrGenerate(id: string, kind: DerivativeKind): Promise<ThumbUrl> {
    const version = await this.source.currentVersion(id);
    // La versión debe ser la vigente que conoce el árbol (y su CVK solo abre con el AAD de este
    // nodo y esta versión): otra cosa no se guarda bajo su clave.
    if (version.id !== this.opts.versionOf(id)) return null;
    if (version.derivatives?.includes(kind)) {
      const { data, mime } = await this.withCvk(id, version, (cvk) =>
        getCrypto().call('fetchDerivative', {
          cvk,
          versionId: version.id,
          blobId: version.blobId,
          kind,
          source: this.source.blobSource,
        }),
      );
      // M1: decodificado y re-codificado en un worker con tope de tiempo, nunca aquí.
      const verified = await verifyDerivativeImage(data, mime, DERIVATIVE_EDGES[kind]);
      return URL.createObjectURL(
        new Blob([verified.data as Uint8Array<ArrayBuffer>], { type: verified.mime }),
      );
    }
    if (
      !this.opts.canGenerate?.(id) ||
      this.noGenerate.has(version.id) ||
      this.failedNow.has(version.id)
    ) {
      return null;
    }
    // Una generación a la vez (decodificar es caro): se encadena.
    const run = this.genChain.then(() => this.generateFor(id, version, kind));
    this.genChain = run.catch(() => undefined);
    return run;
  }

  /** Genera desde el contenido, sube ambos derivados y devuelve el pedido. */
  private async generateFor(
    id: string,
    version: FileVersion,
    kind: DerivativeKind,
  ): Promise<ThumbUrl> {
    const name = await this.source.name(id);
    const file = await openFile(this.source, id, version.id);
    let rendered: RenderedDerivatives;
    try {
      const source: ThumbSourceKind | null = thumbSourceOf(name, file.meta.mime);
      if (!source || file.size > maxSourceBytes(source)) {
        this.noGenerate.add(version.id);
        return null;
      }
      // B4: un SVG ajeno no se rasteriza bajo demanda (el `<img>` corre en el hilo principal).
      if (source === 'svg' && (!this.opts.selfId || version.createdBy !== this.opts.selfId)) {
        this.noGenerate.add(version.id);
        return null;
      }
      try {
        if (source === 'video') {
          const media = await this.opts.mediaUrl?.(id);
          if (!media) {
            this.failedNow.add(version.id);
            return null;
          }
          try {
            rendered = await generateDerivatives({ kind: 'video', videoUrl: media.url });
          } finally {
            media.close();
          }
        } else {
          // El texto solo necesita el principio; lo demás, entero (con los topes de arriba).
          const blob =
            source === 'text'
              ? await readPrefix(file.stream(), PREVIEW_LIMITS.textReadBytes)
              : await new Response(file.stream()).blob();
          rendered = await generateDerivatives({ kind: source, blob });
        }
      } catch {
        this.noGenerate.add(version.id);
        return null;
      }
      // Subirlos es opcional: sin cuota o sin permiso, se muestran igual en esta sesión.
      // La CVK del archivo abierto ya se liberó al terminar de leer: se abre otra vez.
      await this.withCvk(id, version, (cvk) =>
        uploadDerivatives(version.id, version.blobId, cvk, rendered),
      ).catch(() => {
        this.failedNow.add(version.id);
      });
    } finally {
      await file.close();
    }
    const other: DerivativeKind = kind === 'thumb' ? 'preview' : 'thumb';
    const otherUrl = URL.createObjectURL(
      new Blob([rendered[other] as Uint8Array<ArrayBuffer>], { type: rendered.mime }),
    );
    this.remember(`${version.id}:${other}`, otherUrl);
    return URL.createObjectURL(
      new Blob([rendered[kind] as Uint8Array<ArrayBuffer>], { type: rendered.mime }),
    );
  }

  /**
   * Tras subir un archivo (bandeja de subidas): genera los derivados desde el `File` local, sin
   * volver a descargar nada. Se queda con la CVK y la libera al terminar.
   */
  async afterUpload(input: {
    file: File;
    name: string;
    versionId: string;
    blobId: string;
    cvk: KeyHandle;
  }): Promise<void> {
    const c = getCrypto();
    try {
      const source = thumbSourceOf(input.name, input.file.type || undefined);
      if (!source || input.file.size > maxSourceBytes(source)) return;
      const run = this.genChain.then(() =>
        generateDerivatives(
          source === 'video'
            ? { kind: 'video', blob: input.file }
            : { kind: source, blob: input.file },
        ),
      );
      this.genChain = run.catch(() => undefined);
      let rendered: RenderedDerivatives;
      try {
        rendered = await run;
      } catch {
        this.noGenerate.add(input.versionId);
        return;
      }
      for (const kind of ['thumb', 'preview'] as const) {
        this.remember(
          `${input.versionId}:${kind}`,
          URL.createObjectURL(
            new Blob([rendered[kind] as Uint8Array<ArrayBuffer>], { type: rendered.mime }),
          ),
        );
      }
      this.emit();
      await uploadDerivatives(input.versionId, input.blobId, input.cvk, rendered).catch(
        () => undefined,
      );
    } finally {
      await c.call('releaseKey', { handle: input.cvk }).catch(() => undefined);
    }
  }

  /**
   * «Regenerar vista previa» (B1, solo el dueño): vuelve a generar desde el contenido y sustituye
   * los derivados de la versión vigente. Devuelve si se pudo.
   */
  async regenerate(id: string): Promise<boolean> {
    const version = await this.source.currentVersion(id);
    this.noGenerate.delete(version.id);
    this.failedNow.delete(version.id);
    const url = await this.generateFor(id, version, 'thumb').catch(() => null);
    const ok = url !== null && !this.failedNow.has(version.id);
    if (url) {
      this.remember(`${version.id}:thumb`, url);
      this.emit();
    }
    return ok;
  }

  /** Libera todas las URL (cerrar sesión). */
  dispose(): void {
    for (const url of this.cache.values()) if (url) URL.revokeObjectURL(url);
    this.cache.clear();
    this.listeners.clear();
  }
}
