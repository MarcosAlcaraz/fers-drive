package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.DropReason
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.RotationInput
import io.github.marcosalcaraz.fersdrive.crypto.RotationOutput
import io.github.marcosalcaraz.fersdrive.crypto.RotationShare
import io.github.marcosalcaraz.fersdrive.crypto.rotateSubtree
import io.github.marcosalcaraz.fersdrive.crypto.wrapNodeKey
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/** Elementos que no se pueden descifrar y que impiden rotar mientras el dueño no los aparte. */
class RotationBlocked(val ids: Set<Id>) : TreeError("rotation_blocked")

/** Un acceso que no se mantuvo al rotar. */
class DroppedGrant(val username: String, val reason: DropReason)

class Rotated(val dropped: List<DroppedGrant>, val quarantined: Int)

/** Una rotación lista para mandar y lo que hay que comprobar y anotar después. */
internal class PreparedRotation(
    val body: String,
    private val expected: List<Expected>,
    val root: Id,
    val rootEpoch: Long,
    /** Todo lo que cubre. */
    val nodes: Set<Id>,
    val result: Rotated,
    private val grants: Map<Id, KeyringPrefs.GrantRecord>,
    private val forget: Set<Id>,
    /** Las intenciones que cubre, tal como estaban: una posterior sigue en pie. */
    private val covered: Map<Id, KeyringPrefs.Intent>,
) {
    class Expected(val id: Id, val parent: Id, val epoch: Long, val wrappedKey: ByteArray)

    /** ¿Guardó el servidor exactamente esto? */
    fun landed(tree: DriveTree) = expected.all { e ->
        val n = tree.node(e.id)
        n != null && !n.foreign && n.epoch == e.epoch && n.parent == e.parent && n.wrappedKey.contentEquals(e.wrappedKey)
    }

    /** Todo en una escritura: el suelo nuevo, los permisos que quedan y las intenciones cumplidas. */
    fun note(prefs: KeyringPrefs) {
        prefs.raise(root, rootEpoch)
        prefs.grants.putAll(grants)
        // Lo que se quitó y el servidor ya no traía tampoco cuenta.
        prefs.grants -= forget + covered.values.flatMap { it.revoked }.mapNotNull(::parseId)
        for ((id, intent) in covered) if (prefs.rotations[id] == intent) prefs.rotations -= id
    }
}

/**
 * Comprueba el plan del servidor y rota con él. Nada del plan es de fiar: la raíz debe ser la que se acaba de
 * sincronizar, tiene que venir todo lo que hay debajo, nada puede estar por debajo de su suelo y cada persona
 * debe estar en el llavero. [quarantine]: lo ilegible que el dueño aceptó apartar.
 */
