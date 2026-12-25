import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import type { accountMaterialSchema } from '@fers-drive/shared';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { randomToken, sha256, tokenHash } from './auth/primitives.js';
import type { Database } from './db/client.js';
import {
  fileVersions,
  invitations,
  nodeTombstones,
  nodes,
  sessions,
  shares,
  stars,
  users,
} from './db/schema.js';
import { HttpError } from './http.js';
import type { StorageService } from './storage/service.js';
import { lockOwner } from './tree.js';

export const INVITE_TTL_MS = 7 * 24 * 3600_000;
export const SETUP_TTL_MS = 7 * 24 * 3600_000;
export const RECOVERY_TTL_MS = 10 * 60_000;

type Tx = Parameters<Parameters<Database['transaction']>[0]>[0];
type Db = Database | Tx;
export type LinkKind = 'invite' | 'setup' | 'recovery';
export type LinkRow = typeof invitations.$inferSelect;

/** Crea un enlace de un solo uso. El token solo existe en la respuesta; en BD, su SHA-256. */
export async function createLink(
  db: Db,
  kind: LinkKind,
  opts: {
    userId?: string | null;
    createdBy?: string | null;
    ttlMs: number;
    now?: number;
    note?: string | null;
    quotaBytes?: number | null;
  },
): Promise<{ id: string; token: string; expiresAt: Date }> {
  const { token, hash } = randomToken();
  const expiresAt = new Date((opts.now ?? Date.now()) + opts.ttlMs);
  const [row] = await db
    .insert(invitations)
    .values({
      kind,
      tokenHash: hash,
      userId: opts.userId ?? null,
      createdBy: opts.createdBy ?? null,
      note: opts.note ?? null,
      quotaBytes: opts.quotaBytes ?? null,
      expiresAt,
    })
    .returning({ id: invitations.id });
  return { id: row!.id, token, expiresAt };
}

/** Enlace para el navegador: el token va en el fragmento, que nunca llega al servidor ni a logs. */
export function linkUrl(base: string, kind: 'invite' | 'setup', token: string): string {
  return `${base.replace(/\/+$/, '')}/${kind}#${token}`;
}

/** Enlace vigente (no usado, no revocado, no caducado) de ese tipo. */
export async function findValidLink(
  db: Db,
  token: string,
  kind: LinkKind,
  now = Date.now(),
): Promise<LinkRow | null> {
  const rows = await db
    .select()
    .from(invitations)
    .where(
      and(
        eq(invitations.tokenHash, tokenHash(token)),
        eq(invitations.kind, kind),
        isNull(invitations.usedAt),
        isNull(invitations.revokedAt),
        gt(invitations.expiresAt, new Date(now)),
      ),
    )
    .limit(1);
  return rows[0] ?? null;
}

/** Consume un enlace de forma atómica (falla si otra petición lo consumió antes). */
export async function consumeLink(db: Db, id: string, now = Date.now()): Promise<boolean> {
  const rows = await db
    .update(invitations)
    .set({ usedAt: new Date(now) })
    .where(and(eq(invitations.id, id), isNull(invitations.usedAt), isNull(invitations.revokedAt)))
    .returning({ id: invitations.id });
  return rows.length === 1;
}

/** Columnas de usuario a partir del material generado en el navegador. */
export async function materialColumns(
  material: z.output<typeof accountMaterialSchema>,
  authHash: string,
  now = Date.now(),
) {
  return {
    authHash,
    kdfAlg: material.kdf.alg,
    kdfSalt: Buffer.from(material.kdf.salt),
    kdfMemKib: material.kdf.memKiB,
    kdfIters: material.kdf.iterations,
    kdfPar: material.kdf.parallelism,
    recoveryAuthHash: sha256(material.recAuth),
    wrappedMkPw: Buffer.from(material.wrappedMkPw),
    wrappedMkRec: Buffer.from(material.wrappedMkRec),
    pkEnc: Buffer.from(material.pkEnc),
    pkSign: Buffer.from(material.pkSign),
    pkSig: Buffer.from(material.pkSig),
    wrappedSkEnc: Buffer.from(material.wrappedSkEnc),
    wrappedSkSign: Buffer.from(material.wrappedSkSign),
    identityKeyVersion: 1,
    cryptoFormat: 1,
    noticeVersion: material.noticeVersion,
    noticeAcceptedAt: new Date(now),
    updatedAt: new Date(now),
  };
}

export async function insertRootNode(
  db: Db,
  userId: string,
  root: z.output<typeof accountMaterialSchema>['root'],
): Promise<void> {
  // El id lo genera el cliente: una colisión (o un id ajeno reutilizado) es un 409, no un 500.
  const inserted = await db
    .insert(nodes)
    .values({
      id: root.id,
      ownerId: userId,
      parentId: null,
      type: 'folder',
      encMeta: Buffer.from(root.encMeta),
      wrappedKey: Buffer.from(root.wrappedKey),
      wrapKind: 'master',
    })
    .onConflictDoNothing()
    .returning({ id: nodes.id });
  if (inserted.length !== 1) throw new HttpError(409, 'conflict');
}

