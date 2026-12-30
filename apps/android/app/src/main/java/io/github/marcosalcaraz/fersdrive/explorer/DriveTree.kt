package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Grant
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.LocalPurpose
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.VersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.cipherSize
import io.github.marcosalcaraz.fersdrive.crypto.createHeader
import io.github.marcosalcaraz.fersdrive.crypto.decryptLocal
import io.github.marcosalcaraz.fersdrive.crypto.decryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.decryptVersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptLocal
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptVersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.generateKey
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.openGrant
import io.github.marcosalcaraz.fersdrive.crypto.unwrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapRootNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapNodeKey
import io.github.marcosalcaraz.fersdrive.login.LoginError
import java.util.IdentityHashMap

/** Por qué no se abre un nodo. */
open class TreeError(val code: String) : Exception(code)

sealed interface NodeName {
    class Known(val name: String) : NodeName

    /** Aún sin descifrar. */
    data object Pending : NodeName

    /** Recibido sin aceptar: solo lo abre la web. */
    data object Sealed : NodeName
    data object Unreadable : NodeName

    /** Epoch por debajo de su suelo. */
    data object Rollback : NodeName
}

/** Lo que se puede hacer con un elemento, y de quién es si no es mío. */
class Access(val write: Boolean, val structure: Boolean, val owner: Owner?) {
    companion object {
        val OWN = Access(write = true, structure = true, owner = null)
        val NONE = Access(write = false, structure = false, owner = null)
    }
}

/**
 * Árboles en memoria, el propio y lo recibido, y sus claves. El servidor puede servir cualquier cosa: se
 * aplican las mismas reglas que `apps/web/src/drive/store.ts` (docs/criptografia.md §2.18). No es seguro
 * entre hilos: todo se llama desde el hilo de trabajo del explorador, y ninguna NK sale de aquí más que el
 * tiempo de un [useKey].
 *
 * Sin [mk] solo enseña lo que se restauró de la copia del teléfono, hasta [unlock].
 */
class DriveTree(val userId: Id, val rootId: Id, mk: ByteArray?, val floors: EpochFloors) {
    private var mk = mk?.copyOf()
    private var box: BoxKeyPair? = null

    /** Firma mis permisos. */
    private var signSeed: ByteArray? = null

    /** Versión de mis claves: va en la firma de cada grant. */
    private var keyVersion = 1L

    /** Un árbol que nunca se mezcla con el otro: una cadena no pasa de uno a otro. */
    private class Forest {
        val nodes = HashMap<Id, DriveNode>()
        val children = HashMap<Id, LinkedHashMap<Id, DriveNode>>()

        fun put(n: DriveNode) {
            nodes.put(n.id, n)?.let(::unlink)
            n.parent?.let { children.getOrPut(it) { LinkedHashMap() }[n.id] = n }
        }

        fun remove(id: Id): DriveNode? = nodes.remove(id)?.also(::unlink)

        private fun unlink(n: DriveNode) {
            val parent = n.parent ?: return
            val siblings = children[parent] ?: return
            siblings.remove(n.id)
            if (siblings.isEmpty()) children.remove(parent)
        }

        fun clear() {
            nodes.clear()
            children.clear()
        }
    }
    private val own = Forest()
    private val foreign = Forest()

    /** Grants de dueños de confianza, por su nodo. */
    private val grants = HashMap<Id, Received>()

    /** Lo recibido se comprobó con el llavero en esta sesión. */
    private var trusted = false

    /** Carpetas con algo por debajo de su suelo en su cadena. Se vacía si cambia el árbol, un grant o el llavero. */
    private val lowered = HashMap<Id, Boolean>()

    var since = 0L
        private set
    val size get() = own.nodes.size

    /** Cambios hechos aquí en lo recibido: una lista pedida antes de uno ya no vale. */
    var foreignEdits = 0
        private set
    val foreignSize get() = foreign.nodes.size
    private var wiped = false

    /** Hay claves: lo que se enseña se descifra ahora. */
    val unlocked get() = mk != null

    /** Sincronizado en esta sesión, tras pedir el llavero. Sin esto no se abre ni se escribe nada. */
    var synced = true

    /** NK abierta: solo vale con los mismos campos de su nodo y la misma NK del padre, o el mismo grant. */
    private class OpenKey(val node: DriveNode, val parent: OpenKey?, val grant: Received?, val nk: ByteArray)
    private val keys = HashMap<Id, OpenKey>()

    private class OpenName(val node: DriveNode, val source: Any?, val name: String?) {
        /** Identifica el nodo y su camino de claves, sin retener las claves. */
        val path = Any()

        /** Para buscar; se calcula una vez. */
        var norm: String? = null
    }
    private val names = HashMap<Id, OpenName>()

    /** Nombre de la copia del teléfono. Con las claves abiertas solo sirve para encontrar candidatos. */
    private class Hint(val node: DriveNode, val name: String) {
        var norm: String? = null
        fun fits(n: DriveNode) = node === n || node.sameKeyPath(n) && node.encMeta.contentEquals(n.encMeta)
    }
    private val hints = HashMap<Id, Hint>()

    /** Con las claves de la cuenta. [skEnc] abre los grants recibidos y [signSeed] firma los míos. */
    fun unlock(mk: ByteArray, skEnc: ByteArray, keyVersion: Long, signSeed: ByteArray? = null) {
        check(!wiped)
        this.signSeed = signSeed?.copyOf()
        this.mk = mk.copyOf()
        box = BoxKeyPair.fromSecret(skEnc.copyOf())
        this.keyVersion = keyVersion
    }

    // --- Sincronización --------------------------------------------------------------------

