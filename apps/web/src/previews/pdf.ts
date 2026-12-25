/**
 * PDF con pdf.js (change 13, D-028), cargado bajo demanda. El análisis del PDF (no confiable) va en
 * el worker propio de pdf.js, servido desde el mismo origen (`worker-src 'self'`, política de
 * Trusted Types); pdf.js no usa `eval` ni `innerHTML`. Endurecimiento:
 * - `disableFontFace`: los glifos se dibujan como trazos; no se cargan fuentes en el documento.
 * - sin XFA, sin scripts (pdf.js genérico no ejecuta JavaScript del PDF), sin capa de texto ni de
 *   anotaciones: solo se pinta en un canvas.
 * - `maxImageSize` acota las imágenes internas (bombas de descompresión) y cada render tiene tope
 *   de tiempo; el documento se destruye al terminar.
 * - Fuentes estándar y decodificadores wasm se sirven desde `/pdfjs/` del propio origen.
 */
import type * as PdfJsModule from 'pdfjs-dist';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import { PREVIEW_LIMITS } from './limits';

type PdfJs = typeof PdfJsModule;

let loading: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  loading ??= import('pdfjs-dist');
  loading.catch(() => {
    loading = null;
  });
  return loading;
}

export type PdfDocument = PDFDocumentProxy;

/** Worker propio de cada documento (B5): se termina al cerrar o si algo se pasa de tiempo. */
const closers = new WeakMap<PdfDocument, () => Promise<void>>();

/**
 * Cierra un documento: destruye la tarea de pdf.js y termina su worker (aunque esté colgado en
 * un análisis interminable). Idempotente.
 */
export async function closePdf(doc: PdfDocument): Promise<void> {
  const close = closers.get(doc);
  closers.delete(doc);
  await close?.();
}

/** Abre un PDF en memoria (se copia: pdf.js se queda con el búfer) con un worker solo para él. */
export async function openPdf(data: Uint8Array): Promise<PdfDocument> {
  if (data.byteLength > PREVIEW_LIMITS.pdfMaxBytes) throw new Error('too_large');
  const pdfjs = await loadPdfJs();
  const port = new Worker(new URL('pdfjs-dist/build/pdf.worker.min.mjs', import.meta.url), {
    type: 'module',
    name: 'fd-pdf',
  });
  const worker = new pdfjs.PDFWorker({ port: port as never, verbosity: 0 });
  const task = pdfjs.getDocument({
    data: data.slice(),
    worker,
    disableFontFace: true,
    useSystemFonts: false,
    enableXfa: false,
    maxImageSize: PREVIEW_LIMITS.pdfMaxImagePixels,
    standardFontDataUrl: '/pdfjs/standard_fonts/',
    wasmUrl: '/pdfjs/wasm/',
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    disableWorkerRendering: true,
    stopAtErrors: false,
    verbosity: 0,
  });
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    await task.destroy().catch(() => undefined);
    worker.destroy();
    port.terminate();
  };
  try {
    const doc = await withTimeout(task.promise, PREVIEW_LIMITS.timeoutMs, () => void close());
    closers.set(doc, close);
    return doc;
  } catch (error) {
    await close();
    throw error;
  }
}

function withTimeout<T>(p: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      onTimeout();
      reject(new Error('timeout'));
    }, ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(timer);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}

/**
 * Pinta la página `n` (1..numPages) en un canvas cuyo lado mayor mide como mucho `edge` px (o el
 * lado que se pida para el visor). Fondo blanco, sin anotaciones interactivas.
 */
export async function renderPdfPage(
  doc: PdfDocument,
  n: number,
  edge: number,
  canvas: HTMLCanvasElement = document.createElement('canvas'),
  signal?: AbortSignal,
): Promise<HTMLCanvasElement> {
  // Si la página no llega a tiempo (análisis colgado en el worker), se termina el documento.
  const page = await withTimeout(
    doc.getPage(n),
    PREVIEW_LIMITS.timeoutMs,
    () => void closePdf(doc),
  );
  try {
    const base = page.getViewport({ scale: 1 });
    const scale = Math.min(4, edge / Math.max(base.width, base.height));
    const viewport = page.getViewport({ scale });
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    const task = page.render({
      canvas,
      viewport,
      background: '#ffffff',
      annotationMode: 0,
    });
    const abort = () => task.cancel();
    signal?.addEventListener('abort', abort, { once: true });
    try {
      // Un render que se pasa de tiempo se cancela y el documento (y su worker) se cierra.
      await withTimeout(task.promise, PREVIEW_LIMITS.timeoutMs, () => {
        task.cancel();
        void closePdf(doc);
      });
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    return canvas;
  } finally {
    page.cleanup();
  }
}
