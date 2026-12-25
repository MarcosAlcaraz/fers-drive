import { constants as fsc } from 'node:fs';
import {
  type FileHandle,
  access,
  lstat,
  open,
  readdir,
  readlink,
  realpath,
} from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { IMPORT_BROWSE_MAX, type ImportEntry, isValidImportName } from '@fers-drive/shared';
import { isWithin } from '../storage/paths.js';

/**
 * Lectura confinada de una fuente de importación (change 17, D-031).
 *
 * Reglas (como los destinos del 04):
 * - Solo raíces configuradas (`FD_IMPORT_ROOTS`), resueltas con `realpath` en cada uso: absolutas,
 *   directorio, distintas de `/` y sin solaparse con rutas del sistema, denegadas, de la app, del
 *   almacenamiento ni de los respaldos.
 * - Las rutas relativas que llegan de la web se validan por componentes (sin `.`/`..`, separadores
 *   ni caracteres de control) y se unen a la raíz resuelta. Un directorio solo se lee si su
 *   `realpath` es exactamente la ruta construida (ningún componente es un enlace simbólico) y está
 *   en el mismo sistema de archivos que la raíz (`st_dev`).
 * - Nunca se siguen enlaces simbólicos: se listan como `other` y no se importan. Tampoco
 *   dispositivos, FIFOs ni sockets. Los archivos se abren con `O_NOFOLLOW | O_NONBLOCK`, se
 *   comprueba con `fstat` que son normales (mismo `st_dev` e `st_ino` que al listarlos) y, si hay
 *   `/proc`, que el descriptor apunta a la ruta esperada.
 * - Los errores nunca llevan la ruta (los mensajes de `fs` sí la incluyen): solo un código.
 */

export class SourceError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'SourceError';
  }
}

export interface SourceRoot {
  name: string;
  real: string;
  dev: number;
}

export interface ProtectedRoots {
  deny: string[];
  data: string[];
}

const decoder = new TextDecoder('utf-8', { fatal: true });

/** Plazo de una llamada al disco de una fuente antes de darla por colgada. */
export const SOURCE_IO_TIMEOUT_MS = 30_000;

/**
 * E/S de las fuentes (revisión del PR #18, L3): un disco USB lento, colgado o desconectado puede
 * dejar llamadas de `fs` sin respuesta, cada una ocupando un hilo del pool de libuv (4 por defecto,
 * compartido con argon2, `crypto` y el resto de `fs` de la app). Por eso:
 * - como mucho UNA llamada a fuentes en vuelo en todo el proceso (cola FIFO);
 * - cada llamada tiene un plazo: si vence, la fuente queda «colgada» (`unavailable`), se suelta el
 *   turno y no se le hace ninguna llamada más hasta que la colgada responda.
 * Una llamada colgada no se puede cancelar: su hilo sigue ocupado hasta que el kernel responda
 * (riesgo residual documentado en `docs/despliegue.md`).
 */
export class SourceIo {
  timeoutMs = SOURCE_IO_TIMEOUT_MS;
  private tail: Promise<void> = Promise.resolve();
  /** Fuente → llamadas colgadas aún sin respuesta. */
  private readonly stuck = new Map<string, number>();

  /** ¿Tiene la fuente alguna llamada colgada? */
  isStuck(source: string): boolean {
    return this.stuck.has(source);
  }

  async run<T>(source: string, fn: () => Promise<T>): Promise<T> {
    if (this.stuck.has(source)) throw new SourceError('unavailable');
    let release!: () => void;
    const prev = this.tail;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try {
      if (this.stuck.has(source)) throw new SourceError('unavailable');
      const op = fn();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = Symbol('expired');
      const timeout = new Promise<typeof expired>((r) => {
        timer = setTimeout(() => r(expired), this.timeoutMs);
      });
      try {
        const out = await Promise.race([op, timeout]);
        if (out !== expired) return out as T;
      } finally {
        clearTimeout(timer);
      }
      this.stuck.set(source, (this.stuck.get(source) ?? 0) + 1);
      const settle = () => {
        const n = (this.stuck.get(source) ?? 1) - 1;
        if (n <= 0) this.stuck.delete(source);
        else this.stuck.set(source, n);
      };
      op.then(settle, settle);
      throw new SourceError('unavailable');
    } finally {
      release();
    }
  }
}

/** E/S de fuentes del proceso (una sola cola para todas). */
export const sourceIo = new SourceIo();

/** Llamada de `fs` a la fuente `root` (o a la de nombre `root`) con turno y plazo. */
export function io<T>(root: { name: string } | string, fn: () => Promise<T>): Promise<T> {
  return sourceIo.run(typeof root === 'string' ? root : root.name, fn);
}

/** ¿La fuente dejó de responder? (el trabajo falla como `source_unavailable`, reanudable). */
export function isUnavailable(error: unknown): boolean {
  return error instanceof SourceError && error.code === 'unavailable';
}

