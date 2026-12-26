import { timingSafeEqual } from 'node:crypto';
import type { Readable } from 'node:stream';
import {
  type copyFileRequestSchema,
  type createFileRequestSchema,
  type newVersionRequestSchema,
  type publicCreateFileSchema,
  FILE_HEADER_BYTES,
  UPLOAD_CHUNK_LOG2,
  chunkCountForCipher,
  chunkSpan,
  mergeRange,
  missingRanges,
} from '@fers-drive/shared';
import { and, asc, count, eq, gt, isNull, lt, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from './db/client.js';
import {
  blobDeletions,
  fileRequests,
  fileVersions,
  nodeTombstones,
  nodes,
  uploads,
} from './db/schema.js';
import { HttpError } from './http.js';
import type { StorageBackend } from './storage/backend.js';
import { StorageError } from './storage/errors.js';
import { objectRelPath } from './storage/paths.js';
import type { StorageService, Tx } from './storage/service.js';
import {
  DEFAULT_TREE_LIMITS,
  type NodeRow,
  type TreeLimits,
  ancestors,
  assertEpoch,
  effectivelyTrashed,
  insertChild,
  loadAccessible,
  lockOwner,
  nextSeq,
  pendingCode,
  prepareChild,
} from './tree.js';

export type UploadRow = typeof uploads.$inferSelect;
export type VersionRow = typeof fileVersions.$inferSelect;
type NewVersion = z.output<typeof newVersionRequestSchema>;

export interface UploadLimits {
  /** Vida de una subida sin completar; debe quedar por debajo del `uploadTtlMs` del 04 (7 días). */
  ttlMs: number;
  /** Subidas sin completar a la vez por usuario. */
  maxActivePerUser: number;
  /**
   * Bytes cifrados reservados por versiones `uploading` creadas por el usuario (subidas y copias en
   * curso). Evita que una reserva sin escribir bloquee el disco hasta que caduque.
   */
  maxPendingBytesPerUser: number;
  /** Tamaño cifrado máximo de un archivo; `null` = sin límite propio (solo tope global/cuota). */
  maxFileBytes: number | null;
  /** Edad tras la que una versión `uploading` sin fila de subida (copia interrumpida) se borra. */
  orphanMs: number;
  /**
   * Bytes cifrados en subida por remitentes anónimos de solicitudes, entre todas (change 11): un
   * abuso con muchas solicitudes no llena el disco de reservas sin escribir.
   */
  maxAnonPendingBytes: number;
  /** Bytes anónimos en subida por solicitud (una sola no agota el tope global). */
  maxAnonPendingPerRequest: number;
  /** Bytes anónimos en subida hacia las carpetas de un mismo dueño. */
  maxAnonPendingPerOwner: number;
  /** Tamaño cifrado máximo de un archivo anónimo (una reserva). */
  maxAnonFileBytes: number;
  /** Vida de una subida anónima sin progreso (se renueva con cada trozo). */
  anonIdleMs: number;
  /** Vida máxima de una subida anónima, haya progreso o no (no se renueva más allá). */
  anonMaxMs: number;
}

/**
 * Quien actúa sobre una subida: un usuario con sesión o la sesión anónima de un remitente de una
 * solicitud (change 11; identificada por el hash de su token, ligada a la solicitud).
 */
export type UploadActor = string | { requestId: string; tokenHash: Buffer };
const actorUserId = (a: UploadActor) => (typeof a === 'string' ? a : null);

export const DEFAULT_UPLOAD_LIMITS: UploadLimits = {
  ttlMs: 72 * 3600_000,
  maxActivePerUser: 100,
  maxPendingBytesPerUser: 25_000_000_000,
  maxFileBytes: null,
  orphanMs: 30 * 60_000,
  maxAnonPendingBytes: 10_000_000_000,
  maxAnonPendingPerRequest: 2_000_000_000,
  maxAnonPendingPerOwner: 4_000_000_000,
  maxAnonFileBytes: 2_000_000_000,
  anonIdleMs: 3600_000,
  anonMaxMs: 24 * 3600_000,
};

const overlaps = (a: [number, number], b: [number, number]) => a[0] < b[1] && b[0] < a[1];

const MAGIC = [0x46, 0x44, 0x52, 0x56]; // "FDRV"

/**
 * Forma de la cabecera v1 (§3.2) sin claves: magic, versión, algoritmo, trozo de 1 MiB, flags
 * conocidos, `blobId` igual al declarado y reservado a cero. El compromiso HMAC solo lo puede
 * comprobar quien tiene la CVK (el cliente al descargar).
 */
export function validateHeader(header: Uint8Array, blobId: string): boolean {
  if (header.byteLength !== FILE_HEADER_BYTES) return false;
  for (let i = 0; i < 4; i++) if (header[i] !== MAGIC[i]) return false;
  if (header[4] !== 1 || header[5] !== 1 || header[6] !== UPLOAD_CHUNK_LOG2) return false;
  if ((header[7]! & ~0x01) !== 0) return false;
  const hex = Buffer.from(header.subarray(8, 24)).toString('hex');
  if (hex !== blobId.replace(/-/g, '')) return false;
  for (let i = 56; i < 64; i++) if (header[i] !== 0) return false;
  return true;
}

export interface UploadWithVersion {
  upload: UploadRow;
  version: VersionRow;
  node: Pick<NodeRow, 'id' | 'ownerId' | 'keyEpoch'>;
}

/**
 * Subidas reanudables por trozos (§2.11). Reglas:
 * - Crear (archivo nuevo o versión nueva) reserva `cipher_size` con `reserve()` bajo el bloqueo del
 *   propietario, crea el temporal en el destino reservado y escribe la cabecera validada.
 * - Cada `PUT` escribe trozos completos en su offset exacto, acotado a `cipher_size`, con SHA-256
 *   del cuerpo; solo si todo cuadra se marca el rango como recibido.
 * - Completar exige todos los trozos y el tamaño exacto; publica el objeto con el id de la versión.
 * - Una subida solo la ve y la toca quien la creó (404 uniforme para el resto).
 * Las escrituras en curso se cuentan en memoria (despliegue de un solo proceso): no se completa ni
 * se cancela una subida con escrituras en vuelo, de modo que nada escribe en un objeto publicado.
 */
export class UploadService {
  /** Rangos de trozos `[desde, hasta)` con escrituras en vuelo, por subida. */
  private readonly inflight = new Map<string, [number, number][]>();
  private readonly closing = new Set<string>();
  /** Subidas borradas con escrituras en vuelo: la última escritura borra el temporal. */
  private readonly doomed = new Map<string, { targetId: string; tempId: string }>();
  /** Versiones de copias en curso (el barrido de huérfanas no las toca). */
  private readonly copying = new Set<string>();

  /**
   * Protege una versión `uploading` que escribe otro servicio (la importación, change 17) del
   * barrido de versiones huérfanas mientras dura. Devuelve la función que la libera.
   */
  holdVersion(versionId: string): () => void {
    this.copying.add(versionId);
    return () => this.copying.delete(versionId);
  }
  /**
   * Retención de versiones tras completar una versión (change 07). Se llama después del commit de
   * la subida, en su propia transacción; no debe lanzar (registra y sigue).
   */
  retention: ((nodeId: string) => Promise<unknown>) | null = null;

  constructor(
    private readonly db: Database,
    private readonly storage: StorageService,
    private readonly limits: UploadLimits = DEFAULT_UPLOAD_LIMITS,
    private readonly treeLimits: TreeLimits = DEFAULT_TREE_LIMITS,
    private readonly now: () => number = Date.now,
  ) {}

  /** Temporales de subidas vivas (el barrido del 04 no los borra). */
  activeTemps(): Promise<Set<string>> {
    return activeUploadTemps(this.db);
  }

  // --- Alta ------------------------------------------------------------------------------------

  /** Un id de versión no puede reutilizarse mientras exista su fila o su objeto (cola de borrado). */
  private async assertVersionIdUnused(tx: Tx, versionId: string): Promise<void> {
    const [v] = await tx
      .select({ id: fileVersions.id })
      .from(fileVersions)
      .where(eq(fileVersions.id, versionId))
      .limit(1);
    const [d] = await tx
      .select({ id: blobDeletions.id })
      .from(blobDeletions)
      .where(eq(blobDeletions.objectId, versionId))
      .limit(1);
    if (v || d) throw new HttpError(409, 'conflict');
  }

  /**
   * Tamaño máximo de archivo y bytes pendientes del usuario. Se llama con el bloqueo del
   * propietario tomado; las subidas del usuario en carpetas de otros (cuando haya compartir) se
   * cuentan igual, pero el bloqueo es el del propietario del destino.
   */
  private async assertPendingAllowed(tx: Tx, userId: string, bytes: number): Promise<void> {
    if (this.limits.maxFileBytes !== null && bytes > this.limits.maxFileBytes) {
      throw new HttpError(413, 'too_large');
    }
    const [row] = await tx
      .select({ total: sql<string>`coalesce(sum(${fileVersions.cipherSize}), 0)` })
      .from(fileVersions)
      .where(and(eq(fileVersions.createdBy, userId), eq(fileVersions.status, 'uploading')));
    if (Number(row?.total ?? 0) + bytes > this.limits.maxPendingBytesPerUser) {
      throw new HttpError(409, 'upload_limit');
    }
  }

  /**
   * Reserva, temporal con la cabecera, fila de versión `uploading` y fila de subida. Se llama
   * dentro de la transacción y con el bloqueo del propietario ya tomado. `temps` recoge los
   * temporales creados para borrarlos si la transacción falla.
   */
  private async startVersion(
    tx: Tx,
    actor: UploadActor,
    node: NodeRow,
    v: NewVersion,
    kind: 'file' | 'version',
    temps: { backend: StorageBackend; id: string }[],
    anon?: { quotaActor: string },
  ): Promise<UploadWithVersion> {
    if (!validateHeader(v.header, v.blobId)) throw new HttpError(400, 'invalid_header');
    const totalChunks = chunkCountForCipher(v.cipherSize);
    if (totalChunks === null) throw new HttpError(400, 'invalid_request');
    await this.assertVersionIdUnused(tx, v.id);
    const userId = actorUserId(actor);
    if (userId) {
      const [{ n }] = (await tx
        .select({ n: count() })
        .from(uploads)
        .where(eq(uploads.userId, userId))) as [{ n: number }];
      if (Number(n) >= this.limits.maxActivePerUser) throw new HttpError(409, 'upload_limit');
      await this.assertPendingAllowed(tx, userId, v.cipherSize);
    } else {
      await this.assertAnonPendingAllowed(tx, v.cipherSize, {
        requestId: (actor as { requestId: string }).requestId,
        ownerId: node.ownerId,
      });
    }
    const reservation = await this.storage.reserve(tx, {
      userId: node.ownerId,
      // Un remitente anónimo nunca recibe las cifras de la cuota del dueño.
      actorId: userId ?? anon?.quotaActor ?? 'anonymous',
      bytes: v.cipherSize,
      objectId: v.id,
    });
    // Con `RESERVE_LOCK` tomado (hasta el commit): espera de turno corta, así una cola de E/S
    // llena da `busy` (503 `server_busy`) en segundos y no retiene el bloqueo global (D-036).
    const backend = this.storage.backend(reservation.targetId).interactive();
    // Un objeto huérfano con este id (p. ej. restos de otra instalación) nunca se sobrescribe.
    if (await backend.stat(v.id)) throw new HttpError(409, 'conflict');
    const tempId = await backend.createTemp();
    temps.push({ backend, id: tempId });
    await backend.writeAt(tempId, 0, v.header, { limit: v.cipherSize });
    const [version] = await tx
      .insert(fileVersions)
      .values({
        id: v.id,
        nodeId: node.id,
        blobId: v.blobId,
        wrappedCvk: Buffer.from(v.wrappedCvk),
        encVmeta: Buffer.from(v.encVmeta),
        chunkLog2: UPLOAD_CHUNK_LOG2,
        cipherSize: v.cipherSize,
        storageTargetId: reservation.targetId,
        storagePath: reservation.storagePath,
        status: 'uploading',
        createdBy: userId,
      })
      .onConflictDoNothing()
      .returning();
    if (!version) throw new HttpError(409, 'conflict');
    const [upload] = await tx
      .insert(uploads)
      .values({
        versionId: v.id,
        nodeId: node.id,
        userId,
        requestId: typeof actor === 'string' ? null : actor.requestId,
        anonTokenHash: typeof actor === 'string' ? null : actor.tokenHash,
        kind,
        tempId,
        totalChunks,
        received: [],
        createdAt: new Date(this.now()),
        // Anónimas: caducan pronto sin progreso (cada trozo lo renueva, hasta `anonMaxMs`).
        expiresAt: new Date(this.now() + (userId ? this.limits.ttlMs : this.limits.anonIdleMs)),
      })
      .returning();
    return { upload: upload!, version, node };
  }

  /**
   * Topes de las subidas anónimas (change 11): tamaño de una reserva, bytes en subida de la
   * solicitud, del dueño y de todas las solicitudes. Así una sola solicitud (o un dueño) no bloquea
   * a las demás con reservas sin escribir, que además caducan sin progreso (`anonIdleMs`).
   */
  private async assertAnonPendingAllowed(
    tx: Tx,
    bytes: number,
    scope: { requestId: string; ownerId: string },
  ): Promise<void> {
    const max = Math.min(this.limits.maxFileBytes ?? Infinity, this.limits.maxAnonFileBytes);
    if (bytes > max) throw new HttpError(413, 'too_large');
    const [row] = await tx
      .select({
        all: sql<string>`coalesce(sum(${fileVersions.cipherSize}), 0)`,
        req: sql<string>`coalesce(sum(${fileVersions.cipherSize}) filter (where ${uploads.requestId} = ${scope.requestId}), 0)`,
        owner: sql<string>`coalesce(sum(${fileVersions.cipherSize}) filter (where ${nodes.ownerId} = ${scope.ownerId}), 0)`,
      })
      .from(fileVersions)
      .innerJoin(uploads, eq(uploads.versionId, fileVersions.id))
      .innerJoin(nodes, eq(nodes.id, uploads.nodeId))
      .where(and(isNull(uploads.userId), eq(fileVersions.status, 'uploading')));
    if (
      Number(row?.all ?? 0) + bytes > this.limits.maxAnonPendingBytes ||
      Number(row?.req ?? 0) + bytes > this.limits.maxAnonPendingPerRequest ||
      Number(row?.owner ?? 0) + bytes > this.limits.maxAnonPendingPerOwner
    ) {
      throw new HttpError(409, 'upload_limit');
    }
  }

  /**
   * `POST /api/public/requests/:id/files` (change 11): archivo nuevo de un remitente anónimo en la
   * carpeta de la solicitud. El nodo nace con la NK sellada hacia `pk_req`
   * (`wrap_kind = sealed_request`, `wrap_ref` = la solicitud) y cuenta en la cuota del dueño. La
   * solicitud debe seguir abierta y sin caducar, y el archivo caber en sus límites de número y
   * bytes (contados al reservar; se devuelven si la subida se cancela o caduca).
   */
  async createRequestFile(
    actor: { requestId: string; tokenHash: Buffer },
    input: z.output<typeof publicCreateFileSchema>,
    quotaActor: string,
  ): Promise<UploadWithVersion & { nodeRow: NodeRow }> {
    return this.withTemps((temps) =>
      this.db.transaction(async (tx) => {
        const [pre] = await tx
          .select({ ownerId: fileRequests.ownerId })
          .from(fileRequests)
          .where(eq(fileRequests.id, actor.requestId))
          .limit(1);
        if (!pre) throw new HttpError(404, 'not_found');
        await lockOwner(tx, pre.ownerId);
        const [req] = await tx
          .select()
          .from(fileRequests)
          .where(eq(fileRequests.id, actor.requestId))
          .for('update')
          .limit(1);
        if (!req) throw new HttpError(404, 'not_found');
        if (req.closedAt || req.expiresAt.getTime() <= this.now()) {
          throw new HttpError(410, 'request_closed');
        }
        if (
          req.usedFiles + 1 > req.maxFiles ||
          req.usedBytes + input.version.cipherSize > req.maxBytes
        ) {
          throw new HttpError(409, 'request_full');
        }
        const [folder] = await tx
          .select()
          .from(nodes)
          .where(eq(nodes.id, req.folderId))
          .for('update')
          .limit(1);
        if (!folder || folder.type !== 'folder' || folder.ownerId !== req.ownerId) {
          throw new HttpError(404, 'not_found');
        }
        // Una carpeta en la papelera no recibe nada (como para su dueño).
        if (await effectivelyTrashed(tx, folder.id)) throw new HttpError(410, 'request_closed');
        const chain = await ancestors(tx, folder.id);
        if (chain.length > this.treeLimits.maxDepth) throw new HttpError(409, 'too_deep');
        const [{ n }] = (await tx
          .select({ n: count() })
          .from(nodes)
          .where(eq(nodes.ownerId, folder.ownerId))) as [{ n: number }];
        if (Number(n) >= this.treeLimits.maxNodesPerUser) throw new HttpError(409, 'node_limit');
        const [tomb] = await tx
          .select({ id: nodeTombstones.nodeId })
          .from(nodeTombstones)
          .where(eq(nodeTombstones.nodeId, input.id))
          .limit(1);
        if (tomb) throw new HttpError(409, 'conflict');
        if (input.version.keyEpoch !== undefined && input.version.keyEpoch !== 0) {
          throw new HttpError(409, 'stale_key');
        }
        const inserted = await tx
          .insert(nodes)
          .values({
            id: input.id,
            ownerId: folder.ownerId,
            parentId: folder.id,
            type: 'file',
            encMeta: Buffer.from(input.encMeta),
            wrappedKey: Buffer.from(input.wrappedKey),
            wrapKind: 'sealed_request',
            wrapRef: req.id,
            keyEpoch: 0,
          })
          .onConflictDoNothing()
          .returning();
        if (inserted.length !== 1) throw new HttpError(409, 'conflict');
        const node = inserted[0]!;
        const started = await this.startVersion(tx, actor, node, input.version, 'file', temps, {
          quotaActor,
        });
        await tx
          .update(fileRequests)
          .set({
            usedFiles: sql`${fileRequests.usedFiles} + 1`,
            usedBytes: sql`${fileRequests.usedBytes} + ${input.version.cipherSize}`,
          })
          .where(eq(fileRequests.id, req.id));
        return { ...started, nodeRow: node };
      }),
    );
  }

  private async withTemps<T>(
    fn: (temps: { backend: StorageBackend; id: string }[]) => Promise<T>,
  ): Promise<T> {
    const temps: { backend: StorageBackend; id: string }[] = [];
    try {
      return await fn(temps);
    } catch (error) {
      for (const t of temps) await t.backend.removeTemp(t.id).catch(() => undefined);
      throw error;
    }
  }

  /** `POST /api/files`: nodo de archivo nuevo (sin versión vigente hasta completar) + subida. */
  async createFile(
    userId: string,
    input: z.output<typeof createFileRequestSchema>,
  ): Promise<UploadWithVersion & { nodeRow: NodeRow }> {
    return this.withTemps((temps) =>
      this.db.transaction(async (tx) => {
        const parent = await prepareChild(
          tx,
          userId,
          input.parentId,
          input.id,
          this.treeLimits,
          input.parentKeyEpoch,
        );
        // El nodo nace con epoch 0: la CVK de su primera versión va envuelta con ese epoch.
        if (input.version.keyEpoch !== undefined && input.version.keyEpoch !== 0) {
          throw new HttpError(409, 'stale_key');
        }
        const node = await insertChild(tx, parent, { ...input, type: 'file' });
        const started = await this.startVersion(tx, userId, node, input.version, 'file', temps);
        return { ...started, nodeRow: node };
      }),
    );
  }

  /** `POST /api/nodes/:id/versions`: versión nueva (CVK nueva) de un archivo existente. */
  async createVersion(userId: string, nodeId: string, input: NewVersion) {
    return this.withTemps((temps) =>
      this.db.transaction(async (tx) => {
        const visible = await loadAccessible(tx, userId, nodeId, 'write');
        await lockOwner(tx, visible.ownerId);
        const node = await loadAccessible(tx, userId, nodeId, 'write', { forUpdate: true });
        if (node.type !== 'file') throw new HttpError(409, 'conflict');
        // Sin aceptar, la NK del archivo la eligió el remitente: nada nuevo se escribe con ella.
        if (node.wrapKind !== 'parent') throw new HttpError(409, pendingCode(node));
        assertEpoch(node, input.keyEpoch);
        return this.startVersion(tx, userId, node, input, 'version', temps);
      }),
    );
  }

  // --- Lectura ---------------------------------------------------------------------------------

  private async load(
    db: Database | Tx,
    actor: UploadActor,
    uploadId: string,
    forUpdate = false,
  ): Promise<UploadWithVersion> {
    const query = db
      .select({
        upload: uploads,
        version: fileVersions,
        node: { id: nodes.id, ownerId: nodes.ownerId, keyEpoch: nodes.keyEpoch },
      })
      .from(uploads)
      .innerJoin(fileVersions, eq(fileVersions.id, uploads.versionId))
      .innerJoin(nodes, eq(nodes.id, uploads.nodeId))
      .where(eq(uploads.id, uploadId))
      .limit(1);
    const [row] = forUpdate ? await query.for('update', { of: uploads }) : await query;
    // La subida pertenece a quien la creó; ajena, inexistente o caducada: el mismo 404.
    const mine =
      row &&
      (typeof actor === 'string'
        ? row.upload.userId === actor
        : row.upload.requestId === actor.requestId &&
          row.upload.anonTokenHash !== null &&
          row.upload.anonTokenHash.length === actor.tokenHash.length &&
          timingSafeEqual(row.upload.anonTokenHash, actor.tokenHash));
    if (!row || !mine || row.upload.expiresAt.getTime() <= this.now()) {
      throw new HttpError(404, 'not_found');
    }
    return row;
  }

  get(userId: string, uploadId: string): Promise<UploadWithVersion> {
    return this.load(this.db, userId, uploadId);
  }

  /** Subidas sin completar del usuario (para reanudar tras recargar). */
  async list(userId: string): Promise<UploadWithVersion[]> {
    return this.db
      .select({
        upload: uploads,
        version: fileVersions,
        node: { id: nodes.id, ownerId: nodes.ownerId, keyEpoch: nodes.keyEpoch },
      })
      .from(uploads)
      .innerJoin(fileVersions, eq(fileVersions.id, uploads.versionId))
      .innerJoin(nodes, eq(nodes.id, uploads.nodeId))
      .where(and(eq(uploads.userId, userId), gt(uploads.expiresAt, new Date(this.now()))))
      .orderBy(asc(uploads.createdAt))
      .limit(1000);
  }

  // --- Trozos ----------------------------------------------------------------------------------

  /**
   * Escribe los trozos `[from, from + count)` desde `body`. `contentLength` debe ser exactamente el
   * tamaño cifrado de esos trozos y `sha256` el resumen del cuerpo. Devuelve los rangos recibidos.
   */
  async writeChunks(
    userId: UploadActor,
    uploadId: string,
    input: {
      from: number;
      count: number;
      sha256: string;
      contentLength: number | undefined;
      body: Readable | Uint8Array;
    },
  ): Promise<[number, number][]> {
    const { upload, version } = await this.load(this.db, userId, uploadId);
    if (input.from + input.count > upload.totalChunks) throw new HttpError(400, 'invalid_request');
    const span = chunkSpan(version.cipherSize, input.from, input.count);
    const expected = span.end - span.start;
    if (input.contentLength !== expected) throw new HttpError(400, 'invalid_request');
    const backend = this.storage.backend(version.storageTargetId);
    if (this.closing.has(uploadId)) throw new HttpError(409, 'upload_busy');
    // Dos PUT sobre trozos solapados a la vez escribirían los mismos bytes en paralelo: el segundo
    // espera (el cliente reintenta con 409 upload_busy).
    const range: [number, number] = [input.from, input.from + input.count];
    const ranges = this.inflight.get(uploadId) ?? [];
    if (ranges.some((r) => overlaps(r, range))) throw new HttpError(409, 'upload_busy');
    ranges.push(range);
    this.inflight.set(uploadId, ranges);
    let failed = true;
    try {
      let written: number;
      try {
        ({ bytes: written } = await backend.writeAt(
          upload.tempId,
          span.start,
          input.body as AsyncIterable<Uint8Array>,
          { sha256: input.sha256, maxBytes: expected, limit: version.cipherSize },
        ));
      } catch (error) {
        if (error instanceof StorageError && error.code === 'integrity') {
          throw new HttpError(400, 'checksum_mismatch');
        }
        if (error instanceof StorageError && error.code === 'too_large') {
          throw new HttpError(413, 'too_large');
        }
        // El temporal ya no existe o ya se publicó: la subida terminó o se canceló.
        if (error instanceof StorageError && error.code === 'not_found') {
          throw new HttpError(404, 'not_found');
        }
        throw error;
      }
      if (written !== expected) throw new HttpError(400, 'invalid_request');
      const received = await this.db.transaction(async (tx) => {
        const row = await this.load(tx, userId, uploadId, true);
        const merged = mergeRange(row.upload.received, [input.from, input.from + input.count]);
        await tx
          .update(uploads)
          .set({
            received: merged,
            updatedAt: new Date(this.now()),
            ...(row.upload.userId === null
              ? {
                  expiresAt: new Date(
                    Math.min(
                      this.now() + this.limits.anonIdleMs,
                      row.upload.createdAt.getTime() + this.limits.anonMaxMs,
                    ),
                  ),
                }
              : {}),
          })
          .where(eq(uploads.id, uploadId));
        return merged;
      });
      failed = false;
      return received;
    } finally {
      ranges.splice(ranges.indexOf(range), 1);
      if (ranges.length === 0) {
        this.inflight.delete(uploadId);
        // La subida se borró (purga, reinicio de cuenta, cancelación del admin) con esta escritura
        // en vuelo: el temporal se borra ya, sin esperar al barrido de huérfanos.
        const doomed = this.doomed.get(uploadId);
        if (doomed) {
          this.doomed.delete(uploadId);
          await this.removeTempAt(doomed.targetId, doomed.tempId);
        } else if (failed && !(await this.uploadExists(uploadId))) {
          await this.removeTempAt(version.storageTargetId, upload.tempId);
        }
      }
    }
  }

  private async uploadExists(uploadId: string): Promise<boolean> {
    const [row] = await this.db
      .select({ id: uploads.id })
      .from(uploads)
      .where(eq(uploads.id, uploadId))
      .limit(1);
    return row !== undefined;
  }

  private hasInflight(uploadId: string): boolean {
    return (this.inflight.get(uploadId)?.length ?? 0) > 0;
  }

  /** Marca la subida como «cerrándose» si no hay escrituras en vuelo (si no, 409 upload_busy). */
  private beginClose(uploadId: string): void {
    if (this.hasInflight(uploadId) || this.closing.has(uploadId)) {
      throw new HttpError(409, 'upload_busy');
    }
    this.closing.add(uploadId);
  }

  // --- Completar -------------------------------------------------------------------------------

  async complete(userId: UploadActor, uploadId: string): Promise<NodeRow> {
    const pre = await this.load(this.db, userId, uploadId);
    this.beginClose(uploadId);
    let done: NodeRow;
    try {
      done = await this.db.transaction(async (tx) => {
        await lockOwner(tx, pre.node.ownerId);
        const { upload, version } = await this.load(tx, userId, uploadId, true);
        if (missingRanges(upload.received, upload.totalChunks).length > 0) {
          throw new HttpError(409, 'upload_incomplete');
        }
        const node =
          typeof userId === 'string'
            ? await loadAccessible(tx, userId, upload.nodeId, 'write', { forUpdate: true })
            : await this.loadRequestNode(tx, userId.requestId, upload.nodeId);
        const backend = this.storage.backend(version.storageTargetId);
        if (version.storagePath !== objectRelPath(version.id)) throw new Error('storage path');
        await this.publish(backend, upload.tempId, version);
        const completedAt = new Date(this.now());
        await tx
          .update(fileVersions)
          .set({ status: 'complete', completedAt })
          .where(eq(fileVersions.id, version.id));
        const [row] = await tx
          .update(nodes)
          .set({
            currentVersionId: version.id,
            cipherBytes: sql`(select coalesce(sum(${fileVersions.cipherSize}), 0) from ${fileVersions} where ${fileVersions.nodeId} = ${node.id} and ${fileVersions.status} = 'complete')`,
            updatedAt: completedAt,
            changeSeq: nextSeq as never,
          })
          .where(eq(nodes.id, node.id))
          .returning();
        await tx.delete(uploads).where(eq(uploads.id, upload.id));
        return row!;
      });
    } finally {
      this.closing.delete(uploadId);
    }
    // SHA-256 de referencia del blob (M1, D-035), en segundo plano: su única copia, recién escrita.
    this.storage.queueHash(pre.version.storageTargetId, pre.version.id, pre.version.cipherSize);
    // Fuera de la transacción de la subida: un fallo de la retención no la deshace.
    if (this.retention && (await this.retention(done.id))) {
      const [pruned] = await this.db.select().from(nodes).where(eq(nodes.id, done.id)).limit(1);
      if (pruned) return pruned;
    }
    return done;
  }

  /**
   * Publica el temporal como objeto de la versión con el tamaño exacto. Si un intento anterior
   * llegó a publicarlo pero la transacción falló, el objeto ya existe (o el temporal ya no):
   * se acepta solo si el objeto mide exactamente `cipher_size` (al crear se comprobó que ese id no
   * existía y los ids de versión no se reutilizan, así que solo pudo publicarlo esta subida).
   */
  private async publish(backend: StorageBackend, tempId: string, version: VersionRow) {
    try {
      await backend.commit(tempId, version.id, version.cipherSize);
    } catch (error) {
      if (
        error instanceof StorageError &&
        (error.code === 'exists' || error.code === 'not_found')
      ) {
        const st = await backend.stat(version.id);
        if (st && st.size === version.cipherSize) {
          await backend.removeTemp(tempId).catch(() => undefined);
          return;
        }
      }
      if (error instanceof StorageError && error.code === 'integrity') {
        throw new HttpError(409, 'upload_incomplete');
      }
      throw error;
    }
  }

  // --- Cancelar y caducar ----------------------------------------------------------------------

  /**
   * Borra la versión en subida (la fila de subida cae en cascada) y encola su objeto por si llegó a
   * publicarse. Si el nodo se creó con la subida y no le quedan versiones, lo borra con lápida.
   */
  private async abort(tx: Tx, row: UploadWithVersion): Promise<void> {
    const deleted = await tx
      .delete(fileVersions)
      .where(and(eq(fileVersions.id, row.version.id), eq(fileVersions.status, 'uploading')))
      .returning({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId });
    await this.storage.enqueueVersionBlobs(tx, deleted);
    await tx.delete(uploads).where(eq(uploads.id, row.upload.id));
    // Lo reservado en una solicitud se devuelve a sus límites (change 11).
    if (row.upload.requestId && deleted.length > 0) {
      await tx
        .update(fileRequests)
        .set({
          usedFiles: sql`greatest(${fileRequests.usedFiles} - ${row.upload.kind === 'file' ? 1 : 0}, 0)`,
          usedBytes: sql`greatest(${fileRequests.usedBytes} - ${row.version.cipherSize}, 0)`,
        })
        .where(eq(fileRequests.id, row.upload.requestId));
    }
    await dropEmptyFileNode(tx, row.upload.nodeId);
  }

  /**
   * Cancela las subidas anónimas en curso de una solicitud (al cerrarla o borrarla): libera la
   * reserva, que cuenta para la cuota del dueño.
   */
  async cancelForRequest(requestId: string): Promise<number> {
    const rows = await this.db
      .select({
        upload: uploads,
        version: fileVersions,
        node: { id: nodes.id, ownerId: nodes.ownerId, keyEpoch: nodes.keyEpoch },
      })
      .from(uploads)
      .innerJoin(fileVersions, eq(fileVersions.id, uploads.versionId))
      .innerJoin(nodes, eq(nodes.id, uploads.nodeId))
      .where(eq(uploads.requestId, requestId));
    let cancelled = 0;
    for (const row of rows) {
      if (this.closing.has(row.upload.id)) continue;
      this.closing.add(row.upload.id);
      try {
        const done = await this.db.transaction(async (tx) => {
          await lockOwner(tx, row.node.ownerId);
          const [again] = await tx
            .select({ id: uploads.id })
            .from(uploads)
            .where(eq(uploads.id, row.upload.id))
            .for('update');
          if (!again) return false;
          await this.abort(tx, row);
          return true;
        });
        if (done) cancelled++;
      } finally {
        this.closing.delete(row.upload.id);
      }
      this.forgetTemp(row);
    }
    return cancelled;
  }

  /**
   * Nodo de una subida anónima al completarla: la solicitud debe seguir abierta y sin caducar (al
   * cerrarla se cancelan sus subidas en curso).
   */
  private async loadRequestNode(tx: Tx, requestId: string, nodeId: string): Promise<NodeRow> {
    const [req] = await tx
      .select({ closedAt: fileRequests.closedAt, expiresAt: fileRequests.expiresAt })
      .from(fileRequests)
      .where(eq(fileRequests.id, requestId))
      .limit(1);
    if (!req) throw new HttpError(404, 'not_found');
    if (req.closedAt || req.expiresAt.getTime() <= this.now()) {
      throw new HttpError(410, 'request_closed');
    }
    const [node] = await tx.select().from(nodes).where(eq(nodes.id, nodeId)).for('update').limit(1);
    if (!node) throw new HttpError(404, 'not_found');
    return node;
  }

  async cancel(userId: UploadActor, uploadId: string): Promise<void> {
    const pre = await this.load(this.db, userId, uploadId);
    this.beginClose(uploadId);
    try {
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, pre.node.ownerId);
        await this.abort(tx, await this.load(tx, userId, uploadId, true));
      });
    } finally {
      this.closing.delete(uploadId);
    }
    await this.removeTemp(pre);
  }

  private removeTemp(row: UploadWithVersion): Promise<void> {
    return this.removeTempAt(row.version.storageTargetId, row.upload.tempId);
  }

  private async removeTempAt(targetId: string, tempId: string): Promise<void> {
    try {
      await this.storage.backend(targetId).removeTemp(tempId);
    } catch {
      // Destino no disponible: el barrido lo borrará (ya no está entre los temporales vivos).
    }
  }

  /**
   * Cancela todas las subidas en curso de un usuario (acción del admin). No espera a las escrituras
   * en vuelo: borra las filas ya y el temporal lo borra la última escritura al terminar.
   */
  async cancelAllForUser(userId: string): Promise<number> {
    const rows = await this.db
      .select({
        upload: uploads,
        version: fileVersions,
        node: { id: nodes.id, ownerId: nodes.ownerId, keyEpoch: nodes.keyEpoch },
      })
      .from(uploads)
      .innerJoin(fileVersions, eq(fileVersions.id, uploads.versionId))
      .innerJoin(nodes, eq(nodes.id, uploads.nodeId))
      .where(eq(uploads.userId, userId));
    let cancelled = 0;
    for (const row of rows) {
      if (this.closing.has(row.upload.id)) continue;
      this.closing.add(row.upload.id);
      try {
        const done = await this.db.transaction(async (tx) => {
          await lockOwner(tx, row.node.ownerId);
          const [again] = await tx
            .select({ id: uploads.id })
            .from(uploads)
            .where(eq(uploads.id, row.upload.id))
            .for('update');
          if (!again) return false;
          await this.abort(tx, row);
          return true;
        });
        if (done) cancelled++;
      } finally {
        this.closing.delete(row.upload.id);
      }
      this.forgetTemp(row);
    }
    return cancelled;
  }

  /**
   * Cancela las subidas de `userId` en el árbol de `ownerId` a las que ya no puede escribir (le
   * quitaron el acceso o lo bajaron a lector, change 10): libera la reserva, que cuenta para la
   * cuota del propietario, sin esperar a que caduquen.
   */
  async cancelInaccessible(userId: string, ownerId: string): Promise<number> {
    const rows = await this.db
      .select({
        upload: uploads,
        version: fileVersions,
        node: { id: nodes.id, ownerId: nodes.ownerId, keyEpoch: nodes.keyEpoch },
      })
      .from(uploads)
      .innerJoin(fileVersions, eq(fileVersions.id, uploads.versionId))
      .innerJoin(nodes, eq(nodes.id, uploads.nodeId))
      .where(and(eq(uploads.userId, userId), eq(nodes.ownerId, ownerId)));
    let cancelled = 0;
    for (const row of rows) {
      if (userId === ownerId || this.closing.has(row.upload.id)) continue;
      this.closing.add(row.upload.id);
      try {
        const done = await this.db.transaction(async (tx) => {
          await lockOwner(tx, ownerId);
          const [again] = await tx
            .select({ id: uploads.id })
            .from(uploads)
            .where(eq(uploads.id, row.upload.id))
            .for('update');
          if (!again) return false;
          const writable = await loadAccessible(tx, userId, row.upload.nodeId, 'write').then(
            () => true,
            () => false,
          );
          if (writable) return false;
          await this.abort(tx, row);
          return true;
        });
        if (done) {
          cancelled++;
          this.forgetTemp(row);
        }
      } finally {
        this.closing.delete(row.upload.id);
      }
    }
    return cancelled;
  }

  /**
   * Borra el temporal de una subida ya borrada de la BD; si hay escrituras en vuelo, lo hará la
   * última al terminar.
   */
  private forgetTemp(row: UploadWithVersion): void {
    if (this.hasInflight(row.upload.id)) {
      this.doomed.set(row.upload.id, {
        targetId: row.version.storageTargetId,
        tempId: row.upload.tempId,
      });
      return;
    }
    void this.removeTemp(row);
  }

  /**
   * Borra las versiones `uploading` sin fila de subida (copias interrumpidas por un reinicio o un
   * fallo) con más de `orphanMs`, liberando su reserva. Las copias en curso se saltan.
   */
  async expireOrphanVersions(): Promise<number> {
    const stale = await this.db
      .select({ id: fileVersions.id, nodeId: fileVersions.nodeId, ownerId: nodes.ownerId })
      .from(fileVersions)
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .leftJoin(uploads, eq(uploads.versionId, fileVersions.id))
      .where(
        and(
          eq(fileVersions.status, 'uploading'),
          isNull(uploads.id),
          lt(fileVersions.createdAt, new Date(this.now() - this.limits.orphanMs)),
        ),
      )
      .limit(500);
    let removed = 0;
    for (const row of stale) {
      if (this.copying.has(row.id)) continue;
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, row.ownerId);
        const [hasUpload] = await tx
          .select({ id: uploads.id })
          .from(uploads)
          .where(eq(uploads.versionId, row.id))
          .limit(1);
        if (hasUpload) return;
        const deleted = await tx
          .delete(fileVersions)
          .where(and(eq(fileVersions.id, row.id), eq(fileVersions.status, 'uploading')))
          .returning({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId });
        if (deleted.length === 0) return;
        await this.storage.enqueueVersionBlobs(tx, deleted);
        await dropEmptyFileNode(tx, row.nodeId);
        removed++;
      });
    }
    return removed;
  }

  /** Cancela las subidas caducadas (trabajo periódico). Devuelve cuántas. */
  async expire(): Promise<number> {
    const stale = await this.db
      .select({
        upload: uploads,
        version: fileVersions,
        node: { id: nodes.id, ownerId: nodes.ownerId, keyEpoch: nodes.keyEpoch },
      })
      .from(uploads)
      .innerJoin(fileVersions, eq(fileVersions.id, uploads.versionId))
      .innerJoin(nodes, eq(nodes.id, uploads.nodeId))
      .where(lt(uploads.expiresAt, new Date(this.now())))
      .limit(500);
    let expired = 0;
    for (const row of stale) {
      if (this.hasInflight(row.upload.id) || this.closing.has(row.upload.id)) continue;
      this.closing.add(row.upload.id);
      try {
        await this.db.transaction(async (tx) => {
          await lockOwner(tx, row.node.ownerId);
          const [again] = await tx
            .select({ id: uploads.id })
            .from(uploads)
            .where(eq(uploads.id, row.upload.id))
            .for('update');
          if (!again) return;
          await this.abort(tx, row);
          expired++;
        });
      } finally {
        this.closing.delete(row.upload.id);
      }
      await this.removeTemp(row);
    }
    return expired;
  }

  // --- Copiar ----------------------------------------------------------------------------------

  /**
   * Copia de un archivo (D-018/D-019): nodo nuevo con una versión nueva que apunta a una copia
   * física del blob de la versión vigente (mismo `blobId`, misma `enc_vmeta`, CVK re-envuelta por
   * el cliente). La copia física va fuera de la transacción (puede tardar): la versión queda
   * `uploading` mientras tanto y se completa después; si falla, se deshace.
   */
  async copy(
    userId: string,
    sourceId: string,
    input: z.output<typeof copyFileRequestSchema>,
    /** Antes de copiar, con el tamaño: puede rechazar (`429`) si hay deuda de E/S. */
    beforeCopy?: (bytes: number) => void,
  ): Promise<NodeRow> {
    this.copying.add(input.versionId);
    try {
      return await this.copyTracked(userId, sourceId, input, beforeCopy);
    } finally {
      this.copying.delete(input.versionId);
    }
  }

  private async copyTracked(
    userId: string,
    sourceId: string,
    input: z.output<typeof copyFileRequestSchema>,
    beforeCopy?: (bytes: number) => void,
  ): Promise<NodeRow> {
    const prepared = await this.db.transaction(async (tx) => {
      const source = await loadAccessible(tx, userId, sourceId, 'read');
      if (source.type !== 'file' || !source.currentVersionId) {
        throw new HttpError(409, 'conflict');
      }
      // Con la CVK de otra versión, la copia no se podría descifrar nunca.
      if (input.sourceVersionId && input.sourceVersionId !== source.currentVersionId) {
        throw new HttpError(409, 'version_changed');
      }
      const parent = await prepareChild(
        tx,
        userId,
        input.parentId,
        input.id,
        this.treeLimits,
        input.parentKeyEpoch,
      );
      const [src] = await tx
        .select()
        .from(fileVersions)
        .where(
          and(eq(fileVersions.id, source.currentVersionId), eq(fileVersions.status, 'complete')),
        )
        .limit(1);
      if (!src) throw new HttpError(409, 'conflict');
      // Antes de reservar nada: un 429 aquí deshace la transacción sin dejar restos.
      beforeCopy?.(src.cipherSize);
      await this.assertVersionIdUnused(tx, input.versionId);
      await this.assertPendingAllowed(tx, userId, src.cipherSize);
      const reservation = await this.storage.reserve(tx, {
        userId: parent.ownerId,
        actorId: userId,
        bytes: src.cipherSize,
        objectId: input.versionId,
      });
      // Bajo `RESERVE_LOCK`: espera de turno corta (D-036).
      if (await this.storage.backend(reservation.targetId).interactive().stat(input.versionId)) {
        throw new HttpError(409, 'conflict');
      }
      const node = await insertChild(tx, parent, { ...input, type: 'file' });
      await tx.insert(fileVersions).values({
        id: input.versionId,
        nodeId: node.id,
        blobId: src.blobId,
        wrappedCvk: Buffer.from(input.wrappedCvk),
        encVmeta: src.encVmeta,
        formatVersion: src.formatVersion,
        contentAlg: src.contentAlg,
        chunkLog2: src.chunkLog2,
        cipherSize: src.cipherSize,
        storageTargetId: reservation.targetId,
        storagePath: reservation.storagePath,
        status: 'uploading',
        createdBy: userId,
      });
      return { node, src, targetId: reservation.targetId };
    });
    const { node, src, targetId } = prepared;
    let copiedHash: string | null;
    try {
      copiedHash = await this.copyObject(src, input.versionId, targetId);
    } catch (error) {
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, node.ownerId);
        const deleted = await tx
          .delete(fileVersions)
          .where(eq(fileVersions.id, input.versionId))
          .returning({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId });
        await this.storage.enqueueVersionBlobs(tx, deleted);
        await dropEmptyFileNode(tx, node.id);
      });
      if (error instanceof StorageError && error.code === 'not_found') {
        throw new HttpError(409, 'conflict');
      }
      throw error;
    }
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, node.ownerId);
      const done = await tx
        .update(fileVersions)
        .set({ status: 'complete', completedAt: new Date(this.now()) })
        .where(and(eq(fileVersions.id, input.versionId), eq(fileVersions.status, 'uploading')))
        .returning({ id: fileVersions.id });
      if (done.length === 0) {
        // El nodo se borró mientras se copiaba: el objeto queda huérfano y se encola.
        await this.storage.enqueueVersionBlobs(tx, [
          { id: input.versionId, storageTargetId: targetId },
        ]);
        throw new HttpError(409, 'conflict');
      }
      // Mismo contenido cifrado que el origen: misma referencia (M1).
      if (copiedHash) await this.storage.saveHash(input.versionId, copiedHash, tx);
      else this.storage.queueHash(targetId, input.versionId, src.cipherSize);
      const [row] = await tx
        .update(nodes)
        .set({
          currentVersionId: input.versionId,
          cipherBytes: src.cipherSize,
          updatedAt: new Date(this.now()),
          changeSeq: nextSeq as never,
        })
        .where(eq(nodes.id, node.id))
        .returning();
      return row!;
    });
  }

  /**
   * Copia el objeto de `src` como `targetVersionId` en `targetId`. Devuelve el SHA-256 de referencia
   * del origen si lo hay (y, si se copió por stream, coincide con lo escrito); si no, null.
   */
  private async copyObject(
    src: VersionRow,
    targetVersionId: string,
    targetId: string,
  ): Promise<string | null> {
    const reference = await this.storage.storedHash(src.id);
    // Copia legible del origen (change 18): la principal o una réplica sana.
    const located = await this.storage.locate({
      kind: 'version',
      id: src.id,
      targetId: src.storageTargetId,
      size: src.cipherSize,
      blobId: src.blobId,
    });
    const from = located.backend;
    // El origen no coincide con su referencia: copia mala del servidor (no culpa del cliente); se
    // anota para repararla y no se publica nada.
    const corrupt = (error: unknown): never => {
      if (error instanceof StorageError && error.code === 'integrity' && reference) {
        this.storage.reportBadCopy({
          kind: 'version',
          id: src.id,
          targetId: located.targetId,
          reason: 'hash',
        });
        throw new StorageError('unavailable', 'source copy does not match its reference');
      }
      throw error;
    };
    if (located.targetId === targetId) {
      // Por trozos se compara con la referencia antes de publicar (un reflink comparte los bloques
      // del origen: misma copia, que la verificación comprueba como cualquier otra).
      await from
        .copy(src.id, targetVersionId, reference ? { sha256: reference } : {})
        .catch(corrupt);
      return reference;
    }
    // Entre destinos distintos: copiar por stream a un temporal del destino y publicar.
    const to = this.storage.backend(targetId);
    const tempId = await to.createTemp();
    try {
      let digest: string | null = null;
      if (src.cipherSize > 0) {
        const { stream } = await from.openRead(src.id);
        const res = await to.writeAt(tempId, 0, stream as AsyncIterable<Uint8Array>, {
          limit: src.cipherSize,
          ...(reference ? { sha256: reference } : {}),
        });
        digest = res.sha256;
      }
      await to.commit(tempId, targetVersionId, src.cipherSize);
      return reference && digest === reference ? reference : null;
    } catch (error) {
      await to.removeTemp(tempId).catch(() => undefined);
      return corrupt(error);
    }
  }
}

