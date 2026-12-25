/**
 * Límites y tipos de las miniaturas y vistas previas (change 13, D-028). Todo el contenido es no
 * confiable (lo puede haber subido cualquiera con acceso, o un remitente de una solicitud): antes de
 * decodificar se comprueban tamaño en bytes y, en imágenes, las dimensiones declaradas en la
 * cabecera (bombas de descompresión); la decodificación va en un worker con tope de tiempo.
 */
import { extensionOf } from '../drive/fileTypes';

export const MiB = 2 ** 20;

export const PREVIEW_LIMITS = {
  /** Imágenes rasterizadas: bytes del archivo. */
  imageMaxBytes: 64 * MiB,
  /** Píxeles declarados en la cabecera (ancho × alto): ~50 MP (p. ej. 8660 × 5770). */
  imageMaxPixels: 50_000_000,
  /** Lado máximo declarado (evita 1 × 50 000 000). */
  imageMaxEdge: 30_000,
  /** SVG: bytes (se rasteriza en un `<img>`, sin scripts ni recursos externos). */
  svgMaxBytes: 2 * MiB,
  /** PDF: bytes que se cargan en memoria para pdf.js. */
  pdfMaxBytes: 64 * MiB,
  /** Píxeles por imagen dentro de un PDF (opción `maxImageSize` de pdf.js). */
  pdfMaxImagePixels: 25_000_000,
  /** Texto: bytes que se leen para la miniatura. */
  textReadBytes: 16 * 1024,
  /** Tope de tiempo de cada generación (decodificar + redimensionar + codificar). */
  timeoutMs: 20_000,
  /** Vídeo: tope para obtener un fotograma. */
  videoTimeoutMs: 15_000,
} as const;

/** Tamaños de los derivados: lado mayor en píxeles. */
export const DERIVATIVE_EDGES = { thumb: 256, preview: 1024 } as const;

export type ThumbSourceKind = 'image' | 'svg' | 'video' | 'pdf' | 'text';

const RASTER = new Set([
  'png',
  'jpg',
  'jpeg',
  'jfif',
  'gif',
  'webp',
  'avif',
  'bmp',
  'ico',
  'heic',
  'heif',
]);
const VIDEO = new Set(['mp4', 'm4v', 'webm', 'mov', 'ogv']);
const TEXT = new Set([
  'txt',
  'md',
  'markdown',
  'log',
  'rst',
  'nfo',
  'srt',
  'vtt',
  'csv',
  'tsv',
  'js',
  'mjs',
  'cjs',
  'ts',
  'tsx',
  'jsx',
  'json',
  'html',
  'htm',
  'css',
  'scss',
  'py',
  'rb',
  'go',
  'rs',
  'java',
  'kt',
  'c',
  'h',
  'cpp',
  'hpp',
  'cs',
  'php',
  'sh',
  'bash',
  'zsh',
  'sql',
  'yml',
  'yaml',
  'toml',
  'xml',
  'swift',
  'lua',
  'dart',
  'vue',
  'svelte',
  'ini',
  'env',
]);

/** De qué tipo se puede generar miniatura, por nombre (y mime de `enc_vmeta` si no hay extensión). */
export function thumbSourceOf(name: string | null, mime?: string): ThumbSourceKind | null {
  const ext = name ? extensionOf(name) : '';
  if (ext === 'svg') return 'svg';
  if (RASTER.has(ext)) return 'image';
  if (VIDEO.has(ext)) return 'video';
  if (ext === 'pdf') return 'pdf';
  if (TEXT.has(ext)) return 'text';
  if (!ext && mime) {
    if (mime === 'image/svg+xml') return 'svg';
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime === 'application/pdf') return 'pdf';
    if (mime.startsWith('text/')) return 'text';
  }
  return null;
}

/** Bytes máximos del archivo para generar su miniatura (el vídeo se lee por rangos). */
export function maxSourceBytes(kind: ThumbSourceKind): number {
  switch (kind) {
    case 'image':
      return PREVIEW_LIMITS.imageMaxBytes;
    case 'svg':
      return PREVIEW_LIMITS.svgMaxBytes;
    case 'pdf':
      return PREVIEW_LIMITS.pdfMaxBytes;
    case 'text':
      return Number.MAX_SAFE_INTEGER;
    case 'video':
      return Number.MAX_SAFE_INTEGER;
  }
}

