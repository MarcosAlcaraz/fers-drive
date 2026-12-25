import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  hkdfSync,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import {
  DEFAULT_CHUNK_LOG2,
  createHeader,
  cipherSize,
  deriveContentKeys,
  encryptChunk,
  generateKey,
  memzero,
  sealImportNode,
  sealImportReport,
  wrapImportVersion,
} from '@fers-drive/crypto';
import {
  type ImportJob,
  type ImportScanResponse,
  type ImportSourceInfo,
  type acceptImportRequestSchema,
  type createImportRequestSchema,
  toBase64Url,
} from '@fers-drive/shared';
import { and, count, desc, eq, inArray, isNotNull, lt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { ImporterConfig } from '../config.js';
import type { Database } from '../db/client.js';
import { derivatives, fileVersions, imports, nodeTombstones, nodes, users } from '../db/schema.js';
import { HttpError } from '../http.js';
import { TokenBucket, sleep } from '../limits/bucket.js';
import type { UsageControl } from '../limits/usage.js';
import type { StorageService } from '../storage/service.js';
import { type TreeLimits, ancestors, lockOwner, nextSeq, purgeSubtree } from '../tree.js';
import type { UploadService } from '../uploads.js';
import {
  type DirEntry,
  type SourceRoot,
  SourceError,
  browse,
  checkDir,
  fsCode,
  isWritable,
  listDir,
  closeSource,
  io,
  isUnavailable,
  openFile,
  resolveRoot,
  splitRel,
} from './source.js';

/**
 * Importación del admin desde una ruta montada (change 17, D-031). Un trabajo en segundo plano a
 * la vez, reanudable (tras reiniciar el proceso o un fallo) y cancelable.
 *
 * Modelo de amenaza: durante la importación el servidor ve el contenido y los nombres en claro
 * (aceptado: es el disco del propietario). Al terminar no queda nada en claro: ni temporales (solo
 * se escriben blobs cifrados), ni registros (solo códigos y contadores), ni nombres en la BD (la
 * selección y los errores en curso van cifrados en `enc_state` y se borran al terminar; el informe
 * va sellado hacia el admin). Las NK y CVK que genera el servidor se borran de memoria tras cada
 * archivo y el navegador del admin las sustituye al aceptar (`rekeySealedImport`).
 */

const CHUNK = 2 ** DEFAULT_CHUNK_LOG2;
/** Errores que caben en el informe (el resto solo se cuentan). */
const REPORT_MAX = 1000;
/** Profundidad máxima dentro de la fuente. */
const SOURCE_MAX_DEPTH = 64;
/** Tiempo máximo del recuento previo pedido desde la web. */
const SCAN_TIMEOUT_MS = 20_000;
/** Cada cuántos archivos se guardan contadores y estado. */
const SAVE_EVERY = 25;
/** Variantes de id que se prueban si el determinista ya se borró (lápida). */
const ID_ATTEMPTS = 64;
/** Vida del estado cifrado de un trabajo fallido (para reanudarlo): 7 días. */
export const STATE_TTL_MS = 7 * 24 * 60 * 60_000;

type ImportRow = typeof imports.$inferSelect;
type NodeRow = typeof nodes.$inferSelect;
type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];

interface State {
  paths: string[];
  /** Clave (base64url) de los ids deterministas: reanudar no duplica nada. */
  idKey: string;
  errors: { path: string; code: string }[];
  truncated: number;
  /** Inicio (ms) de la pausa en curso por el modo «solo admin» (sobrevive a reinicios). */
  pausedSince?: number;
}

interface ImportLog {
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface ImportServiceDeps {
  db: Database;
  storage: StorageService;
  uploads: UploadService;
  usage: UsageControl;
  config: ImporterConfig;
  serverSecret: string;
  treeLimits: TreeLimits;
  maxFileBytes: number | null;
  now?: () => number;
  log?: ImportLog;
  /**
   * ¿Pausar el trabajo? (modo «solo admin», change 15). Se consulta entre una entrada de la fuente
   * y la siguiente; mientras diga que sí, el trabajo espera sin leer ni escribir nada (cancelar y
   * cerrar siguen funcionando).
   */
  paused?: () => boolean;
  /** Cada cuánto se vuelve a mirar `paused` mientras está en pausa (ms). */
  pausePollMs?: number;
}

const MIME: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
  mkv: 'video/x-matroska',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  flac: 'audio/flac',
  pdf: 'application/pdf',
  txt: 'text/plain',
  md: 'text/markdown',
  csv: 'text/csv',
  json: 'application/json',
  zip: 'application/zip',
};

function mimeOf(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? MIME[name.slice(dot + 1).toLowerCase()] : undefined;
}

/** «nombre (1).ext», «nombre (2).ext»… el primero libre (comparando en NFC). */
export function uniqueName(name: string, used: Set<string>): string {
  const norm = name.normalize('NFC');
  if (!used.has(norm)) {
    used.add(norm);
    return name;
  }
  const dot = name.lastIndexOf('.');
  const hasExt = dot > 0 && dot < name.length - 1;
  const base = hasExt ? name.slice(0, dot) : name;
  const ext = hasExt ? name.slice(dot) : '';
  for (let n = 1; ; n++) {
    const candidate = `${base} (${n})${ext}`;
    if (!used.has(candidate.normalize('NFC'))) {
      used.add(candidate.normalize('NFC'));
      return candidate;
    }
  }
}

/** UUID (v4 por forma) a partir de un HMAC: el mismo nodo de origen da siempre el mismo id. */
function deterministicId(key: Buffer, label: string): string {
  const h = createHmac('sha256', key).update(label, 'utf8').digest().subarray(0, 16);
  h[6] = (h[6]! & 0x0f) | 0x40;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/**
 * Error apto para el registro en la importación: solo tipo y código. Nunca el mensaje: los de `fs`
 * llevan la ruta de la fuente (nombres en claro), y ni rutas ni nombres van al registro (D-031).
 */
export function importLogError(error: unknown): { type: string; code: string } {
  const type = error instanceof Error ? (error.constructor?.name ?? 'Error') : typeof error;
  const own = (error as { code?: unknown } | null)?.code;
  const code = typeof own === 'string' && /^[A-Za-z0-9_]{1,64}$/.test(own) ? own : 'internal';
  return { type, code };
}

function isFsError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^E[A-Z]+$/.test(code);
}

class Cancelled extends Error {
  constructor() {
    super('cancelled');
  }
}

/**
 * En pausa (modo «solo admin») más de `STATE_TTL_MS`: se cierra como cancelado (informe sellado y
 * estado cifrado borrado), igual que caduca el de un trabajo fallido (L4).
 */
class PauseExpired extends Cancelled {}

/** Fallo general del trabajo (no de un archivo): se guarda solo el código. */
class JobFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

interface RunContext {
  row: ImportRow;
  state: State;
  idKey: Buffer;
  root: SourceRoot;
  adminPk: Uint8Array;
  signal: AbortSignal;
  counters: { doneFiles: number; doneBytes: number; skipped: number; failed: number };
  sinceSave: number;
  /** Profundidad de la carpeta destino en el árbol (para `maxDepth`). */
  baseDepth: number;
  /** Nodos de la fuente vistos en este recorrido (tope `maxNodes`, por entrada). */
  seen: number;
}