/**
 * Borra (con lápida) un nodo de archivo que se quedó sin ninguna versión ni versión vigente: el
 * nodo creado por una subida cancelada, caducada o una copia fallida. Requiere el bloqueo del
 * propietario.
 */
export async function dropEmptyFileNode(tx: Tx, nodeId: string): Promise<void> {
  const [node] = await tx
    .select({ id: nodes.id, ownerId: nodes.ownerId, type: nodes.type, cur: nodes.currentVersionId })
    .from(nodes)
    .where(eq(nodes.id, nodeId))
    .for('update');
  if (!node || node.type !== 'file' || node.cur !== null) return;
  const [left] = await tx
    .select({ id: fileVersions.id })
    .from(fileVersions)
    .where(eq(fileVersions.nodeId, nodeId))
    .limit(1);
  if (left) return;
  await tx
    .insert(nodeTombstones)
    .values({ nodeId, ownerId: node.ownerId })
    .onConflictDoUpdate({
      target: nodeTombstones.nodeId,
      set: { changeSeq: nextSeq as never, deletedAt: new Date(), ownerId: node.ownerId },
    });
  await tx.delete(nodes).where(eq(nodes.id, nodeId));
}

/** Temporales de todas las subidas vivas (para `StorageService.activeTemps`). */
export async function activeUploadTemps(db: Database): Promise<Set<string>> {
  const rows = await db.select({ tempId: uploads.tempId }).from(uploads);
  return new Set(rows.map((r) => r.tempId));
}
