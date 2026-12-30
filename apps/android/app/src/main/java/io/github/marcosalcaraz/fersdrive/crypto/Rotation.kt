package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code

/*
 * Rotación de las claves de un subárbol y aceptación de lo recibido (docs/criptografia.md §2.7 y
 * §2.9). Es `packages/crypto/src/{rotation,request}.ts` paso a paso: el orden en que se generan las
 * claves y los nonces también es el mismo, para que `rotation.json` se reproduzca byte a byte.
 */

/** Epoch máximo (u32 en el AAD; el servidor lo guarda como int32). */
internal const val MAX_EPOCH = 2_147_483_646L

/** Cómo está envuelta la NK de un nodo; [OTHER] nunca se abre. */
enum class WrapKind { MASTER, PARENT, SEALED_REQUEST, SEALED_IMPORT, OTHER }

class RotationNode(
    val id: Id,
    val parentId: Id,
    val keyEpoch: Long,
    val wrappedKey: ByteArray,
    val encMeta: ByteArray,
    val wrapKind: WrapKind = WrapKind.PARENT,
    /** Solicitud a la que va sellada la NK. */
    val wrapRef: Id? = null,
)

class RotationVersion(val id: Id, val nodeId: Id, val wrappedCvk: ByteArray)

/** Un permiso tal como lo sirve el servidor, con la `pk_enc` que dice que tiene el destinatario. */
class RotationShare(val grant: Grant, val granteePkEnc: ByteArray, val signature: ByteArray)

class RotationLink(val id: Id, val nodeId: Id, val keyEpoch: Long, val ownerCopy: ByteArray)

class RotationRequest(val id: Id, val folderId: Id, val keyEpoch: Long, val pkReq: ByteArray, val ownerKey: ByteArray)

class RotationInput(
    val rootId: Id,
    /** Padre de la raíz de la rotación y su NK, que no cambia. */
    val parentId: Id,
    val parentNk: ByteArray,
    val nodes: List<RotationNode>,
    val versions: List<RotationVersion>,
    val shares: List<RotationShare>,
    val links: List<RotationLink>,
    val requests: List<RotationRequest>,
    /** Permisos, enlaces y solicitudes que el dueño quitó: nunca reciben la clave nueva. */
    val excluded: Set<Id>,
    val signSeed: ByteArray,
    val masterKey: ByteArray,
)

/** [IDENTITY]: lo decide quien llama, antes de rotar. */
enum class DropReason { IDENTITY, SIGNATURE, EPOCH, REVOKED, UNDECRYPTABLE, QUARANTINED }

class Dropped(val id: Id, val reason: DropReason)

/** [keyEpoch] es la epoch anterior: la que el servidor debe encontrar. */
class RotatedNode(val id: Id, val parentId: Id, val keyEpoch: Long, val wrappedKey: ByteArray, val encMeta: ByteArray)
class RotatedVersion(val id: Id, val wrappedCvk: ByteArray)
class RotatedShare(val id: Id, val sealedKey: ByteArray, val signature: ByteArray)
class RotatedLink(val id: Id, val wrappedNk: ByteArray, val ownerCopy: ByteArray)
class RotatedRequest(val id: Id, val ownerKey: ByteArray)

class RotationOutput(
    val nodes: MutableList<RotatedNode> = ArrayList(),
    val versions: MutableList<RotatedVersion> = ArrayList(),
    val shares: MutableList<RotatedShare> = ArrayList(),
    val links: MutableList<RotatedLink> = ArrayList(),
    val requests: MutableList<RotatedRequest> = ArrayList(),
    val dropped: MutableList<Dropped> = ArrayList(),
    val droppedLinks: MutableList<Dropped> = ArrayList(),
    val droppedRequests: MutableList<Dropped> = ArrayList(),
    /** Raíces de subárboles cuya NK no abre. */
    val lostNodes: MutableList<Id> = ArrayList(),
    /** Versiones cuya CVK no abre. */
    val lostVersions: MutableList<Id> = ArrayList(),
    /** Nodos con el nombre ilegible: salen con uno provisional ([provisionalName]) y lo demás que se lea. Sin confirmarlo no se manda. */
    val lostNames: MutableList<Id> = ArrayList(),
)

