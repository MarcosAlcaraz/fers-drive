import {
  type createShareRequestSchema,
  type rotationCommitSchema,
  ROTATION_MAX_NODES,
  ROTATION_MAX_VERSIONS,
  type updateShareRequestSchema,
} from '@fers-drive/shared';
import { and, asc, eq, inArray, notInArray, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from './db/client.js';
import {
  fileRequests,
  fileVersions,
  links,
  nodes,
  pendingRotations,
  shares,
  stars,
  users,
} from './db/schema.js';
import { HttpError } from './http.js';
import type { Tx } from './storage/service.js';
import {
  type Db,
  type NodeRow,
  accessInfo,
  ancestors,
  effectivelyTrashed,
  loadAccessible,
  lockOwner,
  nextSeq,
  subtree,
} from './tree.js';

export type ShareRow = typeof shares.$inferSelect;
type UserRow = typeof users.$inferSelect;

/** Claves públicas de un usuario activo con identidad (las de `pending_setup` son NULL). */
export interface PublicIdentityRow {
  id: string;
  username: string;
  pkEnc: Buffer;
  pkSign: Buffer;
  pkSig: Buffer;
  keyVersion: number;
}

const identityColumns = {
  id: users.id,
  username: users.username,
  pkEnc: users.pkEnc,
  pkSign: users.pkSign,
  pkSig: users.pkSig,
  keyVersion: users.identityKeyVersion,
  status: users.status,
};

function asIdentity(row: {
  id: string;
  username: string;
  pkEnc: Buffer | null;
  pkSign: Buffer | null;
  pkSig: Buffer | null;
  keyVersion: number;
}): PublicIdentityRow | null {
  if (!row.pkEnc || !row.pkSign || !row.pkSig) return null;
  return {
    id: row.id,
    username: row.username,
    pkEnc: row.pkEnc,
    pkSign: row.pkSign,
    pkSig: row.pkSig,
    keyVersion: row.keyVersion,
  };
}

/** Nodo con su secuencia nueva: el indicador «compartido» viaja en `/api/sync` del propietario. */
async function touchNode(tx: Tx, nodeId: string): Promise<void> {
  await tx
    .update(nodes)
    .set({ changeSeq: nextSeq as never })
    .where(eq(nodes.id, nodeId));
}

/**
 * Compartir con otros usuarios (change 10, docs/criptografia.md §2.7). Solo el propietario de un
 * nodo comparte, cambia roles, quita accesos y rota claves; el servidor guarda grants y claves
 * selladas que no puede abrir. Toda escritura toma el bloqueo del propietario.
 */
export class SharingService {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  // --- Directorio ------------------------------------------------------------------------------

  /**
   * Búsqueda exacta por nombre de usuario (sin prefijos ni listados). Inexistente, sin identidad,
   * desactivado o uno mismo: el mismo 404.
   */
  async lookup(requesterId: string, username: string): Promise<PublicIdentityRow> {
    const [row] = await this.db
      .select(identityColumns)
      .from(users)
      .where(and(eq(users.username, username), eq(users.status, 'active')))
      .limit(1);
    const identity = row && row.id !== requesterId ? asIdentity(row) : null;
    if (!identity) throw new HttpError(404, 'not_found');
    return identity;
  }

  // --- Grants (propietario) --------------------------------------------------------------------

  /** Grants del nodo y de sus ancestros (acceso heredado), con las claves de cada destinatario. */
  async listForNode(ownerId: string, nodeId: string) {
    const node = await loadAccessible(this.db, ownerId, nodeId, 'owner');
    const chain = await ancestors(this.db, node.id);
    const rows = await this.db
      .select({ share: shares, grantee: identityColumns })
      .from(shares)
      .innerJoin(users, eq(users.id, shares.granteeId))
      .where(
        and(
          eq(shares.ownerId, ownerId),
          inArray(
            shares.nodeId,
            chain.map((a) => a.id),
          ),
        ),
      )
      .orderBy(asc(shares.createdAt));
    const [pending] = await this.db
      .select({ id: pendingRotations.nodeId })
      .from(pendingRotations)
      .where(eq(pendingRotations.nodeId, node.id))
      .limit(1);
    const out = rows.flatMap((r) => {
      const grantee = asIdentity(r.grantee);
      return grantee ? [{ share: r.share, grantee }] : [];
    });
    return {
      direct: out.filter((r) => r.share.nodeId === node.id),
      inherited: out.filter((r) => r.share.nodeId !== node.id),
      rotationPending: Boolean(pending),
    };
  }

  async create(
    ownerId: string,
    nodeId: string,
    input: z.output<typeof createShareRequestSchema>,
  ): Promise<{ share: ShareRow; grantee: PublicIdentityRow }> {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const node = await loadAccessible(tx, ownerId, nodeId, 'owner', { forUpdate: true });
      if (node.parentId === null) throw new HttpError(403, 'forbidden');
      // Un archivo de solicitud sin aceptar se acepta antes de compartirlo (change 11).
      if (node.wrapKind !== 'parent') throw new HttpError(409, 'conflict');
      if (await effectivelyTrashed(tx, node.id)) throw new HttpError(409, 'trashed');
      // La NK sellada y la firma llevan el epoch: deben ser los vigentes.
      if (input.keyEpoch !== node.keyEpoch) throw new HttpError(409, 'stale_key');
      const [row] = await tx
        .select(identityColumns)
        .from(users)
        .where(and(eq(users.id, input.granteeId), eq(users.status, 'active')))
        .limit(1);
      const grantee = row && row.id !== ownerId ? asIdentity(row) : null;
      if (!grantee) throw new HttpError(404, 'not_found');
      // Sellada para unas claves que ya no son las del destinatario (cuenta reiniciada).
      if (grantee.keyVersion !== input.granteeKeyVersion) throw new HttpError(409, 'stale_key');
      const inserted = await tx
        .insert(shares)
        .values({
          id: input.id,
          nodeId: node.id,
          ownerId,
          granteeId: grantee.id,
          grantorId: ownerId,
          role: input.role,
          sealedKey: Buffer.from(input.sealedKey),
          signature: Buffer.from(input.signature),
          keyEpoch: input.keyEpoch,
          granteeKeyVersion: input.granteeKeyVersion,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length !== 1) throw new HttpError(409, 'conflict');
      await touchNode(tx, node.id);
      return { share: inserted[0]!, grantee };
    });
  }

  /** Grant cargado y bloqueado; solo su propietario (para los demás, 404). */
  private async loadOwned(tx: Tx, ownerId: string, shareId: string): Promise<ShareRow> {
    const [share] = await tx
      .select()
      .from(shares)
      .where(and(eq(shares.id, shareId), eq(shares.ownerId, ownerId)))
      .for('update')
      .limit(1);
    if (!share) throw new HttpError(404, 'not_found');
    return share;
  }

  /** Cambiar el rol: firma nueva sobre el mismo sobre (el rol va firmado). Sin rotación. */
  async update(
    ownerId: string,
    shareId: string,
    input: z.output<typeof updateShareRequestSchema>,
  ): Promise<ShareRow> {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const share = await this.loadOwned(tx, ownerId, shareId);
      if (input.keyEpoch !== share.keyEpoch) throw new HttpError(409, 'stale_key');
      const [row] = await tx
        .update(shares)
        .set({
          role: input.role,
          signature: Buffer.from(input.signature),
          updatedAt: new Date(this.now()),
        })
        .where(eq(shares.id, share.id))
        .returning();
      return row!;
    });
  }

  /**
   * Quitar un acceso. Lo puede hacer el propietario o el propio destinatario («salir»). Si quien lo
   * pierde ya no conserva acceso al nodo por otro grant (de una carpeta superior) y lo quita el
   * propietario, el nodo queda con una rotación de claves pendiente.
   */
  async remove(
    userId: string,
    shareId: string,
  ): Promise<{ share: ShareRow; rotationRequired: boolean }> {
    const [pre] = await this.db.select().from(shares).where(eq(shares.id, shareId)).limit(1);
    if (!pre || (pre.ownerId !== userId && pre.granteeId !== userId)) {
      throw new HttpError(404, 'not_found');
    }
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, pre.ownerId);
      const [share] = await tx
        .select()
        .from(shares)
        .where(eq(shares.id, shareId))
        .for('update')
        .limit(1);
      if (!share || (share.ownerId !== userId && share.granteeId !== userId)) {
        throw new HttpError(404, 'not_found');
      }
      await tx.delete(shares).where(eq(shares.id, share.id));
      await touchNode(tx, share.nodeId);
      let rotationRequired = false;
      if (share.ownerId === userId) {
        const still = await accessInfo(tx, share.granteeId, {
          id: share.nodeId,
          ownerId: share.ownerId,
        }).catch(() => null);
        if (!still) {
          await tx
            .insert(pendingRotations)
            .values({ nodeId: share.nodeId, ownerId: share.ownerId })
            .onConflictDoNothing();
          rotationRequired = true;
        }
      }
      return { share, rotationRequired };
    });
  }

  // --- Compartido conmigo ----------------------------------------------------------------------

  /**
   * Grants recibidos todavía utilizables: el nodo existe y no está en la papelera del dueño, y el
   * dueño tiene identidad. `nested` marca los que caen dentro de otro grant recibido (la web solo
   * muestra los de arriba en «Compartido conmigo»).
   */
  async received(userId: string) {
    const rows = await this.db
      .select({
        share: shares,
        node: nodes,
        owner: identityColumns,
        starred: sql<boolean>`${stars.userId} is not null`,
      })
      .from(shares)
      .innerJoin(nodes, eq(nodes.id, shares.nodeId))
      .innerJoin(users, eq(users.id, shares.ownerId))
      .leftJoin(stars, and(eq(stars.nodeId, nodes.id), eq(stars.userId, userId)))
      .where(eq(shares.granteeId, userId))
      .orderBy(asc(shares.createdAt))
      .limit(1000);
    const granted = new Set(rows.map((r) => r.share.nodeId));
    const out = [];
    for (const r of rows) {
      const owner = asIdentity(r.owner);
      if (!owner) continue;
      const chain = await ancestors(this.db, r.node.id).catch(() => null);
      if (!chain || chain.some((a) => a.trashed)) continue;
      const nested = chain.slice(1).some((a) => granted.has(a.id));
      out.push({ share: r.share, node: { ...r.node, starred: Boolean(r.starred) }, owner, nested });
    }
    return out;
  }

  /**
   * Nodos del subárbol de un grant recibido, sin lo que esté en la papelera (ni lo que cuelga de
   * ello), por páginas ordenadas por id. Grant ajeno, inexistente o ya no utilizable: 404.
   */
  async sharedTree(userId: string, shareId: string, after: string | undefined, limit: number) {
    const [share] = await this.db
      .select()
      .from(shares)
      .where(and(eq(shares.id, shareId), eq(shares.granteeId, userId)))
      .limit(1);
    if (!share) throw new HttpError(404, 'not_found');
    const info = await accessInfo(this.db, userId, { id: share.nodeId, ownerId: share.ownerId });
    if (!info) throw new HttpError(404, 'not_found');
    const ids = await this.db.execute<{ id: string }>(sql`
      with recursive sub(id, depth) as (
        select id, 0 from nodes where id = ${share.nodeId} and trashed_at is null
        union all
        select n.id, s.depth + 1 from nodes n join sub s on n.parent_id = s.id
         where n.trashed_at is null and s.depth < 10000
      )
      select id from sub ${after ? sql`where id > ${after}::uuid` : sql``}
      order by id limit ${limit + 1}`);
    const page = [...ids].map((r) => r.id);
    const hasMore = page.length > limit;
    const wanted = page.slice(0, limit);
    if (wanted.length === 0) return { nodes: [], hasMore: false };
    const rows = await this.db
      .select({ node: nodes, starred: sql<boolean>`${stars.userId} is not null` })
      .from(nodes)
      .leftJoin(stars, and(eq(stars.nodeId, nodes.id), eq(stars.userId, userId)))
      // Archivos de solicitudes sin aceptar: solo para el dueño (nadie más abre su NK).
      .where(
        and(
          inArray(nodes.id, wanted),
          or(eq(nodes.id, share.nodeId), eq(nodes.wrapKind, 'parent')),
        ),
      )
      .orderBy(asc(nodes.id));
    // B6: el destinatario no ve dónde cuelga la carpeta en el árbol del dueño ni quién borró qué.
    return {
      nodes: rows.map((r) => ({
        ...r.node,
        parentId: r.node.id === share.nodeId ? null : r.node.parentId,
        trashedBy: null,
        starred: Boolean(r.starred),
        shared: false,
      })),
      hasMore,
    };
  }

  // --- Rotación --------------------------------------------------------------------------------

  async pending(ownerId: string): Promise<string[]> {
    const rows = await this.db
      .select({ nodeId: pendingRotations.nodeId })
      .from(pendingRotations)
      .where(eq(pendingRotations.ownerId, ownerId))
      .orderBy(asc(pendingRotations.createdAt))
      .limit(1000);
    return rows.map((r) => r.nodeId);
  }

  /** Subárbol (incluida la papelera), todas sus versiones (cualquier estado) y sus grants. */
  private async collect(db: Db, root: NodeRow) {
    const { ids } = await subtree(db, root.id);
    if (ids.length > ROTATION_MAX_NODES) throw new HttpError(409, 'too_large');
    const nodeRows: NodeRow[] = [];
    const versionRows: {
      id: string;
      nodeId: string;
      wrappedCvk: Buffer;
      storageTargetId: string;
    }[] = [];
    for (let i = 0; i < ids.length; i += 1000) {
      const batch = ids.slice(i, i + 1000);
      nodeRows.push(...(await db.select().from(nodes).where(inArray(nodes.id, batch))));
      versionRows.push(
        ...(await db
          .select({
            id: fileVersions.id,
            nodeId: fileVersions.nodeId,
            wrappedCvk: fileVersions.wrappedCvk,
            storageTargetId: fileVersions.storageTargetId,
          })
          .from(fileVersions)
          .where(inArray(fileVersions.nodeId, batch))),
      );
      if (versionRows.length > ROTATION_MAX_VERSIONS) throw new HttpError(409, 'too_large');
    }
    const shareRows: { share: ShareRow; grantee: PublicIdentityRow }[] = [];
    for (let i = 0; i < ids.length; i += 1000) {
      const batch = ids.slice(i, i + 1000);
      const rows = await db
        .select({ share: shares, grantee: identityColumns })
        .from(shares)
        .innerJoin(users, eq(users.id, shares.granteeId))
        .where(inArray(shares.nodeId, batch));
      for (const r of rows) {
        const grantee = asIdentity(r.grantee);
        // Sin identidad (reinicio en curso): el grant no se puede re-sellar; se trata como ausente
        // en el plan y el commit lo borra.
        if (grantee) shareRows.push({ share: r.share, grantee });
      }
    }
    // Enlaces y solicitudes del subárbol (change 11): su material va en el plan para que el dueño
    // mantenga solo los suyos.
    const linkRows: (typeof links.$inferSelect)[] = [];
    const requestRows: (typeof fileRequests.$inferSelect)[] = [];
    for (let i = 0; i < ids.length; i += 1000) {
      const batch = ids.slice(i, i + 1000);
      linkRows.push(...(await db.select().from(links).where(inArray(links.nodeId, batch))));
      requestRows.push(
        ...(await db.select().from(fileRequests).where(inArray(fileRequests.folderId, batch))),
      );
    }
    return { nodeRows, versionRows, shareRows, linkRows, requestRows };
  }

  async plan(ownerId: string, nodeId: string) {
    const node = await loadAccessible(this.db, ownerId, nodeId, 'owner');
    if (node.parentId === null) throw new HttpError(403, 'forbidden');
    const c = await this.collect(this.db, node);
    assertNoPendingImport(c.nodeRows);
    return { root: node, ...c };
  }

  /**
   * Aplica una rotación de forma atómica. El lote debe cubrir exactamente el subárbol actual:
   * cada nodo, o se rota (con el padre y el epoch que esperaba el cliente) o cae en un subárbol en
   * cuarentena (`quarantine`: su NK o alguna de sus versiones no abría, M3); cada versión se
   * re-envuelve o es de un nodo en cuarentena; y cada grant se re-sella, se descarta (`dropShares`:
   * no estaba firmado por el dueño, era de una epoch vieja o revocado) o es de un nodo en
   * cuarentena (se borra). Si no, `409 rotation_stale` y no se toca nada. Cada nodo rotado pasa a
   * `epoch + 1`. Los nodos en cuarentena no se borran: pasan a la papelera colgando de la raíz del
   * dueño, con su NK antigua (D-025), en la misma transacción.
   */
  async commit(ownerId: string, nodeId: string, input: z.output<typeof rotationCommitSchema>) {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const root = await loadAccessible(tx, ownerId, nodeId, 'owner', { forUpdate: true });
      if (root.parentId === null) throw new HttpError(403, 'forbidden');
      const { nodeRows, versionRows, shareRows, linkRows, requestRows } = await this.collect(
        tx,
        root,
      );
      assertNoPendingImport(nodeRows);
      const stale = () => new HttpError(409, 'rotation_stale');
      const current = new Map(nodeRows.map((n) => [n.id, n]));
      const childrenOf = new Map<string, string[]>();
      for (const n of nodeRows) {
        if (n.id === root.id || !n.parentId) continue;
        const list = childrenOf.get(n.parentId) ?? [];
        list.push(n.id);
        childrenOf.set(n.parentId, list);
      }
      // Cuarentena: subárboles completos de cada entrada (sin solaparse).
      const quarantined = new Set<string>();
      for (const q of input.quarantine) {
        if (!current.has(q.id) || quarantined.has(q.id)) throw stale();
        const stack = [q.id];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          if (quarantined.has(cur)) throw stale();
          quarantined.add(cur);
          stack.push(...(childrenOf.get(cur) ?? []));
        }
      }
      const rotated = new Set(input.nodes.map((n) => n.id));
      if (rotated.size !== input.nodes.length) throw stale();
      if (rotated.size + quarantined.size !== current.size) throw stale();
      for (const n of input.nodes) {
        const cur = current.get(n.id);
        if (!cur || quarantined.has(n.id)) throw stale();
        if (cur.parentId !== n.parentId || cur.keyEpoch !== n.keyEpoch) throw stale();
      }
      // La raíz se rota, salvo que ella misma vaya a cuarentena (un archivo con una versión ilegible).
      if (!rotated.has(root.id) && !quarantined.has(root.id)) throw stale();

      const versionNode = new Map(versionRows.map((v) => [v.id, v.nodeId]));
      const versionCover = new Set<string>();
      const cover = (set: Set<string>, id: string) => {
        if (set.has(id)) throw stale();
        set.add(id);
      };
      for (const v of input.versions) {
        const owner = versionNode.get(v.id);
        if (!owner || quarantined.has(owner)) throw stale();
        cover(versionCover, v.id);
      }
      for (const v of versionRows) if (quarantined.has(v.nodeId)) cover(versionCover, v.id);
      if (versionCover.size !== versionRows.length) throw stale();

      const shareNode = new Map(shareRows.map((r) => [r.share.id, r.share.nodeId]));
      const shareCover = new Set<string>();
      for (const sh of [...input.shares.map((x) => x.id), ...input.dropShares]) {
        const owner = shareNode.get(sh);
        if (!owner || quarantined.has(owner)) throw stale();
        cover(shareCover, sh);
      }
      for (const r of shareRows) {
        if (quarantined.has(r.share.nodeId)) cover(shareCover, r.share.id);
      }
      if (shareCover.size !== shareRows.length) throw stale();

      // Enlaces y solicitudes (change 11): cada uno se mantiene, se descarta o es de un nodo en
      // cuarentena (se borra con él).
      const linkNode = new Map(linkRows.map((l) => [l.id, l.nodeId]));
      const linkCover = new Set<string>();
      for (const id of [...input.links.map((x) => x.id), ...input.dropLinks]) {
        const owner = linkNode.get(id);
        if (!owner || quarantined.has(owner)) throw stale();
        cover(linkCover, id);
      }
      for (const l of linkRows) if (quarantined.has(l.nodeId)) cover(linkCover, l.id);
      if (linkCover.size !== linkRows.length) throw stale();
      const requestFolder = new Map(requestRows.map((r) => [r.id, r.folderId]));
      const requestCover = new Set<string>();
      for (const id of [...input.requests.map((x) => x.id), ...input.dropRequests]) {
        const owner = requestFolder.get(id);
        if (!owner || quarantined.has(owner)) throw stale();
        cover(requestCover, id);
      }
      for (const r of requestRows) if (quarantined.has(r.folderId)) cover(requestCover, r.id);
      if (requestCover.size !== requestRows.length) throw stale();

      // Grants que no se re-sellan (o de destinatarios sin identidad, fuera del plan): fuera.
      const keep = input.shares.map((x) => x.id);
      const allIds = [...current.keys()];
      for (let i = 0; i < allIds.length; i += 1000) {
        const batch = inArray(shares.nodeId, allIds.slice(i, i + 1000));
        await tx
          .delete(shares)
          .where(keep.length > 0 ? and(batch, notInArray(shares.id, keep)) : batch);
      }
      const B = 500;
      for (let i = 0; i < input.nodes.length; i += B) {
        const rows = input.nodes
          .slice(i, i + B)
          .map(
            (n) =>
              sql`(${n.id}::uuid, ${Buffer.from(n.wrappedKey)}::bytea, ${Buffer.from(n.encMeta)}::bytea)`,
          );
        // Todo nodo rotado queda envuelto por su padre (los archivos de solicitudes sin aceptar
        // quedan aceptados con la NK nueva de su carpeta).
        await tx.execute(sql`
          update nodes as n
             set wrapped_key = v.wk, enc_meta = v.em, key_epoch = n.key_epoch + 1,
                 wrap_kind = 'parent', wrap_ref = null,
                 change_seq = nextval('node_change_seq')
            from (values ${sql.join(rows, sql`, `)}) as v(id, wk, em)
           where n.id = v.id`);
      }
      for (let i = 0; i < input.versions.length; i += B) {
        const rows = input.versions
          .slice(i, i + B)
          .map((v) => sql`(${v.id}::uuid, ${Buffer.from(v.wrappedCvk)}::bytea)`);
        await tx.execute(sql`
          update file_versions as f set wrapped_cvk = v.wc
            from (values ${sql.join(rows, sql`, `)}) as v(id, wc)
           where f.id = v.id`);
      }
      const now = new Date(this.now()).toISOString();
      for (let i = 0; i < input.shares.length; i += B) {
        const rows = input.shares
          .slice(i, i + B)
          .map(
            (s) =>
              sql`(${s.id}::uuid, ${Buffer.from(s.sealedKey)}::bytea, ${Buffer.from(s.signature)}::bytea)`,
          );
        await tx.execute(sql`
          update shares as s
             set sealed_key = v.sk, signature = v.sg, key_epoch = n.key_epoch,
                 updated_at = ${now}::timestamptz
            from (values ${sql.join(rows, sql`, `)}) as v(id, sk, sg), nodes n
           where s.id = v.id and n.id = s.node_id`);
      }
      const keptLinks = input.links.map((x) => x.id);
      const keptRequests = input.requests.map((x) => x.id);
      const goneLinks = linkRows.filter((l) => !keptLinks.includes(l.id)).map((l) => l.id);
      const goneRequests = requestRows.filter((r) => !keptRequests.includes(r.id)).map((r) => r.id);
      for (let i = 0; i < goneLinks.length; i += 1000) {
        await tx.delete(links).where(inArray(links.id, goneLinks.slice(i, i + 1000)));
      }
      for (let i = 0; i < goneRequests.length; i += 1000) {
        await tx
          .delete(fileRequests)
          .where(inArray(fileRequests.id, goneRequests.slice(i, i + 1000)));
      }
      for (let i = 0; i < input.links.length; i += B) {
        const rows = input.links
          .slice(i, i + B)
          .map(
            (l) =>
              sql`(${l.id}::uuid, ${Buffer.from(l.wrappedNk)}::bytea, ${Buffer.from(l.ownerCopy)}::bytea)`,
          );
        await tx.execute(sql`
          update links as l
             set wrapped_nk = v.wn, owner_copy = v.oc, key_epoch = n.key_epoch,
                 updated_at = ${now}::timestamptz
            from (values ${sql.join(rows, sql`, `)}) as v(id, wn, oc), nodes n
           where l.id = v.id and n.id = l.node_id`);
      }
      for (let i = 0; i < input.requests.length; i += B) {
        const rows = input.requests
          .slice(i, i + B)
          .map((r) => sql`(${r.id}::uuid, ${Buffer.from(r.ownerKey)}::bytea)`);
        await tx.execute(sql`
          update file_requests as r
             set owner_key = v.ok, key_epoch = n.key_epoch
            from (values ${sql.join(rows, sql`, `)}) as v(id, ok), nodes n
           where r.id = v.id and n.id = r.folder_id`);
      }
      if (input.quarantine.length > 0) {
        // A la papelera, bajo la raíz del dueño (fuera del subárbol compartido), con su NK antigua.
        const [ownerRoot] = await tx
          .select({ id: nodes.id })
          .from(nodes)
          .where(and(eq(nodes.ownerId, ownerId), sql`${nodes.parentId} is null`))
          .limit(1);
        if (!ownerRoot) throw new HttpError(409, 'conflict');
        for (const q of input.quarantine) {
          await tx
            .update(nodes)
            .set({
              parentId: ownerRoot.id,
              ...(q.wrappedKey ? { wrappedKey: Buffer.from(q.wrappedKey) } : {}),
              trashedAt: sql`coalesce(${nodes.trashedAt}, ${now}::timestamptz)`,
              trashedBy: sql`case when ${nodes.trashedAt} is null then ${ownerId}::uuid else ${nodes.trashedBy} end`,
              changeSeq: nextSeq as never,
            })
            .where(eq(nodes.id, q.id));
        }
      }
      for (let i = 0; i < allIds.length; i += 1000) {
        await tx
          .delete(pendingRotations)
          .where(inArray(pendingRotations.nodeId, allIds.slice(i, i + 1000)));
      }
      const [row] = await tx.select().from(nodes).where(eq(nodes.id, root.id)).limit(1);
      return {
        node: row!,
        nodes: input.nodes.length,
        versions: input.versions.length,
        quarantined: input.quarantine.length,
        dropped: input.dropShares.length,
        links: input.links.length,
        droppedLinks: goneLinks.length,
        requests: input.requests.length,
        droppedRequests: goneRequests.length,
      };
    });
  }

  // --- Llavero (enc_prefs) ---------------------------------------------------------------------

  async getPrefs(user: Pick<UserRow, 'id'>) {
    const [row] = await this.db
      .select({ encPrefs: users.encPrefs, version: users.prefsVersion })
      .from(users)
      .where(eq(users.id, user.id))
      .limit(1);
    return row ?? { encPrefs: null, version: 0 };
  }

  async putPrefs(userId: string, encPrefs: Uint8Array, expectedVersion: number) {
    const rows = await this.db
      .update(users)
      .set({ encPrefs: Buffer.from(encPrefs), prefsVersion: sql`${users.prefsVersion} + 1` })
      .where(and(eq(users.id, userId), eq(users.prefsVersion, expectedVersion)))
      .returning({ version: users.prefsVersion });
    if (rows.length !== 1) throw new HttpError(409, 'conflict');
    return { version: rows[0]!.version };
  }
}

/**
 * Change 17: un subárbol con nodos importados sin aceptar no se rota (sus NK no las envuelve el
 * padre); el navegador del admin los acepta antes y reintenta.
 */
function assertNoPendingImport(rows: { wrapKind: string }[]): void {
  if (rows.some((n) => n.wrapKind === 'sealed_import')) throw new HttpError(409, 'import_pending');
}
