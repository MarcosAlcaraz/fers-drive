/**
 * Generación de miniaturas en el navegador (change 13, D-028). Según el tipo:
 * - imagen rasterizada → worker de miniaturas (dimensiones de cabecera antes de decodificar);
 * - SVG → `<img>` (sin scripts ni recursos externos) → `ImageBitmap` → worker;
 * - vídeo → un fotograma desde un `<video>` silenciado → worker;
 * - PDF → primera página con pdf.js → worker;
 * - texto → primeras líneas como texto plano → worker.
 * Todo con topes de tamaño y de tiempo; un fallo devuelve null (se ve el icono del tipo).
 */
import {
  DERIVATIVE_EDGES,
  PREVIEW_LIMITS,
  type ThumbSourceKind,
  maxSourceBytes,
  svgAllowed,
} from './limits';
import type { RenderedDerivatives } from './render';
import type { ThumbJob, ThumbReply, VerifiedImage } from './thumb-protocol';

type JobInput =
  | { op: 'image'; blob: Blob }
  | { op: 'bitmap'; bitmap: ImageBitmap }
  | { op: 'text'; text: string }
  | { op: 'verify'; data: Uint8Array; mime: string; edge: number };

type JobResult<I extends JobInput> = I extends { op: 'verify' }
  ? VerifiedImage
  : RenderedDerivatives;

/** Worker de miniaturas con cola de un trabajo y tope de tiempo (si se pasa, se termina). */
class ThumbWorker {
  private worker: Worker | null = null;
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  private spawn(): Worker {
    this.worker ??= new Worker(new URL('./thumb-worker.ts', import.meta.url), {
      type: 'module',
      name: 'fd-thumbs',
    });
    return this.worker;
  }

  run<I extends JobInput>(
    input: I,
    timeoutMs: number = PREVIEW_LIMITS.timeoutMs,
  ): Promise<JobResult<I>> {
    const next = this.queue.then(() => this.runNow(input, timeoutMs) as Promise<JobResult<I>>);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private runNow(input: JobInput, timeoutMs: number): Promise<RenderedDerivatives | VerifiedImage> {
    const worker = this.spawn();
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        worker.removeEventListener('message', onMessage);
        worker.removeEventListener('error', onError);
      };
      const timer = setTimeout(() => {
        done();
        // Una decodificación colgada (o una bomba) se corta matando el worker.
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        reject(new Error('timeout'));
      }, timeoutMs);
      const onMessage = (e: MessageEvent<ThumbReply>) => {
        if (e.data.id !== id) return;
        done();
        if (e.data.ok) resolve(e.data.result);
        else reject(new Error(e.data.code));
      };
      const onError = () => {
        done();
        worker.terminate();
        if (this.worker === worker) this.worker = null;
        reject(new Error('worker_failed'));
      };
      worker.addEventListener('message', onMessage);
      worker.addEventListener('error', onError);
      const job = { id, ...input } as ThumbJob;
      worker.postMessage(
        job,
        input.op === 'bitmap' ? [input.bitmap] : input.op === 'verify' ? [input.data.buffer] : [],
      );
    });
  }
}

let shared: ThumbWorker | null = null;
const thumbWorker = () => (shared ??= new ThumbWorker());
/** Otro worker para verificar derivados descifrados: no espera detrás de una generación lenta. */
let verifier: ThumbWorker | null = null;

/**
 * Derivado descifrado → decodificado y re-codificado en un worker con tope de tiempo (M1). El hilo
 * principal nunca decodifica bytes que vinieron del servidor.
 */
export function verifyDerivativeImage(
  data: Uint8Array,
  mime: string,
  edge: number,
): Promise<VerifiedImage> {
  verifier ??= new ThumbWorker();
  return verifier.run({ op: 'verify', data, mime, edge }, 5_000);
}

