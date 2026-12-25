import type { StoragePolicy, Usage } from '@fers-drive/shared';
import { and, asc, eq, lt, sql } from 'drizzle-orm';
import type { Database } from './db/client.js';
import { fileVersions, nodes } from './db/schema.js';
import { HttpError } from './http.js';
import type { StorageLogger, StorageService, Tx } from './storage/service.js';
import {
  type Access,
  type NodeRow,
  effectivelyTrashed,
  loadAccessible,
  lockOwner,
  nextSeq,
  purgeSubtree,
} from './tree.js';
import { safeError } from './log-safe.js';

const DAY_MS = 86400_000;

/**
 * Ciclo de vida de los datos (change 07, docs/criptografia.md §2.14): retención de versiones,
 * restaurar y eliminar versiones, purga de la papelera y uso por usuario. Todo lo hace el servidor
 * sin claves: mueve punteros, borra filas y encola blobs (la cola respeta la compuerta de respaldos).
 * Toda escritura toma el bloqueo del propietario (`lockOwner`).
 */
export class LifecycleService {
  constructor(
    private readonly db: Database,
    private readonly storage: StorageService,
    private readonly now: () => number = Date.now,
    private readonly log: StorageLogger = { warn() {}, error() {}, info() {} },
  ) {}

  /** Errores por elemento: se registran (solo ids) y el trabajo sigue con el resto. */
  private failed(what: string, ids: Record<string, string>, error: unknown): void {
    this.log.error({ ...ids, err: safeError(error) }, `${what} failed`);
  }

  // --- Retención de versiones --------------------------------------------------------------------

  /**
   * Versiones que la retención puede borrar: completas, que no son la vigente, fuera de las
   * `versionKeepCount` más recientes del archivo (la vigente cuenta como una: se conservan las
   * `versionKeepCount − 1` antiguas más recientes) y con al menos `versionKeepDays` días. Con
   * `nodeId`, solo las de ese archivo.
   */
  private async prunable(db: Database | Tx, policy: StoragePolicy, nodeId?: string, limit = 1000) {
    const cutoff = new Date(this.now() - policy.versionKeepDays * DAY_MS);
    const rows = await db.execute<{
      id: string;
      node_id: string;
      owner_id: string;
      storage_target_id: string;
    }>(sql`
      select v.id, v.node_id, v.owner_id, v.storage_target_id from (
        select fv.id, fv.node_id, n.owner_id, fv.created_at, fv.storage_target_id,
               row_number() over (partition by fv.node_id order by fv.created_at desc, fv.id desc) as rn
          from file_versions fv
          join nodes n on n.id = fv.node_id
         where fv.status = 'complete'
           and fv.id is distinct from n.current_version_id
           ${nodeId ? sql`and fv.node_id = ${nodeId}` : sql``}
      ) v
      where v.rn >= ${policy.versionKeepCount}
        and v.created_at < ${cutoff.toISOString()}::timestamptz
      order by v.node_id
      limit ${limit}`);
    return [...rows];
  }

  /**
   * Aplica la retención a un archivo dentro de `tx` (el llamador tiene el bloqueo del propietario).
   * Devuelve cuántas versiones borró.
   */
  async pruneNode(tx: Tx, nodeId: string, policy: StoragePolicy): Promise<number> {
    const rows = await this.prunable(tx, policy, nodeId);
    if (rows.length === 0) return 0;
    await this.deleteVersionRows(
      tx,
      nodeId,
      rows.map((r) => r.id),
    );
    return rows.length;
  }

  /** Borra filas de versión (no vigentes), encola sus blobs y recalcula el nodo. */
  private async deleteVersionRows(tx: Tx, nodeId: string, ids: string[]): Promise<void> {
    const deleted = [];
    for (const id of ids) {
      const rows = await tx
        .delete(fileVersions)
        .where(
          and(
            eq(fileVersions.id, id),
            eq(fileVersions.nodeId, nodeId),
            eq(fileVersions.status, 'complete'),
            sql`${fileVersions.id} is distinct from (select ${nodes.currentVersionId} from ${nodes} where ${nodes.id} = ${nodeId})`,
          ),
        )
        .returning({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId });
      deleted.push(...rows);
    }
    await this.storage.enqueueVersionBlobs(tx, deleted);
    if (deleted.length > 0) await this.refreshNode(tx, nodeId);
  }

  private async refreshNode(tx: Tx, nodeId: string): Promise<NodeRow> {
    const [row] = await tx
      .update(nodes)
      .set({
        cipherBytes: sql`(select coalesce(sum(${fileVersions.cipherSize}), 0) from ${fileVersions} where ${fileVersions.nodeId} = ${nodeId} and ${fileVersions.status} = 'complete')`,
        changeSeq: nextSeq as never,
      })
      .where(eq(nodes.id, nodeId))
      .returning();
    return row!;
  }

