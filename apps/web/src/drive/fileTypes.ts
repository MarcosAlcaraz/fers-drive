/**
 * Tipo de un elemento a partir de su nombre descifrado (y del mime de `enc_vmeta` si se conoce).
 * Todo ocurre en el navegador: el servidor no ve ni nombres ni tipos.
 */
export const FILE_KINDS = [
  'folder',
  'image',
  'video',
  'audio',
  'pdf',
  'document',
  'spreadsheet',
  'presentation',
  'archive',
  'code',
  'text',
  'generic',
] as const;
export type FileKind = (typeof FILE_KINDS)[number];

const BY_EXT: Record<string, FileKind> = {};
const add = (kind: FileKind, exts: string) => {
  for (const e of exts.split(' ')) BY_EXT[e] = kind;
};
add('image', 'png jpg jpeg gif webp avif bmp svg ico heic heif tif tiff');
add('video', 'mp4 m4v webm mov mkv avi ogv wmv 3gp');
add('audio', 'mp3 m4a aac oga ogg opus wav flac wma mid midi');
add('pdf', 'pdf');
add('document', 'doc docx odt rtf pages epub');
add('spreadsheet', 'xls xlsx ods csv tsv numbers');
add('presentation', 'ppt pptx odp key');
add('archive', 'zip rar 7z tar gz tgz bz2 xz zst iso dmg');
add(
  'code',
  'js mjs cjs ts tsx jsx json html htm css scss py rb go rs java kt c h cpp hpp cs php sh bash zsh sql yml yaml toml xml swift lua dart vue svelte ini env dockerfile',
);
add('text', 'txt md markdown log rst nfo srt vtt');

export function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.');
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : '';
}

export function kindOf(type: 'folder' | 'file', name: string | null, mime?: string): FileKind {
  if (type === 'folder') return 'folder';
  const byExt = name ? BY_EXT[extensionOf(name)] : undefined;
  if (byExt) return byExt;
  if (mime) {
    if (mime.startsWith('image/')) return 'image';
    if (mime.startsWith('video/')) return 'video';
    if (mime.startsWith('audio/')) return 'audio';
    if (mime === 'application/pdf') return 'pdf';
    if (mime.startsWith('text/')) return 'text';
  }
  return 'generic';
}

/** Imágenes que el navegador muestra como `<img>` desde un blob (SVG incluido: nunca inline). */
const PREVIEW_IMAGE = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico']);
const PREVIEW_TEXT = new Set([
  ...Object.keys(BY_EXT).filter((e) => BY_EXT[e] === 'text' || BY_EXT[e] === 'code'),
  'csv',
  'tsv',
]);
/**
 * Audio y vídeo que se intentan reproducir, con su tipo por si falta en los metadatos. Que se pueda
 * depende de los códecs del dispositivo: se prueba y, si no, el visor lo dice.
 */
const MEDIA_MIME: ReadonlyMap<string, string> = new Map([
  ['mp4', 'video/mp4'],
  ['m4v', 'video/mp4'],
  ['webm', 'video/webm'],
  ['mov', 'video/quicktime'],
  ['ogv', 'video/ogg'],
  ['mkv', 'video/x-matroska'],
  ['avi', 'video/x-msvideo'],
  ['wmv', 'video/x-ms-wmv'],
  ['3gp', 'video/3gpp'],
  ['mp3', 'audio/mpeg'],
  ['m4a', 'audio/mp4'],
  ['aac', 'audio/aac'],
  ['oga', 'audio/ogg'],
  ['ogg', 'audio/ogg'],
  ['opus', 'audio/ogg'],
  ['wav', 'audio/wav'],
  ['flac', 'audio/flac'],
]);

/** Tipo de audio o vídeo según la extensión (null si no se reproduce). */
export function mediaMimeOfName(name: string | null): string | null {
  return (name && MEDIA_MIME.get(extensionOf(name))) || null;
}

export type PreviewKind = 'image' | 'text' | 'media' | 'pdf' | 'none';

export function previewKindOf(name: string | null): PreviewKind {
  const ext = name ? extensionOf(name) : '';
  if (PREVIEW_IMAGE.has(ext)) return 'image';
  // PDF paginado con pdf.js (change 13).
  if (ext === 'pdf') return 'pdf';
  if (MEDIA_MIME.has(ext)) return 'media';
  if (PREVIEW_TEXT.has(ext)) return 'text';
  return 'none';
}

/** Mime para el `<img>` de la vista previa (el blob se crea con él). */
export function imageMime(name: string): string {
  const ext = extensionOf(name);
  if (ext === 'svg') return 'image/svg+xml';
  if (ext === 'jpg') return 'image/jpeg';
  if (ext === 'ico') return 'image/x-icon';
  return `image/${ext}`;
}

/** Cabecera de 64 B y 28 B por trozo (nonce + etiqueta), docs/criptografia.md §2.12. */
const HEADER_BYTES = 64;
const CHUNK_OVERHEAD = 28;
const DEFAULT_CHUNK = 2 ** 20;

/**
 * Tamaño en claro aproximado a partir del tamaño cifrado (una sola versión, sin relleno). Sirve
 * mientras no se ha descifrado `enc_vmeta`, que trae el tamaño exacto.
 */
export function estimatePlainSize(cipherBytes: number, chunk = DEFAULT_CHUNK): number {
  if (cipherBytes <= HEADER_BYTES) return 0;
  const body = cipherBytes - HEADER_BYTES;
  const chunks = Math.ceil(body / (chunk + CHUNK_OVERHEAD));
  return Math.max(0, body - chunks * CHUNK_OVERHEAD);
}

/**
 * Tamaño legible en unidades decimales (1 GB = 10⁹ bytes), las mismas que usan la configuración,
 * el panel del admin y las cuotas (change 07): una cuota de 20 GB se ve como «20 GB».
 */
export function formatBytes(n: number, locale: string): string {
  if (n < 1000) return `${new Intl.NumberFormat(locale).format(n)} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let v = n / 1000;
  let i = 0;
  while (v >= 1000 && i < units.length - 1) {
    v /= 1000;
    i++;
  }
  const digits = v < 10 ? 1 : 0;
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: digits, minimumFractionDigits: 0 }).format(v)} ${units[i]}`;
}

/** Fecha corta estilo Drive: hora si es de hoy, día y mes si es de este año, si no fecha completa. */
export function formatDate(iso: string, locale: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const sameDay = d.toDateString() === now.toDateString();
  if (sameDay)
    return new Intl.DateTimeFormat(locale, { hour: '2-digit', minute: '2-digit' }).format(d);
  if (d.getFullYear() === now.getFullYear())
    return new Intl.DateTimeFormat(locale, { day: 'numeric', month: 'short' }).format(d);
  return new Intl.DateTimeFormat(locale, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(d);
}

export function formatDateLong(iso: string, locale: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' }).format(d);
}

/** Nombre sin la extensión (para seleccionarlo al renombrar). */
export function baseNameLength(name: string, isFolder: boolean): number {
  if (isFolder) return name.length;
  const dot = name.lastIndexOf('.');
  return dot > 0 ? dot : name.length;
}

/** Comparación de búsqueda local: sin mayúsculas ni acentos. */
export function normalizeForSearch(s: string): string {
  return s
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase();
}

const DAY_MS = 86_400_000;

/** Días que le quedan en la papelera a algo borrado en `trashedAt` (0 = se purga ya). */
export function trashDaysLeft(trashedAt: string, retentionDays: number, now: number): number {
  const left = new Date(trashedAt).getTime() + retentionDays * DAY_MS - now;
  return Math.max(0, Math.ceil(left / DAY_MS));
}
