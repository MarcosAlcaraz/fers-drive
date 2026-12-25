import { constants as fsc } from 'node:fs';
import { type FileHandle, lstat, open, readdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { OBJECT_ID_RE, OBJECTS_DIR, isWithin } from '../storage/paths.js';

/**
 * Estructura de un destino de respaldo (change 08):
 *
 *   <raíz>/.fers-drive-backup        marcador con el id del destino (sin él no se escribe nada)
 *   <raíz>/db/<AAAAMMDDTHHMMSSZ>/    un volcado completo de la BD (manifest.json al final)
 *   <raíz>/db/<nombre>.partial/      volcado a medias (se borra en el siguiente respaldo)
 *   <raíz>/objects/ab/cd/<versionId> copia de cada blob cifrado (inmutable, mismo nombre que en
 *                                    el destino de almacenamiento, D-019)
 *   <raíz>/tmp/                      temporales de copia (escritura atómica)
 */
export const BACKUP_MARKER = '.fers-drive-backup';
export const DB_DIR = 'db';
export const PARTIAL_SUFFIX = '.partial';
export const MANIFEST_FILE = 'manifest.json';
/** HMAC-SHA256 (hex) de `manifest.json` con la clave derivada de FD_SERVER_SECRET. */
export const MANIFEST_MAC_FILE = 'manifest.hmac';
export const OBJECT_INDEX_FILE = 'objects.jsonl.gz';
export const BACKUP_FORMAT = 'fers-drive-backup';
export const BACKUP_FORMAT_VERSION = 1;

/** Variables de entorno que el respaldo NO contiene y el admin debe guardar aparte. */
export const SECRETS_NOT_INCLUDED = ['FD_SERVER_SECRET', 'FD_TOTP_ENC_KEY', 'FD_DATABASE_URL'];

const O_NOFOLLOW = fsc.O_NOFOLLOW ?? 0;
const DUMP_NAME_RE = /^(\d{8}T\d{6}Z)(?:-(\d{1,3}))?$/;

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/** Nombre de volcado para un instante: `20261224T033000Z` (UTC, ordenable como texto). */
export function dumpName(ms: number, attempt = 0): string {
  const iso = new Date(ms).toISOString(); // 2026-12-24T03:30:00.000Z
  const base = `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
  return attempt > 0 ? `${base}-${attempt}` : base;
}

/** Instante de un nombre de volcado (null si no es un nombre válido). */
export function parseDumpName(name: string): number | null {
  const m = DUMP_NAME_RE.exec(name);
  if (!m) return null;
  const s = m[1]!;
  const ms = Date.UTC(
    Number(s.slice(0, 4)),
    Number(s.slice(4, 6)) - 1,
    Number(s.slice(6, 8)),
    Number(s.slice(9, 11)),
    Number(s.slice(11, 13)),
    Number(s.slice(13, 15)),
  );
  return Number.isNaN(ms) ? null : ms;
}

export interface DumpRef {
  name: string;
  createdAt: number;
}

/** Orden cronológico (nombre y sufijo). */
export function sortDumps(dumps: DumpRef[]): DumpRef[] {
  const suffix = (n: string) => Number(DUMP_NAME_RE.exec(n)?.[2] ?? 0);
  return [...dumps].sort((a, b) => a.createdAt - b.createdAt || suffix(a.name) - suffix(b.name));
}

/**
 * Volcados que caducan: los creados hace más de `days` días. El más reciente se conserva siempre
 * (un respaldo viejo es mejor que ninguno).
 */
export function selectExpiredDumps(dumps: DumpRef[], now: number, days: number): DumpRef[] {
  const sorted = sortDumps(dumps);
  const newest = sorted.at(-1);
  const cutoff = now - days * 86400_000;
  return sorted.filter((d) => d !== newest && d.createdAt < cutoff);
}

/**
 * Elige el volcado a restaurar: el último si no se indica nada; un nombre exacto; una fecha
 * `AAAA-MM-DD` (el último de ese día en UTC) o un instante ISO (el último anterior o igual).
 */
export function pickDump(dumps: DumpRef[], at?: string): DumpRef | null {
  const sorted = sortDumps(dumps);
  if (!at) return sorted.at(-1) ?? null;
  const exact = sorted.find((d) => d.name === at);
  if (exact) return exact;
  let limit: number;
  if (/^\d{4}-\d{2}-\d{2}$/.test(at)) limit = Date.parse(`${at}T23:59:59.999Z`);
  else limit = Date.parse(at);
  if (Number.isNaN(limit)) return null;
  return sorted.filter((d) => d.createdAt <= limit).at(-1) ?? null;
}

/** Resuelve la raíz de un destino de respaldo (`realpath`); null si no existe o no es directorio. */
export async function resolveRoot(root: string): Promise<string | null> {
  try {
    const real = await realpath(root);
    return (await lstat(real)).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

/** Lee el marcador de un destino de respaldo (archivo normal, sin enlaces, ≤ 4 KiB). */
export async function readBackupMarker(rootReal: string): Promise<string | null> {
  let fh: FileHandle;
  try {
    fh = await open(join(rootReal, BACKUP_MARKER), fsc.O_RDONLY | O_NOFOLLOW | fsc.O_NONBLOCK);
  } catch (error) {
    if (errno(error) === 'ENOENT' || errno(error) === 'ELOOP') return null;
    throw error;
  }
  try {
    if (!(await fh.stat()).isFile()) return null;
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8')) as {
      destinationId?: unknown;
    };
    return typeof parsed.destinationId === 'string' ? parsed.destinationId : null;
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}

/** Escribe el marcador (solo si no existe) con fsync del archivo y del directorio. */
export async function writeBackupMarker(rootReal: string, destinationId: string): Promise<void> {
  const fh = await open(
    join(rootReal, BACKUP_MARKER),
    fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY | O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(`${JSON.stringify({ format: 1, destinationId })}\n`);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await syncDir(rootReal);
}

/**
 * Sustituye el marcador (temporal + rename atómico + fsync). Solo para reutilizar un directorio
 * cuyo marcador apunta a un destino que ya no existe.
 */
export async function replaceBackupMarker(rootReal: string, destinationId: string): Promise<void> {
  const tmp = join(rootReal, `${BACKUP_MARKER}.tmp`);
  const { rename, unlink } = await import('node:fs/promises');
  await unlink(tmp).catch(() => undefined);
  const fh = await open(tmp, fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY | O_NOFOLLOW, 0o600);
  try {
    await fh.writeFile(`${JSON.stringify({ format: 1, destinationId })}\n`);
    await fh.sync();
  } finally {
    await fh.close();
  }
  await rename(tmp, join(rootReal, BACKUP_MARKER));
  await syncDir(rootReal);
}

/** fsync de un directorio (de mejor esfuerzo en sistemas que no lo admiten). */
export async function syncDir(path: string): Promise<void> {
  const fh = await open(path, fsc.O_RDONLY | (fsc.O_DIRECTORY ?? 0) | O_NOFOLLOW);
  try {
    await fh.sync();
  } catch (error) {
    if (errno(error) !== 'EINVAL' && errno(error) !== 'ENOTSUP') throw error;
  } finally {
    await fh.close();
  }
}

/**
 * Directorio real dentro de la raíz: falla si es un enlace simbólico o sale de la raíz. Devuelve
 * null si no existe.
 */
export async function confinedDir(rootReal: string, ...parts: string[]): Promise<string | null> {
  let current = rootReal;
  for (const part of parts) {
    if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\0')) {
      throw new Error('invalid path component');
    }
    current = join(current, part);
    let st;
    try {
      st = await lstat(current);
    } catch (error) {
      if (errno(error) === 'ENOENT') return null;
      throw error;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Error('confinement');
  }
  const real = await realpath(current);
  if (real !== current || !isWithin(rootReal, real)) throw new Error('confinement');
  return current;
}

/** Volcados completos (con su directorio, no `.partial`) de un destino. */
export async function listDumps(rootReal: string): Promise<DumpRef[]> {
  const dir = await confinedDir(rootReal, DB_DIR);
  if (!dir) return [];
  const out: DumpRef[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const createdAt = parseDumpName(entry.name);
    if (createdAt !== null) out.push({ name: entry.name, createdAt });
  }
  return sortDumps(out);
}

/** Restos de volcados interrumpidos (`*.partial`). */
export async function listPartials(rootReal: string): Promise<string[]> {
  const dir = await confinedDir(rootReal, DB_DIR);
  if (!dir) return [];
  return (await readdir(dir, { withFileTypes: true }))
    .filter((e) => e.isDirectory() && e.name.endsWith(PARTIAL_SUFFIX))
    .filter((e) => parseDumpName(e.name.slice(0, -PARTIAL_SUFFIX.length)) !== null)
    .map((e) => e.name);
}

/**
 * Recorre `objects/ab/cd/<uuid>` del respaldo y devuelve los ids de los archivos normales con
 * nombre válido (ignora todo lo demás, sin seguir enlaces).
 */
export async function* walkObjects(rootReal: string): AsyncGenerator<string> {
  const top = await confinedDir(rootReal, OBJECTS_DIR);
  if (!top) return;
  for (const a of await readdir(top, { withFileTypes: true })) {
    if (!a.isDirectory() || !/^[0-9a-f]{2}$/.test(a.name)) continue;
    for (const b of await readdir(join(top, a.name), { withFileTypes: true })) {
      if (!b.isDirectory() || !/^[0-9a-f]{2}$/.test(b.name)) continue;
      for (const f of await readdir(join(top, a.name, b.name), { withFileTypes: true })) {
        if (f.isFile() && OBJECT_ID_RE.test(f.name) && f.name.startsWith(a.name + b.name)) {
          yield f.name;
        }
      }
    }
  }
}