export class ImportService {
  private readonly db: Database;
  private readonly storage: StorageService;
  private readonly uploads: UploadService;
  private readonly usage: UsageControl;
  readonly config: ImporterConfig;
  private readonly stateKey: Buffer;
  private readonly treeLimits: TreeLimits;
  private readonly maxFileBytes: number | null;
  private readonly now: () => number;
  private readonly log: ImportLog;
  private readonly paused: () => boolean;
  private readonly pausePollMs: number;
  private readonly bucket: TokenBucket;
  private running: { id: string; abort: AbortController; done: Promise<void> } | null = null;
  private closed = false;
  /** Alta o reanudación en marcha (entre la comprobación y `launch`): un solo trabajo a la vez. */
  private claiming = false;
  private maintenance: ReturnType<typeof setInterval> | null = null;

  constructor(deps: ImportServiceDeps) {
    this.db = deps.db;
    this.storage = deps.storage;
    this.uploads = deps.uploads;
    this.usage = deps.usage;
    this.config = deps.config;
    this.stateKey = Buffer.from(
      hkdfSync('sha256', deps.serverSecret, Buffer.alloc(0), 'fd/v1/import-state', 32),
    );
    this.treeLimits = deps.treeLimits;
    this.maxFileBytes = deps.maxFileBytes;
    this.now = deps.now ?? Date.now;
    this.log = deps.log ?? { info() {}, warn() {}, error() {} };
    this.paused = deps.paused ?? (() => false);
    this.pausePollMs = deps.pausePollMs ?? 2000;
    this.bucket = new TokenBucket(this.now);
  }

  // --- Estado cifrado ------------------------------------------------------------------------

  private sealState(id: string, state: State): Buffer {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.stateKey, iv);
    cipher.setAAD(Buffer.from(`fd/v1/import-state\0${id}`, 'utf8'));
    const ct = Buffer.concat([cipher.update(JSON.stringify(state), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, ct, cipher.getAuthTag()]);
  }

  private openState(id: string, blob: Buffer): State {
    const iv = blob.subarray(0, 12);
    const tag = blob.subarray(blob.length - 16);
    const decipher = createDecipheriv('aes-256-gcm', this.stateKey, iv);
    decipher.setAAD(Buffer.from(`fd/v1/import-state\0${id}`, 'utf8'));
    decipher.setAuthTag(tag);
    const pt = Buffer.concat([
      decipher.update(blob.subarray(12, blob.length - 16)),
      decipher.final(),
    ]);
    return JSON.parse(pt.toString('utf8')) as State;
  }

  // --- Fuentes -------------------------------------------------------------------------------

  async sources(): Promise<ImportSourceInfo[]> {
    const protectedRoots = await this.storage.protectedRoots();
    const out: ImportSourceInfo[] = [];
    for (const [name, path] of Object.entries(this.config.roots)) {
      try {
        const root = await resolveRoot(name, path, protectedRoots);
        out.push({ name, problem: null, writable: await isWritable(root) });
      } catch (error) {
        out.push({ name, problem: fsCode(error), writable: false });
      }
    }
    return out;
  }

  async root(name: string): Promise<SourceRoot> {
    const path = Object.hasOwn(this.config.roots, name) ? this.config.roots[name] : undefined;
    if (!path) throw new HttpError(404, 'not_found');
    try {
      return await resolveRoot(name, path, await this.storage.protectedRoots());
    } catch (error) {
      throw new HttpError(409, 'source_unavailable', { reason: fsCode(error) });
    }
  }

  async browse(name: string, rel: string) {
    const root = await this.root(name);
    try {
      return await browse(root, splitRel(rel), { deadline: Date.now() + SCAN_TIMEOUT_MS });
    } catch (error) {
      if (isUnavailable(error))
        throw new HttpError(409, 'source_unavailable', { reason: 'unavailable' });
      throw new HttpError(404, 'invalid_path', { reason: fsCode(error) });
    }
  }

  /** Recuento de una selección (con topes de nodos, profundidad y tiempo). */
  async scan(adminId: string, name: string, paths: string[]): Promise<ImportScanResponse> {
    const root = await this.root(name);
    const deadline = this.now() + SCAN_TIMEOUT_MS;
    let r: Awaited<ReturnType<ImportService['count']>>;
    try {
      r = await this.count(root, paths, deadline);
    } catch (error) {
      if (isUnavailable(error))
        throw new HttpError(409, 'source_unavailable', { reason: 'unavailable' });
      throw error;
    }
    const existing = await this.nodeCount(adminId);
    const { entries, overCap, ...rest } = r;
    void entries;
    return {
      ...rest,
      tooMany: overCap || existing + r.folders + r.files + 1 > this.treeLimits.maxNodesPerUser,
    };
  }

  private async nodeCount(ownerId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(nodes)
      .where(eq(nodes.ownerId, ownerId));
    return Number(row?.n ?? 0);
  }

  private async count(root: SourceRoot, paths: string[], deadline: number) {
    // `entries` cuenta como `walk` (`ctx.seen`): cada entrada, también las omitidas, más la raíz.
    const out = {
      folders: 0,
      files: 0,
      bytes: 0,
      cipherBytes: 0,
      skipped: 0,
      truncated: false,
      entries: 0,
      overCap: false,
    };
    const cap = this.config.maxNodes + 1;
    const over = () => {
      if (out.entries + 1 > this.config.maxNodes) out.overCap = true;
      return out.overCap || this.now() > deadline;
    };
    const visit = async (parts: string[], depth: number): Promise<void> => {
      if (out.truncated) return;
      if (over()) {
        out.truncated = true;
        return;
      }
      let entries: DirEntry[];
      try {
        entries = await listDir(root, parts, { max: cap, deadline });
      } catch (error) {
        if (isUnavailable(error)) throw error;
        const code = fsCode(error);
        if (code === 'too_many') out.overCap = true;
        if (code === 'too_many' || code === 'timeout') out.truncated = true;
        else out.skipped++;
        return;
      }
      for (const e of entries) {
        out.entries++;
        // Topes por entrada (no solo al entrar en cada carpeta).
        if (over()) {
          out.truncated = true;
          return;
        }
        if (e.skip) out.skipped++;
        else if (e.type === 'file') {
          out.files++;
          out.bytes += e.size;
          out.cipherBytes += cipherSize(e.size);
        } else if (e.type === 'folder') {
          // Demasiado profunda: se omite (como al importar, `too_deep`), no trunca el recuento.
          if (depth + 1 > SOURCE_MAX_DEPTH) {
            out.skipped++;
            continue;
          }
          out.folders++;
          await visit([...parts, e.name], depth + 1);
        }
        if (out.truncated) return;
      }
    };
    for (const rel of paths) {
      out.entries++;
      if (over()) {
        out.truncated = true;
        break;
      }
      const parts = splitRel(rel);
      const kind = await this.kindOf(root, parts);
      if (kind.type === 'folder') {
        out.folders++;
        await visit(parts, 1);
      } else if (kind.type === 'file') {
        out.files++;
        out.bytes += kind.entry.size;
        out.cipherBytes += cipherSize(kind.entry.size);
      } else out.skipped++;
    }
    return out;
  }