/** Como la web, byte a byte. */
fun provisionalName(id: Id) = "recuperado-${id.toString().take(8)}"

private fun invalid(message: String): Nothing = throw CryptoError(Code.INVALID_ARGUMENT, message)

/** Lo que da [block], o null si no abre. Un dato de tamaño imposible es otro dato que no abre. */
private inline fun <T> openOrNull(block: () -> T): T? = try {
    block()
} catch (_: CryptoError) {
    null
} catch (_: IllegalArgumentException) {
    null
}

private class ReqKey(val folderId: Id, val pair: BoxKeyPair)

private class Step(val node: RotationNode, val oldParent: ByteArray, val newParent: ByteArray)

/**
 * NK nuevas a la epoch siguiente para todo el subárbol, con sus versiones, y los permisos, enlaces y
 * solicitudes que se mantienen. Solo se mantiene un permiso con la firma del propio dueño sobre sus
 * datos actuales, y un enlace o una solicitud cuya copia abre con su MK a la epoch vigente: el
 * servidor no puede colar a nadie.
 */
fun rotateSubtree(input: RotationInput): RotationOutput {
    val byId = input.nodes.associateBy { it.id }
    if (byId.size != input.nodes.size) invalid("nodos repetidos en la rotación")
    val root = byId[input.rootId]
    if (root == null || root.parentId != input.parentId) invalid("la raíz de la rotación no cuadra")
    val children = HashMap<Id, MutableList<RotationNode>>()
    for (n in input.nodes) {
        if (n.id == input.rootId) continue
        if (n.parentId !in byId) invalid("nodo fuera del subárbol de la rotación")
        children.getOrPut(n.parentId) { ArrayList() } += n
    }
    val versionCount = input.versions.groupingBy { it.nodeId }.eachCount()
    val ownerPk = signPublicKeyFromSeed(input.signSeed)
    if (input.masterKey.size != KEY_BYTES) invalid("la rotación necesita la MK")
    if (input.versions.any { it.nodeId !in byId }) invalid("versión de un nodo fuera del subárbol")
    if (input.shares.any { it.grant.nodeId !in byId }) invalid("grant fuera del subárbol")
    if (input.links.any { it.nodeId !in byId }) invalid("enlace fuera del subárbol")
    if (input.requests.any { it.folderId !in byId }) invalid("solicitud fuera del subárbol")

    val oldKeys = HashMap<Id, ByteArray>()
    val newKeys = HashMap<Id, ByteArray>()
    val reqKeys = HashMap<Id, ReqKey>()
    val lost = HashSet<Id>()
    val out = RotationOutput()

    /** Marca el subárbol como perdido y dice cuántos nodos tiene. */
    fun markLost(id: Id): Int {
        val stack = ArrayDeque(listOf(id))
        var n = 0
        while (stack.isNotEmpty()) {
            val cur = stack.removeLast()
            if (!lost.add(cur)) continue
            n++
            children[cur]?.forEach { stack += it.id }
        }
        return n
    }
    try {
        for (r in input.requests) {
            val why = when {
                r.id in input.excluded -> DropReason.REVOKED
                r.keyEpoch != byId.getValue(r.folderId).keyEpoch -> DropReason.EPOCH
                else -> {
                    val pair = openOrNull { unwrapRequestOwnerKey(input.masterKey, r.ownerKey, r.id, r.folderId, r.keyEpoch, r.pkReq) }
                    if (pair != null) reqKeys.put(r.id, ReqKey(r.folderId, pair))?.let { memzero(it.pair.secretKey) }
                    if (pair == null) DropReason.SIGNATURE else null
                }
            }
            if (why != null) out.droppedRequests += Dropped(r.id, why)
        }
        // En anchura desde la raíz. Un ciclo que no cuelga de ella deja la cuenta corta.
        val queue = ArrayDeque(listOf(Step(root, input.parentNk, input.parentNk)))
        var reached = 0
        while (queue.isNotEmpty()) {
            val step = queue.removeFirst()
            val node = step.node
            if (node.keyEpoch !in 0 until MAX_EPOCH) invalid("epoch agotado")
            // Va sellada hacia el administrador: se acepta antes de rotar, no se aparta como ilegible.
            if (node.wrapKind == WrapKind.SEALED_IMPORT) throw CryptoError(Code.IMPORT_PENDING, "importación sin aceptar en el subárbol")
            val open = {
                if (node.wrapKind == WrapKind.SEALED_REQUEST) {
                    val req = node.wrapRef?.let(reqKeys::get)
                    if (req == null || req.folderId != node.parentId) throw CryptoError(Code.CONTEXT_MISMATCH, "solicitud desconocida")
                    // Una solicitud solo crea archivos con una versión: otra cosa la inventó el servidor.
                    if (!children[node.id].isNullOrEmpty() || (versionCount[node.id] ?: 0) > 1) {
                        throw CryptoError(Code.CONTEXT_MISMATCH, "archivo de solicitud inesperado")
                    }
                    openSealedNodeKeyForRequest(req.pair, node.wrappedKey, node.id, node.wrapRef)
                } else {
                    unwrapNodeKey(step.oldParent, node.wrappedKey, node.id, node.parentId, node.keyEpoch)
                }
            }
            // La raíz debe abrir siempre: su padre es nuestro.
            val oldNk = if (node.id == input.rootId) open() else openOrNull(open)
            if (oldNk == null) {
                out.lostNodes += node.id
                reached += markLost(node.id)
                continue
            }
            reached++
            oldKeys[node.id] = oldNk
            val newNk = generateKey()
            newKeys[node.id] = newNk
            val meta = openOrNull { decryptNodeMeta(oldNk, node.id, node.encMeta) } ?: run {
                out.lostNames += node.id
                NodeMeta(salvageNodeMeta(oldNk, node.id, node.encMeta) + ("name" to provisionalName(node.id)))
            }
            out.nodes += RotatedNode(
                node.id,
                node.parentId,
                node.keyEpoch,
                wrapNodeKey(step.newParent, newNk, node.id, node.parentId, node.keyEpoch + 1),
                encryptNodeMeta(newNk, node.id, meta),
            )
            children[node.id]?.forEach { queue += Step(it, oldNk, newNk) }
        }
        if (reached != input.nodes.size) invalid("el subárbol de la rotación tiene nodos sueltos")

        for (v in input.versions) {
            if (v.nodeId in lost) continue
            val epoch = byId.getValue(v.nodeId).keyEpoch
            val cvk = openOrNull { unwrapContentKey(oldKeys.getValue(v.nodeId), v.wrappedCvk, v.id, v.nodeId, epoch) }
            if (cvk == null) {
                out.lostVersions += v.id
                continue
            }
            try {
                out.versions += RotatedVersion(v.id, wrapContentKey(newKeys.getValue(v.nodeId), cvk, v.id, v.nodeId, epoch + 1))
            } finally {
                memzero(cvk)
            }
        }

        for (s in input.shares) {
            val g = s.grant
            val epoch = byId.getValue(g.nodeId).keyEpoch
            val why = when {
                g.nodeId in lost -> DropReason.UNDECRYPTABLE
                g.grantId in input.excluded -> DropReason.REVOKED
                // De una epoch anterior: la repetición de uno ya rotado.
                g.epoch != epoch -> DropReason.EPOCH
                openOrNull { verifyGrant(ownerPk, g, s.granteePkEnc, s.signature) } != true -> DropReason.SIGNATURE
                else -> null
            }
            if (why != null) {
                out.dropped += Dropped(g.grantId, why)
                continue
            }
            val sealed = sealNodeKeyForUser(s.granteePkEnc, g.nodeId, epoch + 1, newKeys.getValue(g.nodeId))
            val next = Grant(g.grantId, g.nodeId, g.granteeId, g.role, epoch + 1, g.granteeKeyVersion, sealed)
            out.shares += RotatedShare(g.grantId, sealed, signGrant(input.signSeed, next, s.granteePkEnc))
        }

        for (r in input.requests) {
            val req = reqKeys[r.id] ?: continue
            if (r.folderId in lost) {
                out.droppedRequests += Dropped(r.id, DropReason.UNDECRYPTABLE)
                continue
            }
            val epoch = byId.getValue(r.folderId).keyEpoch + 1
            out.requests += RotatedRequest(r.id, wrapRequestOwnerKey(input.masterKey, req.pair.secretKey, r.id, r.folderId, epoch))
        }

        for (l in input.links) {
            val epoch = byId.getValue(l.nodeId).keyEpoch
            var copy: LinkOwnerCopy? = null
            val why = when {
                l.nodeId in lost -> DropReason.UNDECRYPTABLE
                l.id in input.excluded -> DropReason.REVOKED
                l.keyEpoch != epoch -> DropReason.EPOCH
                else -> {
                    copy = openOrNull { unwrapLinkOwnerCopy(input.masterKey, l.ownerCopy, l.id, l.nodeId, epoch) }
                    if (copy == null) DropReason.SIGNATURE else null
                }
            }
            if (why != null || copy == null) {
                out.droppedLinks += Dropped(l.id, why ?: DropReason.SIGNATURE)
                continue
            }
            try {
                out.links += RotatedLink(
                    l.id,
                    wrapLinkNodeKey(copy.kLink, newKeys.getValue(l.nodeId), l.id, l.nodeId),
                    wrapLinkOwnerCopy(input.masterKey, copy, l.id, l.nodeId, epoch + 1),
                )
            } finally {
                memzero(copy.linkSecret, copy.kLink)
            }
        }
        return out
    } finally {
        oldKeys.values.forEach { memzero(it) }
        newKeys.values.forEach { memzero(it) }
        reqKeys.values.forEach { memzero(it.pair.secretKey) }
    }
}