    /** Aplica una página; false si no cambió nada. */
    fun apply(page: SyncPage): Boolean {
        // Un cursor que no avanza dejaría la app pidiendo páginas sin fin.
        // Una página incompleta siempre trae algo: el servidor solo corta al llenarla.
        val empty = page.nodes.isEmpty() && page.tombstones.isEmpty()
        lowered.clear()
        if (page.nextSince < since || page.hasMore && (empty || page.nextSince == since)) throw LoginError("bad_response")
        for (n in page.nodes) {
            own.put(n)
            // Lo propio manda sobre lo que alguien dijera compartir con el mismo id.
            foreign.remove(n.id)
            if (own.nodes.size > MAX_NODES) throw LoginError("too_many_nodes")
        }
        for ((id, seq) in page.tombstones) {
            val n = own.nodes[id] ?: continue
            if (n.changeSeq > seq) continue
            own.remove(id)
            forget(id)
        }
        since = page.nextSince
        if (!empty) stale = true
        // El explorador poda al acabar; esto solo acota una sincronización larga.
        if (cached > 2 * (size + foreignSize) + MAX_NODES) prune()
        return !empty
    }

    private fun forget(id: Id) {
        keys.remove(id)?.let { memzero(it.nk) }
        names.remove(id)
        hints.remove(id)
    }

    /** Pone al día un nodo con la respuesta de un cambio, sin esperar a sincronizar. */
    fun upsert(n: DriveNode) {
        val old = node(n.id)
        if (old != null && old.changeSeq > n.changeSeq) return
        if (old == null && size + foreignSize >= MAX_NODES) throw LoginError("too_many_nodes")
        lowered.clear()
        // Lo que cuelga de algo recibido es del mismo dueño, no mío.
        val received = old?.foreign ?: (n.parent != null && n.parent !in own.nodes && n.parent in foreign.nodes)
        if (received) {
            foreignEdits++
            foreign.put(n.received(n.parent?.takeIf { it in foreign.nodes && (old == null || old.parent != null) }))
        } else own.put(n)
        stale = true
    }

    /**
     * Sustituye lo recibido. Solo grants de confianza, cada uno con los nodos que llegaron en su lista: el
     * padre de un nodo vale si llegó en esa misma lista y del mismo dueño.
     */
    fun setShared(lists: List<Pair<Received, List<DriveNode>>>) {
        val roots = lists.associate { it.first.node to it.first }
        val chosen = HashMap<Id, DriveNode>()
        for ((grant, nodes) in lists) {
            val ids = nodes.mapTo(HashSet()) { it.id }
            for (n in nodes) {
                if (n.id in own.nodes) continue
                val owner = roots[n.id]?.owner
                val hangs = n.id != grant.node && n.parent != null && n.parent in ids && (owner == null || owner.id == grant.owner.id)
                if (hangs) chosen[n.id] = n.received(n.parent)
                else if (n.id !in chosen) chosen[n.id] = n.received(null)
            }
        }
        if (size + chosen.size > MAX_NODES) throw LoginError("too_many_shared")
        lowered.clear()
        foreign.clear()
        chosen.values.forEach(foreign::put)
        val old = HashMap(grants)
        grants.clear()
        // El mismo objeto si no cambió nada: así valen las claves ya abiertas.
        for ((id, g) in roots) if (id in chosen) grants[id] = old[id]?.takeIf { it.same(g) } ?: g
        trusted = true
        stale = true
    }

    /** Los grants de confianza que hay puestos. */
    val shared: Collection<Received> get() = grants.values

    /** Quita los grants que no pasen [keep] y todo lo que solo se alcanzaba con ellos; devuelve qué. */
    fun keepShared(keep: (Received) -> Boolean): Set<Id> {
        if (!grants.values.removeAll { !keep(it) }) return emptySet()
        val reached = HashMap<Id, Boolean>()
        for (n in foreign.nodes.values) {
            val pending = ArrayList<Id>()
            var at: DriveNode? = n
            var result = false
            while (at != null) {
                val known = reached[at.id]
                if (known != null || at.id in grants) {
                    result = known ?: true
                    if (known == null) pending += at.id
                    break
                }
                // Mientras se recorre cuenta como no alcanzado: así se corta un ciclo.
                reached[at.id] = false
                pending += at.id
                at = at.parent?.let { foreign.nodes[it] }
            }
            pending.forEach { reached[it] = result }
        }
        val gone = reached.filterValues { !it }.keys
        gone.forEach {
            foreign.remove(it)
            forget(it)
        }
        // Lo de dentro que sigue teniendo su grant pasa a ser una raíz.
        for (id in grants.keys) foreign.nodes[id]?.takeIf { it.parent in gone }?.let { foreign.put(it.received(null)) }
        lowered.clear()
        stale = true
        return gone
    }

    /** De dónde sale el permiso para escribir en algo recibido: su cadena y los grants que hay en ella. */
    class Line(val chain: List<DriveNode>, val grants: List<Received>) {
        fun same(o: Line) = chain.size == o.chain.size && grants.size == o.grants.size &&
            chain.zip(o.chain).all { (a, b) -> a.sameKeyPath(b) } && grants.zip(o.grants).all { (a, b) -> a.same(b) }
    }

    /** null si ya no cuelga de ningún grant. */
    fun line(id: Id): Line? {
        val chain = chain(id)?.takeIf { it[0].foreign } ?: return null
        return Line(chain, chain.mapNotNull(::grantOf).ifEmpty { return null })
    }

    /** Claves y nombres en memoria. */
    internal val cached get() = keys.size + names.size