  /** ¿Qué es `parts` en la fuente? (la raíz o una carpeta, un archivo, u otra cosa). */
  private async kindOf(
    root: SourceRoot,
    parts: string[],
  ): Promise<
    { type: 'folder' } | { type: 'file'; entry: DirEntry } | { type: 'other'; code: string }
  > {
    if (parts.length === 0) return { type: 'folder' };
    const parent = parts.slice(0, -1);
    const name = parts[parts.length - 1]!;
    let entries: DirEntry[];
    try {
      entries = await listDir(root, parent);
    } catch (error) {
      if (isUnavailable(error)) throw error;
      return { type: 'other', code: fsCode(error) };
    }
    const entry = entries.find((e) => e.name === name);
    if (!entry) return { type: 'other', code: 'missing' };
    if (entry.skip) return { type: 'other', code: entry.skip };
    if (entry.type === 'folder') {
      try {
        await checkDir(root, parts);
        return { type: 'folder' };
      } catch (error) {
        if (isUnavailable(error)) throw error;
        return { type: 'other', code: fsCode(error) };
      }
    }
    if (entry.type === 'file') return { type: 'file', entry };
    return { type: 'other', code: 'special' };
  }

  // --- Trabajos ------------------------------------------------------------------------------

  private toWire(row: ImportRow, pendingNodes: number): ImportJob {
    return {
      id: row.id,
      source: row.source,
      status: row.status,
      rootNodeId: row.rootNodeId,
      destParentId: row.destParentId,
      totalFiles: row.totalFiles,
      totalBytes: row.totalBytes,
      doneFiles: row.doneFiles,
      doneBytes: row.doneBytes,
      skipped: row.skipped,
      failed: row.failed,
      errorCode: row.errorCode,
      encReport: row.encReport ? toBase64Url(row.encReport) : null,
      pendingNodes,
      createdAt: row.createdAt.toISOString(),
      finishedAt: row.finishedAt?.toISOString() ?? null,
    };
  }

  private async pendingCount(ids: string[]): Promise<Map<string, number>> {
    if (ids.length === 0) return new Map();
    const rows = await this.db
      .select({ ref: nodes.wrapRef, n: count() })
      .from(nodes)
      .where(and(eq(nodes.wrapKind, 'sealed_import'), inArray(nodes.wrapRef, ids)))
      .groupBy(nodes.wrapRef);
    return new Map(rows.map((r) => [r.ref!, Number(r.n)]));
  }

  async list(adminId: string): Promise<ImportJob[]> {
    const rows = await this.db
      .select()
      .from(imports)
      .where(eq(imports.ownerId, adminId))
      .orderBy(desc(imports.createdAt))
      .limit(50);
    const pending = await this.pendingCount(rows.map((r) => r.id));
    return rows.map((r) => this.toWire(r, pending.get(r.id) ?? 0));
  }

  async get(adminId: string, id: string): Promise<ImportJob> {
    const row = await this.load(adminId, id);
    const pending = await this.pendingCount([id]);
    return this.toWire(row, pending.get(id) ?? 0);
  }

  private async load(adminId: string, id: string): Promise<ImportRow> {
    const [row] = await this.db
      .select()
      .from(imports)
      .where(and(eq(imports.id, id), eq(imports.ownerId, adminId)))
      .limit(1);
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  }

  /**
   * Alta: crea la carpeta raíz de la importación (sellada hacia el admin) bajo una carpeta propia y
   * aceptada, guarda la selección cifrada y arranca el trabajo. El nombre de la raíz no se guarda.
   */
  async start(
    adminId: string,
    input: z.output<typeof createImportRequestSchema>,
  ): Promise<ImportJob> {
    this.claim();
    try {
      return await this.startClaimed(adminId, input);
    } finally {
      this.claiming = false;
    }
  }

  /**
   * Un solo trabajo a la vez: en el proceso (síncrono, antes de cualquier espera) y en la BD (cerrojo
   * consultivo y comprobación dentro de la transacción que crea o reanuda el trabajo).
   */
  private claim(): void {
    if (this.running || this.claiming) throw new HttpError(409, 'import_busy');
    this.claiming = true;
  }

