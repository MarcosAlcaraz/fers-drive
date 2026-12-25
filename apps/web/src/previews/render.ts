/**
 * Redimensionado y codificación de miniaturas (change 13). Corre en el worker de miniaturas (o en
 * pruebas de navegador): solo usa `createImageBitmap` y `OffscreenCanvas`. La salida se re-codifica
 * en un canvas: no lleva EXIF, GPS ni ningún otro metadato del original.
 */
import {
  DERIVATIVE_MAX_PLAIN,
  type DerivativeMime,
  derivativeDimensions,
} from '@fers-drive/crypto';
import {
  DERIVATIVE_EDGES,
  type Dimensions,
  dimensionsAllowed,
  fitWithin,
  imageDimensions,
} from './limits';

export interface RenderedDerivatives {
  thumb: Uint8Array;
  preview: Uint8Array;
  mime: 'image/webp' | 'image/jpeg';
  /** Dimensiones de la vista previa. */
  width: number;
  height: number;
}

export class RenderError extends Error {
  constructor(readonly code: 'unsupported' | 'too_large' | 'decode_failed' | 'encode_failed') {
    super(code);
    this.name = 'RenderError';
  }
}

type Drawable = ImageBitmap | OffscreenCanvas;

const QUALITIES = [0.82, 0.7, 0.55, 0.4, 0.3];

function canvasOf(d: Dimensions): OffscreenCanvas {
  return new OffscreenCanvas(d.width, d.height);
}

function context(c: OffscreenCanvas): OffscreenCanvasRenderingContext2D {
  const ctx = c.getContext('2d');
  if (!ctx) throw new RenderError('encode_failed');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  return ctx;
}

/** Dibuja `src` ajustado a `edge` (sin ampliar), por pasos de mitad para no perder nitidez. */
function scaleTo(src: Drawable, edge: number): OffscreenCanvas {
  let cur: Drawable = src;
  let size: Dimensions = { width: src.width, height: src.height };
  const target = fitWithin(size, edge);
  while (size.width / 2 >= target.width && size.height / 2 >= target.height) {
    const half = { width: Math.ceil(size.width / 2), height: Math.ceil(size.height / 2) };
    const c = canvasOf(half);
    context(c).drawImage(cur, 0, 0, half.width, half.height);
    cur = c;
    size = half;
  }
  const out = canvasOf(target);
  context(out).drawImage(cur, 0, 0, target.width, target.height);
  return out;
}

let webpSupported: boolean | null = null;

/**
 * WebP si el navegador lo codifica (Safari devuelve PNG al pedirlo); si no, JPEG sobre fondo
 * blanco. Baja la calidad hasta caber en el tope del derivado.
 */
async function encode(
  c: OffscreenCanvas,
  max: number,
): Promise<{ bytes: Uint8Array; mime: 'image/webp' | 'image/jpeg' }> {
  for (const quality of QUALITIES) {
    if (webpSupported !== false) {
      const blob = await c.convertToBlob({ type: 'image/webp', quality });
      webpSupported = blob.type === 'image/webp';
      if (webpSupported) {
        if (blob.size <= max)
          return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/webp' };
        continue;
      }
    }
    const flat = canvasOf({ width: c.width, height: c.height });
    const ctx = context(flat);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, flat.width, flat.height);
    ctx.drawImage(c, 0, 0);
    const blob = await flat.convertToBlob({ type: 'image/jpeg', quality });
    if (blob.type !== 'image/jpeg') throw new RenderError('encode_failed');
    if (blob.size <= max)
      return { bytes: new Uint8Array(await blob.arrayBuffer()), mime: 'image/jpeg' };
  }
  throw new RenderError('encode_failed');
}

/** Miniatura (256 px) y vista previa (1024 px) de una imagen ya decodificada. */
export async function renderDrawable(src: Drawable): Promise<RenderedDerivatives> {
  if (!dimensionsAllowed({ width: src.width, height: src.height })) {
    throw new RenderError('too_large');
  }
  const previewCanvas = scaleTo(src, DERIVATIVE_EDGES.preview);
  const thumbCanvas = scaleTo(previewCanvas, DERIVATIVE_EDGES.thumb);
  const preview = await encode(previewCanvas, DERIVATIVE_MAX_PLAIN.preview);
  const thumb = await encode(thumbCanvas, DERIVATIVE_MAX_PLAIN.thumb);
  return {
    thumb: thumb.bytes,
    preview: preview.bytes,
    mime: preview.mime,
    width: previewCanvas.width,
    height: previewCanvas.height,
  };
}