  /** Retención en todos los archivos (mantenimiento periódico). Devuelve versiones borradas. */
  async pruneAll(): Promise<number> {
    const policy = await this.storage.getEffectivePolicy(this.now());
    let total = 0;
    // Por lotes; cada archivo en su propia transacción con el bloqueo de su propietario.
    for (let round = 0; round < 20; round++) {
      const rows = await this.prunable(this.db, policy);
      if (rows.length === 0) break;
      const byNode = new Map<string, string>();
      for (const r of rows) byNode.set(r.node_id, r.owner_id);
      let removed = 0;
      for (const [nodeId, ownerId] of byNode) {
        try {
          removed += await this.db.transaction(async (tx) => {
            await lockOwner(tx, ownerId);
            return this.pruneNode(tx, nodeId, policy);
          });
        } catch (error) {
          this.failed('version retention', { nodeId }, error);
        }
      }
      total += removed;
      if (removed === 0 || rows.length < 1000) break;
    }
    return total;
  }

  // --- Restaurar y eliminar versiones -------------------------------------------------------------

  /** Archivo escribible por el usuario, bloqueado, y una versión completa suya (404 uniforme). */
  private async loadVersion(
    tx: Tx,
    userId: string,
    nodeId: string,
    versionId: string,
    access: Access,
  ) {
    const visible = await loadAccessible(tx, userId, nodeId, access);
    await lockOwner(tx, visible.ownerId);
    const node = await loadAccessible(tx, userId, nodeId, access, { forUpdate: true });
    if (node.type !== 'file') throw new HttpError(404, 'not_found');
    const [version] = await tx
      .select()
      .from(fileVersions)
      .where(
        and(
          eq(fileVersions.id, versionId),
          eq(fileVersions.nodeId, node.id),
          eq(fileVersions.status, 'complete'),
        ),
      )
      .limit(1);
    if (!version) throw new HttpError(404, 'not_found');
    return { node, version };
  }

  /**
   * Restaurar una versión = marcarla como vigente (mover `current_version_id`). No se crea una
   * fila nueva: la CVK está envuelta con un AAD que incluye el id de la versión y el del nodo, así
   * que una fila nueva exigiría re-envolverla en el cliente. No consume cuota (ya contaba).
   */
  async restoreVersion(userId: string, nodeId: string, versionId: string): Promise<NodeRow> {
    return this.db.transaction(async (tx) => {
      // Editores incluidos: restaurar no borra nada (la vigente pasa a ser una versión antigua).
      const { node, version } = await this.loadVersion(tx, userId, nodeId, versionId, 'write');
      if (await effectivelyTrashed(tx, node.id)) throw new HttpError(409, 'trashed');
      if (node.currentVersionId === version.id) return node;
      const [row] = await tx
        .update(nodes)
        .set({
          currentVersionId: version.id,
          updatedAt: new Date(this.now()),
          changeSeq: nextSeq as never,
        })
        .where(eq(nodes.id, node.id))
        .returning();
      return row!;
    });
  }

  /** Elimina una versión antigua (nunca la vigente: 409 `version_current`). */
  async deleteVersion(userId: string, nodeId: string, versionId: string): Promise<NodeRow> {
    return this.db.transaction(async (tx) => {
      // Irreversible y sin papelera: solo el propietario (change 10).
      const { node, version } = await this.loadVersion(tx, userId, nodeId, versionId, 'owner');
      if (node.currentVersionId === version.id) throw new HttpError(409, 'version_current');
      await this.deleteVersionRows(tx, node.id, [version.id]);
      const [row] = await tx.select().from(nodes).where(eq(nodes.id, node.id)).limit(1);
      return row!;
    });
  }

  // --- Papelera ------------------------------------------------------------------------------------

  /**
   * Purga lo puesto en la papelera hace más de `trashRetentionDays` días (con su subárbol). Se
   * vuelve a comprobar la fecha con la fila bloqueada: un nodo restaurado entretanto no se toca.
   */
  async purgeExpiredTrash(): Promise<number> {
    const policy = await this.storage.getEffectivePolicy(this.now());
    const cutoff = new Date(this.now() - policy.trashRetentionDays * DAY_MS);
    const stale = await this.db
      .select({ id: nodes.id, ownerId: nodes.ownerId })
      .from(nodes)
      .where(lt(nodes.trashedAt, cutoff))
      .orderBy(asc(nodes.trashedAt))
      .limit(500);
    let purged = 0;
    for (const s of stale) {
      // Un subárbol corrupto (ciclo, recorrido incompleto) no bloquea la purga del resto.
      try {
        purged += await this.purgeOne(s, cutoff);
      } catch (error) {
        this.failed('trash purge', { nodeId: s.id }, error);
      }
    }
    return purged;
  }