internal fun DriveTree.prepareRotation(plan: RotationPlan, id: Id, quarantine: Set<Id>): PreparedRotation {
    val local = node(id)
    if (local == null || local.foreign || local.parent == null) throw TreeError("forbidden")
    val root = plan.nodes.firstOrNull { it.id == id }
    if (plan.root != id || root == null || plan.parent != local.parent || root.parentId != local.parent ||
        root.keyEpoch != local.epoch || !root.wrappedKey.contentEquals(local.wrappedKey)
    ) throw TreeError("rotation_stale")
    val parents = plan.nodes.associate { it.id to it.parentId }
    // Lo que el servidor se callara se quedaría con una clave que ya no abre nadie.
    if (!parents.keys.containsAll(subtree(id))) throw TreeError("rotation_stale")
    if (!floors.fresh || !synced) throw TreeError("keyring_stale")
    if (plan.nodes.any { it.keyEpoch < floors.floor(it.id) }) throw TreeError("key_rollback")
    val prefs = floors.prefs
    val excluded = (prefs.rotations.values.flatMap { it.revoked } + prefs.gone).mapNotNullTo(HashSet(), ::parseId)
    for (s in plan.shares) {
        if (s.id in excluded) continue
        val who = floors.check(s.grantee)
        // Con otras claves que las fijadas no pasa de su firma; a quien no está en el llavero no se le sella nada.
        if (!who.valid || who.trust == Trust.NEW) throw TreeError("contact_unknown")
        if (s.signature == null) throw LoginError("bad_response")
    }
    val out = try {
        useKey(local.parent) { parentNk, _ ->
            useAccount { mk, seed ->
                rotateSubtree(
                    RotationInput(
                        id, local.parent, parentNk, plan.nodes, plan.versions,
                        plan.shares.map { RotationShare(it.grant, it.grantee.pkEnc, it.signature ?: ByteArray(0)) },
                        plan.links, plan.requests, excluded, seed, mk,
                    ),
                )
            }
        }
    } catch (e: CryptoError) {
        throw when (e.code) {
            CryptoError.Code.IMPORT_PENDING -> TreeError("import_pending")
            CryptoError.Code.INVALID_ARGUMENT -> LoginError("bad_response")
            else -> e
        }
    }

    // Solo lo más alto de lo ilegible: lo que cuelga va con ello.
    val versionNode = plan.versions.associate { it.id to it.nodeId }
    val candidates = out.lostNodes.toSet() + out.lostVersions.map(versionNode::getValue)
    fun under(node: Id, set: Set<Id>): Boolean {
        var at = node
        while (at != id) {
            at = parents.getValue(at)
            if (at in set) return true
        }
        return false
    }
    val top = candidates.filterTo(HashSet()) { !under(it, candidates) }
    // Un archivo suelto con una versión ilegible: apartarlo no dejaría nada que rotar.
    if (id in top) throw TreeError("damaged")
    if (!quarantine.containsAll(top)) throw RotationBlocked(top)
    val apart = parents.keys.filterTo(HashSet()) { it in top || top.isNotEmpty() && under(it, top) }
    val rescued = top.associateWith { if (it in out.lostNodes) null else forRoot(it) }

    val shares = plan.shares.associateBy { it.id }
    val links = plan.links.associate { it.id to it.nodeId }
    val requests = plan.requests.associate { it.id to it.folderId }
    val kept = out.nodes.filter { it.id !in apart }
    val keptShares = out.shares.filter { shares.getValue(it.id).node !in apart }
    val keptLinks = out.links.filter { links.getValue(it.id) !in apart }
    val dropped = out.dropped.filter { shares.getValue(it.id).node !in apart }
    val body = body(out, kept.map { it.id }.toSet(), versionNode, shares.mapValues { it.value.node }, links, requests, rescued)
    return PreparedRotation(
        body,
        kept.map { PreparedRotation.Expected(it.id, it.parentId, it.keyEpoch + 1, it.wrappedKey) },
        id,
        local.epoch + 1,
        parents.keys,
        Rotated(
            dropped.map { DroppedGrant(shares.getValue(it.id).grantee.username, it.reason) } +
                plan.shares.filter { it.node in apart }.map { DroppedGrant(it.grantee.username, DropReason.QUARANTINED) },
            top.size,
        ),
        keptShares.associate { s -> s.id to shares.getValue(s.id).let { KeyringPrefs.GrantRecord(it.node, it.grantee.id.toString()) } },
        shares.keys - keptShares.map { it.id }.toSet() + (links.keys - keptLinks.map { it.id }.toSet()),
        prefs.rotations.filterKeys { it in parents },
    )
}

/** La NK antigua de un archivo con una versión ilegible, envuelta para mi raíz; null si ya no se puede. */
private fun DriveTree.forRoot(id: Id): ByteArray? = try {
    useKey(rootId) { rootNk, _ -> useKey(id) { nk, n -> wrapNodeKey(rootNk, nk, id, rootId, n.epoch) } }
} catch (_: TreeError) {
    null
} catch (_: CryptoError) {
    null
}

