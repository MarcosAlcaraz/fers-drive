import type {
  createFolderRequestSchema,
  restoreNodeRequestSchema,
  updateNodeRequestSchema,
} from '@fers-drive/shared';
import { and, asc, count, eq, gt, inArray, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from './db/client.js';
import {
  fileVersions,
  links,
  nodeTombstones,
  nodes,
  pendingRotations,
  shares,
  stars,
} from './db/schema.js';
import { HttpError } from './http.js';
import type { StorageService, Tx } from './storage/service.js';

export type Db = Database | Tx;
export type NodeRow = typeof nodes.$inferSelect;

/**
 * Límites del árbol. `maxDepth` (profundidad de un nodo: la raíz es 0) se aplica al crear, mover
 * y restaurar; `maxNodesPerUser` al crear.
 */
export interface TreeLimits {
  maxDepth: number;
  maxNodesPerUser: number;
}
export const DEFAULT_TREE_LIMITS: TreeLimits = { maxDepth: 256, maxNodesPerUser: 200_000 };

/**
 * Tope de seguridad de los recorridos recursivos, independiente del límite configurable (que
 * puede bajarse con árboles ya creados). Alcanzarlo o encontrar un ciclo es un error de
 * integridad: el recorrido falla en lugar de truncar en silencio.
 */
const WALK_CAP = 10_000;

export class TreeIntegrityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TreeIntegrityError';
  }
}

export const nextSeq = sql`nextval('node_change_seq')`;

// --- Comprobación de acceso centralizada -----------------------------------------------------------

/**
 * Tipos de acceso (change 10):
 * - `read`: ver, descargar, destacar (propietario, lector o editor).
 * - `write`: cambiar el nodo o su contenido (renombrar, crear dentro, versión nueva, restaurar
 *   versión): propietario o editor.
 * - `structure`: sacar el nodo de su sitio (mover, papelera): propietario, o editor con un grant de
 *   editor sobre un ancestro **estricto** del nodo (un editor no puede tirar ni mover la raíz de lo
 *   que se le compartió).
 * - `owner`: solo el propietario (compartir, rotar, papelera, purga, eliminar versiones).
 */
export type Access = 'read' | 'write' | 'structure' | 'owner';
export type Role = 'owner' | 'editor' | 'reader';

export interface AccessInfo {
  role: Role;
  /** Cadena nodo → raíz (solo para no propietarios; vacía para el propietario). */
  chain: { id: string; trashed: boolean }[];
  /** Grants del usuario en la cadena: nodo → rol (solo no propietarios). */
  grants: Map<string, 'reader' | 'editor'>;
}

/**
 * Rol efectivo de `userId` sobre un nodo, o null si no tiene acceso. El propietario siempre; otro
 * usuario, si tiene un grant en el nodo o en un ancestro (el mayor de ellos) y ni el nodo ni ningún
 * ancestro está en la papelera (lo que se borra en un árbol compartido va a la papelera del dueño y
 * deja de verse).
 */
export async function accessInfo(
  db: Db,
  userId: string,
  node: Pick<NodeRow, 'id' | 'ownerId'>,
): Promise<AccessInfo | null> {
  if (node.ownerId === userId) return { role: 'owner', chain: [], grants: new Map() };
  const chain = await ancestors(db, node.id);
  if (chain.length === 0 || chain.some((a) => a.trashed)) return null;
  const rows = await db
    .select({ nodeId: shares.nodeId, role: shares.role })
    .from(shares)
    .where(
      and(
        eq(shares.granteeId, userId),
        eq(shares.ownerId, node.ownerId),
        inArray(
          shares.nodeId,
          chain.map((a) => a.id),
        ),
      ),
    );
  if (rows.length === 0) return null;
  const grants = new Map(rows.map((r) => [r.nodeId, r.role] as const));
  const role = rows.some((r) => r.role === 'editor') ? 'editor' : 'reader';
  return { role, chain, grants };
}

/** ¿El acceso concedido por `info` basta para `access`? */
function allows(info: AccessInfo, nodeId: string, access: Access): boolean {
  if (info.role === 'owner') return true;
  switch (access) {
    case 'read':
      return true;
    case 'write':
      return info.role === 'editor';
    case 'structure':
      return [...info.grants].some(([id, role]) => role === 'editor' && id !== nodeId);
    case 'owner':
      return false;
  }
}