export interface Dimensions {
  width: number;
  height: number;
}

const u16be = (b: Uint8Array, o: number) => (b[o]! << 8) | b[o + 1]!;
const u16le = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8);
const u24le = (b: Uint8Array, o: number) => b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16);
const u32be = (b: Uint8Array, o: number) =>
  ((b[o]! << 24) >>> 0) + ((b[o + 1]! << 16) | (b[o + 2]! << 8) | b[o + 3]!);
const i32le = (b: Uint8Array, o: number) =>
  b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24);
const ascii = (b: Uint8Array, o: number, n: number) => String.fromCharCode(...b.subarray(o, o + n));

function jpegSize(b: Uint8Array): Dimensions | null {
  let o = 2;
  while (o + 9 < b.length) {
    if (b[o] !== 0xff) return null;
    const marker = b[o + 1]!;
    if (marker === 0xff) {
      o++;
      continue;
    }
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      o += 2;
      continue;
    }
    const len = u16be(b, o + 2);
    if (len < 2) return null;
    // SOF0..SOF15 salvo DHT (C4), JPG (C8) y DAC (CC).
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: u16be(b, o + 5), width: u16be(b, o + 7) };
    }
    o += 2 + len;
  }
  return null;
}

/**
 * Dimensiones de un HEIF/AVIF (B3): la caja `meta` de primer nivel debe estar entera en los bytes
 * leídos y contener exactamente una `ispe`. Con varias (teselas, miniatura embebida, varias
 * imágenes) no se sabe cuál decodificará el navegador: se rechaza (se ve el icono).
 */
function ispeSize(b: Uint8Array): Dimensions | null {
  let o = 0;
  let meta: { start: number; end: number } | null = null;
  while (o + 8 <= b.length) {
    let size = u32be(b, o);
    const type = ascii(b, o + 4, 4);
    let header = 8;
    if (size === 1) {
      if (o + 16 > b.length) return null;
      // Tamaño de 64 bits: más de 4 GiB no cabe en lo leído.
      if (u32be(b, o + 8) !== 0) return null;
      size = u32be(b, o + 12);
      header = 16;
    }
    if (size === 0 || size < header) return null;
    if (type === 'meta') {
      meta = { start: o + header, end: o + size };
      break;
    }
    o += size;
  }
  if (!meta || meta.end > b.length) return null;
  let found: Dimensions | null = null;
  for (let i = meta.start; i + 16 <= meta.end; i++) {
    if (b[i] === 0x69 && b[i + 1] === 0x73 && b[i + 2] === 0x70 && b[i + 3] === 0x65) {
      if (found) return null;
      // "ispe"(4) versión+flags(4) ancho(4) alto(4)
      found = { width: u32be(b, i + 8), height: u32be(b, i + 12) };
    }
  }
  return found;
}

/**
 * ICO (B3): cada entrada declara hasta 256 px, pero una entrada PNG puede ser de cualquier tamaño:
 * se lee su IHDR (que debe estar en lo leído). Devuelve las mayores.
 */
function icoSize(b: Uint8Array): Dimensions | null {
  const count = b[4]! | (b[5]! << 8);
  if (count === 0 || count > 64 || 6 + count * 16 > b.length) return null;
  let width = 0;
  let height = 0;
  for (let i = 0; i < count; i++) {
    const e = 6 + i * 16;
    let w = b[e] || 256;
    let h = b[e + 1] || 256;
    const offset = (b[e + 12]! | (b[e + 13]! << 8) | (b[e + 14]! << 16) | (b[e + 15]! << 24)) >>> 0;
    if (offset + 8 > b.length) return null;
    if (b[offset] === 0x89 && ascii(b, offset + 1, 3) === 'PNG') {
      if (offset + 24 > b.length || ascii(b, offset + 12, 4) !== 'IHDR') return null;
      w = u32be(b, offset + 16);
      h = u32be(b, offset + 20);
    }
    width = Math.max(width, w);
    height = Math.max(height, h);
  }
  return { width, height };
}