  private async lockJobs(tx: Tx): Promise<void> {
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('fd/import-job'))`);
    const [busy] = await tx
      .select({ id: imports.id })
      .from(imports)
      .where(inArray(imports.status, ['running', 'cancelling']))
      .limit(1);
    if (busy) throw new HttpError(409, 'import_busy');
  }

  private async startClaimed(
    adminId: string,
    input: z.output<typeof createImportRequestSchema>,
  ): Promise<ImportJob> {
    const root = await this.root(input.source);
    const [admin] = await this.db
      .select({ pkEnc: users.pkEnc })
      .from(users)
      .where(eq(users.id, adminId))
      .limit(1);
    if (!admin?.pkEnc) throw new HttpError(409, 'conflict');
    // La selección debe existir ahora (después, lo que desaparezca va al informe).
    for (const rel of input.paths) {
      const kind = await this.kindOf(root, splitRel(rel));
      if (kind.type === 'other') throw new HttpError(404, 'invalid_path', { reason: kind.code });
    }
    const idKey = randomBytes(32);
    const state: State = {
      paths: input.paths,
      idKey: toBase64Url(idKey),
      errors: [],
      truncated: 0,
    };
    const rootNodeId = input.rootNodeId;
    const nk = generateKey();
    try {
      const material = await sealImportNode(admin.pkEnc, {
        nodeId: rootNodeId,
        importId: input.id,
        nk,
        meta: { name: input.rootName },
      });
      await this.db.transaction(async (tx) => {
        await this.lockJobs(tx);
        await lockOwner(tx, adminId);
        const [dest] = await tx
          .select()
          .from(nodes)
          .where(eq(nodes.id, input.destParentId))
          .for('update');
        if (!dest || dest.ownerId !== adminId) throw new HttpError(404, 'not_found');
        if (dest.type !== 'folder') throw new HttpError(409, 'conflict');
        if (dest.wrapKind !== 'parent' && dest.wrapKind !== 'master') {
          throw new HttpError(409, 'import_pending');
        }
        const chain = await ancestors(tx, dest.id);
        if (chain.some((a) => a.trashed)) throw new HttpError(409, 'trashed');
        const [dup] = await tx
          .select({ id: imports.id })
          .from(imports)
          .where(eq(imports.id, input.id))
          .limit(1);
        if (dup) throw new HttpError(409, 'conflict');
        // Un id ya borrado no se reutiliza (la web lo daría por borrado).
        const [tomb] = await tx
          .select({ id: nodeTombstones.nodeId })
          .from(nodeTombstones)
          .where(eq(nodeTombstones.nodeId, rootNodeId))
          .limit(1);
        if (tomb) throw new HttpError(409, 'conflict');
        const inserted = await tx
          .insert(nodes)
          .values({
            id: rootNodeId,
            ownerId: adminId,
            parentId: dest.id,
            type: 'folder',
            encMeta: Buffer.from(material.encMeta),
            wrappedKey: Buffer.from(material.wrappedKey),
            wrapKind: 'sealed_import',
            wrapRef: input.id,
            keyEpoch: 0,
          })
          .onConflictDoNothing()
          .returning({ id: nodes.id });
        if (inserted.length !== 1) throw new HttpError(409, 'conflict');
        await tx.insert(imports).values({
          id: input.id,
          ownerId: adminId,
          source: root.name,
          status: 'running',
          rootNodeId,
          destParentId: dest.id,
          encState: this.sealState(input.id, state),
        });
      });
    } finally {
      memzero(nk);
    }
    this.log.info({ importId: input.id, source: root.name }, 'import started');
    this.launch(input.id);
    return this.get(adminId, input.id);
  }

  async cancel(adminId: string, id: string): Promise<ImportJob> {
    const row = await this.load(adminId, id);
    if (row.status === 'running' || row.status === 'cancelling') {
      await this.db
        .update(imports)
        .set({ status: 'cancelling', updatedAt: new Date(this.now()) })
        .where(eq(imports.id, id));
      if (this.running?.id === id) this.running.abort.abort(new Cancelled());
      else await this.finishCancelled(id);
    } else if (row.status === 'failed') {
      await this.finishCancelled(id);
    }
    return this.get(adminId, id);
  }

  /** Reanuda un trabajo fallido (p. ej. fuente desmontada o sin espacio). */
  async resume(adminId: string, id: string): Promise<ImportJob> {
    const row = await this.load(adminId, id);
    if (row.status !== 'failed' || !row.encState) throw new HttpError(409, 'conflict');
    this.claim();
    try {
      await this.db.transaction(async (tx) => {
        await this.lockJobs(tx);
        const done = await tx
          .update(imports)
          .set({
            status: 'running',
            errorCode: null,
            finishedAt: null,
            updatedAt: new Date(this.now()),
          })
          .where(and(eq(imports.id, id), eq(imports.status, 'failed')))
          .returning({ id: imports.id });
        if (done.length !== 1) throw new HttpError(409, 'conflict');
      });
      this.launch(id);
    } finally {
      this.claiming = false;
    }
    return this.get(adminId, id);
  }

  /** Al arrancar: retoma lo que quedó `running` y cierra lo que quedó `cancelling`. */
  async resumeInterrupted(): Promise<void> {
    const rows = await this.db
      .select()
      .from(imports)
      .where(inArray(imports.status, ['running', 'cancelling']));
    for (const row of rows) {
      if (row.status === 'cancelling') await this.finishCancelled(row.id);
      else if (!this.running) this.launch(row.id);
      else await this.fail(row.id, 'interrupted');
    }
  }

  /**
   * Un trabajo fallido conserva su estado cifrado (selección y errores, con nombres) para poder
   * reanudarlo, pero no para siempre: pasados `STATE_TTL_MS` se da por cancelado y se borra.
   */
  async expireFailed(): Promise<number> {
    const cutoff = new Date(this.now() - STATE_TTL_MS);
    const rows = await this.db
      .select({ id: imports.id })
      .from(imports)
      .where(
        and(
          eq(imports.status, 'failed'),
          isNotNull(imports.encState),
          lt(imports.updatedAt, cutoff),
        ),
      );
    let expired = 0;
    for (const row of rows) {
      if (await this.expireOne(row.id, cutoff)) {
        expired++;
        this.log.info({ importId: row.id }, 'import state expired');
      }
    }
    return expired;
  }

  /**
   * Caduca un trabajo fallido bajo el mismo cerrojo que reanudar: solo si sigue `failed`, con
   * estado y sin tocar desde `cutoff` (una reanudación a la vez gana o pierde entera).
   */
  private async expireOne(id: string, cutoff: Date): Promise<boolean> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext('fd/import-job'))`);
      const [row] = await tx
        .select()
        .from(imports)
        .where(
          and(
            eq(imports.id, id),
            eq(imports.status, 'failed'),
            isNotNull(imports.encState),
            lt(imports.updatedAt, cutoff),
          ),
        )
        .for('update');
      if (!row) return false;
      let report: Uint8Array | null = null;
      try {
        const state = this.openState(id, row.encState!);
        const [admin] = await tx
          .select({ pkEnc: users.pkEnc })
          .from(users)
          .where(eq(users.id, row.ownerId));
        if (admin?.pkEnc) {
          report = await sealImportReport(admin.pkEnc, id, {
            errors: state.errors,
            truncated: state.truncated,
          });
        }
      } catch {
        report = null;
      }
      const done = await tx
        .update(imports)
        .set({
          status: 'cancelled',
          errorCode: 'expired',
          encState: null,
          encReport: report ? Buffer.from(report) : row.encReport,
          finishedAt: new Date(this.now()),
          updatedAt: new Date(this.now()),
        })
        .where(and(eq(imports.id, id), eq(imports.status, 'failed')))
        .returning({ id: imports.id });
      return done.length === 1;
    });
  }

  /** Revisión periódica (cada hora) de los estados caducados. */
  startMaintenance(): void {
    if (this.maintenance || this.closed) return;
    const tick = () => void this.expireFailed().catch(() => undefined);
    tick();
    this.maintenance = setInterval(tick, 60 * 60_000);
    this.maintenance.unref?.();
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.maintenance) clearInterval(this.maintenance);
    this.maintenance = null;
    const r = this.running;
    if (r) {
      r.abort.abort(new Error('shutdown'));
      await r.done.catch(() => undefined);
    }
  }

  /** Espera a que termine el trabajo en curso (pruebas). */
  async idle(): Promise<void> {
    await this.running?.done.catch(() => undefined);
  }

  private launch(id: string): void {
    if (this.closed) return;
    const abort = new AbortController();
    const done = this.run(id, abort.signal)
      .catch((error: unknown) => {
        this.log.error({ importId: id, ...importLogError(error) }, 'import crashed');
      })
      .finally(() => {
        if (this.running?.id === id) this.running = null;
      });
    this.running = { id, abort, done };
  }

  private async run(id: string, signal: AbortSignal): Promise<void> {
    const [row] = await this.db.select().from(imports).where(eq(imports.id, id)).limit(1);
    if (!row || !row.encState) return;
    let state: State;
    try {
      state = this.openState(id, row.encState);
    } catch {
      await this.fail(id, 'state_unreadable');
      return;
    }
    const idKey = Buffer.from(state.idKey.replace(/-/g, '+').replace(/_/g, '/'), 'base64');
    // Limpia el archivo a medias de una ejecución anterior (proceso reiniciado).
    await this.cleanupCurrent(row);
    let ctx: RunContext | null = null;
    try {
      let root: SourceRoot;
      try {
        root = await resolveRoot(
          row.source,
          this.config.roots[row.source] ?? '',
          await this.storage.protectedRoots(),
        );
      } catch {
        throw new JobFailure('source_unavailable');
      }
      const [admin] = await this.db
        .select({ pkEnc: users.pkEnc })
        .from(users)
        .where(eq(users.id, row.ownerId))
        .limit(1);
      if (!admin?.pkEnc) throw new JobFailure('owner_unavailable');
      const [rootNode] = await this.db.select().from(nodes).where(eq(nodes.id, row.rootNodeId));
      if (!rootNode) throw new JobFailure('destination_gone');
      const baseDepth = (await ancestors(this.db, rootNode.id)).length - 1;
      // Recuento previo (progreso) y topes de nodos.
      const totals = await this.count(root, state.paths, Number.POSITIVE_INFINITY).catch(
        (error: unknown) => {
          throw isUnavailable(error) ? new JobFailure('source_unavailable') : error;
        },
      );
      if (totals.truncated || totals.overCap) throw new JobFailure('node_limit');
      const existing = await this.nodeCount(row.ownerId);
      if (existing + totals.folders + totals.files > this.treeLimits.maxNodesPerUser) {
        throw new JobFailure('node_limit');
      }
      await this.db
        .update(imports)
        .set({
          totalFiles: totals.files,
          totalBytes: totals.bytes,
          updatedAt: new Date(this.now()),
        })
        .where(eq(imports.id, id));
      ctx = {
        row,
        state,
        idKey,
        root,
        adminPk: admin.pkEnc,
        signal,
        counters: { doneFiles: 0, doneBytes: 0, skipped: 0, failed: 0 },
        sinceSave: 0,
        baseDepth,
        seen: 1,
      };
      // Errores de una ejecución anterior: se vuelven a encontrar al recorrer.
      state.errors = [];
      state.truncated = 0;
      const used = new Set<string>();
      for (let i = 0; i < state.paths.length; i++) {
        this.checkSignal(signal);
        const rel = state.paths[i]!;
        const parts = splitRel(rel);
        const kind = await this.kindOf(root, parts);
        const display = parts.length === 0 ? root.name : parts[parts.length - 1]!;
        const key = `s${i}`;
        if (++ctx.seen > this.config.maxNodes) throw new JobFailure('node_limit');
        if (kind.type === 'other') {
          this.record(ctx, rel, kind.code, 'failed');
          continue;
        }
        const name = uniqueName(display, used);
        if (kind.type === 'folder') {
          const folderId = await this.ensureFolder(ctx, key, row.rootNodeId, name, rel);
          if (folderId) await this.walk(ctx, parts, folderId, key, 1);
        } else {
          await this.importFile(ctx, parts, kind.entry, row.rootNodeId, key, name);
        }
      }
      await this.save(ctx);
      await this.finish(ctx, 'completed', null);
      this.log.info({ importId: id, ...ctx.counters }, 'import completed');
    } catch (error) {
      if (error instanceof Cancelled || (signal.aborted && signal.reason instanceof Cancelled)) {
        if (ctx) await this.save(ctx).catch(() => undefined);
        const expired = error instanceof PauseExpired;
        await this.finishCancelled(id, expired ? 'paused_expired' : null);
        this.log.info({ importId: id, expired }, 'import cancelled');
        return;
      }
      if (signal.aborted) {
        // Cierre del proceso: queda `running` y se retoma al arrancar.
        if (ctx) await this.save(ctx).catch(() => undefined);
        return;
      }
      const code =
        error instanceof JobFailure
          ? error.code
          : (error as { code?: string })?.code === 'insufficient_storage'
            ? 'insufficient_storage'
            : (error as { code?: string })?.code === 'unavailable'
              ? 'storage_unavailable'
              : 'internal';
      if (ctx) await this.save(ctx).catch(() => undefined);
      await this.fail(id, code);
      this.log.warn({ importId: id, code }, 'import failed');
    }
  }

  /**
   * Modo «solo admin» (change 15): entre archivos, el trabajo se detiene hasta que se vuelva a
   * abrir la instancia. Guarda antes el punto de reanudación; cancelar o cerrar lo despiertan.
   */
  private async waitWhilePaused(ctx: RunContext): Promise<void> {
    if (!this.paused()) return;
    ctx.state.pausedSince ??= this.now();
    await this.save(ctx);
    this.log.info({ importId: ctx.row.id }, 'import paused (admin-only mode)');
    while (this.paused()) {
      this.checkSignal(ctx.signal);
      if (this.now() - ctx.state.pausedSince > STATE_TTL_MS) throw new PauseExpired();
      await sleep(this.pausePollMs, ctx.signal);
    }
    this.checkSignal(ctx.signal);
    delete ctx.state.pausedSince;
    await this.save(ctx);
    this.log.info({ importId: ctx.row.id }, 'import resumed after admin-only mode');
  }

  private checkSignal(signal: AbortSignal): void {
    if (signal.aborted)
      throw signal.reason instanceof Cancelled ? signal.reason : new Error('aborted');
  }

  private record(ctx: RunContext, path: string, code: string, kind: 'skipped' | 'failed'): void {
    ctx.counters[kind]++;
    if (ctx.state.errors.length < REPORT_MAX) ctx.state.errors.push({ path, code });
    else ctx.state.truncated++;
  }

  private async walk(
    ctx: RunContext,
    parts: string[],
    folderId: string,
    key: string,
    depth: number,
  ): Promise<void> {
    this.checkSignal(ctx.signal);
    let entries: DirEntry[];
    try {
      entries = await listDir(ctx.root, parts, { max: this.config.maxNodes + 1 });
    } catch (error) {
      const code = fsCode(error);
      if (code === 'unavailable') throw new JobFailure('source_unavailable');
      if (code === 'too_many') throw new JobFailure('node_limit');
      if (code === 'missing') {
        // ¿Se desmontó la fuente entera? Entonces es un fallo general (reanudable).
        try {
          await resolveRoot(
            ctx.root.name,
            this.config.roots[ctx.root.name] ?? '',
            await this.storage.protectedRoots(),
          );
        } catch {
          throw new JobFailure('source_unavailable');
        }
      }
      this.record(ctx, parts.join('/'), code, 'failed');
      return;
    }
    const used = new Set<string>();
    for (const e of entries) {
      this.checkSignal(ctx.signal);
      await this.waitWhilePaused(ctx);
      // La fuente puede crecer después del recuento: el tope se comprueba por entrada.
      if (++ctx.seen > this.config.maxNodes) throw new JobFailure('node_limit');
      const childParts = [...parts, e.name];
      const rel = childParts.join('/');
      if (e.skip) {
        this.record(ctx, rel, e.skip, 'skipped');
        continue;
      }
      const childKey = `${key}/${e.name}`;
      const name = uniqueName(e.name, used);
      if (e.type === 'folder') {
        if (depth + 1 > SOURCE_MAX_DEPTH || ctx.baseDepth + depth + 2 > this.treeLimits.maxDepth) {
          this.record(ctx, rel, 'too_deep', 'skipped');
          continue;
        }
        const childId = await this.ensureFolder(ctx, childKey, folderId, name, rel);
        if (childId) await this.walk(ctx, childParts, childId, childKey, depth + 1);
      } else if (e.type === 'file') {
        await this.importFile(ctx, childParts, e, folderId, childKey, name);
      }
    }
  }

  /**
   * Id del nodo de origen `key`: el determinista (para reanudar sin duplicar) salvo que ese id ya
   * se borrara (lápida): un id borrado no se reutiliza nunca (la web lo daría por borrado para
   * siempre). Se prueban variantes deterministas `node\0key\0n`; la primera viva o libre gana.
   */
  private async nodeIdFor(
    ctx: RunContext,
    key: string,
  ): Promise<{ id: string; existing: NodeRow | undefined } | null> {
    for (let attempt = 0; attempt < ID_ATTEMPTS; attempt++) {
      const id = deterministicId(
        ctx.idKey,
        attempt === 0 ? `node\0${key}` : `node\0${key}\0${attempt}`,
      );
      const [existing] = await this.db.select().from(nodes).where(eq(nodes.id, id)).limit(1);
      if (existing) return { id, existing };
      const [tomb] = await this.db
        .select({ id: nodeTombstones.nodeId })
        .from(nodeTombstones)
        .where(eq(nodeTombstones.nodeId, id))
        .limit(1);
      if (!tomb) return { id, existing: undefined };
    }
    // Todas las variantes borradas: se omite este nodo (va al informe), no el trabajo entero.
    return null;
  }

  /** Carpeta del nodo de origen `key`: la existente (reanudar) o una nueva sellada hacia el admin. */
  private async ensureFolder(
    ctx: RunContext,
    key: string,
    parentId: string,
    name: string,
    rel: string,
  ): Promise<string | null> {
    const found = await this.nodeIdFor(ctx, key);
    if (!found) {
      this.record(ctx, rel, 'conflict', 'failed');
      return null;
    }
    const { id, existing } = found;
    if (existing) {
      if (existing.ownerId !== ctx.row.ownerId || existing.type !== 'folder') {
        throw new JobFailure('conflict');
      }
      // Reanudar: una carpeta ya aceptada que el admin sacó de la importación no se rellena (lo
      // nuevo quedaría sellado fuera de la raíz y no se podría aceptar): se omite su subárbol.
      if (!(await this.underImportRoot(ctx, id))) {
        this.record(ctx, rel, 'moved', 'skipped');
        return null;
      }
      return id;
    }
    const nk = generateKey();
    try {
      const material = await sealImportNode(ctx.adminPk, {
        nodeId: id,
        importId: ctx.row.id,
        nk,
        meta: { name },
      });
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, ctx.row.ownerId);
        await this.assertParent(tx, ctx, parentId);
        await tx.insert(nodes).values({
          id,
          ownerId: ctx.row.ownerId,
          parentId,
          type: 'folder',
          encMeta: Buffer.from(material.encMeta),
          wrappedKey: Buffer.from(material.wrappedKey),
          wrapKind: 'sealed_import',
          wrapRef: ctx.row.id,
          keyEpoch: 0,
        });
      });
    } finally {
      memzero(nk);
    }
    return id;
  }

  /** ¿Sigue `id` dentro de la carpeta raíz de la importación? (y no en la papelera de nadie). */
  private async underImportRoot(ctx: RunContext, id: string): Promise<boolean> {
    const chain = await ancestors(this.db, id);
    return chain.some((a) => a.id === ctx.row.rootNodeId);
  }

  private async assertParent(tx: Tx, ctx: RunContext, parentId: string): Promise<void> {
    const [parent] = await tx
      .select({ ownerId: nodes.ownerId, type: nodes.type })
      .from(nodes)
      .where(eq(nodes.id, parentId))
      .for('update');
    if (!parent || parent.ownerId !== ctx.row.ownerId || parent.type !== 'folder') {
      throw new JobFailure('destination_gone');
    }
  }

  private async importFile(
    ctx: RunContext,
    parts: string[],
    entry: DirEntry,
    parentId: string,
    key: string,
    name: string,
  ): Promise<void> {
    const rel = parts.join('/');
    const found = await this.nodeIdFor(ctx, key);
    if (!found) {
      this.record(ctx, rel, 'conflict', 'failed');
      return;
    }
    let { id, existing } = found;
    if (existing) {
      if (existing.ownerId !== ctx.row.ownerId || existing.type !== 'file') {
        throw new JobFailure('conflict');
      }
      if (existing.currentVersionId) {
        // Ya importado en una ejecución anterior.
        ctx.counters.doneFiles++;
        ctx.counters.doneBytes += entry.size;
        await this.maybeSave(ctx);
        return;
      }
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, ctx.row.ownerId);
        await purgeSubtree(tx, this.storage, existing!);
      });
      // El id purgado queda con lápida: el archivo se importa con el siguiente id libre.
      const next = await this.nodeIdFor(ctx, key);
      if (!next) {
        this.record(ctx, rel, 'conflict', 'failed');
        return;
      }
      ({ id, existing } = next);
      if (existing) throw new JobFailure('conflict');
    }
    const cipher = cipherSize(entry.size);
    if (this.maxFileBytes !== null && cipher > this.maxFileBytes) {
      this.record(ctx, rel, 'too_large', 'failed');
      return;
    }
    let opened;
    try {
      opened = await openFile(ctx.root, parts, entry.ino);
    } catch (error) {
      if (isUnavailable(error)) throw new JobFailure('source_unavailable');
      this.record(ctx, rel, fsCode(error), 'failed');
      return;
    }
    const { fh } = opened;
    if (opened.size !== entry.size || opened.mtimeMs !== entry.mtimeMs) {
      await closeSource(ctx.root, fh);
      this.record(ctx, rel, 'changed', 'failed');
      return;
    }
    const nk = generateKey();
    const cvk = generateKey();
    const versionId = randomUUID();
    const blobId = randomUUID();
    let targetId: string | null = null;
    let temp: string | null = null;
    let committed = false;
    let release: (() => void) | null = null;
    try {
      const material = await sealImportNode(ctx.adminPk, {
        nodeId: id,
        importId: ctx.row.id,
        nk,
        meta: { name },
      });
      const mime = mimeOf(name);
      const vmat = await wrapImportVersion({
        nk,
        cvk,
        nodeId: id,
        versionId,
        blobId,
        meta: { size: entry.size, mtime: Math.round(entry.mtimeMs), ...(mime ? { mime } : {}) },
      });
      // Reserva (tope global, cuota y libre mínimo) y filas `uploading` en una transacción.
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, ctx.row.ownerId);
        await this.assertParent(tx, ctx, parentId);
        const reservation = await this.storage.reserve(tx, {
          userId: ctx.row.ownerId,
          bytes: cipher,
          objectId: versionId,
        });
        targetId = reservation.targetId;
        await tx.insert(nodes).values({
          id,
          ownerId: ctx.row.ownerId,
          parentId,
          type: 'file',
          encMeta: Buffer.from(material.encMeta),
          wrappedKey: Buffer.from(material.wrappedKey),
          wrapKind: 'sealed_import',
          wrapRef: ctx.row.id,
          keyEpoch: 0,
        });
        await tx.insert(fileVersions).values({
          id: versionId,
          nodeId: id,
          blobId,
          wrappedCvk: Buffer.from(vmat.wrappedCvk),
          encVmeta: Buffer.from(vmat.encVmeta),
          cipherSize: cipher,
          storageTargetId: reservation.targetId,
          storagePath: reservation.storagePath,
          status: 'uploading',
          createdBy: ctx.row.ownerId,
        });
        await tx
          .update(imports)
          .set({ currentVersionId: versionId, currentTargetId: reservation.targetId })
          .where(eq(imports.id, ctx.row.id));
      });
      release = this.uploads.holdVersion(versionId);
      const backend = this.storage.backend(targetId!);
      temp = await backend.createTemp();
      await this.db.update(imports).set({ currentTempId: temp }).where(eq(imports.id, ctx.row.id));
      const keys = await deriveContentKeys(cvk, blobId);
      // El servidor produce el cifrado: el SHA-256 de lo escrito es la referencia del blob (M1).
      const written = await backend.writeAt(
        temp,
        0,
        this.encryptedStream(ctx, fh, entry.size, keys),
        { limit: cipher },
      );
      // ¿Cambió mientras se leía? (tamaño o fecha de modificación)
      const after = await io(ctx.root, () => fh.stat());
      if (after.size !== entry.size || after.mtimeMs !== entry.mtimeMs) {
        throw new SourceError('changed');
      }
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, ctx.row.ownerId);
        await backend.commit(temp!, versionId, cipher);
        committed = true;
        temp = null;
        const done = await tx
          .update(fileVersions)
          .set({ status: 'complete', completedAt: new Date(this.now()) })
          .where(and(eq(fileVersions.id, versionId), eq(fileVersions.status, 'uploading')))
          .returning({ id: fileVersions.id });
        if (done.length !== 1) throw new JobFailure('conflict');
        if (written.bytes === cipher) await this.storage.saveHash(versionId, written.sha256, tx);
        await tx
          .update(nodes)
          .set({
            currentVersionId: versionId,
            cipherBytes: cipher,
            updatedAt: new Date(this.now()),
            changeSeq: nextSeq as never,
          })
          .where(eq(nodes.id, id));
        await tx
          .update(imports)
          .set({ currentVersionId: null, currentTempId: null, currentTargetId: null })
          .where(eq(imports.id, ctx.row.id));
      });
      ctx.counters.doneFiles++;
      ctx.counters.doneBytes += entry.size;
      await this.maybeSave(ctx);
    } catch (error) {
      await this.discard(ctx, id, versionId, targetId, temp, committed);
      // La fuente dejó de responder: fallo del trabajo (reanudable), no de este archivo.
      if (isUnavailable(error)) throw new JobFailure('source_unavailable');
      if (error instanceof SourceError) {
        this.record(ctx, rel, error.code, 'failed');
        return;
      }
      // Error de lectura de `fs` (EIO…): de este archivo, no del trabajo.
      if (!ctx.signal.aborted && isFsError(error)) {
        this.record(ctx, rel, fsCode(error), 'failed');
        return;
      }
      throw error;
    } finally {
      release?.();
      memzero(nk, cvk);
      await closeSource(ctx.root, fh);
    }
  }

  /** Cabecera y trozos cifrados del archivo, leyendo con el ritmo de E/S de la importación. */
  private async *encryptedStream(
    ctx: RunContext,
    fh: Awaited<ReturnType<typeof openFile>>['fh'],
    size: number,
    keys: Awaited<ReturnType<typeof deriveContentKeys>>,
  ): AsyncGenerator<Uint8Array> {
    yield await createHeader(keys);
    const total = Math.max(1, Math.ceil(size / CHUNK));
    let offset = 0;
    for (let index = 0; index < total; index++) {
      this.checkSignal(ctx.signal);
      const want = Math.min(CHUNK, size - offset);
      const buf = Buffer.alloc(want);
      let got = 0;
      while (got < want) {
        const { bytesRead } = await io(ctx.root, () => fh.read(buf, got, want - got, offset + got));
        if (bytesRead === 0) {
          buf.fill(0);
          throw new SourceError('changed');
        }
        got += bytesRead;
      }
      await this.pace(want, ctx.signal);
      offset += want;
      const final = index === total - 1;
      if (final) {
        // Creció: hay más bytes de los que había al empezar.
        const probe = Buffer.alloc(1);
        const { bytesRead } = await io(ctx.root, () => fh.read(probe, 0, 1, offset));
        if (bytesRead > 0) {
          buf.fill(0);
          throw new SourceError('changed');
        }
      }
      const out = await encryptChunk(keys, index, final, buf);
      buf.fill(0);
      yield out;
    }
  }

  private async pace(bytes: number, signal: AbortSignal): Promise<void> {
    if (bytes <= 0) return;
    const wait = this.bucket.reserve(bytes, this.config.bytesPerSec);
    if (wait > 0) await sleep(wait, signal);
    await this.usage.paceBackground('import', bytes, signal);
  }

  /** Deshace un archivo a medias: temporal, objeto (si llegó a publicarse) y filas. */
  private async discard(
    ctx: RunContext,
    nodeId: string,
    versionId: string,
    targetId: string | null,
    temp: string | null,
    committed: boolean,
  ): Promise<void> {
    if (targetId && temp) {
      await this.storage
        .backend(targetId)
        .removeTemp(temp)
        .catch(() => undefined);
    }
    if (targetId && committed) {
      await this.storage
        .backend(targetId)
        .remove(versionId)
        .catch(() => undefined);
    }
    await this.db
      .transaction(async (tx) => {
        await lockOwner(tx, ctx.row.ownerId);
        const [node] = await tx.select().from(nodes).where(eq(nodes.id, nodeId)).for('update');
        if (node && !node.currentVersionId) {
          // El objeto ya se borró (o nunca existió): sin encolarlo de nuevo.
          await tx.delete(fileVersions).where(eq(fileVersions.id, versionId));
          await purgeSubtree(tx, this.storage, node);
        }
        await tx
          .update(imports)
          .set({ currentVersionId: null, currentTempId: null, currentTargetId: null })
          .where(eq(imports.id, ctx.row.id));
      })
      .catch((error: unknown) =>
        this.log.warn({ importId: ctx.row.id, ...importLogError(error) }, 'import cleanup failed'),
      );
  }

  /** Limpia el archivo a medias que dejó una ejecución interrumpida. */
  private async cleanupCurrent(row: ImportRow): Promise<void> {
    if (!row.currentVersionId && !row.currentTempId) return;
    if (row.currentTargetId && row.currentTempId) {
      await this.storage
        .backend(row.currentTargetId)
        .removeTemp(row.currentTempId)
        .catch(() => undefined);
    }
    await this.db.transaction(async (tx) => {
      await lockOwner(tx, row.ownerId);
      if (row.currentVersionId) {
        const [v] = await tx
          .select({ nodeId: fileVersions.nodeId, status: fileVersions.status })
          .from(fileVersions)
          .where(eq(fileVersions.id, row.currentVersionId));
        if (v && v.status === 'uploading') {
          const [node] = await tx.select().from(nodes).where(eq(nodes.id, v.nodeId)).for('update');
          if (node && !node.currentVersionId) await purgeSubtree(tx, this.storage, node);
        }
      }
      await tx
        .update(imports)
        .set({ currentVersionId: null, currentTempId: null, currentTargetId: null })
        .where(eq(imports.id, row.id));
    });
    void this.storage.processDeletions().catch(() => undefined);
  }

  private async maybeSave(ctx: RunContext): Promise<void> {
    if (++ctx.sinceSave >= SAVE_EVERY) await this.save(ctx);
  }

  private async save(ctx: RunContext): Promise<void> {
    ctx.sinceSave = 0;
    await this.db
      .update(imports)
      .set({
        ...ctx.counters,
        encState: this.sealState(ctx.row.id, ctx.state),
        updatedAt: new Date(this.now()),
      })
      .where(eq(imports.id, ctx.row.id));
  }

  /** Cierra el trabajo: informe sellado hacia el admin y borrado del estado cifrado. */
  private async finish(
    ctx: RunContext,
    status: 'completed' | 'cancelled' | 'failed',
    errorCode: string | null,
  ): Promise<void> {
    const report = await sealImportReport(ctx.adminPk, ctx.row.id, {
      errors: ctx.state.errors,
      truncated: ctx.state.truncated,
    });
    await this.db
      .update(imports)
      .set({
        ...ctx.counters,
        status,
        errorCode,
        encReport: Buffer.from(report),
        encState: null,
        finishedAt: new Date(this.now()),
        updatedAt: new Date(this.now()),
      })
      .where(eq(imports.id, ctx.row.id));
  }

  private async fail(id: string, code: string): Promise<void> {
    // El estado cifrado se conserva para poder reanudar.
    await this.db
      .update(imports)
      .set({
        status: 'failed',
        errorCode: code,
        finishedAt: new Date(this.now()),
        updatedAt: new Date(this.now()),
      })
      .where(eq(imports.id, id));
  }

  /** Cancelado: informe sellado con los errores hasta ahora y estado cifrado borrado. */
  private async finishCancelled(id: string, errorCode: string | null = null): Promise<void> {
    const [row] = await this.db.select().from(imports).where(eq(imports.id, id)).limit(1);
    if (!row) return;
    await this.cleanupCurrent(row);
    let report: Uint8Array | null = null;
    if (row.encState) {
      try {
        const state = this.openState(id, row.encState);
        const [admin] = await this.db
          .select({ pkEnc: users.pkEnc })
          .from(users)
          .where(eq(users.id, row.ownerId));
        if (admin?.pkEnc) {
          report = await sealImportReport(admin.pkEnc, id, {
            errors: state.errors,
            truncated: state.truncated,
          });
        }
      } catch {
        report = null;
      }
    }
    await this.db
      .update(imports)
      .set({
        status: 'cancelled',
        errorCode,
        encState: null,
        encReport: report ? Buffer.from(report) : row.encReport,
        finishedAt: new Date(this.now()),
        updatedAt: new Date(this.now()),
      })
      .where(eq(imports.id, id));
  }

  // --- Aceptación ----------------------------------------------------------------------------

  /**
   * Acepta un lote de nodos importados (de arriba abajo) en una transacción: cada uno pasa a
   * envolverse por su padre ya aceptado con una NK nueva (epoch + 1), `enc_meta` re-cifrado y sus
   * CVK re-envueltas, con comprobación exacta de epochs y versiones. Como `adopt` del 11.
   */
  async accept(
    adminId: string,
    importId: string,
    input: z.output<typeof acceptImportRequestSchema>,
  ): Promise<{
    accepted: number;
    nodes: NodeRow[];
    versions: { id: string; nodeId: string; wrappedCvk: Buffer }[];
  }> {
    await this.load(adminId, importId);
    const ids = new Set(input.nodes.map((n) => n.id));
    if (ids.size !== input.nodes.length) throw new HttpError(400, 'invalid_request');
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, adminId);
      const updated: NodeRow[] = [];
      const updatedVersions: { id: string; nodeId: string; wrappedCvk: Buffer }[] = [];
      for (const n of input.nodes) {
        const [node] = await tx.select().from(nodes).where(eq(nodes.id, n.id)).for('update');
        if (
          !node ||
          node.ownerId !== adminId ||
          node.wrapKind !== 'sealed_import' ||
          node.wrapRef !== importId ||
          !node.parentId
        ) {
          throw new HttpError(409, 'conflict');
        }
        if (node.keyEpoch !== n.keyEpoch) throw new HttpError(409, 'stale_key');
        const [parent] = await tx
          .select({ ownerId: nodes.ownerId, wrapKind: nodes.wrapKind, keyEpoch: nodes.keyEpoch })
          .from(nodes)
          .where(eq(nodes.id, node.parentId))
          .for('update');
        // El padre debe estar ya aceptado (antes, o antes en este mismo lote).
        if (!parent || parent.ownerId !== adminId) throw new HttpError(409, 'conflict');
        if (parent.wrapKind !== 'parent' && parent.wrapKind !== 'master') {
          throw new HttpError(409, 'import_pending');
        }
        if (parent.keyEpoch !== n.parentKeyEpoch) throw new HttpError(409, 'stale_key');
        const versions = await tx
          .select({ id: fileVersions.id, status: fileVersions.status })
          .from(fileVersions)
          .where(eq(fileVersions.nodeId, node.id))
          .for('update');
        if (node.type === 'folder') {
          if (versions.length > 0 || n.versions.length > 0) throw new HttpError(409, 'conflict');
        } else {
          if (versions.length === 0 || versions.some((v) => v.status !== 'complete')) {
            throw new HttpError(409, 'import_pending');
          }
          const given = new Set(n.versions.map((v) => v.id));
          if (
            given.size !== n.versions.length ||
            given.size !== versions.length ||
            versions.some((v) => !given.has(v.id))
          ) {
            throw new HttpError(409, 'rotation_stale');
          }
          for (const v of n.versions) {
            const rows = await tx
              .update(fileVersions)
              .set({ wrappedCvk: Buffer.from(v.wrappedCvk) })
              .where(and(eq(fileVersions.id, v.id), eq(fileVersions.nodeId, node.id)))
              .returning({
                id: fileVersions.id,
                nodeId: fileVersions.nodeId,
                wrappedCvk: fileVersions.wrappedCvk,
              });
            updatedVersions.push(...rows);
          }
          await tx.delete(derivatives).where(
            inArray(
              derivatives.versionId,
              versions.map((v) => v.id),
            ),
          );
        }
        const [row] = await tx
          .update(nodes)
          .set({
            wrappedKey: Buffer.from(n.wrappedKey),
            encMeta: Buffer.from(n.encMeta),
            keyEpoch: node.keyEpoch + 1,
            wrapKind: 'parent',
            wrapRef: null,
            updatedAt: new Date(this.now()),
            changeSeq: nextSeq as never,
          })
          .where(eq(nodes.id, node.id))
          .returning();
        updated.push(row!);
      }
      // Los nodos tal como quedan: la web comprueba campo a campo que son lo que envió (D-032).
      return { accepted: input.nodes.length, nodes: updated, versions: updatedVersions };
    });
  }
}

/** Para las pruebas: el id determinista de un nodo (misma fórmula que el servicio). */
export const importInternals = { deterministicId, uniqueName };