/**
 * Carga un nodo si el usuario puede acceder a él. Un nodo inexistente, uno ajeno sin grant o uno
 * compartido pero en la papelera dan el mismo 404 (no se revela su existencia). Quien puede verlo
 * pero no tiene permiso para la operación recibe 403 `forbidden`.
 */
export async function loadAccessible(
  db: Db,
  userId: string,
  nodeId: string,
  access: Access,
  opts: { forUpdate?: boolean } = {},
): Promise<NodeRow & { role: Role; access: AccessInfo }> {
  const query = db.select().from(nodes).where(eq(nodes.id, nodeId)).limit(1);
  const [node] = opts.forUpdate ? await query.for('update') : await query;
  if (!node) throw new HttpError(404, 'not_found');
  const info = await accessInfo(db, userId, node);
  if (!info) throw new HttpError(404, 'not_found');
  if (!allows(info, node.id, access)) throw new HttpError(403, 'forbidden');
  // Revocación a medias (B5): mientras el dueño no rote las claves, nadie más que él escribe en
  // ese subárbol (lo escrito ahora quedaría envuelto con NK que el revocado conoce).
  if (info.role !== 'owner' && (access === 'write' || access === 'structure')) {
    const pending = await db
      .select({ nodeId: pendingRotations.nodeId })
      .from(pendingRotations)
      .where(
        inArray(
          pendingRotations.nodeId,
          info.chain.map((a) => a.id),
        ),
      )
      .limit(1);
    if (pending.length > 0) throw new HttpError(409, 'rotation_pending');
  }
  return Object.assign(node, { role: info.role, access: info });
}

export async function canRead(db: Db, userId: string, nodeId: string): Promise<boolean> {
  return loadAccessible(db, userId, nodeId, 'read').then(
    () => true,
    () => false,
  );
}

export async function canWrite(db: Db, userId: string, nodeId: string): Promise<boolean> {
  return loadAccessible(db, userId, nodeId, 'write').then(
    () => true,
    () => false,
  );
}

/**
 * `409 stale_key` si el epoch enviado no es el vigente del nodo. Es opcional solo mientras el nodo
 * nunca se rotó (epoch 0, compatibilidad con clientes anteriores): tras una rotación es obligatorio
 * (B4), para que nada se envuelva con una NK de antes de revocar.
 */
export function assertEpoch(node: Pick<NodeRow, 'keyEpoch'>, expected: number | undefined): void {
  if (expected === undefined ? node.keyEpoch > 0 : expected !== node.keyEpoch) {
    throw new HttpError(409, 'stale_key');
  }
}

/**
 * Destinatarios con un grant en el nodo o en un ancestro (sin mirar la papelera), y los enlaces
 * públicos que lo alcanzan (`link:<id>`, change 11): quien tiene la URL también conoce la NK.
 */
async function granteesOver(tx: Db, nodeId: string): Promise<Set<string>> {
  const chain = await ancestors(tx, nodeId);
  if (chain.length === 0) return new Set();
  const ids = chain.map((a) => a.id);
  const rows = await tx
    .select({ granteeId: shares.granteeId })
    .from(shares)
    .where(inArray(shares.nodeId, ids));
  const linkRows = await tx.select({ id: links.id }).from(links).where(inArray(links.nodeId, ids));
  return new Set([...rows.map((r) => r.granteeId), ...linkRows.map((l) => `link:${l.id}`)]);
}

/**
 * Mover o restaurar a otro sitio puede dejar fuera a alguien que tenía acceso heredado (M2): sus
 * NK viejas seguirían abriendo lo que se añada. Si es así, el nodo queda con rotación pendiente.
 */
async function markRotationIfAccessLost(
  tx: Tx,
  node: Pick<NodeRow, 'id' | 'ownerId'>,
  before: Set<string>,
): Promise<boolean> {
  if (before.size === 0) return false;
  const after = await granteesOver(tx, node.id);
  if ([...before].every((g) => after.has(g))) return false;
  await tx
    .insert(pendingRotations)
    .values({ nodeId: node.id, ownerId: node.ownerId })
    .onConflictDoNothing();
  return true;
}