/** Archivo recibido, ya con clave propia: lo que se manda al servidor. */
class AdoptedFile(val keyEpoch: Long, val wrappedKey: ByteArray, val encMeta: ByteArray, val versions: List<RotatedVersion>)

/**
 * Acepta un archivo recibido por una solicitud. La NK la eligió quien lo envió, así que se acepta
 * como una rotación: NK nueva y la CVK de cada versión envuelta de nuevo. Si alguna no abre, falla.
 */
fun rekeySealedFile(req: BoxKeyPair, requestId: Id, node: RotationNode, parentNk: ByteArray, versions: List<RotationVersion>): AdoptedFile {
    if (node.keyEpoch !in 0 until MAX_EPOCH) invalid("epoch agotado")
    val epoch = node.keyEpoch + 1
    var oldNk: ByteArray? = null
    var nk: ByteArray? = null
    val cvks = ArrayList<ByteArray>()
    try {
        oldNk = openSealedNodeKeyForRequest(req, node.wrappedKey, node.id, requestId)
        nk = generateKey()
        val meta = decryptNodeMeta(oldNk, node.id, node.encMeta)
        val out = versions.map { v ->
            val cvk = unwrapContentKey(oldNk, v.wrappedCvk, v.id, node.id, node.keyEpoch).also { cvks += it }
            RotatedVersion(v.id, wrapContentKey(nk, cvk, v.id, node.id, epoch))
        }
        val wrapped = wrapNodeKey(parentNk, nk, node.id, node.parentId, epoch)
        return AdoptedFile(epoch, wrapped, encryptNodeMeta(nk, node.id, meta), out)
    } finally {
        memzero(oldNk, nk)
        cvks.forEach { memzero(it) }
    }
}
