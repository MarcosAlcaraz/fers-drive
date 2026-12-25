import { createHash, createHmac, hkdfSync, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  type createLinkRequestSchema,
  type updateLinkRequestSchema,
  fromBase64Url,
  toBase64Url,
} from '@fers-drive/shared';
import { and, asc, eq, gt, inArray, isNull, lt, or, sql } from 'drizzle-orm';
import type { z } from 'zod';
import type { Database } from './db/client.js';
import { derivativeKinds } from './derivatives.js';
import { fileVersions, links, nodes, pendingRotations } from './db/schema.js';
import { HttpError } from './http.js';
import type { Tx } from './storage/service.js';
import { ancestors, effectivelyTrashed, loadAccessible, lockOwner, nextSeq } from './tree.js';

export type LinkRow = typeof links.$inferSelect;

/** Vida del token de acceso de un visitante (se pide otro al caducar, con el mismo secreto). */
export const LINK_TOKEN_MS = 2 * 3600_000;
const TOKEN_BYTES = 8 + 16 + 32;
/** Sesiones de visitante recordadas para contar descargas (memoria acotada). */
const MAX_TRACKED_SESSIONS = 50_000;

const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest();

/** Nodos máximos que expone un enlace si no se configura `FD_LINK_MAX_NODES` (D-033). */
export const DEFAULT_LINK_MAX_NODES = 20_000;

/**
 * Ids del subárbol (sin papelera) de un nodo, como mucho `max + 1`: el CTE recursivo sin ORDER BY
 * se evalúa perezosamente y el LIMIT corta el recorrido. Más de `max` filas = demasiado grande.
 */
async function subtreeIds(
  db: Pick<Database, 'execute'>,
  rootId: string,
  max: number,
): Promise<string[]> {
  const rows = await db.execute<{ id: string }>(sql`
    with recursive sub(id, depth) as (
      select id, 0 from nodes where id = ${rootId} and trashed_at is null
      union all
      select n.id, s.depth + 1 from nodes n join sub s on n.parent_id = s.id
       where n.trashed_at is null and s.depth < 10000
    )
    select id from sub limit ${max + 1}`);
  return [...rows].map((r) => String(r.id));
}

/**
 * Enlaces públicos (change 11, docs/criptografia.md §2.8, D-026).
 *
 * Dueño: crea, cambia (caducidad, tope de descargas, contraseña) y revoca enlaces de sus nodos.
 * Revocar borra el material del servidor y deja una rotación pendiente: quien tenga la URL conocía
 * la NK, así que el navegador del dueño rota el subárbol (D-025).
 *
 * Visitante sin sesión: con el `linkId` solo obtiene los parámetros de la contraseña. Para recibir
 * la NK envuelta, el árbol y los blobs debe probar que tiene el secreto (y la contraseña) enviando
 * `linkAuth`; el servidor compara su SHA-256 y emite un token corto firmado con HMAC (sin estado)
 * que liga el enlace, la caducidad y el hash vigente (cambiar la contraseña invalida los tokens).
 * Los intentos fallidos se limitan por IP y por enlace en las rutas. El servidor nunca ve nombres
 * ni contenido: todo va cifrado y el secreto viaja en el fragmento `#`.
 */
export class LinkService {
  private readonly tokenKey: Buffer;
  /** Descargas ya contadas por sesión de visitante: nonce → { caducidad, versiones }. */
  private readonly counted = new Map<string, { exp: number; versions: Set<string> }>();

  constructor(
    private readonly db: Database,
    serverSecret: string,
    private readonly now: () => number = Date.now,
    /** Nodos máximos que puede exponer un enlace (D-033): acota el recorrido de cada página. */
    readonly maxNodes: number = DEFAULT_LINK_MAX_NODES,
  ) {
    this.tokenKey = Buffer.from(
      hkdfSync('sha256', serverSecret, Buffer.alloc(0), 'fd/server/link-token/v1', 32),
    );
  }

  // --- Dueño -----------------------------------------------------------------------------------

  async listForNode(ownerId: string, nodeId: string): Promise<LinkRow[]> {
    const node = await loadAccessible(this.db, ownerId, nodeId, 'owner');
    return this.db
      .select()
      .from(links)
      .where(and(eq(links.nodeId, node.id), eq(links.ownerId, ownerId)))
      .orderBy(asc(links.createdAt));
  }

  /** Enlaces vigentes (sin caducar) de un dueño: para el tope `maxActiveLinks` (change 14). */
  async countActive(ownerId: string): Promise<number> {
    const [row] = await this.db
      .select({ n: sql<number>`count(*)::int` })
      .from(links)
      .where(
        and(
          eq(links.ownerId, ownerId),
          or(isNull(links.expiresAt), gt(links.expiresAt, new Date(this.now()))),
        ),
      );
    return Number(row?.n ?? 0);
  }