    /** Hay cambios desde la última poda. */
    private var stale = false

    /**
     * Borra las claves y los nombres cuyo camino ya no es el vigente. Cada clave se mira una vez,
     * aunque cuelguen muchas de la misma.
     */
    fun prune() {
        if (!stale) return
        stale = false
        val live = IdentityHashMap<OpenKey, Boolean>()
        val pending = ArrayList<OpenKey>()
        for (key in keys.values) {
            // Hacia arriba hasta algo ya decidido, y de vuelta. Sin recursión: puede ser muy hondo.
            var at: OpenKey? = key
            while (at != null && at !in live) {
                pending += at
                at = at.parent
            }
            while (pending.isNotEmpty()) {
                val k = pending.removeAt(pending.lastIndex)
                val n = node(k.node.id)
                live[k] = keys[k.node.id] === k && n?.sameKeyPath(k.node) == true && k.grant === grantOf(n) &&
                    (k.parent == null || live[k.parent] == true)
            }
        }
        keys.values.removeAll { k -> (live[k] != true).also { if (it) memzero(k.nk) } }
        names.values.removeAll { o -> node(o.node.id)?.let { valid(o, it) } != true }
        hints.values.removeAll { h -> node(h.node.id)?.let(h::fits) != true }
    }

    /** De dónde sale la clave con que se abre: su grant o la NK de su carpeta. */
    private fun source(n: DriveNode): Any? = grantOf(n) ?: n.parent?.let { keys[it] }

    private fun valid(o: OpenName, n: DriveNode) =
        o.source === source(n) && o.node.sameKeyPath(n) && o.node.encMeta.contentEquals(n.encMeta)

    fun node(id: Id): DriveNode? = own.nodes[id] ?: foreign.nodes[id]

    private fun forest(n: DriveNode) = if (n.foreign) foreign else own

    private fun grantOf(n: DriveNode): Received? = if (n.foreign) grants[n.id] else null

    /** De [id] a su raíz, o null si no llega a ella (ciclo, padre desconocido, demasiada profundidad). */
    private fun chain(id: Id): List<DriveNode>? {
        val nodes = forest(node(id) ?: return null).nodes
        val out = ArrayList<DriveNode>()
        val seen = HashSet<Id>()
        var at: Id = id
        while (true) {
            if (!seen.add(at) || seen.size > MAX_DEPTH) return null
            val n = nodes[at] ?: return null
            out += n
            at = n.parent ?: return if (n.id == rootId || n.foreign) out else null
        }
    }

    /** Ruta desde «Mi unidad», o desde la raíz recibida, hasta la carpeta; null si no se puede mostrar. */
    fun path(folder: Id): List<DriveNode>? =
        chain(folder)?.takeIf { c -> c.all { it.folder && !it.trashed } }?.asReversed()

    /** Contenido visible: fuera de la papelera y, si es un archivo, con una versión completa. */
    fun childrenOf(folder: Id): List<DriveNode> =
        inside(folder).filter { !it.trashed && (it.folder || it.version != null) }

    private fun inside(folder: Id): Collection<DriveNode> =
        node(folder)?.let { forest(it).children[folder]?.values } ?: emptyList()

    // --- Vistas ----------------------------------------------------------------------------

    /** «Compartido conmigo»: los grants que no caen dentro de otro. */
    fun sharedRoots(): List<DriveNode> =
        grants.keys.mapNotNull { foreign.nodes[it] }.filter { it.parent == null && !it.trashed && (it.folder || it.version != null) }

    /** En la papelera, él o una carpeta suya; también si no llega a su raíz. [memo] vale para una pasada. */
    fun isTrashed(n: DriveNode, memo: HashMap<Id, Boolean>): Boolean {
        if (n.trashed) return true
        val pending = ArrayList<Id>()
        val nodes = forest(n).nodes
        var at = n.parent
        var result = false
        while (at != null) {
            val known = memo[at]
            if (known != null) {
                result = known
                break
            }
            // Mientras se recorre cuenta como inalcanzable: así se corta un ciclo.
            memo[at] = true
            pending += at
            val p = nodes[at]
            if (p == null || p.trashed) {
                result = true
                break
            }
            at = p.parent
        }
        pending.forEach { memo[it] = result }
        return result
    }

    /** Una foto de todos los nodos, para recorrerla por partes. */
    fun all(): List<DriveNode> = ArrayList<DriveNode>(size + foreignSize).apply {
        addAll(own.nodes.values)
        addAll(foreign.nodes.values)
    }

    /** Destacados fuera de la papelera, sin «Mi unidad». */
    fun starred(): List<DriveNode> {
        val memo = HashMap<Id, Boolean>()
        return all().filter { it.starred && (it.parent != null || it.foreign) && (it.folder || it.version != null) && !isTrashed(it, memo) }
    }

    /** Lo que tiré yo o alguien en lo mío, no su contenido: `trashed` de la web. */
    fun trashed(): List<DriveNode> = own.nodes.values.filter { it.trashed && it.id != rootId }

    /** Carpetas en las que está, desde la raíz, también en la papelera; vacío si no llega a ella. */
    fun ancestors(id: Id): List<DriveNode> = chain(id)?.drop(1)?.asReversed() ?: emptyList()

    /** Lo que mi rol permite en [n]. [memo] vale para una pasada. */
    fun access(n: DriveNode, memo: HashMap<Id, Access> = HashMap()): Access {
        if (!n.foreign) return Access.OWN
        val above = n.parent?.let { parent ->
            memo.getOrPut(parent) {
                val held = chain(parent)?.mapNotNull(::grantOf).orEmpty()
                val editor = held.any { it.role == GrantRole.EDITOR }
                Access(editor, editor, held.firstOrNull()?.owner)
            }
        } ?: Access.NONE
        val mine = grantOf(n)
        return Access(above.write || mine?.role == GrantRole.EDITOR, above.write, mine?.owner ?: above.owner)
    }

