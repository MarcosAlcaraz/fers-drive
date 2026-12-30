package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.DropReason
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.RotationInput
import io.github.marcosalcaraz.fersdrive.crypto.RotationOutput
import io.github.marcosalcaraz.fersdrive.crypto.RotationShare
import io.github.marcosalcaraz.fersdrive.crypto.blake2b
import io.github.marcosalcaraz.fersdrive.crypto.rotateSubtree
import io.github.marcosalcaraz.fersdrive.crypto.utf8
import io.github.marcosalcaraz.fersdrive.crypto.wrapNodeKey
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import java.io.IOException
import kotlinx.coroutines.delay
import kotlinx.coroutines.withContext
import org.json.JSONArray
import org.json.JSONObject

/**
 * Algo que no se puede descifrar y qué le pasaría al rotar: se aparta a la papelera, con lo que lleva dentro, o
 * ([apart] = false) se queda en su sitio con un nombre provisional, que sale de su id. Dos son iguales si se enseñan
 * igual y les pasa lo mismo: aceptar una no vale para otro nombre, otra ruta u otro tipo.
 */
class Unreadable(
    val id: Id,
    val apart: Boolean,
    val inside: Set<Id>,
    /** El último nombre que se pudo leer aquí. */
    val name: String?,
    val within: Place?,
    val folder: Boolean,
) {
    /** Una carpeta y la de encima, null si es «Mi unidad»: lo ilegible de una misma rama la comparte. */
    class Place(val name: String?, val up: Place?) {
        /** De toda la ruta: compararla nombre a nombre crecería con la profundidad. */
        private val mark: ByteArray = blake2b(
            32,
            byteArrayOf(if (up == null) 0 else 1) + (up?.mark ?: ByteArray(0)) + byteArrayOf(if (name == null) 0 else 1) + utf8(name.orEmpty()),
        )

        override fun equals(other: Any?) = other is Place && mark.contentEquals(other.mark)
        override fun hashCode() = mark.contentHashCode()
    }

    /** Dónde está, desde «Mi unidad»; null en lo que tampoco se lea. */
    val path: List<String?> get() = generateSequence(within) { it.up }.take(DriveTree.MAX_DEPTH).map { it.name }.toList().asReversed()

    override fun equals(other: Any?) = other is Unreadable && id == other.id && apart == other.apart && inside == other.inside &&
        name == other.name && folder == other.folder && within == other.within

    override fun hashCode() = id.hashCode()
    override fun toString() = "Unreadable($id)"
}

