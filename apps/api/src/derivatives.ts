import { createHash, randomUUID } from 'node:crypto';
import {
  type DerivativeKindWire,
  FILE_HEADER_BYTES,
  chunkCountForCipher,
  derivativeMaxCipherBytes,
} from '@fers-drive/shared';
import { and, eq, inArray } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { derivatives, fileVersions, nodes } from './db/schema.js';
import { HttpError } from './http.js';
import type { LinkRow, LinkService } from './links.js';
import { objectRelPath } from './storage/paths.js';
import type { StorageService, Tx } from './storage/service.js';
import { accessInfo, loadAccessible, lockOwner, pendingCode } from './tree.js';
import { validateHeader } from './uploads.js';

type Db = Database | Tx;
export type DerivativeRow = typeof derivatives.$inferSelect;

/** Tipos de derivado existentes por versión (orden estable: thumb, preview). */
export async function derivativeKinds(
  db: Db,
  versionIds: string[],
): Promise<Map<string, DerivativeKindWire[]>> {
  const out = new Map<string, DerivativeKindWire[]>();
  if (versionIds.length === 0) return out;
  const rows = await db
    .select({ versionId: derivatives.versionId, kind: derivatives.kind })
    .from(derivatives)
    .where(inArray(derivatives.versionId, versionIds));
  for (const r of rows) {
    const list = out.get(r.versionId) ?? [];
    list.push(r.kind);
    out.set(r.versionId, list);
  }
  for (const list of out.values())
    list.sort((a, b) => (a === 'thumb' ? -1 : b === 'thumb' ? 1 : 0));
  return out;
}

/**
 * Derivados cifrados de versiones (change 13, D-028). El servidor no puede descifrarlos: comprueba
 * el tamaño (acotado), la forma de la cabecera v1 y que su `blobId` sea el de la versión.
 *
 * - Subir: quien puede escribir en el archivo (dueño o editor), sobre una versión completa de un
 *   archivo aceptado (`wrap_kind = parent`; nunca uno de una solicitud sin aceptar, cuya CVK eligió
 *   el remitente). Reserva cuota del dueño y reemplaza el derivado anterior del mismo tipo.
 * - Bajar: quien puede leer la versión (como `GET /api/blobs/:id`), o un visitante de un enlace
 *   cuyo subárbol contiene el archivo (sin contar como descarga). 404 uniforme.
 */
export class DerivativeService {
  constructor(
    private readonly db: Database,
    private readonly storage: StorageService,
  ) {}

  /** Comprueba tamaño y cabecera de un derivado cifrado para la versión de `blobId`. */
  static validate(kind: DerivativeKindWire, body: Uint8Array, blobId: string): void {
    const size = body.byteLength;
    if (size > derivativeMaxCipherBytes(kind)) throw new HttpError(413, 'too_large');
    // Al menos un byte en claro: cabecera + trozo final de 28 B + 1.
    if (size <= FILE_HEADER_BYTES + 28 || chunkCountForCipher(size) === null) {
      throw new HttpError(400, 'invalid_request');
    }
    if (!validateHeader(body.subarray(0, FILE_HEADER_BYTES), blobId)) {
      throw new HttpError(400, 'invalid_header');
    }
  }