    // --- Claves ----------------------------------------------------------------------------

    /** Sin claves, sin sincronizar o con lo recibido aún por comprobar: solo se enseña lo de la copia. */
    private fun hinted(n: DriveNode) = mk == null || !synced || n.foreign && !trusted

    /** La parte de la cadena que abre la clave: hasta mi raíz, o hasta el grant más cercano. */
    private fun opening(chain: List<DriveNode>): List<DriveNode> {
        if (!chain[0].foreign) return chain
        val grant = chain.indexOfFirst { grantOf(it) != null }
        if (grant < 0) throw TreeError("no_key_path")
        return chain.subList(0, grant + 1)
    }

    /** Una carpeta propia ya comprobada hasta la raíz; [key] es null si no se abre, y [error], por qué. */
    private class Reached(val key: OpenKey?, val depth: Int, val error: Exception?)

    /**
     * Lo comprobado en una pasada, para no volver a subir hasta la raíz por cada elemento. Solo vale dentro de
     * un mismo turno del hilo de trabajo: entre medias no cambian ni el árbol ni los suelos.
     */
    private class Pass {
        val seen = HashMap<Id, Reached>()

        /** Lo recibido, solo por carpeta. */
        val foreign = HashMap<Id, OpenKey>()
    }

    /**
     * NK de una carpeta. Los suelos se miran en toda la cadena y siempre, también con la NK en caché; con [pass],
     * una vez por carpeta.
     */
    private fun folderKey(id: Id, pass: Pass?): OpenKey {
        if (pass == null) return folderKey(id)
        if (id !in own.nodes) return pass.foreign.getOrPut(id) { folderKey(id) }
        check(!wiped)
        val up = ArrayList<DriveNode>()
        var at: Id? = id
        while (at != null && at !in pass.seen && up.size <= MAX_DEPTH) {
            up += own.nodes[at] ?: break
            at = up.last().parent
        }
        var last = at?.let(pass.seen::get)
        // Sin nada comprobado encima tiene que acabar en mi raíz.
        if (last == null && (at != null || up.last().id != rootId)) last = Reached(null, 0, TreeError("no_key_path"))
        for (n in up.asReversed()) {
            val depth = (last?.depth ?: 0) + 1
            val above = last?.key
            last = if (last?.error != null) Reached(null, depth, last.error) else try {
                if (depth > MAX_DEPTH) throw TreeError("no_key_path")
                if (belowFloor(n)) throw TreeError("key_rollback")
                if (hinted(n)) throw TreeError("keyring_stale")
                Reached(openFolder(n, above), depth, null)
            } catch (e: TreeError) {
                Reached(null, depth, e)
            } catch (e: CryptoError) {
                Reached(null, depth, e)
            }
            pass.seen[n.id] = last
        }
        return last!!.key ?: throw last.error!!
    }

    private fun folderKey(id: Id): OpenKey {
        check(!wiped)
        val chain = chain(id) ?: throw TreeError("no_key_path")
        if (chain.any(::belowFloor)) throw TreeError("key_rollback")
        if (hinted(chain[0])) throw TreeError("keyring_stale")
        var parent: OpenKey? = null
        for (n in opening(chain).asReversed()) parent = openFolder(n, parent)
        return parent!!
    }

    private fun openFolder(n: DriveNode, parent: OpenKey?): OpenKey {
        // Un archivo no tiene hijos: nada se abre con su NK.
        if (!n.folder) throw TreeError("no_key_path")
        val cached = keys[n.id]
        if (cached != null && cached.parent === parent && cached.grant === grantOf(n) && cached.node.sameKeyPath(n)) return cached
        val open = OpenKey(n, parent, grantOf(n), unwrap(n, parent))
        keys.put(n.id, open)?.let { memzero(it.nk) }
        return open
    }

    private fun belowFloor(n: DriveNode) =
        n.epoch < (if (n.id == rootId && !n.foreign) floors.rootFloor(n.id) else floors.floor(n.id)) ||
            grantOf(n)?.let { it.epoch < floors.grantFloor(it.id) } == true

    /** Él o algo de su cadena, grants incluidos, está por debajo de su suelo: su nombre tampoco se enseña. */
    private fun rolledBack(n: DriveNode): Boolean {
        if (belowFloor(n)) return true
        val nodes = forest(n).nodes
        val pending = ArrayList<Id>()
        var at = n.parent
        var result = false
        while (at != null) {
            val known = lowered[at]
            if (known != null) {
                result = known
                break
            }
            // Corta un ciclo.
            lowered[at] = false
            pending += at
            val p = nodes[at] ?: break
            if (belowFloor(p)) {
                result = true
                break
            }
            at = p.parent
        }
        pending.forEach { lowered[it] = result }
        return result
    }

    /** Solo tres formas: mi raíz con la MK, lo recibido con su grant y el resto con la NK de su carpeta. */
    private fun unwrap(n: DriveNode, parent: OpenKey?): ByteArray {
        grantOf(n)?.let { g ->
            val grant = Grant(g.id, n.id, userId, g.role, g.epoch, keyVersion, g.sealed)
            val nk = openGrant(box ?: throw TreeError("no_key_path"), grant, g.signature, g.owner.pkSign)
            floors.openedGrant(g.id, g.epoch)
            return nk
        }
        if (parent == null) {
            if (n.foreign || n.id != rootId || n.parent != null || n.wrapKind != WrapKind.MASTER) throw TreeError("no_key_path")
            return unwrapRootNodeKey(mk!!, n.wrappedKey, userId, n.id)
        }
        if (n.wrapKind != WrapKind.PARENT || n.parent != parent.node.id) throw TreeError("no_key_path")
        val nk = unwrapNodeKey(parent.nk, n.wrappedKey, n.id, parent.node.id, n.epoch)
        // Solo aquí: la epoch va en el AAD de este sobre.
        floors.opened(n.id, n.epoch)
        return nk
    }

