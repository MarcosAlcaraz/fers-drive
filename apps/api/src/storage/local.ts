import { createHash, randomBytes } from 'node:crypto';
import { constants as fsc } from 'node:fs';
import {
  type FileHandle,
  copyFile,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rmdir,
  stat,
  statfs,
  unlink,
} from 'node:fs/promises';
import { join } from 'node:path';
import type { Readable } from 'node:stream';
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
import {
  MARKER_FILE,
  OBJECTS_DIR,
  OBJECT_ID_RE,
  TEMP_DIR,
  TEMP_ID_RE,
  assertObjectId,
  isWithin,
  objectDir,
  tempName,
} from './paths.js';

const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const O_NOFOLLOW = fsc.O_NOFOLLOW ?? 0;
const O_NONBLOCK = fsc.O_NONBLOCK ?? 0;

function errno(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Backend de sistema de archivos local (un disco montado). Garantías:
 * - Todas las rutas se construyen con identificadores validados (UUID o 128 bits hex), nunca con
 *   entrada del usuario, y cada directorio intermedio se recorre con `lstat`: si alguno es un
 *   enlace simbólico o no es un directorio, la operación falla (`confinement`).
 * - Los archivos se abren con `O_NOFOLLOW` y el directorio final se comprueba con `realpath`
 *   contra la raíz resuelta al iniciar.
 * - Escritura atómica: temporal en `tmp/`, `fsync`, enlace duro sin sobrescribir al nombre final
 *   (o `rename` si el sistema no admite enlaces) y `fsync` del directorio.
 * - Permisos 0700 en directorios y 0600 en archivos.
 */
export class LocalBackend implements StorageBackend {
  private rootReal: string | null = null;
  /**
   * Tras `init()`, crear un directorio que falte exige que el marcador siga en la raíz (D-039): si
   * el disco se desmonta, su punto de montaje queda vacío en el disco del sistema y una escritura
   * no debe recrear ahí `tmp/` u `objects/` (podría llenar el disco del sistema). Solo cuesta una
   * lectura del marcador cuando falta un directorio. Destinos: `requireMarker` (y, con
   * `expectMarker`, el id del destino: un marcador de otro destino tampoco vale). Respaldos:
   * `markerCheck` con su propio marcador.
   */
  private markerGuard = false;
  private expectedId: string | null = null;

  constructor(
    readonly root: string,
    private readonly opts: {
      requireMarker?: boolean;
      markerCheck?: () => Promise<boolean>;
    } = {},
  ) {}

  /** Id de destino que debe tener el marcador para crear directorios (D-039). */
  expectMarker(targetId: string): void {
    this.expectedId = targetId;
  }

  private get base(): string {
    if (!this.rootReal) throw new StorageError('unavailable', 'backend not initialised');
    return this.rootReal;
  }

  async init(): Promise<void> {
    let real: string;
    try {
      real = await realpath(this.root);
    } catch {
      throw new StorageError('unavailable', 'storage root does not exist');
    }
    const st = await lstat(real);
    if (!st.isDirectory()) throw new StorageError('unavailable', 'storage root is not a directory');
    this.rootReal = real;
    // Un respaldo comprueba su marcador ya al crear `tmp/` (existe antes de `init()`).
    if (this.opts.markerCheck) this.markerGuard = true;
    await this.dir([TEMP_DIR], true);
    this.markerGuard = this.opts.requireMarker === true || this.opts.markerCheck !== undefined;
  }

  /** Falla (`unavailable`) si la raíz ya no tiene su marcador (disco desmontado o cambiado). */
  private async assertMarker(): Promise<void> {
    let ok: boolean;
    try {
      if (this.opts.markerCheck) ok = await this.opts.markerCheck();
      else if (this.expectedId !== null) ok = (await readMarkerIn(this.base)) === this.expectedId;
      else ok = (await lstat(join(this.base, MARKER_FILE))).isFile();
    } catch {
      ok = false;
    }
    if (!ok) throw new StorageError('unavailable', 'storage target marker missing');
  }

  /**
   * Directorio confinado `root/<parts…>`: cada componente debe ser un directorio real (no un
   * enlace). Con `create`, crea los que falten con 0700.
   */
  private async dir(parts: string[], create: boolean): Promise<string> {
    let current = this.base;
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || part.includes('/') || part.includes('\0')) {
        throw new StorageError('confinement');
      }
      current = join(current, part);
      let st;
      try {
        st = await lstat(current);
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error;
        if (!create) throw new StorageError('not_found');
        if (this.markerGuard) await this.assertMarker();
        try {
          await mkdir(current, { mode: DIR_MODE });
        } catch (mkdirError) {
          if (errno(mkdirError) !== 'EEXIST') throw mkdirError;
        }
        st = await lstat(current);
      }
      if (st.isSymbolicLink() || !st.isDirectory()) throw new StorageError('confinement');
    }
    const real = await realpath(current);
    if (real !== current || !isWithin(this.base, real)) throw new StorageError('confinement');
    return current;
  }

  private async objectPath(id: string, create = false): Promise<string> {
    const dir = await this.dir(objectDir(id), create);
    return join(dir, id);
  }

  private async tempPath(id: string): Promise<string> {
    const dir = await this.dir([TEMP_DIR], true);
    return join(dir, tempName(id));
  }

  /**
   * Abre sin seguir enlaces y exige un archivo normal (D-039): con `O_NONBLOCK` (sin efecto en
   * archivos normales) un FIFO o dispositivo plantado en un disco no bloquea el hilo de libuv al
   * abrirlo, y `fstat` lo rechaza antes de leer o escribir.
   */
  private async openNoFollow(path: string, flags: number, mode?: number): Promise<FileHandle> {
    let fh: FileHandle;
    try {
      fh = await open(path, flags | O_NOFOLLOW | O_NONBLOCK, mode);
    } catch (error) {
      const code = errno(error);
      if (code === 'ENOENT') throw new StorageError('not_found');
      if (code === 'ELOOP') throw new StorageError('confinement');
      if (code === 'EEXIST') throw new StorageError('exists');
      if (code === 'ENXIO') throw new StorageError('confinement');
      throw error;
    }
    let regular = false;
    try {
      regular = (await fh.stat()).isFile();
    } finally {
      if (!regular) await fh.close().catch(() => undefined);
    }
    if (!regular) throw new StorageError('confinement');
    return fh;
  }

  async createTemp(): Promise<string> {
    const id = randomBytes(16).toString('hex');
    const fh = await this.openNoFollow(
      await this.tempPath(id),
      fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY,
      FILE_MODE,
    );
    await fh.close();
    return id;
  }

  async writeAt(
    tempId: string,
    offset: number,
    source: WriteSource,
    opts: { sha256?: string; maxBytes?: number; limit?: number } = {},
  ): Promise<WriteResult> {
    if (!Number.isSafeInteger(offset) || offset < 0) throw new RangeError('invalid offset');
    const max = opts.maxBytes ?? Number.MAX_SAFE_INTEGER;
    // `limit`: tamaño total declarado del objeto; nada puede escribirse más allá.
    const limit = opts.limit ?? Number.MAX_SAFE_INTEGER;
    if (offset > limit) throw new StorageError('too_large');
    if (
      source instanceof Uint8Array &&
      (source.byteLength > max || offset + source.byteLength > limit)
    ) {
      throw new StorageError('too_large');
    }
    const fh = await this.openTempForWrite(tempId);
    const hash = createHash('sha256');
    let written = 0;
    try {
      const chunks: AsyncIterable<Uint8Array> | Iterable<Uint8Array> =
        source instanceof Uint8Array ? [source] : source;
      for await (const chunk of chunks) {
        // Se comprueba antes de escribir cada trozo: nunca se escribe fuera del límite.
        if (written + chunk.byteLength > max || offset + written + chunk.byteLength > limit) {
          throw new StorageError('too_large');
        }
        let done = 0;
        while (done < chunk.byteLength) {
          const { bytesWritten } = await fh.write(
            chunk,
            done,
            chunk.byteLength - done,
            offset + written + done,
          );
          done += bytesWritten;
        }
        hash.update(chunk);
        written += chunk.byteLength;
      }
    } finally {
      await fh.close();
    }
    const sha256 = hash.digest('hex');
    if (opts.sha256 !== undefined && opts.sha256.toLowerCase() !== sha256) {
      throw new StorageError('integrity', 'sha256 mismatch');
    }
    return { bytes: written, sha256 };
  }

  /**
   * Abre un temporal para escribir solo si es un archivo normal con un único enlace: un temporal
   * que ya se publicó (enlazado también como objeto) nunca vuelve a escribirse.
   */
  private async openTempForWrite(tempId: string): Promise<FileHandle> {
    const fh = await this.openNoFollow(await this.tempPath(tempId), fsc.O_WRONLY);
    try {
      const st = await fh.stat();
      if (!st.isFile() || st.nlink !== 1) throw new StorageError('confinement');
      return fh;
    } catch (error) {
      await fh.close();
      throw error;
    }
  }

  async syncTemp(tempId: string): Promise<void> {
    const fh = await this.openNoFollow(await this.tempPath(tempId), fsc.O_RDONLY);
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  }

  async tempSize(tempId: string): Promise<number> {
    const fh = await this.openNoFollow(await this.tempPath(tempId), fsc.O_RDONLY);
    try {
      return (await fh.stat()).size;
    } finally {
      await fh.close();
    }
  }

  private async syncDir(path: string): Promise<void> {
    const fh = await open(path, fsc.O_RDONLY | (fsc.O_DIRECTORY ?? 0) | O_NOFOLLOW);
    try {
      await fh.sync();
    } catch (error) {
      // Algunos sistemas (p. ej. ciertos FUSE) no admiten fsync de directorios.
      if (errno(error) !== 'EINVAL' && errno(error) !== 'ENOTSUP') throw error;
    } finally {
      await fh.close();
    }
  }

  async commit(tempId: string, objectId: string, expectedSize: number): Promise<void> {
    assertObjectId(objectId);
    const from = await this.tempPath(tempId);
    await this.syncTemp(tempId);
    // Solo se publica un objeto con exactamente el tamaño declarado (cipher_size).
    if ((await this.tempSize(tempId)) !== expectedSize) throw new StorageError('integrity', 'size');
    const to = await this.objectPath(objectId, true);
    let linked = false;
    try {
      // Enlace duro: atómico y nunca sobrescribe un objeto existente.
      await link(from, to);
      linked = true;
    } catch (error) {
      const code = errno(error);
      if (code === 'EEXIST') throw new StorageError('exists');
      if (code !== 'EPERM' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP' && code !== 'EXDEV') {
        throw error;
      }
      // Sistemas sin enlaces duros: comprobar y renombrar (los ids son únicos, sin carrera real).
      try {
        await lstat(to);
        throw new StorageError('exists');
      } catch (statError) {
        if (statError instanceof StorageError) throw statError;
        if (errno(statError) !== 'ENOENT') throw statError;
      }
      await rename(from, to);
    }
    if (linked) {
      // Con el enlace hecho el commit ya está completo; quitar el temporal es de mejor esfuerzo
      // (si queda, tiene nlink = 2: no se vuelve a escribir y el barrido lo borra).
      await unlink(from).catch(() => undefined);
    }
    await this.syncDir(join(to, '..'));
  }

  async commitReplace(tempId: string, objectId: string, expectedSize: number): Promise<void> {
    assertObjectId(objectId);
    const from = await this.tempPath(tempId);
    await this.syncTemp(tempId);
    if ((await this.tempSize(tempId)) !== expectedSize) throw new StorageError('integrity', 'size');
    const to = await this.objectPath(objectId, true);
    // El destino, si existe, debe ser un archivo normal (nunca se sustituye otra cosa).
    try {
      if (!(await lstat(to)).isFile()) throw new StorageError('confinement');
    } catch (error) {
      if (error instanceof StorageError) throw error;
      if (errno(error) !== 'ENOENT') throw error;
    }
    // Renombrado encima: atómico; en ningún momento falta el objeto.
    await rename(from, to);
    await this.syncDir(join(to, '..'));
  }

  async openFile(objectId: string): Promise<ObjectFile> {
    const fh = await this.openNoFollow(await this.objectPath(objectId), fsc.O_RDONLY);
    let size: number;
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new StorageError('confinement');
      size = st.size;
    } catch (error) {
      await fh.close();
      throw error;
    }
    return {
      size,
      async read(position: number, length: number): Promise<Buffer> {
        const buf = Buffer.allocUnsafe(length);
        let got = 0;
        while (got < length) {
          const { bytesRead } = await fh.read(buf, got, length - got, position + got);
          if (bytesRead === 0) break;
          got += bytesRead;
        }
        return got === length ? buf : buf.subarray(0, got);
      },
      close: () => fh.close(),
    };
  }

  async listObjectDirs(prefix: string): Promise<string[]> {
    if (!/^[0-9a-f]{2}$/.test(prefix)) throw new StorageError('invalid_id');
    let top: string;
    try {
      top = await this.dir([OBJECTS_DIR, prefix], false);
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not_found') return [];
      throw error;
    }
    return (await readdir(top)).filter((d) => /^[0-9a-f]{2}$/.test(d));
  }

  async listObjects(prefix: string, sub: string): Promise<string[]> {
    if (!/^[0-9a-f]{2}$/.test(prefix) || !/^[0-9a-f]{2}$/.test(sub)) {
      throw new StorageError('invalid_id');
    }
    let dir: string;
    try {
      dir = await this.dir([OBJECTS_DIR, prefix, sub], false);
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not_found') return [];
      throw error;
    }
    const out: string[] = [];
    for (const e of await readdir(dir, { withFileTypes: true })) {
      if (!e.isFile() || !OBJECT_ID_RE.test(e.name)) continue;
      if (e.name.slice(0, 2) !== prefix || e.name.slice(2, 4) !== sub) continue;
      out.push(e.name);
    }
    return out;
  }

  async cloneObject(sourceId: string, targetId: string): Promise<boolean> {
    assertObjectId(targetId);
    const from = await this.objectPath(sourceId);
    const st = await lstat(from).catch((error: unknown) => {
      if (errno(error) === 'ENOENT') throw new StorageError('not_found');
      throw error;
    });
    if (!st.isFile()) throw new StorageError('confinement');
    const tempId = randomBytes(16).toString('hex');
    const tmp = await this.tempPath(tempId);
    try {
      await copyFile(from, tmp, fsc.COPYFILE_EXCL | fsc.COPYFILE_FICLONE_FORCE);
    } catch (error) {
      await this.removeTemp(tempId).catch(() => undefined);
      const code = errno(error);
      if (
        code === 'ENOTSUP' ||
        code === 'EOPNOTSUPP' ||
        code === 'EXDEV' ||
        code === 'EINVAL' ||
        code === 'ENOSYS' ||
        code === 'ENOTTY'
      ) {
        return false;
      }
      throw error;
    }
    try {
      const fh = await this.openNoFollow(tmp, fsc.O_RDONLY);
      try {
        await fh.chmod(FILE_MODE);
      } finally {
        await fh.close();
      }
      await this.commit(tempId, targetId, st.size);
      return true;
    } catch (error) {
      await this.removeTemp(tempId).catch(() => undefined);
      throw error;
    }
  }

  async removeTemp(tempId: string): Promise<void> {
    try {
      await unlink(await this.tempPath(tempId));
    } catch (error) {
      if (errno(error) !== 'ENOENT') throw error;
    }
  }

  async stat(objectId: string): Promise<ObjectStat | null> {
    let path: string;
    try {
      path = await this.objectPath(objectId);
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not_found') return null;
      throw error;
    }
    try {
      const st = await lstat(path);
      if (!st.isFile()) throw new StorageError('confinement');
      return { size: st.size };
    } catch (error) {
      if (errno(error) === 'ENOENT') return null;
      throw error;
    }
  }

  async openRead(objectId: string, range?: ByteRange): Promise<{ stream: Readable; size: number }> {
    const fh = await this.openNoFollow(await this.objectPath(objectId), fsc.O_RDONLY);
    try {
      const st = await fh.stat();
      if (!st.isFile()) throw new StorageError('confinement');
      if (range && (range.start < 0 || range.end < range.start || range.end >= st.size)) {
        throw new RangeError('range outside the object');
      }
      const stream = fh.createReadStream(
        range ? { start: range.start, end: range.end, autoClose: true } : { autoClose: true },
      );
      return { stream, size: st.size };
    } catch (error) {
      await fh.close();
      throw error;
    }
  }

  async remove(objectId: string): Promise<boolean> {
    let path: string;
    try {
      path = await this.objectPath(objectId);
    } catch (error) {
      if (error instanceof StorageError && error.code === 'not_found') return false;
      throw error;
    }
    try {
      const st = await lstat(path);
      if (!st.isFile()) throw new StorageError('confinement');
      await unlink(path);
      return true;
    } catch (error) {
      if (errno(error) === 'ENOENT') return false;
      throw error;
    }
  }

  async copy(sourceId: string, targetId: string): Promise<void> {
    assertObjectId(targetId);
    const from = await this.objectPath(sourceId);
    const st = await lstat(from).catch((error: unknown) => {
      if (errno(error) === 'ENOENT') throw new StorageError('not_found');
      throw error;
    });
    if (!st.isFile()) throw new StorageError('confinement');
    const tempId = randomBytes(16).toString('hex');
    const tmp = await this.tempPath(tempId);
    try {
      // Reflink (copy-on-write) si el sistema de archivos lo admite; si no, copia normal.
      await copyFile(from, tmp, fsc.COPYFILE_EXCL | fsc.COPYFILE_FICLONE);
      const fh = await this.openNoFollow(tmp, fsc.O_RDONLY);
      try {
        await fh.chmod(FILE_MODE);
      } finally {
        await fh.close();
      }
      await this.commit(tempId, targetId, st.size);
    } catch (error) {
      await this.removeTemp(tempId).catch(() => undefined);
      throw error;
    }
  }

  async space(): Promise<SpaceInfo> {
    const s = await statfs(this.base);
    return { free: s.bavail * s.bsize, total: s.blocks * s.bsize };
  }

  async sweepTemps(
    olderThanMs: number,
    keep: ReadonlySet<string> = new Set(),
    now = Date.now(),
  ): Promise<number> {
    const dir = await this.dir([TEMP_DIR], true);
    let removed = 0;
    for (const name of await readdir(dir)) {
      const match = /^([0-9a-f]{32})\.part$/.exec(name);
      if (!match || !TEMP_ID_RE.test(match[1]!) || keep.has(match[1]!)) continue;
      const path = join(dir, name);
      try {
        const st = await lstat(path);
        if (!st.isFile() || now - st.mtimeMs < olderThanMs) continue;
        await unlink(path);
        removed++;
      } catch (error) {
        if (errno(error) !== 'ENOENT') throw error;
      }
    }
    return removed;
  }

  /** Lee el marcador del destino (`.fers-drive-target`); null si no existe. */
  async readMarker(): Promise<string | null> {
    return readMarkerIn(this.base);
  }

  /** Lee el marcador sin inicializar (sin crear `tmp/`): para validar raíces nuevas. */
  async probeMarker(): Promise<string | null> {
    let real: string;
    try {
      real = await realpath(this.root);
    } catch {
      return null;
    }
    return readMarkerIn(real);
  }

  /** Deshace un alta fallida: quita el marcador escrito y `tmp/` si está vacío. */
  async abandon(): Promise<void> {
    if (!this.rootReal) return;
    await unlink(join(this.rootReal, MARKER_FILE)).catch(() => undefined);
    await rmdir(join(this.rootReal, TEMP_DIR)).catch(() => undefined);
  }

  /** Dispositivo (st_dev) de la raíz: destinos en el mismo sistema de archivos comparten espacio. */
  async device(): Promise<number> {
    return (await stat(this.base)).dev;
  }

  /** Escribe el marcador con el id del destino (solo si no existe). */
  async writeMarker(targetId: string): Promise<void> {
    assertObjectId(targetId);
    const path = join(this.base, MARKER_FILE);
    const fh = await this.openNoFollow(path, fsc.O_CREAT | fsc.O_EXCL | fsc.O_WRONLY, FILE_MODE);
    try {
      await fh.writeFile(`${JSON.stringify({ format: 1, targetId })}\n`);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await this.syncDir(this.base);
  }
}

/** Lee el marcador de una raíz ya resuelta: archivo normal, sin enlaces, como mucho 4 KiB. */
async function readMarkerIn(rootReal: string): Promise<string | null> {
  let fh: FileHandle;
  try {
    fh = await open(join(rootReal, MARKER_FILE), fsc.O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
  } catch (error) {
    if (errno(error) === 'ENOENT') return null;
    if (errno(error) === 'ELOOP') throw new StorageError('confinement');
    throw error;
  }
  try {
    if (!(await fh.stat()).isFile()) return null;
    const buf = Buffer.alloc(4096);
    const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
    const parsed = JSON.parse(buf.subarray(0, bytesRead).toString('utf8')) as {
      targetId?: unknown;
    };
    return typeof parsed.targetId === 'string' ? parsed.targetId : null;
  } catch {
    return null;
  } finally {
    await fh.close();
  }
}