  async put(
    userId: string,
    versionId: string,
    kind: DerivativeKindWire,
    body: Uint8Array,
  ): Promise<{ kind: DerivativeKindWire; cipherSize: number }> {
    const [found] = await this.db
      .select({ version: fileVersions, nodeId: nodes.id })
      .from(fileVersions)
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .where(eq(fileVersions.id, versionId))
      .limit(1);
    if (!found || found.version.status !== 'complete') throw new HttpError(404, 'not_found');
    // 404 sin lectura, 403 con lectura sin escritura (D-025).
    const node = await loadAccessible(this.db, userId, found.nodeId, 'write');
    if (node.wrapKind !== 'parent') throw new HttpError(409, pendingCode(node));
    DerivativeService.validate(kind, body, found.version.blobId);

    const objectId = randomUUID();
    // M2: el objeto (≤ 2 MiB) se escribe en un temporal FUERA de la transacción; con el bloqueo de
    // reservas solo se reserva, se renombra (commit) y se inserta.
    let targetId = await this.storage.chooseTarget(body.byteLength);
    let temp: string | null = await this.writeTemp(targetId, body);
    let committed: string | null = null;
    try {
      await this.db.transaction(async (tx) => {
        await lockOwner(tx, node.ownerId);
        const [version] = await tx
          .select({
            id: fileVersions.id,
            status: fileVersions.status,
            createdBy: fileVersions.createdBy,
          })
          .from(fileVersions)
          .where(and(eq(fileVersions.id, versionId), eq(fileVersions.nodeId, node.id)))
          .for('update');
        if (!version || version.status !== 'complete') throw new HttpError(404, 'not_found');
        const [current] = await tx
          .select({ wrapKind: nodes.wrapKind })
          .from(nodes)
          .where(eq(nodes.id, node.id))
          .for('update');
        if (current?.wrapKind !== 'parent') {
          throw new HttpError(409, current ? pendingCode(current) : 'request_pending');
        }
        // B1: reemplazar uno existente solo el dueño o quien subió la versión; un editor puede
        // crear el que falte, pero no sustituir la miniatura que ve todo el mundo.
        const [existing] = await tx
          .select({ id: derivatives.id })
          .from(derivatives)
          .where(and(eq(derivatives.versionId, versionId), eq(derivatives.kind, kind)))
          .for('update');
        if (existing && userId !== node.ownerId && userId !== version.createdBy) {
          throw new HttpError(409, 'derivative_exists');
        }
        const reservation = await this.storage.reserve(tx, {
          userId: node.ownerId,
          bytes: body.byteLength,
          objectId,
          actorId: userId,
          preferTargetId: targetId,
        });
        if (reservation.targetId !== targetId) {
          // Carrera rara (el destino dejó de valer): se reescribe en el elegido.
          await this.storage
            .backend(targetId)
            .removeTemp(temp!)
            .catch(() => undefined);
          temp = null;
          targetId = reservation.targetId;
          temp = await this.writeTemp(targetId, body);
        }
        // Bajo `RESERVE_LOCK`: espera de turno corta (D-036).
        await this.storage.backend(targetId).interactive().commit(temp!, objectId, body.byteLength);
        temp = null;
        committed = targetId;
        // El anterior del mismo tipo se borra (el disparador encola su objeto).
        if (existing) await tx.delete(derivatives).where(eq(derivatives.id, existing.id));
        await tx.insert(derivatives).values({
          id: objectId,
          versionId,
          kind,
          cipherSize: body.byteLength,
          storageTargetId: reservation.targetId,
          storagePath: reservation.storagePath,
          createdBy: userId,
        });
        // Referencia del blob (M1): el cuerpo recibido es exactamente lo publicado.
        await this.storage.saveHash(objectId, createHash('sha256').update(body).digest('hex'), tx);
      });
    } catch (error) {
      // Sin fila publicada: el temporal o el objeto escritos sobran.
      const t = temp as string | null;
      if (t)
        await this.storage
          .backend(targetId)
          .removeTemp(t)
          .catch(() => undefined);
      const c = committed as string | null;
      if (c) {
        await this.storage
          .backend(c)
          .remove(objectId)
          .catch(() => undefined);
      }
      throw error;
    }
    void this.storage.processDeletions().catch(() => undefined);
    return { kind, cipherSize: body.byteLength };
  }

  /** Escribe `body` en un temporal nuevo del destino (se borra si falla). */
  private async writeTemp(targetId: string, body: Uint8Array): Promise<string> {
    const backend = this.storage.backend(targetId);
    const temp = await backend.createTemp();
    try {
      await backend.writeAt(temp, 0, body, { limit: body.byteLength });
      return temp;
    } catch (error) {
      await backend.removeTemp(temp).catch(() => undefined);
      throw error;
    }
  }

  private async load(versionId: string, kind: DerivativeKindWire) {
    const [row] = await this.db
      .select({
        derivative: derivatives,
        version: fileVersions,
        node: { id: nodes.id, ownerId: nodes.ownerId },
      })
      .from(derivatives)
      .innerJoin(fileVersions, eq(fileVersions.id, derivatives.versionId))
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .where(and(eq(derivatives.versionId, versionId), eq(derivatives.kind, kind)))
      .limit(1);
    return row ?? null;
  }

  /** Derivado de una versión legible por el usuario (404 uniforme). */
  async forUser(userId: string, versionId: string, kind: DerivativeKindWire) {
    const row = await this.load(versionId, kind);
    if (
      !row ||
      row.version.status !== 'complete' ||
      !(await accessInfo(this.db, userId, row.node))
    ) {
      throw new HttpError(404, 'not_found');
    }
    return asObject(row.derivative);
  }

  /**
   * Derivado de la versión vigente de un archivo dentro de un enlace (B2). La miniatura no cuenta
   * como descarga (ver una carpeta no debe agotar el tope) pero con el tope agotado da `410`. La
   * vista previa de 1024 px es casi el contenido: cuenta como descarga de esa versión (una sola vez
   * por sesión, igual que bajar el archivo).
   */
  async forLink(
    links: LinkService,
    link: LinkRow,
    nonce: string,
    versionId: string,
    kind: DerivativeKindWire,
  ) {
    await links.version(link, nonce, versionId, { count: false });
    const row = await this.load(versionId, kind);
    if (!row) throw new HttpError(404, 'not_found');
    // Solo se cuenta lo que existe (un 404 no gasta el tope).
    if (kind === 'preview') await links.version(link, nonce, versionId, { count: true });
    return asObject(row.derivative);
  }
}

/** Forma que espera `sendBlob` (el objeto se nombra por el id del derivado). */
function asObject(d: DerivativeRow) {
  if (d.storagePath !== objectRelPath(d.id)) throw new Error('storage path mismatch');
  return {
    id: d.id,
    storagePath: d.storagePath,
    storageTargetId: d.storageTargetId,
    cipherSize: d.cipherSize,
    kind: 'derivative' as const,
  };
}
