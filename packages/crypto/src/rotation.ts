import { type Bytes, memzero } from './bytes.js';
import { CryptoError } from './errors.js';
import {
  type GrantRole,
  openSealedNodeKeyForRequest,
  sealNodeKeyForUser,
  signGrant,
  signPublicKeyFromSeed,
  verifyGrant,
} from './identity.js';
import type { Id } from './ids.js';
import {
  generateKey,
  unwrapContentKey,
  unwrapNodeKey,
  wrapContentKey,
  wrapNodeKey,
} from './keys.js';
import { unwrapLinkOwnerCopy, wrapLinkNodeKey, wrapLinkOwnerCopy } from './link.js';
import { decryptNodeMeta, encryptNodeMeta, salvageNodeMeta } from './metadata.js';
import { unwrapRequestOwnerKey, wrapRequestOwnerKey } from './request.js';

/**
 * Rotación de claves de un subárbol al revocar un acceso (docs/criptografia.md §2.7, change 10).
 *
 * Cada nodo del subárbol (incluida la papelera) recibe una NK nueva y `epoch + 1`; su NK se
 * re-envuelve con la NK **nueva** de su padre (la raíz de la rotación, con la de su padre, que no
 * cambia); `enc_meta` se re-cifra con la NK nueva; la CVK de **todas** las versiones de cada archivo
 * (vigente, antiguas, en la papelera y en subida) se re-envuelve con la NK nueva y el epoch nuevo; y
 * los grants que siguen vigentes en el subárbol se vuelven a sellar y firmar. El contenido no se
 * re-cifra: la CVK no cambia.
 *
 * Grants (change 10, A1): el servidor no es de fiar. Solo se re-sella un grant si trae la firma
 * Ed25519 **del propio dueño** sobre sus campos actuales (rol, epoch vigente del nodo, versión y
 * `pk_enc` del destinatario, sobre). Un grant inventado por el servidor, con otro rol, con una
 * epoch vieja (repetición de uno revocado tras una rotación), sellado para otra clave del
 * destinatario o revocado localmente (`excludeShareIds`) **no** se re-sella: sale en `dropped` y el
 * servidor lo borra. Así una rotación nunca entrega la NK nueva a alguien que el dueño no eligió.
 *
 * Elementos indescifrables (M3): un editor puede subir una CVK o un `enc_meta` basura. En lugar de
 * bloquear la rotación para siempre, se informan en `undecryptable` (subárboles cuya NK no abre,
 * versiones cuya CVK no abre, nodos cuyo nombre no abre) y el llamador decide, tras confirmarlo el
 * dueño, apartarlos en la misma confirmación. Un nombre ilegible se sustituye por uno provisional: de
 * `enc_meta` solo queda lo que aún se lea, así que el llamador también debe confirmarlo antes de enviar.
 *
 * Enlaces y solicitudes (change 11, D-026): la copia del dueño de cada enlace (linkSecret ‖ K_link)
 * y de cada solicitud (sk_req) va cifrada con K_owner = HKDF(MK, owner-wrap) y la epoch vigente del
 * nodo en el AAD. Solo se mantiene lo que abre con la MK del dueño a la epoch vigente y no consta
 * como revocado en este dispositivo: a cada enlace se le re-envuelve la NK **nueva** con su K_link
 * (el enlace sigue funcionando sin cambiar la URL) y su copia pasa a la epoch nueva; cada solicitud
 * conserva su sk_req con la epoch nueva. Lo demás sale en `droppedLinks`/`droppedRequests` y el
 * servidor lo borra. Los archivos aún sellados hacia una solicitud (`sealed_request`, sin aceptar)
 * se abren con su sk_req y pasan a envolverse con la NK nueva de su carpeta (quedan aceptados).
 *
 * Quien perdió el acceso conserva las NK antiguas: no puede derivar ninguna NK nueva (cada una es
 * aleatoria y solo se publica envuelta bajo otra NK nueva o bajo la del padre de la raíz, que nunca
 * tuvo), así que no lee nombres ni versiones creados después aunque obtenga los sobres.
 */