export class AdminExistsError extends Error {}
export class UsernameTakenError extends Error {}

/**
 * Crea el admin inicial en `pending_setup` (sin claves: el servidor nunca genera claves de
 * usuario) y un enlace de configuración de un solo uso.
 */
export async function createPendingAdmin(
  db: Database,
  username: string,
): Promise<{ userId: string; token: string; expiresAt: Date }> {
  return db.transaction(async (tx) => {
    const admins = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.role, 'admin'))
      .limit(1);
    if (admins.length > 0) throw new AdminExistsError('an admin already exists');
    const taken = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.username, username))
      .limit(1);
    if (taken.length > 0) throw new UsernameTakenError('username taken');
    const userId = randomUUID();
    await tx.insert(users).values({ id: userId, username, role: 'admin', status: 'pending_setup' });
    const link = await createLink(tx, 'setup', { userId, ttlMs: SETUP_TTL_MS });
    return { userId, token: link.token, expiresAt: link.expiresAt };
  });
}

/**
 * Reinicio de cuenta (§2.6) dentro de una transacción: borra nodos (y en cascada versiones y
 * destacados de esos nodos), encola el borrado físico de todos sus blobs, borra sus destacados y
 * lápidas, sesiones, enlaces pendientes, claves y hashes; el usuario queda `pending_setup` con un
 * enlace de configuración nuevo. Los changes posteriores deben ampliar esta función (enlaces
 * públicos, solicitudes, grants recibidos y concedidos).
 */
export async function resetAccount(
  tx: Tx,
  userId: string,
  createdBy: string | null,
  now = Date.now(),
  storage?: StorageService,
): Promise<{ token: string; expiresAt: Date }> {
  // Mismo bloqueo que las mutaciones del árbol y las subidas: ninguna versión nueva del usuario
  // puede colarse entre la lectura de sus versiones y el borrado de sus nodos.
  await lockOwner(tx, userId);
  const versions = await tx
    .select({ id: fileVersions.id, storageTargetId: fileVersions.storageTargetId })
    .from(fileVersions)
    .innerJoin(nodes, eq(nodes.id, fileVersions.nodeId))
    .where(eq(nodes.ownerId, userId));
  if (versions.length > 0) {
    // Sin el servicio no se pueden encolar los blobs: mejor fallar que dejarlos huérfanos.
    if (!storage) throw new Error('resetAccount: storage service required to delete blobs');
    await storage.enqueueVersionBlobs(tx, versions);
  }
  await tx.delete(stars).where(eq(stars.userId, userId));
  // Grants recibidos (sellados para unas claves que dejan de existir); los concedidos caen en
  // cascada con sus nodos (change 10).
  // B1: quien tenía esos grants conserva las NK que ya vio; sus dueños deben rotar.
  await tx.execute(sql`
    insert into pending_rotations (node_id, owner_id)
    select distinct node_id, owner_id from shares where grantee_id = ${userId}
    on conflict do nothing`);
  await tx.delete(shares).where(eq(shares.granteeId, userId));
  await tx.delete(nodes).where(eq(nodes.ownerId, userId));
  await tx.delete(nodeTombstones).where(eq(nodeTombstones.ownerId, userId));
  await tx.delete(sessions).where(eq(sessions.userId, userId));
  await tx
    .update(invitations)
    .set({ revokedAt: new Date(now) })
    .where(
      and(
        eq(invitations.userId, userId),
        isNull(invitations.usedAt),
        isNull(invitations.revokedAt),
      ),
    );
  await tx
    .update(users)
    .set({
      status: 'pending_setup',
      // Las cookies de dispositivo conocido de la cuenta anterior dejan de valer (D-033).
      securityEpoch: sql`${users.securityEpoch} + 1`,
      authHash: null,
      kdfAlg: null,
      kdfSalt: null,
      kdfMemKib: null,
      kdfIters: null,
      kdfPar: null,
      recoveryAuthHash: null,
      wrappedMkPw: null,
      wrappedMkRec: null,
      pkEnc: null,
      pkSign: null,
      pkSig: null,
      wrappedSkEnc: null,
      wrappedSkSign: null,
      encPrefs: null,
      totpSecretEnc: null,
      totpEnabled: false,
      totpPendingEnc: null,
      totpLastStep: null,
      noticeVersion: null,
      noticeAcceptedAt: null,
      updatedAt: new Date(now),
    })
    .where(eq(users.id, userId));
  const link = await createLink(tx, 'setup', { userId, createdBy, ttlMs: SETUP_TTL_MS, now });
  return { token: link.token, expiresAt: link.expiresAt };
}
