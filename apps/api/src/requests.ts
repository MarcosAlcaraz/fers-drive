import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type adoptNodeRequestSchema,
  type createFileRequestRequestSchema,
  REQUEST_MAX_DAYS,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { and, asc, count, eq, gt, inArray, isNull } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from './db/client.js';
import { derivatives, fileRequests, fileVersions, links, nodes } from './db/schema.js';
import { HttpError } from './http.js';
import type { Tx } from './storage/service.js';
import { effectivelyTrashed, loadAccessible, lockOwner, nextSeq } from './tree.js';

export type FileRequestRow = typeof fileRequests.$inferSelect;

/** Vida del token de un remitente (basta para subir varios archivos grandes; se renueva). */
export const REQUEST_TOKEN_MS = 12 * 3600_000;
const TOKEN_BYTES = 8 + 16 + 32;

/**
 * Solicitudes de archivos (change 11, docs/criptografia.md §2.9, D-026).
 *
 * Dueño: crea una solicitud sobre una carpeta suya con sus límites (caducidad, archivos, bytes),
 * la cierra o la borra. sk_req va cifrada para su MK (`owner_key`); `pk_req` es pública.
 *
 * Remitente sin cuenta: con el id obtiene el título cifrado y los límites (nunca la cuota ni el uso
 * del dueño). Tras Turnstile (si está configurado) recibe un token corto firmado con HMAC; con él
 * crea archivos sellados hacia `pk_req` (ver `UploadService.createRequestFile`) y sube sus trozos.
 * Cada token identifica una sesión: solo esa sesión continúa sus subidas.
 *
 * Aceptar: el navegador del dueño abre la NK con sk_req y la re-envuelve con la K_wrap de la
 * carpeta (`adopt`). Hasta entonces el archivo queda «pendiente» (`wrap_kind = sealed_request`).
 */
export class RequestService {
  private readonly tokenKey: Buffer;

  constructor(
    private readonly db: Database,
    serverSecret: string,
    private readonly now: () => number = Date.now,
  ) {
    this.tokenKey = Buffer.from(
      hkdfSync('sha256', serverSecret, Buffer.alloc(0), 'fd/server/request-token/v1', 32),
    );
  }

  // --- Dueño -----------------------------------------------------------------------------------

  /** Archivos sin aceptar por solicitud. */
  private async pendingCounts(ownerId: string): Promise<Map<string, number>> {
    const rows = await this.db
      .select({ ref: nodes.wrapRef, n: count() })
      .from(nodes)
      .where(and(eq(nodes.ownerId, ownerId), eq(nodes.wrapKind, 'sealed_request')))
      .groupBy(nodes.wrapRef);
    return new Map(rows.map((r) => [r.ref!, Number(r.n)]));
  }

  async list(ownerId: string, folderId?: string) {
    if (folderId) await loadAccessible(this.db, ownerId, folderId, 'owner');
    const rows = await this.db
      .select()
      .from(fileRequests)
      .where(
        folderId
          ? and(eq(fileRequests.ownerId, ownerId), eq(fileRequests.folderId, folderId))
          : eq(fileRequests.ownerId, ownerId),
      )
      .orderBy(asc(fileRequests.createdAt))
      .limit(1000);
    const pending = await this.pendingCounts(ownerId);
    return rows.map((r) => ({ ...r, pending: pending.get(r.id) ?? 0 }));
  }