    /** Usa la NK de cualquier nodo; la de un archivo se borra al terminar. */
    private fun <T> withKey(n: DriveNode, pass: Pass? = null, block: (ByteArray) -> T): T {
        if (n.folder) return block(folderKey(n.id, pass).nk)
        val parent = if (grantOf(n) == null) n.parent?.let { folderKey(it, pass) } else {
            // Lo abre su grant, pero una carpeta de encima revertida también cuenta.
            if ((chain(n.id) ?: throw TreeError("no_key_path")).any(::belowFloor)) throw TreeError("key_rollback")
            null
        }
        if (belowFloor(n)) throw TreeError("key_rollback")
        if (hinted(n)) throw TreeError("keyring_stale")
        val nk = unwrap(n, parent)
        try {
            return block(nk)
        } finally {
            memzero(nk)
        }
    }

    // --- Nombres y versiones ---------------------------------------------------------------

    /** Nombre ya descifrado por el camino de claves actual, sin descifrar nada. */
    fun peekName(n: DriveNode): NodeName {
        if (n.wrapKind.sealed && !n.foreign) return NodeName.Sealed
        if (rolledBack(n)) return NodeName.Rollback
        if (hinted(n)) return hints[n.id]?.takeIf { it.fits(n) }?.let { NodeName.Known(it.name) } ?: NodeName.Unreadable
        val known = names[n.id]?.takeIf { valid(it, n) } ?: return NodeName.Pending
        return known.name?.let(NodeName::Known) ?: NodeName.Unreadable
    }

    /** Identidad del nodo con su camino de claves actual; null si su nombre no está abierto. */
    fun pathOf(n: DriveNode): Any? = if (!hinted(n) && peekName(n) is NodeName.Known) names[n.id]?.path else null

    /** Descifra los nombres que falten. */
    fun decryptNames(batch: List<DriveNode>) {
        val pass = Pass()
        for (n in batch) {
            if (peekName(n) != NodeName.Pending) continue
            val name = try {
                withKey(n, pass) { decryptNodeMeta(it, n.id, n.encMeta).name }
            } catch (_: CryptoError) {
                null
            } catch (_: TreeError) {
                null
            }
            names[n.id] = OpenName(n, source(n), name)
            hints.remove(n.id)
        }
    }

    /** Nombre normalizado para buscar, también el de la copia si aún no se ha descifrado; null si no hay. */
    fun searchName(n: DriveNode): String? {
        if (rolledBack(n)) return null
        if (!hinted(n)) names[n.id]?.takeIf { valid(it, n) }?.let { o ->
            return o.name?.let { name -> o.norm ?: normalize(name).also { o.norm = it } }
        }
        val hint = hints[n.id]?.takeIf { it.fits(n) } ?: return null
        return hint.norm ?: normalize(hint.name).also { hint.norm = it }
    }

    /** Lanza [TreeError] o [CryptoError] si la carpeta no se puede abrir por su camino de claves. */
    fun assertOpen(folder: Id) {
        val chain = chain(folder) ?: throw TreeError("no_key_path")
        if (!hinted(chain[0])) folderKey(folder)
        else if (chain.any(::belowFloor)) throw TreeError("key_rollback")
    }

    // --- Copia en el teléfono --------------------------------------------------------------

    /** Todo lo que hace falta para volver a enseñarlo; los nombres, solo los ya abiertos. Ninguna clave. */
    fun snapshot(): Snapshot {
        check(!wiped)
        fun name(n: DriveNode) = when (val name = peekName(n)) {
            is NodeName.Known -> name.name
            NodeName.Pending -> hints[n.id]?.takeIf { it.fits(n) }?.name
            else -> null
        }
        return Snapshot(userId, rootId, since, all().map { it to name(it) }, grants.values.toList())
    }

    /** Solo en un árbol nuevo. Los suelos no salen de la copia, y no se escribe hasta sincronizar. */
    fun restore(s: Snapshot) {
        check(size == 0 && since == 0L)
        synced = false
        since = s.since
        for ((n, name) in s.nodes) {
            if (n.foreign) foreign.put(n) else own.put(n)
            if (name != null) hints[n.id] = Hint(n, name)
        }
        s.grants.associateByTo(grants) { it.node }
        lowered.clear()
    }

    /** Remitente que declaró quien subió un archivo por una solicitud; nadie lo ha comprobado. */
    fun senderOf(n: DriveNode): String? {
        if (n.foreign || peekName(n) !is NodeName.Known) return null
        return try {
            withKey(n) { decryptNodeMeta(it, n.id, n.encMeta).fields["sender"] as? String }?.trim()?.take(MAX_SENDER)?.ifEmpty { null }
        } catch (_: CryptoError) {
            null
        } catch (_: TreeError) {
            null
        }
    }