  async create(
    ownerId: string,
    nodeId: string,
    input: z.output<typeof createLinkRequestSchema>,
  ): Promise<LinkRow> {
    const expiresAt = input.expiresAt === null ? null : new Date(input.expiresAt);
    if (expiresAt && expiresAt.getTime() <= this.now()) throw new HttpError(400, 'invalid_request');
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const node = await loadAccessible(tx, ownerId, nodeId, 'owner', { forUpdate: true });
      // La raíz no tiene padre: no se podría rotar al revocar (igual que compartir).
      if (node.parentId === null) throw new HttpError(403, 'forbidden');
      if (node.wrapKind !== 'parent') throw new HttpError(409, 'conflict');
      if (await effectivelyTrashed(tx, node.id)) throw new HttpError(409, 'trashed');
      if (input.keyEpoch !== node.keyEpoch) throw new HttpError(409, 'stale_key');
      // Un enlace sobre un subárbol mayor que el tope no se podría listar: se avisa al crearlo.
      if ((await subtreeIds(tx, node.id, this.maxNodes)).length > this.maxNodes) {
        throw new HttpError(409, 'link_too_large', { limit: this.maxNodes });
      }
      const inserted = await tx
        .insert(links)
        .values({
          id: input.id,
          ownerId,
          nodeId: node.id,
          keyEpoch: input.keyEpoch,
          wrappedNk: Buffer.from(input.wrappedNk),
          ownerCopy: Buffer.from(input.ownerCopy),
          authHash: sha256(input.linkAuth),
          ...passwordColumns(input.password),
          expiresAt,
          maxDownloads: input.maxDownloads,
        })
        .onConflictDoNothing()
        .returning();
      if (inserted.length !== 1) throw new HttpError(409, 'conflict');
      await tx
        .update(nodes)
        .set({ changeSeq: nextSeq as never })
        .where(eq(nodes.id, node.id));
      return inserted[0]!;
    });
  }

  private async loadOwned(tx: Tx, ownerId: string, linkId: string) {
    const [row] = await tx
      .select()
      .from(links)
      .where(and(eq(links.id, linkId), eq(links.ownerId, ownerId)))
      .for('update')
      .limit(1);
    if (!row) throw new HttpError(404, 'not_found');
    return row;
  }

  async update(
    ownerId: string,
    linkId: string,
    input: z.output<typeof updateLinkRequestSchema>,
  ): Promise<LinkRow> {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const link = await this.loadOwned(tx, ownerId, linkId);
      const set: Partial<typeof links.$inferInsert> = { updatedAt: new Date(this.now()) };
      if (input.expiresAt !== undefined) {
        const at = input.expiresAt === null ? null : new Date(input.expiresAt);
        if (at && at.getTime() <= this.now()) throw new HttpError(400, 'invalid_request');
        set.expiresAt = at;
      }
      if (input.maxDownloads !== undefined) set.maxDownloads = input.maxDownloads;
      if (input.credentials) {
        const [node] = await tx.select().from(nodes).where(eq(nodes.id, link.nodeId)).limit(1);
        if (!node || input.credentials.keyEpoch !== node.keyEpoch) {
          throw new HttpError(409, 'stale_key');
        }
        Object.assign(set, {
          keyEpoch: input.credentials.keyEpoch,
          wrappedNk: Buffer.from(input.credentials.wrappedNk),
          ownerCopy: Buffer.from(input.credentials.ownerCopy),
          authHash: sha256(input.credentials.linkAuth),
          ...passwordColumns(input.credentials.password),
        });
      }
      const [row] = await tx.update(links).set(set).where(eq(links.id, link.id)).returning();
      return row!;
    });
  }

  /**
   * Revoca un enlace: borra su material y deja una rotación pendiente en su nodo (quien tenga la
   * URL conocía la NK). Mientras no se rote, solo el dueño escribe en ese subárbol (B5).
   */
  async remove(ownerId: string, linkId: string): Promise<LinkRow> {
    return this.db.transaction(async (tx) => {
      await lockOwner(tx, ownerId);
      const link = await this.loadOwned(tx, ownerId, linkId);
      await tx.delete(links).where(eq(links.id, link.id));
      await tx
        .insert(pendingRotations)
        .values({ nodeId: link.nodeId, ownerId })
        .onConflictDoNothing();
      await tx
        .update(nodes)
        .set({ changeSeq: nextSeq as never })
        .where(eq(nodes.id, link.nodeId));
      return link;
    });
  }

  // --- Visitante -------------------------------------------------------------------------------

  /** Enlace vigente: existe, no caducó, no agotó sus descargas y su nodo sigue fuera de la papelera. */
  private async usable(linkId: string, allowExhausted = false): Promise<LinkRow> {
    const [link] = await this.db.select().from(links).where(eq(links.id, linkId)).limit(1);
    if (!link) throw new HttpError(404, 'not_found');
    if (link.expiresAt && link.expiresAt.getTime() <= this.now()) {
      throw new HttpError(410, 'link_expired');
    }
    if (!allowExhausted && link.maxDownloads !== null && link.downloadCount >= link.maxDownloads) {
      throw new HttpError(410, 'link_exhausted');
    }
    const [node] = await this.db
      .select({ id: nodes.id, ownerId: nodes.ownerId })
      .from(nodes)
      .where(eq(nodes.id, link.nodeId))
      .limit(1);
    if (!node || node.ownerId !== link.ownerId || (await effectivelyTrashed(this.db, node.id))) {
      throw new HttpError(404, 'not_found');
    }
    return link;
  }

  async info(linkId: string) {
    const link = await this.usable(linkId);
    return {
      password: link.pwSalt
        ? {
            alg: 'argon2id13' as const,
            memKiB: link.pwMemKib!,
            iterations: link.pwIters!,
            parallelism: 1 as const,
            salt: toBase64Url(link.pwSalt),
          }
        : null,
    };
  }

  /** Enlace vigente para iniciar sesión (404/410 si no). Ver `sessionFor`. */
  async usableLink(linkId: string): Promise<LinkRow> {
    return this.usable(linkId);
  }

  /** Comprueba linkAuth (tiempo constante). Devuelve null si no coincide (la ruta cuenta el fallo). */
  async session(linkId: string, linkAuth: Uint8Array) {
    return this.sessionFor(await this.usable(linkId), linkAuth);
  }

  async sessionFor(link: LinkRow, linkAuth: Uint8Array) {
    const given = sha256(linkAuth);
    if (!timingSafeEqual(given, link.authHash)) return null;
    const [node] = await this.db
      .select({ type: nodes.type })
      .from(nodes)
      .where(eq(nodes.id, link.nodeId))
      .limit(1);
    const exp = this.now() + LINK_TOKEN_MS;
    return {
      token: this.sign(link, exp, randomBytes(16)),
      expiresAt: new Date(exp).toISOString(),
      nodeId: link.nodeId,
      type: node!.type,
      wrappedNk: toBase64Url(link.wrappedNk),
    };
  }

  private mac(link: LinkRow, exp: Buffer, nonce: Uint8Array): Buffer {
    return createHmac('sha256', this.tokenKey)
      .update('fd/link-token/v1\u0000')
      .update(Buffer.from(link.id.replace(/-/g, ''), 'hex'))
      .update(exp)
      .update(nonce)
      .update(link.authHash)
      .digest();
  }

  private sign(link: LinkRow, expMs: number, nonce: Uint8Array): string {
    const exp = Buffer.alloc(8);
    exp.writeBigUInt64BE(BigInt(expMs));
    return toBase64Url(Buffer.concat([exp, nonce, this.mac(link, exp, nonce)]));
  }

  /** Enlace vigente y token válido para él; si no, 401 (el visitante vuelve a probar el secreto). */
  async authorize(
    linkId: string,
    token: string | undefined,
  ): Promise<{ link: LinkRow; nonce: string }> {
    // Con el tope alcanzado, una sesión abierta sigue viendo el árbol y lo que ya descargó (rangos,
    // vista previa); una versión nueva la rechaza `countDownload`.
    const link = await this.usable(linkId, true);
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
    const mac = buf.subarray(24);
    if (!timingSafeEqual(mac, this.mac(link, exp, nonce))) throw new HttpError(401, 'unauthorized');
    if (Number(exp.readBigUInt64BE()) <= this.now()) throw new HttpError(401, 'unauthorized');
    return { link, nonce: nonce.toString('hex') };
  }

  /**
   * Nodos visibles por el enlace (el subárbol sin papelera), por páginas de id, con la versión
   * vigente de cada archivo. La raíz va sin padre: el visitante no ve dónde cuelga.
   */
  async tree(link: LinkRow, after: string | undefined, limit: number) {
    // D-033: el recorrido se corta en `maxNodes + 1` filas (el CTE recursivo es perezoso sin
    // ORDER BY), así que una página nunca cuesta más que el tope, por grande que sea el subárbol;
    // el orden por id para paginar se hace aquí sobre esa lista acotada.
    const all = await subtreeIds(this.db, link.nodeId, this.maxNodes);
    if (all.length > this.maxNodes) throw new HttpError(409, 'link_too_large');
    all.sort();
    const from = after ? all.findIndex((id) => id > after) : 0;
    const page = from < 0 ? [] : all.slice(from, from + limit + 1);
    const hasMore = page.length > limit;
    const wanted = page.slice(0, limit);
    if (wanted.length === 0) return { nodes: [], hasMore: false };
    const rows = await this.db
      .select({ node: nodes, version: fileVersions })
      .from(nodes)
      .leftJoin(
        fileVersions,
        and(eq(fileVersions.id, nodes.currentVersionId), eq(fileVersions.status, 'complete')),
      )
      .where(inArray(nodes.id, wanted))
      .orderBy(asc(nodes.id));
    const kinds = await derivativeKinds(
      this.db,
      rows.flatMap((r) => (r.version ? [r.version.id] : [])),
    );
    return {
      nodes: rows
        // Archivos de una solicitud sin aceptar: el visitante no podría abrirlos.
        .filter((r) => r.node.wrapKind === 'parent')
        .map((r) => ({
          id: r.node.id,
          parentId: r.node.id === link.nodeId ? null : r.node.parentId,
          type: r.node.type,
          encMeta: toBase64Url(r.node.encMeta),
          wrappedKey: toBase64Url(r.node.wrappedKey),
          keyEpoch: r.node.keyEpoch,
          cipherBytes: r.node.cipherBytes,
          updatedAt: r.node.updatedAt.toISOString(),
          current: r.version
            ? {
                id: r.version.id,
                blobId: r.version.blobId,
                wrappedCvk: toBase64Url(r.version.wrappedCvk),
                encVmeta: toBase64Url(r.version.encVmeta),
                cipherSize: r.version.cipherSize,
                createdAt: r.version.createdAt.toISOString(),
                derivatives: kinds.get(r.version.id) ?? [],
              }
            : null,
        })),
      hasMore,
    };
  }

  /**
   * Versión vigente y completa de un archivo dentro del subárbol del enlace (sin pasar por la
   * papelera). Cuenta una descarga la primera vez que una sesión pide esa versión: con un tope, la
   * que lo supera recibe `410 link_exhausted` (cada archivo de un zip cuenta).
   */
  /**
   * Versión vigente de un archivo del subárbol del enlace. `count`: `true` (por defecto) cuenta la
   * descarga; `false` no cuenta pero, con el tope agotado, solo sirve lo ya contado en esta sesión
   * (miniaturas, change 13).
   */
  async version(link: LinkRow, nonce: string, versionId: string, opts: { count?: boolean } = {}) {
    const [row] = await this.db
      .select({ version: fileVersions, node: nodes })
      .from(fileVersions)
      .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
      .where(eq(fileVersions.id, versionId))
      .limit(1);
    if (
      !row ||
      row.version.status !== 'complete' ||
      row.node.currentVersionId !== row.version.id ||
      row.node.ownerId !== link.ownerId ||
      row.node.wrapKind !== 'parent'
    ) {
      throw new HttpError(404, 'not_found');
    }
    const chain = await ancestors(this.db, row.node.id);
    const at = chain.findIndex((a) => a.id === link.nodeId);
    if (at < 0 || chain.some((a) => a.trashed)) throw new HttpError(404, 'not_found');
    if (opts.count !== false) await this.countDownload(link, nonce, versionId);
    else if (
      link.maxDownloads !== null &&
      link.downloadCount >= link.maxDownloads &&
      !this.counted.get(nonce)?.versions.has(versionId)
    ) {
      // Miniaturas (change 13): no cuentan, pero un enlace agotado ya no sirve nada nuevo.
      throw new HttpError(410, 'link_exhausted');
    }
    return row.version;
  }

  private async countDownload(link: LinkRow, nonce: string, versionId: string): Promise<void> {
    const now = this.now();
    let entry = this.counted.get(nonce);
    if (entry?.versions.has(versionId)) return;
    const updated = await this.db
      .update(links)
      .set({ downloadCount: sql`${links.downloadCount} + 1` })
      .where(
        and(
          eq(links.id, link.id),
          or(isNull(links.maxDownloads), lt(links.downloadCount, links.maxDownloads)),
        ),
      )
      .returning({ id: links.id });
    if (updated.length === 0) throw new HttpError(410, 'link_exhausted');
    if (!entry) {
      if (this.counted.size >= MAX_TRACKED_SESSIONS) {
        for (const [k, v] of this.counted) if (v.exp <= now) this.counted.delete(k);
        // Sin sitio: se olvida la más antigua (como mucho, una descarga más contada de nuevo).
        if (this.counted.size >= MAX_TRACKED_SESSIONS) {
          const first = this.counted.keys().next().value;
          if (first) this.counted.delete(first);
        }
      }
      entry = { exp: now + LINK_TOKEN_MS, versions: new Set() };
      this.counted.set(nonce, entry);
    }
    entry.versions.add(versionId);
  }
}

function passwordColumns(
  password: { salt: Uint8Array; memKiB: number; iterations: number } | null,
) {
  return password
    ? {
        pwSalt: Buffer.from(password.salt),
        pwMemKib: password.memKiB,
        pwIters: password.iterations,
      }
    : { pwSalt: null, pwMemKib: null, pwIters: null };
}