/**
 * Dimensiones declaradas en la cabecera de PNG, JPEG, GIF, WebP, BMP, ICO y HEIF/AVIF (null si no
 * se reconocen). Basta con los primeros 64 KiB del archivo. No decodifica nada.
 */
export function imageDimensions(b: Uint8Array): Dimensions | null {
  if (b.length < 16) return null;
  // PNG: firma + IHDR.
  if (b[0] === 0x89 && ascii(b, 1, 3) === 'PNG' && ascii(b, 12, 4) === 'IHDR' && b.length >= 24) {
    return { width: u32be(b, 16), height: u32be(b, 20) };
  }
  if (b[0] === 0xff && b[1] === 0xd8) return jpegSize(b);
  if (ascii(b, 0, 3) === 'GIF' && b.length >= 10) {
    return { width: u16le(b, 6), height: u16le(b, 8) };
  }
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 4) === 'WEBP' && b.length >= 30) {
    const chunk = ascii(b, 12, 4);
    if (chunk === 'VP8 ') return { width: u16le(b, 26) & 0x3fff, height: u16le(b, 28) & 0x3fff };
    if (chunk === 'VP8L' && b[20] === 0x2f) {
      const bits = b[21]! | (b[22]! << 8) | (b[23]! << 16) | (b[24]! << 24);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === 'VP8X') return { width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
    return null;
  }
  if (b[0] === 0x42 && b[1] === 0x4d && b.length >= 26) {
    return { width: Math.abs(i32le(b, 18)), height: Math.abs(i32le(b, 22)) };
  }
  // ICO: reservado 0, tipo 1; 0 en ancho/alto significa 256.
  if (b[0] === 0 && b[1] === 0 && b[2] === 1 && b[3] === 0 && b.length >= 22) {
    return icoSize(b);
  }
  // HEIF/AVIF: caja ftyp al principio.
  if (ascii(b, 4, 4) === 'ftyp') return ispeSize(b);
  return null;
}

/** ¿Se puede decodificar sin riesgo de bomba de descompresión? */
export function dimensionsAllowed(d: Dimensions | null): d is Dimensions {
  return (
    d !== null &&
    d.width > 0 &&
    d.height > 0 &&
    d.width <= PREVIEW_LIMITS.imageMaxEdge &&
    d.height <= PREVIEW_LIMITS.imageMaxEdge &&
    d.width * d.height <= PREVIEW_LIMITS.imageMaxPixels
  );
}

/** Tamaño de salida que cabe en `edge` sin ampliar. */
export function fitWithin(d: Dimensions, edge: number): Dimensions {
  const scale = Math.min(1, edge / Math.max(d.width, d.height));
  return {
    width: Math.max(1, Math.round(d.width * scale)),
    height: Math.max(1, Math.round(d.height * scale)),
  };
}

/** Topes de un SVG antes de rasterizarlo (B4): elementos caros de pintar. */
export const SVG_LIMITS = {
  /** `<use>` (referencias que se multiplican: «billion laughs» sin entidades). */
  use: 100,
  /** Filtros y primitivas de filtro (`<filter>`, `<fe…>`). */
  filter: 20,
  /** Patrones, máscaras y recortes. */
  paint: 50,
  /** Elementos en total. */
  elements: 20_000,
} as const;

const count = (text: string, re: RegExp) => text.match(re)?.length ?? 0;

/**
 * SVG que se puede rasterizar (en el hilo principal, como `<img>`: los workers no decodifican SVG):
 * sin DOCTYPE ni entidades (expansión exponencial) y con topes de `<use>`, filtros, patrones y
 * elementos. Los scripts y recursos externos no se ejecutan en un `<img>`; esto acota el tiempo.
 */
export function svgAllowed(text: string): boolean {
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) return false;
  if (count(text, /<(?:[\w-]+:)?use[\s/>]/gi) > SVG_LIMITS.use) return false;
  if (count(text, /<(?:[\w-]+:)?(filter|fe[A-Za-z]+)[\s/>]/gi) > SVG_LIMITS.filter) return false;
  if (count(text, /<(?:[\w-]+:)?(pattern|mask|clipPath)[\s/>]/gi) > SVG_LIMITS.paint) return false;
  if (count(text, /<[A-Za-z]/g) > SVG_LIMITS.elements) return false;
  return true;
}