    /**
     * Metadatos de la versión vigente ([TreeError] `version_mismatch` si [v] es otra) o de la que eligió el
     * usuario, [chosen]; con [cvk], también su clave, que borra quien la recibe.
     */
    fun <T> openVersion(node: Id, v: DriveVersion, chosen: Id? = null, block: (cvk: ByteArray, meta: VersionMeta) -> T): T {
        val n = node(node)?.takeIf { !it.folder } ?: throw LoginError("not_found")
        // Una versión anterior del archivo es auténtica: solo el árbol dice cuál es la de ahora, y una
        // antigua solo se abre si es justo la que se pidió.
        if (v.id != (chosen ?: n.version)) throw TreeError("version_mismatch")
        return withKey(n) { nk ->
            val cvk = unwrapContentKey(nk, v.wrappedCvk, v.id, n.id, n.epoch)
            try {
                block(cvk, decryptVersionMeta(cvk, v.blobId, v.encVmeta))
            } finally {
                memzero(cvk)
            }
        }
    }

    // --- Escribir --------------------------------------------------------------------------

    /** Rotaciones que el servidor marca como pendientes. */
    var pendingRotations: Set<Id> = emptySet()

    /**
     * `ensureWritable` de la web, menos completar una rotación pendiente: eso va antes ([Rotations]). Quien
     * cifra lo llama en el mismo turno del hilo de trabajo: entre comprobar y cifrar no cambia nada.
     * [moving]: el nodo que se está moviendo, con su rotación ya anotada para después.
     */
    fun assertWritable(id: Id, moving: Id? = null) {
        val chain = chain(id) ?: throw TreeError("no_key_path")
        val open = opening(chain)
        // La raíz de un grant se abre con él, venga como venga su sobre.
        if (open.any { it.wrapKind != WrapKind.PARENT && it.wrapKind != WrapKind.MASTER && grantOf(it) == null }) throw TreeError("request_pending")
        if (!floors.fresh || !synced || hinted(chain[0])) throw TreeError("keyring_stale")
        if (chain.any(::belowFloor)) throw TreeError("key_rollback")
        // Si se cerrara la app se olvidaría hasta dónde llegó esto, y una reversión pasaría por buena.
        if (floors.exposed(chain.flatMap { listOfNotNull(it.id, grantOf(it)?.id) })) throw TreeError("floors_unsaved")
        if (chain[0].foreign) {
            if (!access(chain[0]).write) throw TreeError("forbidden")
            return
        }
        if (chain.any { it.id in pendingRotations && it.id !in floors.intents }) throw TreeError("rotation_pending_owner")
        if (chain.any { it.id in floors.intents && it.id != moving }) throw TreeError("rotation_pending")
    }

    /** Lo propio de la cadena de [id] con una rotación pendiente, de arriba abajo: lo anotado y lo que solo marca el servidor. */
    fun pendingOn(id: Id): Pair<List<Id>, List<Id>> {
        val chain = chain(id)?.takeIf { !it[0].foreign }.orEmpty().asReversed().map { it.id }
        return chain.filter { it in floors.intents } to chain.filter { it in pendingRotations && it !in floors.intents }
    }

    /** Todo lo propio que cuelga de [id], con él; también la papelera y las subidas sin terminar. */
    internal fun subtree(id: Id): Set<Id> {
        val out = LinkedHashSet<Id>()
        val pending = ArrayDeque(listOf(id))
        while (pending.isNotEmpty()) {
            val at = pending.removeLast()
            if (at in own.nodes && out.add(at)) own.children[at]?.keys?.let(pending::addAll)
        }
        return out
    }

    /** Usa la NK vigente de [id]: comprueba toda su cadena, y [block] no puede quedársela. */
    internal fun <T> useKey(id: Id, block: (nk: ByteArray, node: DriveNode) -> T): T {
        val n = node(id) ?: throw TreeError("no_key_path")
        return withKey(n) { block(it, n) }
    }

    /** Lo mismo con varios, mirando cada carpeta de encima una vez; null en los que no se abren. */
    internal fun <T> useKeys(ids: Collection<Id>, block: (nk: ByteArray, node: DriveNode) -> T): Map<Id, T?> {
        val pass = Pass()
        return ids.associateWith { id ->
            try {
                node(id)?.let { n -> withKey(n, pass) { block(it, n) } }
            } catch (_: TreeError) {
                null
            } catch (_: CryptoError) {
                null
            }
        }
    }

    /** Las claves de la cuenta, para firmar y para lo que solo abre su dueño. */
    internal fun <T> useAccount(block: (mk: ByteArray, signSeed: ByteArray) -> T): T {
        check(!wiped)
        return block(mk ?: throw TreeError("keyring_stale"), signSeed ?: throw TreeError("keyring_stale"))
    }

    /** Lanza si [id] no es algo mío que se pueda compartir: aceptado, fuera de la papelera y no «Mi unidad». */
    internal fun assertSharable(id: Id) {
        val n = node(id)
        if (n == null || n.foreign || n.parent == null) throw TreeError("forbidden")
        assertWritable(id)
        if (isTrashed(n, HashMap())) throw TreeError("trashed")
    }

    /** Mis archivos recibidos por solicitudes y sin aceptar. */
    internal fun received(): List<DriveNode> = own.nodes.values.filter { it.wrapKind == WrapKind.SEALED_REQUEST && !it.folder }

    internal fun hasChildren(id: Id) = own.children[id]?.isNotEmpty() == true

    /** Clave de una carpeta donde se va a escribir. */
    private fun destination(folder: Id): OpenKey {
        assertWritable(folder)
        path(folder) ?: throw TreeError("trashed")
        return folderKey(folder)
    }