function timeout<T>(p: Promise<T>, ms: number, cleanup?: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => {
      cleanup?.();
      reject(new Error('timeout'));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/** SVG rasterizado en un `<img>` (los scripts y recursos externos no se ejecutan ahí). */
async function svgBitmap(blob: Blob): Promise<ImageBitmap> {
  if (blob.size > PREVIEW_LIMITS.svgMaxBytes) throw new Error('too_large');
  if (!svgAllowed(await blob.text())) throw new Error('unsupported');
  const url = URL.createObjectURL(new Blob([blob], { type: 'image/svg+xml' }));
  const img = new Image();
  img.decoding = 'async';
  try {
    img.src = url;
    await timeout(img.decode(), PREVIEW_LIMITS.timeoutMs);
    const w = img.naturalWidth || DERIVATIVE_EDGES.preview;
    const h = img.naturalHeight || DERIVATIVE_EDGES.preview;
    const scale = DERIVATIVE_EDGES.preview / Math.max(w, h);
    return await createImageBitmap(img, {
      resizeWidth: Math.max(1, Math.round(w * scale)),
      resizeHeight: Math.max(1, Math.round(h * scale)),
      resizeQuality: 'high',
    });
  } finally {
    img.src = '';
    URL.revokeObjectURL(url);
  }
}

/** Un fotograma (≈ 1 s o el 10 % del vídeo) desde una URL (blob local o stream del SW). */
export async function videoFrame(src: string): Promise<ImageBitmap> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.preload = 'auto';
  const cleanup = () => {
    video.removeAttribute('src');
    video.load();
  };
  const once = (event: string) =>
    new Promise<void>((resolve, reject) => {
      video.addEventListener(event, () => resolve(), { once: true });
      video.addEventListener('error', () => reject(new Error('decode_failed')), { once: true });
    });
  try {
    return await timeout(
      (async () => {
        const loaded = once('loadeddata');
        video.src = src;
        await loaded;
        const target = Number.isFinite(video.duration) ? Math.min(1, video.duration * 0.1) : 0;
        if (target > 0) {
          const seeked = once('seeked');
          video.currentTime = target;
          await seeked;
        }
        if (!video.videoWidth || !video.videoHeight) throw new Error('decode_failed');
        return createImageBitmap(video);
      })(),
      PREVIEW_LIMITS.videoTimeoutMs,
      cleanup,
    );
  } finally {
    cleanup();
  }
}

async function pdfBitmap(blob: Blob): Promise<ImageBitmap> {
  if (blob.size > PREVIEW_LIMITS.pdfMaxBytes) throw new Error('too_large');
  const { closePdf, openPdf, renderPdfPage } = await import('./pdf');
  const doc = await openPdf(new Uint8Array(await blob.arrayBuffer()));
  try {
    const canvas = await renderPdfPage(doc, 1, DERIVATIVE_EDGES.preview);
    return await createImageBitmap(canvas);
  } finally {
    await closePdf(doc);
  }
}

export interface GenerateInput {
  kind: ThumbSourceKind;
  /** Contenido en claro (para el vídeo basta `videoUrl`). */
  blob?: Blob;
  /** URL reproducible del vídeo (blob local al subir, `/_stream/…` del SW después). */
  videoUrl?: string;
}

/** Genera miniatura y vista previa, o lanza (el llamador muestra el icono del tipo). */
export async function generateDerivatives(input: GenerateInput): Promise<RenderedDerivatives> {
  const { kind, blob } = input;
  if (blob && blob.size > maxSourceBytes(kind)) throw new Error('too_large');
  const w = thumbWorker();
  switch (kind) {
    case 'image':
      return w.run({ op: 'image', blob: blob! });
    case 'text':
      return w.run({
        op: 'text',
        text: new TextDecoder('utf-8', { fatal: false }).decode(
          await blob!.slice(0, PREVIEW_LIMITS.textReadBytes).arrayBuffer(),
        ),
      });
    case 'svg':
      return w.run({ op: 'bitmap', bitmap: await svgBitmap(blob!) });
    case 'pdf':
      return w.run({ op: 'bitmap', bitmap: await pdfBitmap(blob!) });
    case 'video': {
      const local = !input.videoUrl && blob ? URL.createObjectURL(blob) : null;
      try {
        return await w.run({ op: 'bitmap', bitmap: await videoFrame(input.videoUrl ?? local!) });
      } finally {
        if (local) URL.revokeObjectURL(local);
      }
    }
  }
}