/** Código estable de un error de `fs` (sin el mensaje, que lleva la ruta). */
export function fsCode(error: unknown): string {
  if (error instanceof SourceError) return error.code;
  const code = (error as { code?: unknown })?.code;
  switch (code) {
    case 'ENOENT':
    case 'ENOTDIR':
      return 'missing';
    case 'EACCES':
    case 'EPERM':
      return 'permission';
    case 'ELOOP':
      return 'symlink';
    case 'EIO':
      return 'io_error';
    default:
      return 'read_error';
  }
}

/** Componentes de una ruta relativa ya validada por el esquema (`''` = la raíz). */
export function splitRel(rel: string): string[] {
  if (rel === '') return [];
  const parts = rel.split('/');
  if (!parts.every(isValidImportName)) throw new SourceError('invalid_path');
  return parts;
}

async function overlaps(real: string, other: string): Promise<boolean> {
  const candidates = new Set([resolve(other)]);
  try {
    candidates.add(await realpath(other));
  } catch {
    // inexistente: basta con la ruta normalizada
  }
  return [...candidates].some((o) => isWithin(o, real) || isWithin(real, o));
}

/** Resuelve y valida la raíz `path` de la fuente `name`; lanza `SourceError` con el motivo. */
export async function resolveRoot(
  name: string,
  path: string,
  protectedRoots: ProtectedRoots,
): Promise<SourceRoot> {
  if (!path.startsWith('/') || path.includes('\0')) throw new SourceError('invalid_root');
  let real: string;
  try {
    real = await io(name, () => realpath(resolve(path)));
  } catch (error) {
    if (isUnavailable(error)) throw error;
    throw new SourceError('missing');
  }
  const st = await io(name, () => lstat(real)).catch((error: unknown) => {
    if (isUnavailable(error)) throw error;
    return null;
  });
  if (!st?.isDirectory()) throw new SourceError('not_directory');
  if (real === '/') throw new SourceError('denied');
  for (const d of protectedRoots.deny) if (await overlaps(real, d)) throw new SourceError('denied');
  for (const d of protectedRoots.data) {
    if (await overlaps(real, d)) throw new SourceError('overlap');
  }
  return { name, real, dev: Number(st.dev) };
}

/** ¿Admite escritura? (se recomienda montar las fuentes como solo lectura). */
export async function isWritable(root: SourceRoot): Promise<boolean> {
  try {
    await io(root, () => access(root.real, fsc.W_OK));
    return true;
  } catch {
    return false;
  }
}

/** Ruta absoluta de `parts` bajo la raíz (sin E/S). */
export function absPath(root: SourceRoot, parts: readonly string[]): string {
  const p = parts.length === 0 ? root.real : join(root.real, ...parts);
  if (!isWithin(root.real, p)) throw new SourceError('invalid_path');
  return p;
}

/** Comprueba que `parts` es un directorio de la raíz sin enlaces en el camino. */
export async function checkDir(root: SourceRoot, parts: readonly string[]): Promise<string> {
  const p = absPath(root, parts);
  let real: string;
  try {
    real = await io(root, () => realpath(p));
  } catch (error) {
    throw new SourceError(fsCode(error));
  }
  if (real !== p) throw new SourceError('symlink');
  const st = await io(root, () => lstat(p)).catch((error: unknown) => {
    throw new SourceError(fsCode(error));
  });
  if (!st.isDirectory()) throw new SourceError('not_directory');
  if (Number(st.dev) !== root.dev) throw new SourceError('other_device');
  return p;
}

/** Entradas máximas de una carpeta de la fuente que se listan. */
export const SOURCE_DIR_MAX = 100_000;

export interface DirEntry {
  /** Nombre tal cual en disco (UTF-8 válido). */
  name: string;
  type: 'folder' | 'file' | 'other';
  size: number;
  mtimeMs: number;
  ino: number;
  /** Motivo por el que no se importa (null = se importa). */
  skip: string | null;
}

/**
 * Lista un directorio (sin seguir enlaces): cada entrada con `lstat`. Los nombres que no son UTF-8
 * válido o no son nombres válidos se marcan `invalid_name` (con un nombre visible sustituido).
 */