/** Lo ilegible que impide rotar mientras el dueño no acepte lo que le pasaría. */
class RotationBlocked(val items: Set<Unreadable>) : TreeError("rotation_blocked")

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
    private val sent: Sent,
    /** Las intenciones que cubre, tal como estaban: una posterior sigue en pie. */
    private val covered: Map<Id, KeyringPrefs.Intent>,
) {
    class Expected(val id: Id, val parent: Id, val epoch: Long, val wrappedKey: ByteArray, val encMeta: ByteArray, val trashed: Boolean = false)

    /** Lo que se mandó y no viaja al sincronizar. */
    class Sent(
        val versions: Map<Id, ByteArray>,
        val shares: Map<Id, SentShare>,
        val links: Map<Id, ByteArray>,
        val requests: Map<Id, ByteArray>,
        /** Permisos, enlaces y solicitudes que ya no deben estar, aunque el plan no los trajera. */
        val dropped: Set<Id>,
    )

    class SentShare(val role: GrantRole, val epoch: Long, val sealed: ByteArray, val signature: ByteArray, val who: Owner)

    /** Los nodos, también los apartados: ¿están exactamente como se mandaron? */
    fun landed(tree: DriveTree) = expected.all { e ->
        val n = tree.node(e.id)
        n != null && !n.foreign && n.epoch == e.epoch && n.parent == e.parent && n.wrappedKey.contentEquals(e.wrappedKey) &&
            n.encMeta.contentEquals(e.encMeta) && (!e.trashed || n.trashed)
    }

    /**
     * Lo demás, con el plan que da el servidor después: los sobres de las versiones, los permisos, y las copias del
     * dueño de enlaces y solicitudes. Una versión que falte o cualquier diferencia vale como que no: se rota de más.
     * El sobre de un enlace para quien lo abre no lo enseña ninguna petición del dueño.
     */
    fun confirmed(plan: RotationPlan): Boolean {
        val epochs = plan.nodes.associate { it.id to it.keyEpoch }
        val versions = plan.versions.associate { it.id to it.wrappedCvk }
        val shares = plan.shares.associateBy { it.id }
        val links = plan.links.associateBy { it.id }
        val requests = plan.requests.associateBy { it.id }
        return sent.versions.all { (id, key) -> versions[id]?.contentEquals(key) == true } &&
            sent.shares.all { (id, s) ->
                shares[id]?.run { role == s.role && grant.epoch == s.epoch && grant.sealed.contentEquals(s.sealed) && signature.contentEquals(s.signature) } == true
            } &&
            sent.links.all { (id, copy) -> links[id]?.let { it.ownerCopy.contentEquals(copy) && it.keyEpoch == epochs[it.nodeId] } == true } &&
            sent.requests.all { (id, key) -> requests[id]?.let { it.ownerKey.contentEquals(key) && it.keyEpoch == epochs[it.folderId] } == true } &&
            sent.dropped.none { it in shares || it in links || it in requests }
    }

    /** Alguien incluido aquí ya no debería estarlo, según el llavero de ahora: lo quitó otro dispositivo, o cambió de claves. */
    fun late(floors: EpochFloors): Boolean {
        val excluded = floors.excluded()
        return sent.shares.any { (id, s) -> id in excluded || floors.check(s.who).trust != Trust.PINNED } ||
            sent.links.keys.any { it in excluded } || sent.requests.keys.any { it in excluded }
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
 * debe estar en el llavero. [accepted]: lo ilegible, tal como se le enseñó al dueño; vale solo para eso mismo.
 */
internal fun DriveTree.prepareRotation(plan: RotationPlan, id: Id, accepted: Set<Unreadable>): PreparedRotation {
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
    val excluded = floors.excluded()
    // Con cualquiera de las dos claves distinta de la fijada no se le renueva nada, aunque la firma cuadre.
    val changed = HashSet<Id>()
    for (s in plan.shares) {
        if (s.id in excluded) continue
        when (floors.check(s.grantee).trust) {
            Trust.PINNED -> Unit
            // A quien no está en el llavero no se le sella nada, ni se le quita sin que el dueño lo vea.
            Trust.NEW -> throw TreeError("contact_unknown")
            Trust.CHANGED -> changed += s.id
        }
        if (s.signature == null) throw LoginError("bad_response")
    }
    val out = try {
        useKey(local.parent) { parentNk, _ ->
            useAccount { mk, seed ->
                rotateSubtree(
                    RotationInput(
                        id, local.parent, parentNk, plan.nodes, plan.versions,
                        plan.shares.map { RotationShare(it.grant, it.grantee.pkEnc, it.signature ?: ByteArray(0)) },
                        plan.links, plan.requests, excluded + changed, seed, mk,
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
    // Un archivo suelto con una versión ilegible: apartarlo no dejaría nada que rotar.
    if (id in candidates) throw TreeError("damaged")
    val apart = highest(id, parents, candidates)
    val top = apart.values.toHashSet()
    val inside = HashMap<Id, MutableSet<Id>>()
    for ((n, at) in apart) if (n != at) inside.getOrPut(at) { HashSet() } += n
    val unreadable = unreadable(top, inside, out.lostNames.filter { it !in apart }, parents)
    if (unreadable.isNotEmpty() && unreadable != accepted) throw RotationBlocked(unreadable)
    val lostNodes = out.lostNodes.toHashSet()
    // La NK antigua de un archivo con una versión ilegible, envuelta para mi raíz; null si ya no se puede.
    val rescued = top.associateWith<Id, ByteArray?> { null } + useKey(rootId) { rootNk, _ ->
        useKeys(top.filter { it !in lostNodes }) { nk, n -> wrapNodeKey(rootNk, nk, n.id, rootId, n.epoch) }
    }

    val shares = plan.shares.associateBy { it.id }
    val links = plan.links.associate { it.id to it.nodeId }
    val requests = plan.requests.associate { it.id to it.folderId }
    val kept = out.nodes.filter { it.id !in apart }
    val keptShares = out.shares.filter { shares.getValue(it.id).node !in apart }
    val keptLinks = out.links.filter { links.getValue(it.id) !in apart }
    val dropped = out.dropped.filter { shares.getValue(it.id).node !in apart }
    val keptRequests = out.requests.filter { requests.getValue(it.id) !in apart }
    val before = plan.nodes.associateBy { it.id }
    val body = body(out, kept.map { it.id }.toSet(), versionNode, shares.mapValues { it.value.node }, links, requests, rescued)
    return PreparedRotation(
        body,
        kept.map { PreparedRotation.Expected(it.id, it.parentId, it.keyEpoch + 1, it.wrappedKey, it.encMeta) } +
            // Lo apartado, a la papelera, bajo mi raíz y con su clave de antes.
            top.map { before.getValue(it).run { PreparedRotation.Expected(it, rootId, keyEpoch, rescued[it] ?: wrappedKey, encMeta, trashed = true) } },
        id,
        local.epoch + 1,
        parents.keys,
        Rotated(
            dropped.map { DroppedGrant(shares.getValue(it.id).grantee.username, if (it.id in changed) DropReason.IDENTITY else it.reason) } +
                plan.shares.filter { it.node in apart }.map { DroppedGrant(it.grantee.username, DropReason.QUARANTINED) },
            top.size,
        ),
        keptShares.associate { s -> s.id to shares.getValue(s.id).let { KeyringPrefs.GrantRecord(it.node, it.grantee.id.toString()) } },
        shares.keys - keptShares.map { it.id }.toSet() + (links.keys - keptLinks.map { it.id }.toSet()),
        PreparedRotation.Sent(
            out.versions.filter { versionNode.getValue(it.id) !in apart }.associate { it.id to it.wrappedCvk },
            keptShares.associate { s ->
                s.id to shares.getValue(s.id).run { PreparedRotation.SentShare(role, grant.epoch + 1, s.sealedKey, s.signature, grantee) }
            },
            keptLinks.associate { it.id to it.ownerCopy },
            keptRequests.associate { it.id to it.ownerKey },
            excluded + shares.keys + links.keys + requests.keys - keptShares.map { it.id }.toSet() - keptLinks.map { it.id }.toSet() - keptRequests.map { it.id }.toSet(),
        ),
        prefs.rotations.filterKeys { it in parents },
    )
}

/** De cada nodo que es de [marked] o cuelga de uno, el más alto de ellos. Cada nodo se recorre una vez. */
internal fun highest(root: Id, parents: Map<Id, Id>, marked: Set<Id>): Map<Id, Id> {
    if (marked.isEmpty()) return emptyMap()
    val found = HashMap<Id, Id?>()
    found[root] = root.takeIf { it in marked }
    val up = ArrayList<Id>()
    for (n in parents.keys) {
        var at = n
        while (at !in found) {
            up += at
            at = parents.getValue(at)
        }
        var top = found[at]
        for (x in up.asReversed()) {
            if (top == null && x in marked) top = x
            found[x] = top
        }
        up.clear()
    }
    return found.entries.mapNotNull { (n, top) -> top?.let { n to it } }.toMap(HashMap())
}

/** Lo que se le enseña al dueño. Las carpetas de encima se recorren y se leen una vez, aunque cuelgue mucho de ellas. */
private fun DriveTree.unreadable(top: Set<Id>, inside: Map<Id, Set<Id>>, unnamed: List<Id>, parents: Map<Id, Id>): Set<Unreadable> {
    // Lo que el servidor no trajo al sincronizar solo se sabe de quién cuelga.
    fun above(id: Id) = (parents[id] ?: node(id)?.parent)?.takeIf { it != rootId }
    val around = LinkedHashSet<Id>()
    for (id in top + unnamed) {
        var at: Id? = id
        while (at != null && around.add(at)) at = above(at)
    }
    decryptNames(around.mapNotNull(::node))
    fun name(id: Id) = node(id)?.let { (peekName(it) as? NodeName.Known)?.name }
    val places = HashMap<Id, Unreadable.Place>()
    val up = ArrayList<Id>()
    fun place(id: Id): Unreadable.Place? {
        var at = above(id)
        while (at != null && at !in places) {
            up += at
            at = above(at)
        }
        var last = at?.let(places::getValue)
        for (x in up.asReversed()) last = Unreadable.Place(name(x), last).also { places[x] = it }
        up.clear()
        return last
    }
    fun item(id: Id, apart: Boolean, inside: Set<Id>) = Unreadable(id, apart, inside, name(id), place(id), node(id)?.folder ?: inside.isNotEmpty())
    return top.mapTo(HashSet()) { item(it, true, inside[it].orEmpty()) }.apply { unnamed.mapTo(this) { item(it, false, emptySet()) } }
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
    /** Accesos que no se mantuvieron en una rotación que nadie estaba mirando: antes de escribir, al mover o a medias. */
    var onDropped: (List<DroppedGrant>) -> Unit = {}

    private fun tell(dropped: List<DroppedGrant>) {
        if (dropped.isNotEmpty()) onDropped(dropped)
    }

    private suspend fun <T> work(block: DriveTree.() -> T): T = withContext(link.work) { link.tree.block() }
    private suspend fun <T> io(block: () -> T): T = withContext(link.io) { block() }

    /**
     * Rota el subárbol de [id]. Lanza [RotationBlocked] si hay algo ilegible que no sea justo lo [accepted].
     *
     * El llavero se relee dos veces. Justo antes de mandar: si otro dispositivo quitó a alguien mientras se
     * preparaba, se prepara de nuevo. Y después: si lo anotó con la petición en camino, se rota otra vez. Una
     * revocación anotada más tarde aún no tiene su rotación hecha, y esa partirá de esta o el servidor la
     * rechazará por atrasada: guarda cada rotación en una transacción, y solo si cubre exactamente los nodos,
     * versiones, permisos, enlaces y solicitudes que hay, con sus epochs.
     */
    suspend fun rotate(id: Id, accepted: Set<Unreadable> = emptySet()): Rotated {
        work { if (node(id)?.let { !it.foreign && it.parent != null } != true) throw TreeError("forbidden") }
        keyring.update { intend(id, "manual") }
        val dropped = ArrayList<DroppedGrant>()
        var quarantined = 0
        var attempt = 0
        var late = 0
        while (true) {
            try {
                link.freshen(force = true)
                val plan = io { link.api.rotationPlan(id) }
                val next = work { prepareRotation(plan, id, accepted) }
                keyring.reread()
                if (work { next.late(floors) }) {
                    if (++late > MAX_LATE) throw TreeError("rotation_stale")
                    continue
                }
                try {
                    io { link.api.rotate(id, next.body) }
                } catch (e: Exception) {
                    if (!uncertain(e)) throw e
                    link.resync()
                    if (!work { next.landed(this) }) throw e
                }
                link.resync()
                if (!work { next.landed(this) } || !next.confirmed(io { link.api.rotationPlan(id) })) {
                    keyring.reread()
                    // Un 200 no basta: si no quedó lo que se mandó, la intención sigue y no se escribe ahí. Si es
                    // que otro dispositivo quitó a alguien justo después, se rota sin esa persona.
                    if (!work { next.late(floors) } || ++late > MAX_LATE) throw TreeError("rotation_unverified")
                    continue
                }
                work {
                    floors.opened(id, next.rootEpoch)
                    pendingRotations = pendingRotations - next.nodes
                }
                link.saveFloors()
                dropped += next.result.dropped
                quarantined += next.result.quarantined
                keyring.reread()
                if (work { next.late(floors) }) {
                    if (++late > MAX_LATE) throw TreeError("rotation_stale")
                    // La de quien lo quitó puede estar anotada más arriba o más abajo; esta no se da por hecha.
                    keyring.update { intend(id, "revoke") }
                    continue
                }
                keyring.update(next::note)
                link.changed()
                return Rotated(dropped, quarantined)
            } catch (e: Exception) {
                val stale = (e as? TreeError)?.code == "rotation_stale" || (e as? LoginError)?.code == "rotation_stale"
                if (late > MAX_LATE || ++attempt >= MAX_ATTEMPTS || !stale && !uncertain(e)) {
                    // Los de una que sí se guardó antes de esta.
                    tell(dropped)
                    throw e
                }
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
        for (root in mine) if (work { root in floors.intents }) tell(rotate(root).dropped)
    }

    /**
     * Hace un cambio que cuelga [id] de [to] (mover, o restaurar en otra carpeta) y, si alguien pierde con ello
     * el acceso heredado, rota después. Es la entrada para cualquier otra parte de la app: ella sola pone al
     * día el árbol, completa lo pendiente, anota la intención antes de [change] y la retira si no llegó a
     * hacerse. [change] tiene que envolver la clave con `DriveTree.rewrap` y mandarla; si se repite una petición
     * cortada, que lo haga dentro. Lanza lo que lance [change]; el fallo de la rotación, que se retomará, lo
     * recibe [onPending].
     */
    suspend fun withAccessCheck(id: Id, to: Id, onPending: (Exception) -> Unit, change: suspend () -> Unit) {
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
            if (lost || work { node(id)?.foreign == false && id in pendingRotations }) tell(rotate(id).dropped)
        } catch (e: Exception) {
            if (link.errorOf(e).status == 401) throw e
            onPending(e)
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
        val failed: List<Failed>,
    )

    /** [passing]: puede arreglarse solo, así que se reintenta. */
    class Failed(val id: Id, val code: String, val passing: Boolean)

    /** `runPendingRotations`: retoma las anotadas, menos [skip]; un fallo no para las demás. */
    suspend fun resume(skip: Set<Id> = emptySet()): Resumed {
        link.freshen(force = true)
        val (intents, marked) = work { floors.intents.toList() to pendingRotations.filter { it !in floors.intents && node(it)?.foreign == false } }
        val (there, missing) = work { intents.partition { node(it)?.foreign == false } }
        val dropped = ArrayList<DroppedGrant>()
        val failed = ArrayList<Failed>()
        var done = 0
        for (id in there) {
            // La cubrió una anterior.
            if (id in skip || !work { id in floors.intents }) continue
            try {
                dropped += rotate(id).dropped
                done++
            } catch (e: Exception) {
                val error = link.errorOf(e)
                if (error.status == 401) throw e
                failed += Failed(id, error.code, uncertain(e) || error.status == 429 || error.code in PASSING)
            }
        }
        return Resumed(done, dropped, marked, missing, failed)
    }

    /** El dueño descarta una intención sobre algo que ya no existe. */
    suspend fun discard(id: Id) = keyring.update { rotations -= id }

    private companion object {
        const val MAX_ATTEMPTS = 3

        /** Red aparte, lo que se arregla solo: otro dispositivo a la vez, o un estado que cambia al sincronizar. */
        val PASSING = setOf("network", "conflict", "rotation_stale", "rotation_unverified", "rotation_pending", "stale_key", "keyring_stale")

        /** Revocaciones de otros dispositivos seguidas; si llegan más, la nota sigue y se retoma. */
        const val MAX_LATE = 5
    }
}