private fun body(
    out: RotationOutput,
    kept: Set<Id>,
    versions: Map<Id, Id>,
    shares: Map<Id, Id>,
    links: Map<Id, Id>,
    requests: Map<Id, Id>,
    quarantine: Map<Id, ByteArray?>,
): String {
    fun <T> List<T>.json(id: (T) -> Id, node: (Id) -> Id?, block: JSONObject.(T) -> Unit) = JSONArray().also { a ->
        for (x in this) if (node(id(x)) in kept) a.put(JSONObject().put("id", id(x).toString()).apply { block(x) })
    }
    fun List<io.github.marcosalcaraz.fersdrive.crypto.Dropped>.ids(node: Map<Id, Id>) =
        JSONArray(filter { node[it.id] in kept }.map { it.id.toString() })
    return JSONObject()
        .put("nodes", out.nodes.json({ it.id }, { it }) {
            put("parentId", it.parentId.toString()).put("keyEpoch", it.keyEpoch)
            put("wrappedKey", encodeB64Url(it.wrappedKey)).put("encMeta", encodeB64Url(it.encMeta))
        })
        .put("versions", out.versions.json({ it.id }, versions::get) { put("wrappedCvk", encodeB64Url(it.wrappedCvk)) })
        .put("shares", out.shares.json({ it.id }, shares::get) {
            put("sealedKey", encodeB64Url(it.sealedKey)).put("signature", encodeB64Url(it.signature))
        })
        .put("dropShares", out.dropped.ids(shares))
        .put("links", out.links.json({ it.id }, links::get) {
            put("wrappedNk", encodeB64Url(it.wrappedNk)).put("ownerCopy", encodeB64Url(it.ownerCopy))
        })
        .put("dropLinks", out.droppedLinks.ids(links))
        .put("requests", out.requests.json({ it.id }, requests::get) { put("ownerKey", encodeB64Url(it.ownerKey)) })
        .put("dropRequests", out.droppedRequests.ids(requests))
        // Con lo apartado, el servidor borra sus permisos, enlaces y solicitudes.
        .put("quarantine", JSONArray(quarantine.map { (id, key) ->
            JSONObject().put("id", id.toString()).apply { key?.let { put("wrappedKey", encodeB64Url(it)) } }
        }))
        .toString()
}

/** ¿Pudo llegar al servidor aunque no haya respuesta que valga? */
internal fun uncertain(e: Exception) = e is IOException || e is LoginError && (e.status >= 500 || e.code == "bad_response" || e.code == "http_error")

/**
 * Rotaciones de claves de lo propio (docs/criptografia.md §2.7), como `rotate`, `ensureWritable` y
 * `withAccessCheck` de `apps/web/src/drive/store.ts`. La intención queda en el llavero antes de quitar nada y
 * solo se borra al ver guardado lo que se mandó: lo que se corte se retoma aquí o en cualquier otro
 * dispositivo. Desde el hilo principal y con el turno de los cambios (`Changes.exclusive`).
 */
internal class Rotations(private val link: DriveLink, private val keyring: Keyring) {
    private suspend fun <T> work(block: DriveTree.() -> T): T = withContext(link.work) { link.tree.block() }
    private suspend fun <T> io(block: () -> T): T = withContext(link.io) { block() }

    /** Rota el subárbol de [id]. Lanza [RotationBlocked] si hay algo ilegible que no esté en [quarantine]. */
    suspend fun rotate(id: Id, quarantine: Set<Id> = emptySet()): Rotated {
        work { if (node(id)?.let { !it.foreign && it.parent != null } != true) throw TreeError("forbidden") }
        keyring.update { intend(id, "manual") }
        var attempt = 0
        while (true) {
            try {
                link.freshen(force = true)
                val plan = io { link.api.rotationPlan(id) }
                val next = work { prepareRotation(plan, id, quarantine) }
                try {
                    io { link.api.rotate(id, next.body) }
                } catch (e: Exception) {
                    if (!uncertain(e)) throw e
                    link.resync()
                    if (!work { next.landed(this) }) throw e
                }
                link.resync()
                // Un 200 no basta: si no quedó lo que se mandó, la intención sigue y no se escribe ahí.
                if (!work { next.landed(this) }) throw TreeError("rotation_unverified")
                work {
                    floors.opened(id, next.rootEpoch)
                    pendingRotations = pendingRotations - next.nodes
                }
                link.saveFloors()
                keyring.update(next::note)
                link.changed()
                return next.result
            } catch (e: Exception) {
                val stale = (e as? TreeError)?.code == "rotation_stale" || (e as? LoginError)?.code == "rotation_stale"
                if (++attempt >= MAX_ATTEMPTS || !stale && !uncertain(e)) throw e
                delay(500L shl attempt)
            }
        }
    }