// --- Utilidades de árbol ---------------------------------------------------------------------------

/**
 * Serializa los cambios estructurales de un propietario (crear, mover, papelera, borrar): con el
 * bloqueo, la comprobación de ciclos no tiene carreras y las secuencias de un mismo propietario
 * se confirman en orden. Toda escritura en `nodes`, `file_versions` o `node_tombstones` de un
 * propietario (incluidas las subidas del 05 y el reinicio de cuenta) MUST tomar este bloqueo.
 */
export async function lockOwner(tx: Tx, ownerId: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${ownerId}::text, 4))`);
}

/**
 * Cadena desde el nodo hasta la raíz (incluido el propio nodo, profundidad relativa 0). Lleva la
 * ruta recorrida para detectar ciclos; si no llega a una raíz (ciclo o tope), lanza.
 */
export async function ancestors(
  db: Db,
  nodeId: string,
): Promise<{ id: string; trashed: boolean }[]> {
  const rows = await db.execute<{
    id: string;
    parent_id: string | null;
    trashed: boolean;
    cyc: boolean;
  }>(sql`
    with recursive anc(id, parent_id, trashed, depth, path, cyc) as (
      select id, parent_id, trashed_at is not null, 0, array[id], false from nodes where id = ${nodeId}
      union all
      select n.id, n.parent_id, n.trashed_at is not null, a.depth + 1, a.path || n.id, n.id = any(a.path)
        from nodes n join anc a on n.id = a.parent_id
        where not a.cyc and a.depth < ${WALK_CAP}
    )
    select id, parent_id, trashed, cyc from anc order by depth`);
  const chain = [...rows];
  const top = chain[chain.length - 1];
  if (chain.length === 0) return [];
  if (chain.some((r) => r.cyc) || top!.parent_id !== null) {
    throw new TreeIntegrityError('ancestor walk did not reach a root');
  }
  return chain.map((r) => ({ id: r.id, trashed: r.trashed }));
}

/** ¿El nodo o alguno de sus ancestros está en la papelera? */
export async function effectivelyTrashed(db: Db, nodeId: string): Promise<boolean> {
  return (await ancestors(db, nodeId)).some((a) => a.trashed);
}

/**
 * Subárbol completo (incluido el nodo) con la altura relativa de cada nodo. Falla ante un ciclo o
 * si alcanza el tope: nunca devuelve un subárbol parcial.
 */
export async function subtree(db: Db, nodeId: string): Promise<{ ids: string[]; height: number }> {
  const rows = await db.execute<{ id: string; depth: number; cyc: boolean }>(sql`
    with recursive sub(id, depth, path, cyc) as (
      select id, 0, array[id], false from nodes where id = ${nodeId}
      union all
      select n.id, s.depth + 1, s.path || n.id, n.id = any(s.path)
        from nodes n join sub s on n.parent_id = s.id
        where not s.cyc and s.depth < ${WALK_CAP}
    )
    select id, depth, cyc from sub`);
  let height = 0;
  for (const r of rows) {
    if (r.cyc || r.depth >= WALK_CAP) throw new TreeIntegrityError('subtree walk is incomplete');
    height = Math.max(height, r.depth);
  }
  return { ids: rows.map((r) => r.id), height };
}

/** Código del 409 para un nodo sin aceptar: de una importación del admin o de una solicitud. */
export function pendingCode(node: { wrapKind: string }): 'import_pending' | 'request_pending' {
  return node.wrapKind === 'sealed_import' ? 'import_pending' : 'request_pending';
}

/** Rechaza ids ya usados por un nodo o por una lápida (un id borrado no se reutiliza). */
async function assertIdUnused(tx: Tx, id: string): Promise<void> {
  const [tomb] = await tx
    .select({ id: nodeTombstones.nodeId })
    .from(nodeTombstones)
    .where(eq(nodeTombstones.nodeId, id))
    .limit(1);
  if (tomb) throw new HttpError(409, 'conflict');
}

const isRoot = (node: NodeRow) => node.parentId === null;

/**
 * Comprueba un destino de mover/restaurar: carpeta visible y escribible, mismo dueño, no en la
 * papelera, sin ciclo y sin pasar de la profundidad máxima (profundidad del destino + 1 + altura
 * del subárbol). Un no propietario (editor, change 10) solo mueve dentro del árbol compartido: debe
 * existir un grant de editor suyo sobre un ancestro estricto del nodo que también sea ancestro (o el
 * propio) destino. Nunca se mueve a otro dueño: para eso está copiar.
 */
async function checkDestination(
  tx: Tx,
  userId: string,
  node: NodeRow & { access?: AccessInfo },
  parentId: string,
  limits: TreeLimits,
  parentKeyEpoch?: number,
) {
  const dest = await loadAccessible(tx, userId, parentId, 'write');
  if (dest.type !== 'folder') throw new HttpError(409, 'conflict');
  if (dest.wrapKind !== 'parent' && dest.wrapKind !== 'master') {
    throw new HttpError(409, 'import_pending');
  }
  if (dest.ownerId !== node.ownerId) throw new HttpError(409, 'conflict');
  assertEpoch(dest, parentKeyEpoch);
  if (node.ownerId !== userId) {
    const destChain = new Set((await ancestors(tx, dest.id)).map((a) => a.id));
    const grants = node.access?.grants ?? new Map<string, string>();
    const common = [...grants].some(
      ([id, role]) => role === 'editor' && id !== node.id && destChain.has(id),
    );
    if (!common) throw new HttpError(403, 'forbidden');
  }
  const chain = await ancestors(tx, dest.id);
  if (chain.some((a) => a.id === node.id)) throw new HttpError(409, 'cycle');
  if (chain.some((a) => a.trashed)) throw new HttpError(409, 'trashed');
  const { height } = await subtree(tx, node.id);
  if (chain.length - 1 + 1 + height > limits.maxDepth) throw new HttpError(409, 'too_deep');
  return dest;
}

// --- Operaciones -----------------------------------------------------------------------------------

/**
 * Comprobaciones comunes para crear un hijo de `parentId` (carpeta o archivo) dentro de `tx`:
 * padre visible y escribible, bloqueo del propietario, padre carpeta y fuera de la papelera,
 * profundidad, número de nodos del propietario e id no usado por una lápida. Devuelve el padre.
 */
export async function prepareChild(
  tx: Tx,
  userId: string,
  parentId: string,
  childId: string,
  limits: TreeLimits,
  parentKeyEpoch?: number,
): Promise<NodeRow> {
  const visible = await loadAccessible(tx, userId, parentId, 'write');
  await lockOwner(tx, visible.ownerId);
  // Recargar tras el bloqueo: el padre pudo borrarse mientras esperábamos (404, no un 500 de FK).
  const parent = await loadAccessible(tx, userId, parentId, 'write', { forUpdate: true });
  if (parent.type !== 'folder') throw new HttpError(409, 'conflict');
  // Una carpeta importada sin aceptar (change 17): su NK la eligió el servidor; nada nuevo se
  // envuelve con ella hasta aceptarla.
  if (parent.wrapKind !== 'parent' && parent.wrapKind !== 'master') {
    throw new HttpError(409, 'import_pending');
  }
  assertEpoch(parent, parentKeyEpoch);
  const chain = await ancestors(tx, parent.id);
  if (chain.some((a) => a.trashed)) throw new HttpError(409, 'trashed');
  if (chain.length > limits.maxDepth) throw new HttpError(409, 'too_deep');
  const [{ n }] = (await tx
    .select({ n: count() })
    .from(nodes)
    .where(eq(nodes.ownerId, parent.ownerId))) as [{ n: number }];
  if (Number(n) >= limits.maxNodesPerUser) throw new HttpError(409, 'node_limit');
  await assertIdUnused(tx, childId);
  return parent;
}

/** Inserta un nodo hijo; un id ya usado (de quien sea) es un 409, nunca una sobrescritura. */
export async function insertChild(
  tx: Tx,
  parent: NodeRow,
  input: { id: string; type: 'folder' | 'file'; encMeta: Uint8Array; wrappedKey: Uint8Array },
): Promise<NodeRow> {
  const inserted = await tx
    .insert(nodes)
    .values({
      id: input.id,
      ownerId: parent.ownerId,
      parentId: parent.id,
      type: input.type,
      encMeta: Buffer.from(input.encMeta),
      wrappedKey: Buffer.from(input.wrappedKey),
      wrapKind: 'parent',
      keyEpoch: 0,
    })
    .onConflictDoNothing()
    .returning();
  if (inserted.length !== 1) throw new HttpError(409, 'conflict');
  return inserted[0]!;
}

export async function createFolder(
  db: Database,
  userId: string,
  input: z.output<typeof createFolderRequestSchema>,
  limits: TreeLimits = DEFAULT_TREE_LIMITS,
): Promise<NodeRow> {
  return db.transaction(async (tx) => {
    const parent = await prepareChild(
      tx,
      userId,
      input.parentId,
      input.id,
      limits,
      input.parentKeyEpoch,
    );
    return insertChild(tx, parent, { ...input, type: 'folder' });
  });
}

export async function updateNode(
  db: Database,
  userId: string,
  nodeId: string,
  input: z.output<typeof updateNodeRequestSchema>,
  limits: TreeLimits = DEFAULT_TREE_LIMITS,
): Promise<NodeRow> {
  return db.transaction(async (tx) => {
    // Mover saca el nodo de su sitio (`structure`); renombrar solo lo cambia (`write`).
    const access: Access = input.parentId !== undefined ? 'structure' : 'write';
    const visible = await loadAccessible(tx, userId, nodeId, access);
    await lockOwner(tx, visible.ownerId);
    const node = await loadAccessible(tx, userId, nodeId, access, { forUpdate: true });
    if (isRoot(node)) throw new HttpError(403, 'forbidden');
    if (await effectivelyTrashed(tx, node.id)) throw new HttpError(409, 'trashed');
    assertEpoch(node, input.keyEpoch);
    const set: Partial<typeof nodes.$inferInsert> = {
      updatedAt: new Date(),
      changeSeq: nextSeq as never,
    };
    // Un archivo de solicitud sin aceptar no se renombra ni se mueve: su NK la eligió el remitente
    // (o el servidor) y lo escrito con ella lo leería él. Primero se acepta (`adopt`, NK nueva).
    if (node.wrapKind !== 'parent' && (input.encMeta || input.parentId !== undefined)) {
      throw new HttpError(409, pendingCode(node));
    }
    if (input.encMeta) set.encMeta = Buffer.from(input.encMeta);
    if (input.parentId !== undefined) {
      // La NK se re-envolvió para `expectedParentId` → nuevo padre; si el nodo ya se movió a otro
      // sitio, el cliente trabaja con datos viejos.
      if (node.parentId !== input.expectedParentId) throw new HttpError(409, 'conflict');
      await checkDestination(tx, userId, node, input.parentId, limits, input.parentKeyEpoch);
      set.parentId = input.parentId;
      set.wrappedKey = Buffer.from(input.wrappedKey!);
    }
    const before =
      input.parentId !== undefined ? await granteesOver(tx, node.id) : new Set<string>();
    const [row] = await tx.update(nodes).set(set).where(eq(nodes.id, node.id)).returning();
    await markRotationIfAccessLost(tx, row!, before);
    return row!;
  });
}

export async function setStar(db: Database, userId: string, nodeId: string, starred: boolean) {
  await db.transaction(async (tx) => {
    const node = await loadAccessible(tx, userId, nodeId, 'read');
    await lockOwner(tx, node.ownerId);
    const changed = starred
      ? await tx.insert(stars).values({ userId, nodeId }).onConflictDoNothing().returning()
      : await tx
          .delete(stars)
          .where(and(eq(stars.userId, userId), eq(stars.nodeId, nodeId)))
          .returning();
    // El destacado viaja en /api/sync del propietario: el nodo toma una secuencia nueva. Lo que
    // destaca otro usuario solo le afecta a él (lo compartido se relee entero): no toca el nodo
    // del dueño (B6).
    if (changed.length > 0 && node.ownerId === userId) {
      await tx
        .update(nodes)
        .set({ changeSeq: nextSeq as never })
        .where(eq(nodes.id, nodeId));
    }
  });
}

export async function trashNode(
  db: Database,
  userId: string,
  nodeId: string,
  now: number = Date.now(),
): Promise<NodeRow> {
  return db.transaction(async (tx) => {
    // Un editor puede tirar a la papelera (del dueño) lo que cuelga de su carpeta compartida.
    const visible = await loadAccessible(tx, userId, nodeId, 'structure');
    await lockOwner(tx, visible.ownerId);
    const node = await loadAccessible(tx, userId, nodeId, 'structure', { forUpdate: true });
    if (isRoot(node)) throw new HttpError(403, 'forbidden');
    if (node.trashedAt) return node;
    if (await effectivelyTrashed(tx, node.id)) throw new HttpError(409, 'trashed');
    const [row] = await tx
      .update(nodes)
      .set({
        // Con el reloj de la app: la purga del 07 cuenta los días desde aquí.
        trashedAt: new Date(now),
        trashedBy: userId,
        updatedAt: new Date(now),
        changeSeq: nextSeq as never,
      })
      .where(eq(nodes.id, node.id))
      .returning();
    return row!;
  });
}

/**
 * Restaura un nodo puesto directamente en la papelera. Si su padre (o un ancestro) sigue en la
 * papelera, el cliente debe restaurarlo en otra carpeta (la raíz) enviando la NK re-envuelta
 * para ella; sin eso, `parent_unavailable`.
 */
export async function restoreNode(
  db: Database,
  userId: string,
  nodeId: string,
  input: z.output<typeof restoreNodeRequestSchema>,
  limits: TreeLimits = DEFAULT_TREE_LIMITS,
): Promise<NodeRow> {
  return db.transaction(async (tx) => {
    // La papelera es del propietario (los demás no ven lo que hay en ella).
    const visible = await loadAccessible(tx, userId, nodeId, 'owner');
    await lockOwner(tx, visible.ownerId);
    const node = await loadAccessible(tx, userId, nodeId, 'owner', { forUpdate: true });
    if (!node.trashedAt) throw new HttpError(409, 'not_trashed');
    assertEpoch(node, input.keyEpoch);
    const set: Partial<typeof nodes.$inferInsert> = {
      trashedAt: null,
      trashedBy: null,
      updatedAt: new Date(),
      changeSeq: nextSeq as never,
    };
    if (input.parentId !== undefined) {
      // Sin aceptar: se restaura en su carpeta (o se acepta primero), nunca se re-envuelve aquí.
      if (node.wrapKind !== 'parent') throw new HttpError(409, pendingCode(node));
      await checkDestination(tx, userId, node, input.parentId, limits, input.parentKeyEpoch);
      set.parentId = input.parentId;
      set.wrappedKey = Buffer.from(input.wrappedKey!);
    } else if (node.parentId === null || (await effectivelyTrashed(tx, node.parentId))) {
      throw new HttpError(409, 'parent_unavailable');
    }
    const before =
      input.parentId !== undefined ? await granteesOver(tx, node.id) : new Set<string>();
    const [row] = await tx.update(nodes).set(set).where(eq(nodes.id, node.id)).returning();
    await markRotationIfAccessLost(tx, row!, before);
    return row!;
  });
}

/**
 * Borrado definitivo (solo desde la papelera): borra el subárbol, deja lápidas para la
 * sincronización y encola el borrado físico de los blobs de todas sus versiones.
 */
export async function purgeNode(
  db: Database,
  storage: StorageService,
  userId: string,
  nodeId: string,
): Promise<{ nodes: number; blobs: number }> {
  return db.transaction(async (tx) => {
    const visible = await loadAccessible(tx, userId, nodeId, 'owner');
    await lockOwner(tx, visible.ownerId);
    const node = await loadAccessible(tx, userId, nodeId, 'owner', { forUpdate: true });
    if (!node.trashedAt) throw new HttpError(409, 'not_trashed');
    return purgeSubtree(tx, storage, node);
  });
}

/**
 * Borra un nodo y su subárbol con lápidas y encola los blobs de todas sus versiones. El llamador
 * ya comprobó permisos y tiene el bloqueo del propietario y la fila bloqueada (purga manual o
 * purga automática de la papelera, change 07).
 */
export async function purgeSubtree(
  tx: Tx,
  storage: StorageService,
  node: Pick<NodeRow, 'id' | 'ownerId'>,
): Promise<{ nodes: number; blobs: number }> {
  // Subárbol completo (falla antes que truncar): el DELETE en cascada borra todo, así que cada
  // nodo debe dejar su lápida y cada versión su blob en la cola.
  const { ids } = await subtree(tx, node.id);
  let blobs = 0;
  for (let i = 0; i < ids.length; i += 1000) {
    const batch = ids.slice(i, i + 1000);
    const versions = await tx
      .select({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId })
      .from(fileVersions)
      .where(inArray(fileVersions.nodeId, batch));
    await storage.enqueueVersionBlobs(tx, versions);
    blobs += versions.length;
    await tx
      .insert(nodeTombstones)
      .values(batch.map((id) => ({ nodeId: id, ownerId: node.ownerId })))
      .onConflictDoUpdate({
        target: nodeTombstones.nodeId,
        set: { changeSeq: nextSeq as never, deletedAt: new Date(), ownerId: node.ownerId },
      });
  }
  await tx.delete(nodes).where(eq(nodes.id, node.id));
  return { nodes: ids.length, blobs };
}

// --- Lecturas ---------------------------------------------------------------------------------------

export interface SyncPage {
  nodes: (NodeRow & { starred: boolean; shared: boolean })[];
  tombstones: { id: string; changeSeq: number }[];
  nextSince: number;
  hasMore: boolean;
}

/**
 * Cambios visibles para el usuario posteriores a `since`, en orden de secuencia: nodos (alta o
 * cambio) y lápidas (borrado definitivo). Hoy, los nodos de su propiedad.
 */
export async function syncPage(
  db: Db,
  userId: string,
  since: number,
  limit: number,
): Promise<SyncPage> {
  const nodeRows = await db
    .select({
      node: nodes,
      starred: sql<boolean>`${stars.userId} is not null`,
      shared: sql<boolean>`(exists (select 1 from ${shares} where ${shares.nodeId} = ${nodes.id}) or exists (select 1 from ${links} where ${links.nodeId} = ${nodes.id}))`,
    })
    .from(nodes)
    .leftJoin(stars, and(eq(stars.nodeId, nodes.id), eq(stars.userId, userId)))
    .where(and(eq(nodes.ownerId, userId), gt(nodes.changeSeq, since)))
    .orderBy(asc(nodes.changeSeq))
    .limit(limit + 1);
  const tombRows = await db
    .select({ id: nodeTombstones.nodeId, changeSeq: nodeTombstones.changeSeq })
    .from(nodeTombstones)
    .where(and(eq(nodeTombstones.ownerId, userId), gt(nodeTombstones.changeSeq, since)))
    .orderBy(asc(nodeTombstones.changeSeq))
    .limit(limit + 1);
  type Item = {
    seq: number;
    node?: NodeRow & { starred: boolean; shared: boolean };
    tomb?: { id: string; changeSeq: number };
  };
  const items: Item[] = [
    ...nodeRows.map((r) => ({
      seq: r.node.changeSeq,
      node: { ...r.node, starred: Boolean(r.starred), shared: Boolean(r.shared) },
    })),
    ...tombRows.map((t) => ({ seq: t.changeSeq, tomb: t })),
  ].sort((a, b) => a.seq - b.seq);
  const page = items.slice(0, limit);
  return {
    nodes: page.flatMap((i) => (i.node ? [i.node] : [])),
    tombstones: page.flatMap((i) => (i.tomb ? [i.tomb] : [])),
    nextSince: page.length > 0 ? page[page.length - 1]!.seq : since,
    hasMore: items.length > limit,
  };
}

export async function listVersions(db: Db, userId: string, nodeId: string) {
  const node = await loadAccessible(db, userId, nodeId, 'read');
  const rows = await db
    .select()
    .from(fileVersions)
    .where(and(eq(fileVersions.nodeId, node.id), eq(fileVersions.status, 'complete')))
    .orderBy(sql`${fileVersions.createdAt} desc`);
  return { node, rows };
}

/** Versión completa legible por el usuario (404 uniforme si no existe, no es suya o no terminó). */
export async function loadReadableVersion(db: Db, userId: string, versionId: string) {
  const [row] = await db
    .select({ version: fileVersions, id: nodes.id, ownerId: nodes.ownerId })
    .from(fileVersions)
    .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
    .where(eq(fileVersions.id, versionId))
    .limit(1);
  if (!row || row.version.status !== 'complete' || !(await accessInfo(db, userId, row))) {
    throw new HttpError(404, 'not_found');
  }
  return row.version;
}