  private purgeOne(s: { id: string; ownerId: string }, cutoff: Date): Promise<number> {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, s.ownerId);
      const [node] = await tx
        .select()
        .from(nodes)
        .where(and(eq(nodes.id, s.id), lt(nodes.trashedAt, cutoff)))
        .for('update');
      // Ya purgado con un ancestro, restaurado o la raíz (nunca está en la papelera).
      if (!node || node.parentId === null) return 0;
      await purgeSubtree(tx, this.storage, node);
      return 1;
    });
  }

  /**
   * Retención de un archivo tras completar una versión, en su propia transacción (después del
   * commit de la subida): un fallo se registra y no afecta a la subida.
   */
  async pruneNodeNow(nodeId: string): Promise<number> {
    try {
      const [node] = await this.db
        .select({ ownerId: nodes.ownerId })
        .from(nodes)
        .where(eq(nodes.id, nodeId))
        .limit(1);
      if (!node) return 0;
      // La política se lee antes de abrir la transacción: dentro, pedir otra conexión al pool con
      // el bloqueo del propietario tomado interbloqueaba el servidor con el pool lleno (change 16).
      const policy = await this.storage.getEffectivePolicy(this.now());
      return await this.db.transaction(async (tx) => {
        await lockOwner(tx, node.ownerId);
        return this.pruneNode(tx, nodeId, policy);
      });
    } catch (error) {
      this.failed('version retention', { nodeId }, error);
      return 0;
    }
  }

  // --- Uso -----------------------------------------------------------------------------------------

  /** Uso del usuario con desglose; la suma es exactamente lo que cuenta para la cuota. */
  async usage(userId: string): Promise<Usage> {
    const rows = await this.db.execute<{
      files: string;
      old_versions: string;
      trash: string;
      uploading: string;
    }>(sql`
      with recursive t(id) as (
        select id from nodes where owner_id = ${userId} and trashed_at is not null
        union
        select n.id from nodes n join t on n.parent_id = t.id
      )
      select
        coalesce(sum(fv.cipher_size) filter (where fv.status = 'uploading'), 0) as uploading,
        coalesce(sum(fv.cipher_size) filter (where fv.status = 'complete' and t.id is not null), 0) as trash,
        coalesce(sum(fv.cipher_size) filter (where fv.status = 'complete' and t.id is null and fv.id = n.current_version_id), 0) as files,
        coalesce(sum(fv.cipher_size) filter (where fv.status = 'complete' and t.id is null and fv.id is distinct from n.current_version_id), 0) as old_versions
      from file_versions fv
      join nodes n on n.id = fv.node_id
      left join t on t.id = n.id
      where n.owner_id = ${userId}`);
    const r = rows[0]!;
    // Miniaturas y vistas previas cifradas (change 13): también cuentan para la cuota.
    const derived = await this.db.execute<{ bytes: string }>(sql`
      select coalesce(sum(d.cipher_size), 0) as bytes
      from derivatives d
      join file_versions fv on fv.id = d.version_id
      join nodes n on n.id = fv.node_id
      where n.owner_id = ${userId}`);
    const breakdown = {
      files: Number(r.files),
      oldVersions: Number(r.old_versions),
      trash: Number(r.trash),
      uploading: Number(r.uploading),
      previews: Number(derived[0]?.bytes ?? 0),
    };
    const usedBytes =
      breakdown.files +
      breakdown.oldVersions +
      breakdown.trash +
      breakdown.uploading +
      breakdown.previews;
    const policy = await this.storage.getPolicy();
    // Días con los que de verdad se borra (la gracia tras endurecer la política cuenta).
    const effective = await this.storage.getEffectivePolicy(this.now());
    const quotaBytes = await this.storage.quotaOf(userId, this.db, policy);
    return {
      usedBytes,
      quotaBytes,
      availableBytes: quotaBytes === null ? null : Math.max(0, quotaBytes - usedBytes),
      breakdown,
      trashRetentionDays: effective.trashRetentionDays,
      versionKeepCount: effective.versionKeepCount,
      versionKeepDays: effective.versionKeepDays,
    };
  }

  // --- Mantenimiento -------------------------------------------------------------------------------

  async maintenance(): Promise<{ versions: number; trash: number }> {
    const trash = await this.purgeExpiredTrash();
    const versions = await this.pruneAll();
    return { versions, trash };
  }
}