export interface RotationNodeInput {
  id: Id;
  parentId: Id;
  keyEpoch: number;
  wrappedKey: Uint8Array;
  encMeta: Uint8Array;
  /** `sealed_request`: NK sellada hacia la `pk_req` de la solicitud `wrapRef` (change 11). */
  wrapKind?: 'parent' | 'sealed_request' | 'sealed_import' | 'master';
  wrapRef?: Id | null;
}

export interface RotationLinkInput {
  id: Id;
  nodeId: Id;
  /** Epoch de la copia del dueño (debe ser la vigente del nodo). */
  keyEpoch: number;
  ownerCopy: Uint8Array;
}

export interface RotationRequestInput {
  id: Id;
  folderId: Id;
  keyEpoch: number;
  pkReq: Uint8Array;
  ownerKey: Uint8Array;
}

export interface RotationVersionInput {
  id: Id;
  nodeId: Id;
  wrappedCvk: Uint8Array;
}

export interface RotationShareInput {
  id: Id;
  nodeId: Id;
  granteeId: Id;
  role: GrantRole;
  /** Epoch con la que está firmado el grant (debe ser la vigente del nodo). */
  keyEpoch: number;
  granteeKeyVersion: number;
  /** `pk_enc` actual del destinatario según el servidor: debe ser la firmada. */
  recipientEncPk: Uint8Array;
  /** Sobre y firma actuales del grant. */
  sealed: Uint8Array;
  signature: Uint8Array;
}

export interface RotationInput {
  rootId: Id;
  /** Padre de la raíz de la rotación y su NK (no cambia). */
  parentId: Id;
  parentNk: Uint8Array;
  nodes: RotationNodeInput[];
  versions: RotationVersionInput[];
  shares: RotationShareInput[];
  /** Grants revocados por el dueño en este dispositivo (registro local): nunca se re-sellan. */
  excludeShareIds?: readonly Id[];
  /** Semilla Ed25519 del propietario (verifica y firma los grants). */
  signSeed: Uint8Array;
  links?: RotationLinkInput[];
  requests?: RotationRequestInput[];
  /** Enlaces y solicitudes revocados en este dispositivo: nunca se mantienen. */
  excludeLinkIds?: readonly Id[];
  excludeRequestIds?: readonly Id[];
  /** MK del dueño (abre y re-cifra las copias de enlaces y solicitudes). */
  masterKey?: Uint8Array;
}

export type DropReason = 'signature' | 'epoch' | 'revoked' | 'undecryptable';

export interface RotationOutput {
  /** `keyEpoch` es el epoch **anterior** (el que el servidor debe encontrar). */
  nodes: { id: Id; parentId: Id; keyEpoch: number; wrappedKey: Bytes; encMeta: Bytes }[];
  versions: { id: Id; wrappedCvk: Bytes }[];
  shares: { id: Id; sealedKey: Bytes; signature: Bytes }[];
  /** Grants que no se re-sellan (el servidor los borra). */
  dropped: { id: Id; reason: DropReason }[];
  links: { id: Id; wrappedNk: Bytes; ownerCopy: Bytes }[];
  requests: { id: Id; ownerKey: Bytes }[];
  droppedLinks: { id: Id; reason: DropReason }[];
  droppedRequests: { id: Id; reason: DropReason }[];
  undecryptable: {
    /** Raíces de subárboles cuya NK no abre (se purgarían enteros). */
    nodes: Id[];
    /** Versiones cuya CVK no abre. */
    versions: Id[];
    /** Nodos cuyo nombre no abre y el provisional con el que salen. Sin confirmarlo no se envía. */
    names: { id: Id; name: string }[];
  };
}

/** Epoch máximo (u32 en el AAD; el servidor lo guarda como int32). */
const MAX_EPOCH = 2_147_483_646;