    private fun <T> newNode(parent: Id, id: Id, name: String, block: (NewNode, ByteArray) -> T): T {
        val into = destination(parent)
        val nk = generateKey()
        try {
            val meta = encryptNodeMeta(nk, id, NodeMeta(mapOf("name" to name)))
            return block(NewNode(id, parent, into.node.epoch, meta, wrapNodeKey(into.nk, nk, id, parent, 0)), nk)
        } finally {
            memzero(nk)
        }
    }

    fun newFolder(parent: Id, id: Id, name: String): NewNode = newNode(parent, id, name) { n, _ -> n }

    /** Nombre nuevo cifrado y la epoch de su clave. */
    fun rename(id: Id, name: String): Pair<ByteArray, Long> {
        assertWritable(id)
        val n = node(id)!!
        return withKey(n) { encryptNodeMeta(it, id, NodeMeta(mapOf("name" to name))) } to n.epoch
    }

    /** ¿Pierde alguien el acceso heredado si [id] pasa a [to]? Entonces hay que rotar después. */
    internal fun losesAccess(id: Id, to: Id): Boolean {
        fun above(folder: Id?) = floors.grantees(folder?.let(::chain).orEmpty().mapTo(HashSet()) { it.id })
        val before = above(node(id)?.parent)
        return before.isNotEmpty() && !above(to).containsAll(before)
    }

    /** Lanza por qué no se puede mover (o restaurar) [id] a [to]. */
    fun assertMovable(id: Id, to: Id) {
        val n = node(id) ?: throw TreeError("no_key_path")
        val into = node(to) ?: throw TreeError("no_key_path")
        // Entre lo mío y lo de otro no se mueve: se copia.
        if (n.foreign != into.foreign) throw TreeError("other_share")
        assertWritable(id, moving = id)
        destination(to)
        if (n.parent == null || !access(n).structure) throw TreeError("forbidden")
        if (chain(to)!!.any { it.id == id }) throw TreeError("cycle")
        if (n.foreign) {
            if (chain(id)!!.last().id != chain(to)!!.last().id || access(n).owner?.id != access(into).owner?.id) throw TreeError("other_share")
        }
    }

    /** Tirar no usa claves, pero de lo recibido solo lo que está dentro de una raíz con permiso de editor. */
    fun assertTrashable(id: Id) {
        val n = node(id) ?: return
        if (!synced) throw TreeError("keyring_stale")
        if (!access(n).structure) throw TreeError("forbidden")
    }

    /** Restaurar o eliminar de la papelera: solo lo mío. */
    fun assertInMyTrash(id: Id) {
        if (!synced) throw TreeError("keyring_stale")
        if (node(id)?.foreign == true) throw TreeError("forbidden")
    }

    /**
     * Antes de pedir que se elimine [id]: qué habrá que olvidar entonces, por si se corta. Hasta que se vea que
     * ya no está no se olvida nada.
     */
    fun purging(id: Id) {
        assertInMyTrash(id)
        floors.purging(id, subtree(id))
    }

    /**
     * De lo que se pidió eliminar, lo que ya no existe, por cada petición. Lo que sigue ahí no sale: aún podría
     * llegar. Tampoco lo que se restauró y ahora no se ve. Lo que otro dispositivo sacó antes sigue siendo mío y
     * conserva lo suyo.
     */
    fun purgedSince(): Map<Id, Set<Id>> =
        if (!synced || !floors.fresh) emptyMap()
        else floors.purging.filterKeys { node(it) == null && it !in floors.restored }.mapValues { (_, ids) -> ids.filterTo(HashSet()) { node(it) == null } }

    /** Tras sincronizar: de lo que se pidió eliminar y sigue ahí, qué se restauró. */
    fun seePurging() {
        if (synced) for (root in floors.purging.keys) node(root)?.let { floors.seen(root, !it.trashed) }
    }

    /** Lo que el servidor acaba de confirmar que eliminó: [id] y lo que contenía. */
    fun purged(id: Id): Set<Id> {
        val gone = subtree(id)
        gone.forEach {
            own.remove(it)
            forget(it)
        }
        lowered.clear()
        stale = true
        return gone
    }

    /** Antes de hacer vigente la versión [v] o, con [delete], de borrarla para siempre. */
    fun assertVersionChange(id: Id, v: Id, delete: Boolean) {
        val n = node(id)?.takeIf { !it.folder } ?: throw LoginError("not_found")
        if (!synced) throw TreeError("keyring_stale")
        if (delete) {
            if (n.foreign) throw TreeError("forbidden")
            if (n.version == v) throw TreeError("version_current")
        } else {
            if (!access(n).write) throw TreeError("forbidden")
            if (isTrashed(n, HashMap())) throw TreeError("trashed")
        }
        assertWritable(id)
    }

    fun rewrap(id: Id, to: Id): Rewrapped {
        assertMovable(id, to)
        val n = node(id)!!
        val into = destination(to)
        return withKey(n) { Rewrapped(n.parent!!, to, wrapNodeKey(into.nk, it, id, to, n.epoch), n.epoch, into.node.epoch) }
    }

    /** Nombre descifrado; lanza si no se puede leer. */
    fun nameOf(n: DriveNode): String {
        decryptNames(listOf(n))
        return (peekName(n) as? NodeName.Known)?.name ?: throw TreeError(if (n.wrapKind.sealed) "request_pending" else "no_key_path")
    }

    /** [id] y todo lo que contiene ahora, cada carpeta antes que lo suyo. */
    fun contents(id: Id): List<DriveNode> {
        val pending = ArrayDeque(listOf(node(id) ?: throw LoginError("not_found")))
        val seen = HashSet<Id>()
        val out = ArrayList<DriveNode>()
        while (pending.isNotEmpty()) {
            val n = pending.removeLast()
            if (!seen.add(n.id)) throw TreeError("cycle")
            out += n
            if (n.folder) pending += childrenOf(n.id).asReversed()
        }
        return out
    }