  /** Solicitudes abiertas (sin cerrar ni caducar) de un dueño: tope `maxOpenRequests` (change 14). */
  async countOpen(ownerId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: count() })
      .from(fileRequests)
      .where(
        and(
          eq(fileRequests.ownerId, ownerId),
          isNull(fileRequests.closedAt),
          gt(fileRequests.expiresAt, new Date(this.now())),
        ),
      );
    return Number(row?.n ?? 0);
  }

  async create(
    ownerId: string,
    folderId: string,
    input: z.output<typeof createFileRequestRequestSchema>,
  ): Promise<FileRequestRow> {
    const expiresAt = new Date(input.expiresAt);
    if (
      expiresAt.getTime() <= this.now() ||
      expiresAt.getTime() > this.now() + REQUEST_MAX_DAYS * 86400_000
    ) {
      throw new HttpError(400, 'invalid_request');
    }
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const folder = await loadAccessible(tx, ownerId, folderId, 'owner', { forUpdate: true });
      if (folder.type !== 'folder') throw new HttpError(409, 'conflict');
      if (await effectivelyTrashed(tx, folder.id)) throw new HttpError(409, 'trashed');
      if (input.keyEpoch !== folder.keyEpoch) throw new HttpError(409, 'stale_key');
      const inserted = await tx
        .insert(fileRequests)
        .values({
          id: input.id,
          ownerId,
          folderId: folder.id,
          keyEpoch: input.keyEpoch,
          pkReq: Buffer.from(input.pkReq),
          ownerKey: Buffer.from(input.ownerKey),
          encTitle: Buffer.from(input.encTitle),
          authHash: createHash('sha256').update(input.reqAuth).digest(),
          askName: input.askName,
          expiresAt,
          maxFiles: input.maxFiles,
          maxBytes: input.maxBytes,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length !== 1) throw new HttpError(409, 'conflict');
      return inserted[0]!;
    });
  }

  private async loadOwned(tx: Tx, ownerId: string, requestId: string) {
    const [row] = await tx
      .select()
      .from(fileRequests)
      .where(and(eq(fileRequests.id, requestId), eq(fileRequests.ownerId, ownerId)))
      .for('update')
      .limit(1);
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  }

  /** Cerrar: no admite más subidas (las que estén en curso las cancela la ruta). */
  async close(ownerId: string, requestId: string): Promise<FileRequestRow> {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const row = await this.loadOwned(tx, ownerId, requestId);
      if (row.closedAt) return row;
      const [out] = await tx
        .update(fileRequests)
        .set({ closedAt: new Date(this.now()) })
        .where(eq(fileRequests.id, row.id))
        .returning();
      return out!;
    });
  }

  /**
   * Borrar: solo sin archivos pendientes (sin sk_req no se podrían abrir). La web los acepta antes.
   * Las subidas en curso caen en cascada (la ruta las cancela antes para liberar la reserva).
   */
  async remove(ownerId: string, requestId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const row = await this.loadOwned(tx, ownerId, requestId);
      const [pending] = await tx
        .select({ id: nodes.id })
        .from(nodes)
        .where(and(eq(nodes.wrapKind, 'sealed_request'), eq(nodes.wrapRef, row.id)))
        .limit(1);
      if (pending) throw new HttpError(409, 'request_pending');
      await tx.delete(fileRequests).where(eq(fileRequests.id, row.id));
    });
  }

  /**
   * Acepta un archivo recibido: su NK, abierta con sk_req en el navegador del dueño, pasa a ir
   * envuelta con la K_wrap de su carpeta (AAD con la epoch del archivo). Solo el dueño.
   */
  /**
   * Aceptar un archivo recibido (§2.9, D-026): como una rotación del archivo. La NK sellada la
   * eligió el remitente (o el servidor), así que el dueño la sustituye por una nueva: `wrappedKey`
   * (envuelta por la carpeta a la epoch siguiente), `enc_meta` re-cifrado y la CVK de TODAS las
   * versiones re-envuelta, en una sola transacción con comprobación exacta de epochs y versiones.
   * Solo un archivo hoja con su única versión completa (lo único que crea una solicitud).
   */
  async adopt(ownerId: string, nodeId: string, input: z.output<typeof adoptNodeRequestSchema>) {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const node = await loadAccessible(tx, ownerId, nodeId, 'owner', { forUpdate: true });
      if (node.wrapKind !== 'sealed_request' || !node.parentId || node.type !== 'file') {
        throw new HttpError(409, 'conflict');
      }
      if (node.keyEpoch !== input.keyEpoch) throw new HttpError(409, 'stale_key');
      const [parent] = await tx
        .select({ keyEpoch: nodes.keyEpoch })
        .from(nodes)
        .where(eq(nodes.id, node.parentId))
        .limit(1);
      if (!parent || parent.keyEpoch !== input.parentKeyEpoch) {
        throw new HttpError(409, 'stale_key');
      }
      const [child] = await tx
        .select({ id: nodes.id })
        .from(nodes)
        .where(eq(nodes.parentId, node.id))
        .limit(1);
      const [link] = await tx
        .select({ id: links.id })
        .from(links)
        .where(eq(links.nodeId, node.id))
        .limit(1);
      if (child || link) throw new HttpError(409, 'conflict');
      const versions = await tx
        .select({ id: fileVersions.id, status: fileVersions.status })
        .from(fileVersions)
        .where(eq(fileVersions.nodeId, node.id))
        .for('update');
      // Sin aceptar mientras el remitente sigue subiendo.
      if (versions.some((v) => v.status !== 'complete'))
        throw new HttpError(409, 'request_pending');
      const given = new Set(input.versions.map((v) => v.id));
      if (
        given.size !== input.versions.length ||
        given.size !== versions.length ||
        versions.some((v) => !given.has(v.id))
      ) {
        throw new HttpError(409, 'rotation_stale');
      }
      for (const v of input.versions) {
        await tx
          .update(fileVersions)
          .set({ wrappedCvk: Buffer.from(v.wrappedCvk) })
          .where(and(eq(fileVersions.id, v.id), eq(fileVersions.nodeId, node.id)));
      }
      // Derivados de un archivo sin aceptar (change 13): la CVK la eligió el remitente; nunca se
      // aceptan los suyos (el servidor ya los rechaza). Por si acaso, se borran al aceptar: el dueño
      // los genera de nuevo desde el contenido.
      await tx.delete(derivatives).where(
        inArray(
          derivatives.versionId,
          versions.map((v) => v.id),
        ),
      );
      const [row] = await tx
        .update(nodes)
        .set({
          wrappedKey: Buffer.from(input.wrappedKey),
          encMeta: Buffer.from(input.encMeta),
          keyEpoch: node.keyEpoch + 1,
          wrapKind: 'parent',
          wrapRef: null,
          updatedAt: new Date(this.now()),
          changeSeq: nextSeq as never,
        })
        .where(eq(nodes.id, node.id))
        .returning();
      return row!;
    });
  }

  // --- Remitente -------------------------------------------------------------------------------

  /** Solicitud abierta: existe, no cerrada ni caducada y su carpeta fuera de la papelera. */
  /** Dueño de una solicitud (404 si no existe); para los topes anónimos por dueño. */
  async ownerOf(requestId: string): Promise<string> {
    const [row] = await this.db
      .select({ ownerId: fileRequests.ownerId })
      .from(fileRequests)
      .where(eq(fileRequests.id, requestId))
      .limit(1);
    if (!row) throw new HttpError(404, 'not_found');
    return row.ownerId;
  }

  async usable(requestId: string): Promise<FileRequestRow> {
    const [row] = await this.db
      .select()
      .from(fileRequests)
      .where(eq(fileRequests.id, requestId))
      .limit(1);
    if (!row) throw new HttpError(404, 'not_found');
    if (row.closedAt || row.expiresAt.getTime() <= this.now()) {
      throw new HttpError(410, 'request_closed');
    }
    if (await effectivelyTrashed(this.db, row.folderId)) throw new HttpError(410, 'request_closed');
    return row;
  }

  async info(requestId: string) {
    const r = await this.usable(requestId);
    return {
      encTitle: toBase64Url(r.encTitle),
      askName: r.askName,
      expiresAt: r.expiresAt.toISOString(),
      maxFiles: r.maxFiles,
      maxBytes: r.maxBytes,
    };
  }

  /** Prueba del fragmento: SHA-256(reqAuth) contra el guardado, en tiempo constante. */
  async checkAuth(requestId: string, reqAuth: Uint8Array): Promise<boolean> {
    const r = await this.usable(requestId);
    const given = createHash('sha256').update(reqAuth).digest();
    return given.length === r.authHash.length && timingSafeEqual(given, r.authHash);
  }

  async session(requestId: string) {
    const r = await this.usable(requestId);
    const expMs = Math.min(this.now() + REQUEST_TOKEN_MS, r.expiresAt.getTime());
    const exp = Buffer.alloc(8);
    exp.writeBigUInt64BE(BigInt(expMs));
    const nonce = randomBytes(16);
    return {
      token: toBase64Url(Buffer.concat([exp, nonce, this.mac(r.id, exp, nonce)])),
      expiresAt: new Date(expMs).toISOString(),
    };
  }

  private mac(requestId: string, exp: Buffer, nonce: Uint8Array): Buffer {
    return createHmac('sha256', this.tokenKey)
      .update('fd/request-token/v1\u0000')
      .update(Buffer.from(requestId.replace(/-/g, ''), 'hex'))
      .update(exp)
      .update(nonce)
      .digest();
  }

  /**
   * Token de remitente válido para la solicitud → actor de subida (`tokenHash` identifica la
   * sesión). No comprueba que la solicitud siga abierta: crear archivos y completar lo hacen.
   */
  authorize(
    requestId: string,
    token: string | undefined,
  ): { requestId: string; tokenHash: Buffer } {
    let raw: Uint8Array;
    try {
      raw = fromBase64Url(token ?? '');
    } catch {
      throw new HttpError(401, 'unauthorized');
    }
    if (raw.length !== TOKEN_BYTES) throw new HttpError(401, 'unauthorized');
    const buf = Buffer.from(raw);
    const exp = buf.subarray(0, 8);
    const nonce = buf.subarray(8, 24);
    if (!timingSafeEqual(buf.subarray(24), this.mac(requestId, exp, nonce))) {
      throw new HttpError(401, 'unauthorized');
    }
    if (Number(exp.readBigUInt64BE()) <= this.now()) throw new HttpError(401, 'unauthorized');
    return { requestId, tokenHash: createHash('sha256').update(nonce).digest() };
  }
}