/**
 * Imagen rasterizada no confiable: primero las dimensiones de la cabecera (sin decodificar) contra
 * los límites; luego `createImageBitmap`, que ya reduce a ≤ 2048 px al decodificar si puede.
 */
export async function renderImageBlob(blob: Blob): Promise<RenderedDerivatives> {
  const head = new Uint8Array(await blob.slice(0, 64 * 1024).arrayBuffer());
  const declared = imageDimensions(head);
  if (!declared) throw new RenderError('unsupported');
  if (!dimensionsAllowed(declared)) throw new RenderError('too_large');
  const long = Math.max(declared.width, declared.height);
  let bitmap: ImageBitmap;
  try {
    bitmap =
      long > 2048
        ? await createImageBitmap(blob, {
            resizeWidth: Math.max(1, Math.round((declared.width * 2048) / long)),
            resizeQuality: 'high',
          })
        : await createImageBitmap(blob);
  } catch {
    throw new RenderError('decode_failed');
  }
  try {
    return await renderDrawable(bitmap);
  } finally {
    bitmap.close();
  }
}

/** Primeras líneas de un texto como «página» (texto plano: nunca se interpreta). */
export async function renderText(text: string): Promise<RenderedDerivatives> {
  const page = canvasOf({ width: 768, height: 1024 });
  const ctx = context(page);
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, page.width, page.height);
  ctx.fillStyle = '#202124';
  ctx.font = '20px ui-monospace, Menlo, Consolas, monospace';
  ctx.textBaseline = 'top';
  const lines = text
    // Sin caracteres de control (salvo saltos de línea) ni BOM.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\ufeff]/g, '')
    .replace(/\t/g, '    ')
    .split(/\r?\n/)
    .slice(0, 38);
  const maxWidth = page.width - 64;
  lines.forEach((line, i) => {
    let shown = line.slice(0, 200);
    while (shown.length > 0 && ctx.measureText(shown).width > maxWidth) shown = shown.slice(0, -1);
    ctx.fillText(shown, 32, 32 + i * 25);
  });
  return renderDrawable(page);
}

/**
 * Derivado ya descifrado (M1): las dimensiones de su cabecera las comprobó el descifrado; aquí se
 * decodifica en el worker (con el tope de tiempo de quien llama), se comprueba de nuevo el tamaño
 * real y se re-codifica, para que el hilo principal solo muestre bytes producidos por el navegador.
 */
export async function verifyDerivative(
  data: Uint8Array,
  mime: string,
  edge: number,
): Promise<{ data: Uint8Array; mime: string }> {
  if (mime !== 'image/webp' && mime !== 'image/jpeg') throw new RenderError('unsupported');
  const declared = derivativeDimensions(data, mime as DerivativeMime);
  if (!declared || declared.width > edge || declared.height > edge) {
    throw new RenderError('too_large');
  }
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(new Blob([data as Uint8Array<ArrayBuffer>], { type: mime }));
  } catch {
    throw new RenderError('decode_failed');
  }
  try {
    if (bitmap.width > edge || bitmap.height > edge) throw new RenderError('too_large');
    const c = canvasOf({ width: bitmap.width, height: bitmap.height });
    context(c).drawImage(bitmap, 0, 0);
    let blob = await c.convertToBlob({ type: 'image/webp', quality: 0.92 });
    if (blob.type !== 'image/webp') {
      const ctx = context(c);
      ctx.globalCompositeOperation = 'destination-over';
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, c.width, c.height);
      blob = await c.convertToBlob({ type: 'image/jpeg', quality: 0.92 });
    }
    return { data: new Uint8Array(await blob.arrayBuffer()), mime: blob.type };
  } finally {
    bitmap.close();
  }
}