    /**
     * Lanza si algo de [id] (o de dentro) no se puede copiar, o si [to] (null: su misma carpeta) está dentro:
     * así no queda media copia.
     */
    fun assertCopyable(id: Id, to: Id?) {
        if (to != null && (chain(to) ?: throw TreeError("no_key_path")).any { it.id == id }) throw TreeError("cycle")
        contents(id).forEach(::nameOf)
    }

    /** Copia de un archivo: nodo y clave nuevos, y la misma clave de contenido, que comparte blob. */
    fun copyOf(source: Id, v: DriveVersion, parent: Id, id: Id, version: Id, name: String): Pair<NewNode, ByteArray> {
        val chain = chain(source) ?: throw TreeError("no_key_path")
        if (opening(chain).any { it.wrapKind != WrapKind.PARENT && it.wrapKind != WrapKind.MASTER && grantOf(it) == null }) throw TreeError("request_pending")
        return openVersion(source, v) { cvk, _ ->
            newNode(parent, id, name) { n, nk -> n to wrapContentKey(nk, cvk, version, id, 0) }
        }
    }

    private fun newVersion(nk: ByteArray, node: Id, epoch: Long, version: Id, blob: Id, meta: VersionMeta): Pair<NewVersion, ContentKeys> {
        val cvk = generateKey()
        try {
            val keys = ContentKeys(cvk, blob)
            return NewVersion(
                version,
                blob,
                epoch,
                cipherSize(meta.size),
                wrapContentKey(nk, cvk, version, node, epoch),
                encryptVersionMeta(cvk, blob, meta),
                createHeader(keys),
            ) to keys
        } finally {
            memzero(cvk)
        }
    }

    /** Archivo nuevo con su primera versión. Quien recibe las claves las cierra. */
    fun newFile(parent: Id, id: Id, name: String, version: Id, blob: Id, meta: VersionMeta): Triple<NewNode, NewVersion, ContentKeys> =
        newNode(parent, id, name) { n, nk -> newVersion(nk, id, 0, version, blob, meta).let { (v, keys) -> Triple(n, v, keys) } }

    fun newVersion(node: Id, version: Id, blob: Id, meta: VersionMeta): Pair<NewVersion, ContentKeys> {
        assertWritable(node)
        val n = node(node)!!
        if (n.folder) throw TreeError("not_found")
        if (n.trashed || n.parent != null && path(n.parent) == null) throw TreeError("trashed")
        return withKey(n) { newVersion(it, node, n.epoch, version, blob, meta) }
    }

    /** Claves y metadatos de una subida empezada: reanudar también es escribir. */
    fun openUpload(u: UploadState): Pair<ContentKeys, VersionMeta> {
        assertWritable(u.node)
        val n = node(u.node)!!
        if (n.folder) throw TreeError("not_found")
        if (n.epoch != u.epoch) throw TreeError("stale_key")
        return withKey(n) { nk ->
            val cvk = unwrapContentKey(nk, u.wrappedCvk, u.version, n.id, n.epoch)
            try {
                val meta = decryptVersionMeta(cvk, u.blob, u.encVmeta)
                ContentKeys(cvk, u.blob) to meta
            } finally {
                memzero(cvk)
            }
        }
    }

    /** Nombre de cada hijo, también de subidas sin terminar: `childNames` de la web. */
    fun childNames(folder: Id): Map<String, DriveNode> {
        folderKey(folder)
        val all = inside(folder).filter { !it.trashed }
        decryptNames(all)
        val out = LinkedHashMap<String, DriveNode>()
        for (n in all) (peekName(n) as? NodeName.Known)?.let { out.putIfAbsent(it.name, n) }
        return out
    }

    fun sealLocal(purpose: LocalPurpose, value: Any?): ByteArray {
        check(!wiped)
        return encryptLocal(mk!!, userId, purpose, value)
    }

    fun openLocal(purpose: LocalPurpose, sealed: ByteArray): Any? {
        check(!wiped)
        return decryptLocal(mk!!, userId, purpose, sealed)
    }

    /** Suelos nuevos (llavero releído): lo abierto antes se vuelve a comprobar desde cero. */
    fun dropKeys() {
        keys.values.forEach { memzero(it.nk) }
        keys.clear()
        names.clear()
    }

    /** Lee el llavero, y deja de abrir lo de quien con él (o sin él) ya no es de confianza. */
    fun loadKeyring(encPrefs: ByteArray?, version: Long = 0) = try {
        floors.load(mk!!, userId, encPrefs, version)
    } finally {
        lowered.clear()
        if (grants.values.removeAll { floors.trust(it.owner) != Trust.PINNED }) stale = true
    }

    internal fun draftKeyring(change: KeyringPrefs.() -> Unit): KeyringDraft? = floors.draft(mk!!, userId, change)

    fun wipe() {
        wiped = true
        dropKeys()
        hints.clear()
        grants.clear()
        own.clear()
        foreign.clear()
        memzero(mk, signSeed, box?.secretKey)
    }

    companion object {
        /** Tope en memoria del teléfono, con lo recibido; por encima se usa la web. */
        const val MAX_NODES = 100_000

        /**
         * Páginas por sincronización: un millón de cambios, lápidas incluidas. Quien tenga más sigue en
         * la siguiente, porque el cursor no se pierde.
         */
        const val MAX_PAGES = 1000

        /** Como la web. */
        private const val MAX_SENDER = 200

        /** Como `MAX_WALK` de la web. */
        const val MAX_DEPTH = 4096
    }
}