export async function rotateSubtree(input: RotationInput): Promise<RotationOutput> {
  const byId = new Map(input.nodes.map((n) => [n.id, n]));
  if (byId.size !== input.nodes.length) {
    throw new CryptoError('invalid_argument', 'nodos repetidos en la rotación');
  }
  const root = byId.get(input.rootId);
  if (!root || root.parentId !== input.parentId) {
    throw new CryptoError('invalid_argument', 'la raíz de la rotación no cuadra');
  }
  const children = new Map<Id, RotationNodeInput[]>();
  for (const n of input.nodes) {
    if (n.id === input.rootId) continue;
    if (!byId.has(n.parentId)) {
      throw new CryptoError('invalid_argument', 'nodo fuera del subárbol de la rotación');
    }
    const list = children.get(n.parentId) ?? [];
    list.push(n);
    children.set(n.parentId, list);
  }
  const versionCount = new Map<Id, number>();
  for (const v of input.versions) versionCount.set(v.nodeId, (versionCount.get(v.nodeId) ?? 0) + 1);
  const excluded = new Set(input.excludeShareIds ?? []);
  const excludedLinks = new Set(input.excludeLinkIds ?? []);
  const excludedRequests = new Set(input.excludeRequestIds ?? []);
  const ownerPk = await signPublicKeyFromSeed(input.signSeed);
  const links = input.links ?? [];
  const requests = input.requests ?? [];
  const needsMk =
    links.length > 0 ||
    requests.length > 0 ||
    input.nodes.some((n) => n.wrapKind === 'sealed_request');
  if (needsMk && (!input.masterKey || input.masterKey.byteLength !== 32)) {
    throw new CryptoError(
      'invalid_argument',
      'la rotación con enlaces o solicitudes necesita la MK',
    );
  }
  for (const l of links) {
    if (!byId.has(l.nodeId)) throw new CryptoError('invalid_argument', 'enlace fuera del subárbol');
  }
  for (const r of requests) {
    if (!byId.has(r.folderId)) {
      throw new CryptoError('invalid_argument', 'solicitud fuera del subárbol');
    }
  }

  const oldKeys = new Map<Id, Bytes>();
  const newKeys = new Map<Id, Bytes>();
  const lost = new Set<Id>();
  const out: RotationOutput = {
    nodes: [],
    versions: [],
    shares: [],
    dropped: [],
    links: [],
    requests: [],
    droppedLinks: [],
    droppedRequests: [],
    undecryptable: { nodes: [], versions: [], names: [] },
  };
  /** sk_req de las solicitudes válidas (las del dueño, a la epoch vigente, no revocadas). */
  const reqKeys = new Map<Id, { folderId: Id; pk: Uint8Array; sk: Bytes }>();
  const markLost = (id: Id) => {
    const stack = [id];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (lost.has(cur)) continue;
      lost.add(cur);
      for (const c of children.get(cur) ?? []) stack.push(c.id);
    }
  };
  try {
    for (const r of requests) {
      const folder = byId.get(r.folderId)!;
      if (excludedRequests.has(r.id)) {
        out.droppedRequests.push({ id: r.id, reason: 'revoked' });
        continue;
      }
      if (r.keyEpoch !== folder.keyEpoch) {
        out.droppedRequests.push({ id: r.id, reason: 'epoch' });
        continue;
      }
      try {
        const sk = await unwrapRequestOwnerKey(input.masterKey!, r.ownerKey, {
          requestId: r.id,
          folderId: r.folderId,
          epoch: r.keyEpoch,
          pkReq: r.pkReq,
        });
        reqKeys.set(r.id, { folderId: r.folderId, pk: r.pkReq, sk });
      } catch {
        out.droppedRequests.push({ id: r.id, reason: 'signature' });
      }
    }
    // Recorrido en anchura desde la raíz: cada nodo se abre con la NK antigua de su padre y se
    // envuelve con la NK nueva del padre. Un nodo inalcanzable (ciclo) deja la cuenta corta.
    const queue: { node: RotationNodeInput; oldParent: Uint8Array; newParent: Uint8Array }[] = [
      { node: root, oldParent: input.parentNk, newParent: input.parentNk },
    ];
    let reached = 0;
    while (queue.length > 0) {
      const { node, oldParent, newParent } = queue.shift()!;
      reached++;
      if (node.keyEpoch >= MAX_EPOCH) throw new CryptoError('invalid_argument', 'epoch agotado');
      // Importación sin aceptar (change 17): su NK va sellada hacia el admin, no la envuelve el
      // padre. No se trata como ilegible (no debe ofrecerse purgarla): se acepta antes de rotar.
      if (node.wrapKind === 'sealed_import') {
        throw new CryptoError('import_pending', 'importación sin aceptar en el subárbol');
      }
      let oldNk: Bytes;
      try {
        if (node.wrapKind === 'sealed_request') {
          // Archivo de una solicitud sin aceptar: su NK va sellada hacia pk_req. Solo vale una
          // solicitud válida sobre su carpeta (la del padre).
          const req = node.wrapRef ? reqKeys.get(node.wrapRef) : undefined;
          if (!req || req.folderId !== node.parentId) {
            throw new CryptoError('context_mismatch', 'solicitud desconocida');
          }
          // Una solicitud solo crea archivos hoja con una versión: otra cosa la inventó el
          // servidor (o un remitente) y va a cuarentena en vez de aceptarse.
          if ((children.get(node.id)?.length ?? 0) > 0 || (versionCount.get(node.id) ?? 0) > 1) {
            throw new CryptoError('context_mismatch', 'archivo de solicitud inesperado');
          }
          oldNk = await openSealedNodeKeyForRequest(
            { publicKey: req.pk, secretKey: req.sk },
            node.wrappedKey,
            { nodeId: node.id, requestId: node.wrapRef! },
          );
        } else {
          oldNk = await unwrapNodeKey(oldParent, node.wrappedKey, {
            childId: node.id,
            parentId: node.parentId,
            epoch: node.keyEpoch,
          });
        }
      } catch (error) {
        // La raíz debe abrir siempre (su padre es nuestro): si no, no hay rotación posible.
        if (node.id === input.rootId) throw error;
        out.undecryptable.nodes.push(node.id);
        markLost(node.id);
        reached += countDescendants(children, node.id);
        continue;
      }
      oldKeys.set(node.id, oldNk);
      const newNk = generateKey();
      newKeys.set(node.id, newNk);
      const epoch = node.keyEpoch + 1;
      let meta: Parameters<typeof encryptNodeMeta>[2];
      try {
        meta = await decryptNodeMeta(oldNk, node.id, node.encMeta);
      } catch {
        const name = `recuperado-${String(node.id).slice(0, 8)}`;
        out.undecryptable.names.push({ id: node.id, name });
        meta = { ...(await salvageNodeMeta(oldNk, node.id, node.encMeta)), name };
      }
      out.nodes.push({
        id: node.id,
        parentId: node.parentId,
        keyEpoch: node.keyEpoch,
        wrappedKey: await wrapNodeKey(newParent, newNk, {
          childId: node.id,
          parentId: node.parentId,
          epoch,
        }),
        encMeta: await encryptNodeMeta(newNk, node.id, meta),
      });
      for (const child of children.get(node.id) ?? []) {
        queue.push({ node: child, oldParent: oldNk, newParent: newNk });
      }
    }
    if (reached !== input.nodes.length) {
      throw new CryptoError('invalid_argument', 'el subárbol de la rotación tiene nodos sueltos');
    }

    for (const v of input.versions) {
      const node = byId.get(v.nodeId);
      if (!node) throw new CryptoError('invalid_argument', 'versión de un nodo fuera del subárbol');
      if (lost.has(v.nodeId)) continue; // se purga con su nodo
      const oldNk = oldKeys.get(v.nodeId)!;
      const newNk = newKeys.get(v.nodeId)!;
      let cvk: Bytes;
      try {
        cvk = await unwrapContentKey(oldNk, v.wrappedCvk, {
          versionId: v.id,
          nodeId: v.nodeId,
          epoch: node.keyEpoch,
        });
      } catch {
        out.undecryptable.versions.push(v.id);
        continue;
      }
      try {
        out.versions.push({
          id: v.id,
          wrappedCvk: await wrapContentKey(newNk, cvk, {
            versionId: v.id,
            nodeId: v.nodeId,
            epoch: node.keyEpoch + 1,
          }),
        });
      } finally {
        memzero(cvk);
      }
    }

    for (const s of input.shares) {
      const node = byId.get(s.nodeId);
      if (!node) throw new CryptoError('invalid_argument', 'grant fuera del subárbol');
      if (lost.has(s.nodeId)) {
        out.dropped.push({ id: s.id, reason: 'undecryptable' });
        continue;
      }
      if (excluded.has(s.id)) {
        out.dropped.push({ id: s.id, reason: 'revoked' });
        continue;
      }
      // Solo grants vigentes: un grant con una epoch anterior es la repetición de uno ya rotado.
      if (s.keyEpoch !== node.keyEpoch) {
        out.dropped.push({ id: s.id, reason: 'epoch' });
        continue;
      }
      const ok = await verifyGrant(
        ownerPk,
        {
          grantId: s.id,
          nodeId: s.nodeId,
          granteeId: s.granteeId,
          role: s.role,
          epoch: s.keyEpoch,
          granteeKeyVersion: s.granteeKeyVersion,
          granteePkEnc: s.recipientEncPk,
          sealed: s.sealed,
        },
        s.signature,
      );
      if (!ok) {
        out.dropped.push({ id: s.id, reason: 'signature' });
        continue;
      }
      const nk = newKeys.get(s.nodeId)!;
      const epoch = node.keyEpoch + 1;
      const sealedKey = await sealNodeKeyForUser(s.recipientEncPk, { nodeId: s.nodeId, epoch, nk });
      const signature = await signGrant(input.signSeed, {
        grantId: s.id,
        nodeId: s.nodeId,
        granteeId: s.granteeId,
        role: s.role,
        epoch,
        granteeKeyVersion: s.granteeKeyVersion,
        granteePkEnc: s.recipientEncPk,
        sealed: sealedKey,
      });
      out.shares.push({ id: s.id, sealedKey, signature });
    }

    for (const r of requests) {
      const req = reqKeys.get(r.id);
      if (!req) continue; // ya descartada
      if (lost.has(r.folderId)) {
        out.droppedRequests.push({ id: r.id, reason: 'undecryptable' });
        continue;
      }
      out.requests.push({
        id: r.id,
        ownerKey: await wrapRequestOwnerKey(input.masterKey!, req.sk, {
          requestId: r.id,
          folderId: r.folderId,
          epoch: byId.get(r.folderId)!.keyEpoch + 1,
        }),
      });
    }

    for (const l of links) {
      const node = byId.get(l.nodeId)!;
      if (lost.has(l.nodeId)) {
        out.droppedLinks.push({ id: l.id, reason: 'undecryptable' });
        continue;
      }
      if (excludedLinks.has(l.id)) {
        out.droppedLinks.push({ id: l.id, reason: 'revoked' });
        continue;
      }
      if (l.keyEpoch !== node.keyEpoch) {
        out.droppedLinks.push({ id: l.id, reason: 'epoch' });
        continue;
      }
      let copy: { linkSecret: Bytes; kLink: Bytes };
      try {
        copy = await unwrapLinkOwnerCopy(input.masterKey!, l.ownerCopy, {
          linkId: l.id,
          nodeId: l.nodeId,
          epoch: l.keyEpoch,
        });
      } catch {
        out.droppedLinks.push({ id: l.id, reason: 'signature' });
        continue;
      }
      try {
        out.links.push({
          id: l.id,
          wrappedNk: await wrapLinkNodeKey(copy.kLink, newKeys.get(l.nodeId)!, {
            linkId: l.id,
            nodeId: l.nodeId,
          }),
          ownerCopy: await wrapLinkOwnerCopy(input.masterKey!, copy, {
            linkId: l.id,
            nodeId: l.nodeId,
            epoch: node.keyEpoch + 1,
          }),
        });
      } finally {
        memzero(copy.linkSecret, copy.kLink);
      }
    }
    return out;
  } finally {
    for (const k of oldKeys.values()) memzero(k);
    for (const k of newKeys.values()) memzero(k);
    for (const r of reqKeys.values()) memzero(r.sk);
  }
}

function countDescendants(children: Map<Id, RotationNodeInput[]>, id: Id): number {
  let n = 0;
  const stack = [...(children.get(id) ?? [])];
  while (stack.length > 0) {
    const c = stack.pop()!;
    n++;
    stack.push(...(children.get(c.id) ?? []));
  }
  return n;
}