export async function listDir(
  root: SourceRoot,
  parts: readonly string[],
  opts: { max?: number; deadline?: number } = {},
): Promise<DirEntry[]> {
  const dir = await checkDir(root, parts);
  let raw;
  try {
    raw = await io(root, () => readdir(dir, { encoding: 'buffer' }));
  } catch (error) {
    throw new SourceError(fsCode(error));
  }
  // Una carpeta con más entradas que el tope no se lista (ni un `lstat` por entrada).
  if (raw.length > (opts.max ?? SOURCE_DIR_MAX)) throw new SourceError('too_many');
  const out: DirEntry[] = [];
  for (const buf of raw) {
    if (opts.deadline !== undefined && Date.now() > opts.deadline) {
      throw new SourceError('timeout');
    }
    let name: string;
    try {
      name = decoder.decode(buf);
    } catch {
      out.push({
        name: buf.toString('utf8'),
        type: 'other',
        size: 0,
        mtimeMs: 0,
        ino: 0,
        skip: 'invalid_name',
      });
      continue;
    }
    if (!isValidImportName(name)) {
      out.push({ name, type: 'other', size: 0, mtimeMs: 0, ino: 0, skip: 'invalid_name' });
      continue;
    }
    let st;
    try {
      st = await io(root, () => lstat(join(dir, name)));
    } catch (error) {
      if (isUnavailable(error)) throw error;
      out.push({ name, type: 'other', size: 0, mtimeMs: 0, ino: 0, skip: fsCode(error) });
      continue;
    }
    const base = { name, size: 0, mtimeMs: st.mtimeMs, ino: Number(st.ino) };
    if (st.isSymbolicLink()) out.push({ ...base, type: 'other', skip: 'symlink' });
    else if (st.isDirectory()) {
      out.push({
        ...base,
        type: 'folder',
        skip: Number(st.dev) === root.dev ? null : 'other_device',
      });
    } else if (st.isFile()) {
      out.push({
        ...base,
        type: 'file',
        size: st.size,
        // Un enlace duro puede compartir inodo con un archivo de fuera de la fuente (del mismo
        // sistema de archivos): no se importa.
        skip: Number(st.dev) !== root.dev ? 'other_device' : st.nlink > 1 ? 'hardlink' : null,
      });
    } else out.push({ ...base, type: 'other', skip: 'special' });
  }
  // Orden estable por bytes UTF-16 (el mismo en cada recorrido).
  out.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return out;
}

/** Vista del explorador: entradas (hasta `IMPORT_BROWSE_MAX`) y totales del primer nivel. */
export async function browse(
  root: SourceRoot,
  parts: readonly string[],
  opts: { deadline?: number } = {},
) {
  const all = await listDir(root, parts, opts);
  const totals = { folders: 0, files: 0, bytes: 0, skipped: 0 };
  for (const e of all) {
    if (e.skip) totals.skipped++;
    else if (e.type === 'folder') totals.folders++;
    else if (e.type === 'file') {
      totals.files++;
      totals.bytes += e.size;
    }
  }
  const entries: ImportEntry[] = all.slice(0, IMPORT_BROWSE_MAX).map((e) => ({
    name: e.name,
    type: e.skip ? 'other' : e.type,
    size: e.type === 'file' ? e.size : null,
    mtime: e.mtimeMs ? new Date(e.mtimeMs).toISOString() : null,
    skip: e.skip,
  }));
  return {
    path: parts.join('/'),
    entries,
    totals,
    truncated: Math.max(0, all.length - IMPORT_BROWSE_MAX),
  };
}

export interface OpenedFile {
  fh: FileHandle;
  size: number;
  mtimeMs: number;
  ino: number;
}

/**
 * Abre un archivo de la fuente para leer: sin seguir el último componente (`O_NOFOLLOW`), sin
 * bloquearse si resultara ser una FIFO (`O_NONBLOCK`), y comprobando con el descriptor ya abierto
 * que es un archivo normal del mismo sistema de archivos (y el mismo inodo que al listarlo).
 */
export async function openFile(
  root: SourceRoot,
  parts: readonly string[],
  expectedIno?: number,
): Promise<OpenedFile> {
  const p = absPath(root, parts);
  let fh: FileHandle;
  try {
    fh = await io(root, () =>
      open(p, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0)),
    );
  } catch (error) {
    throw new SourceError(fsCode(error));
  }
  try {
    const st = await io(root, () => fh.stat());
    if (!st.isFile()) throw new SourceError('special');
    if (Number(st.dev) !== root.dev) throw new SourceError('other_device');
    if (st.nlink > 1) throw new SourceError('hardlink');
    if (expectedIno !== undefined && expectedIno !== 0 && Number(st.ino) !== expectedIno) {
      throw new SourceError('changed');
    }
    // Un directorio intermedio cambiado por un enlace entre el listado y la apertura: el
    // descriptor apuntaría fuera de la ruta esperada.
    const linked = await readlink(`/proc/self/fd/${fh.fd}`).catch(() => null);
    if (linked !== null && linked !== p) throw new SourceError('symlink');
    return { fh, size: st.size, mtimeMs: st.mtimeMs, ino: Number(st.ino) };
  } catch (error) {
    await closeSource(root, fh);
    throw error instanceof SourceError ? error : new SourceError(fsCode(error));
  }
}

/** Cierra un archivo de la fuente sin esperar más del plazo (con una lectura colgada, no vuelve). */
export async function closeSource(root: SourceRoot, fh: FileHandle): Promise<void> {
  if (sourceIo.isStuck(root.name)) {
    // Fuente colgada: se cierra cuando responda (sin ocupar el turno ni esperar aquí).
    void fh.close().catch(() => undefined);
    return;
  }
  await io(root, () => fh.close()).catch(() => undefined);
}