    /**
     * Antes de escribir en [id]: completa las rotaciones que anotó esta cuenta en su cadena. La que solo marca
     * el servidor no se hace sin que el dueño la confirme.
     */
    suspend fun ensureWritable(id: Id) {
        var pending = work { pendingOn(id) }
        if (pending.second.isNotEmpty()) {
            // Quizá la anotó hace un momento otro de mis dispositivos.
            link.freshen(force = true)
            pending = work { pendingOn(id) }
        }
        val (mine, server) = pending
        if (server.isNotEmpty()) throw TreeError("rotation_pending_owner")
        // Una de arriba cubre también las de abajo.
        for (root in mine) if (work { root in floors.intents }) rotate(root)
    }

    /**
     * Hace un cambio que cuelga [id] de [to] (mover, o restaurar en otra carpeta) y, si alguien pierde con ello
     * el acceso heredado, rota después. Es la entrada para cualquier otra parte de la app: ella sola pone al
     * día el árbol, completa lo pendiente, anota la intención antes de [change] y la retira si no llegó a
     * hacerse. [change] tiene que envolver la clave con `DriveTree.rewrap` y mandarla; si se repite una petición
     * cortada, que lo haga dentro. Lanza lo que lance [change]; el fallo de la rotación, que se retomará, lo
     * recibe [onPending].
     */
    suspend fun withAccessCheck(id: Id, to: Id, onPending: (Exception) -> Unit, change: suspend () -> Unit): Rotated? {
        link.freshen(force = true)
        ensureWritable(id)
        ensureWritable(to)
        val lost = work { node(id)?.foreign == false && losesAccess(id, to) }
        if (lost) keyring.update { intend(id, "move") }
        try {
            change()
        } catch (e: Exception) {
            // Ante la duda, la intención se queda: como mucho se rotará de más.
            if (lost && !uncertain(e)) forgetMove(id, to)
            throw e
        }
        try {
            link.freshen(force = true)
            // Quizá se compartió justo antes de moverlo: entonces lo marca el servidor.
            return if (lost || work { node(id)?.foreign == false && id in pendingRotations }) rotate(id) else null
        } catch (e: Exception) {
            if (link.errorOf(e).status == 401) throw e
            onPending(e)
            return null
        }
    }

    /** Solo si se ve que no se movió. */
    private suspend fun forgetMove(id: Id, to: Id) {
        try {
            link.resync()
            if (work { node(id)?.parent } != to) keyring.update { if (rotations[id]?.reason == "move") rotations -= id }
        } catch (e: Exception) {
            link.errorOf(e)
        }
    }

    class Resumed(
        val done: Int,
        val dropped: List<DroppedGrant>,
        /** Las marca el servidor y no constan aquí: las confirma el dueño en «Compartir». */
        val unconfirmed: List<Id>,
        /** Anotadas aquí sobre algo que el servidor ya no enseña. */
        val missing: List<Id>,
        val failed: List<Pair<Id, String>>,
    )

    /** `runPendingRotations`: retoma las anotadas; un fallo no para las demás. */
    suspend fun resume(): Resumed {
        link.freshen(force = true)
        val (intents, marked) = work { floors.intents.toList() to pendingRotations.filter { it !in floors.intents && node(it)?.foreign == false } }
        val (there, missing) = work { intents.partition { node(it)?.foreign == false } }
        val dropped = ArrayList<DroppedGrant>()
        val failed = ArrayList<Pair<Id, String>>()
        var done = 0
        for (id in there) {
            // La cubrió una anterior.
            if (!work { id in floors.intents }) continue
            try {
                dropped += rotate(id).dropped
                done++
            } catch (e: Exception) {
                val error = link.errorOf(e)
                if (error.status == 401) throw e
                failed += id to error.code
            }
        }
        return Resumed(done, dropped, marked, missing, failed)
    }

    /** El dueño descarta una intención sobre algo que ya no existe. */
    suspend fun discard(id: Id) = keyring.update { rotations -= id }

    private companion object {
        const val MAX_ATTEMPTS = 3
    }
}
