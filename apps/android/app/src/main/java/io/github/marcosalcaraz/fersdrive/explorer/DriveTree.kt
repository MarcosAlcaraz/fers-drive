package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.VersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.decryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.decryptVersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.unwrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapRootNodeKey
import io.github.marcosalcaraz.fersdrive.login.LoginError
import java.util.IdentityHashMap

/** Por qué no se abre un nodo. */
class TreeError(val code: String) : Exception(code)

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

/**
 * Árbol propio en memoria y sus claves. El servidor puede servir cualquier cosa: se aplican las mismas
 * reglas que `apps/web/src/drive/store.ts` (docs/criptografia.md §2.18). No es seguro entre hilos: todo
 * se llama desde el hilo de trabajo del explorador, y ninguna NK sale de aquí.
 */
class DriveTree(private val userId: Id, private val rootId: Id, mk: ByteArray, val floors: EpochFloors) {
    private val mk = mk.copyOf()
    private val nodes = HashMap<Id, DriveNode>()
    private val children = HashMap<Id, LinkedHashMap<Id, DriveNode>>()
    var since = 0L
        private set
    val size get() = nodes.size
    private var wiped = false

    /** NK abierta: solo vale con los mismos campos de su nodo y la misma NK del padre. */
    private class OpenKey(val node: DriveNode, val parent: OpenKey?, val nk: ByteArray)
    private val keys = HashMap<Id, OpenKey>()

    private class OpenName(val node: DriveNode, val parent: OpenKey?, val name: String?) {
        /** Identifica el nodo y su camino de claves, sin retener las claves. */
        val path = Any()
    }
    private val names = HashMap<Id, OpenName>()

    // --- Sincronización --------------------------------------------------------------------

    /** Aplica una página; false si no cambió nada. */
    fun apply(page: SyncPage): Boolean {
        // Un cursor que no avanza dejaría la app pidiendo páginas sin fin.
        // Una página incompleta siempre trae algo: el servidor solo corta al llenarla.
        val empty = page.nodes.isEmpty() && page.tombstones.isEmpty()
        if (page.nextSince < since || page.hasMore && (empty || page.nextSince == since)) throw LoginError("bad_response")
        for (n in page.nodes) {
            nodes.put(n.id, n)?.let(::unlink)
            n.parent?.let { children.getOrPut(it) { LinkedHashMap() }[n.id] = n }
            if (nodes.size > MAX_NODES) throw LoginError("too_many_nodes")
        }
        for ((id, seq) in page.tombstones) {
            val n = nodes[id] ?: continue
            if (n.changeSeq > seq) continue
            nodes.remove(id)
            unlink(n)
            keys.remove(id)?.let { memzero(it.nk) }
            names.remove(id)
        }
        since = page.nextSince
        if (!empty) stale = true
        // El explorador poda al acabar; esto solo acota una sincronización larga.
        if (cached > 2 * nodes.size + MAX_NODES) prune()
        return !empty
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
                live[k] = keys[k.node.id] === k && nodes[k.node.id]?.sameKeyPath(k.node) == true &&
                    (k.parent == null || live[k.parent] == true)
            }
        }
        keys.values.removeAll { k -> (live[k] != true).also { if (it) memzero(k.nk) } }
        names.values.removeAll { o -> nodes[o.node.id]?.let { valid(o, it) } != true }
    }

    private fun valid(o: OpenName, n: DriveNode) =
        o.parent === n.parent?.let { keys[it] } && o.node.sameKeyPath(n) && o.node.encMeta.contentEquals(n.encMeta)

    private fun unlink(n: DriveNode) {
        val parent = n.parent ?: return
        val siblings = children[parent] ?: return
        siblings.remove(n.id)
        if (siblings.isEmpty()) children.remove(parent)
    }

    fun node(id: Id): DriveNode? = nodes[id]

    /** De [id] a la raíz, o null si no llega a ella (ciclo, padre desconocido, demasiada profundidad). */
    private fun chain(id: Id): List<DriveNode>? {
        val out = ArrayList<DriveNode>()
        val seen = HashSet<Id>()
        var at: Id = id
        while (true) {
            if (!seen.add(at) || seen.size > MAX_DEPTH) return null
            val n = nodes[at] ?: return null
            out += n
            at = n.parent ?: return if (n.id == rootId) out else null
        }
    }

    /** Ruta desde «Mi unidad» hasta la carpeta, o null si no se puede mostrar. */
    fun path(folder: Id): List<DriveNode>? =
        chain(folder)?.takeIf { c -> c.all { it.folder && !it.trashed } }?.asReversed()

    /** Contenido visible: fuera de la papelera y, si es un archivo, con una versión completa. */
    fun childrenOf(folder: Id): List<DriveNode> =
        children[folder]?.values?.filter { !it.trashed && (it.folder || it.version != null) } ?: emptyList()

    // --- Claves ----------------------------------------------------------------------------

    /** NK de una carpeta. Los suelos se miran en toda la cadena y siempre, también con la NK en caché. */
    private fun folderKey(id: Id): OpenKey {
        check(!wiped)
        val chain = chain(id) ?: throw TreeError("no_key_path")
        if (chain.any(::belowFloor)) throw TreeError("key_rollback")
        var parent: OpenKey? = null
        for (n in chain.asReversed()) {
            // Un archivo no tiene hijos: nada se abre con su NK.
            if (!n.folder) throw TreeError("no_key_path")
            val cached = keys[n.id]
            parent = if (cached != null && cached.parent === parent && cached.node.sameKeyPath(n)) cached
            else {
                val open = OpenKey(n, parent, unwrap(n, parent))
                keys.put(n.id, open)?.let { memzero(it.nk) }
                open
            }
        }
        return parent!!
    }

    private fun belowFloor(n: DriveNode) =
        n.epoch < if (n.id == rootId && n.parent == null) floors.rootFloor(n.id) else floors.floor(n.id)

    /** Solo dos formas: mi raíz con la MK y el resto con la NK de su carpeta. */
    private fun unwrap(n: DriveNode, parent: OpenKey?): ByteArray {
        if (parent == null) {
            if (n.id != rootId || n.parent != null || n.wrapKind != WrapKind.MASTER) throw TreeError("no_key_path")
            return unwrapRootNodeKey(mk, n.wrappedKey, userId, n.id)
        }
        if (n.wrapKind != WrapKind.PARENT || n.parent != parent.node.id) throw TreeError("no_key_path")
        val nk = unwrapNodeKey(parent.nk, n.wrappedKey, n.id, parent.node.id, n.epoch)
        // Solo aquí: la epoch va en el AAD de este sobre.
        floors.opened(n.id, n.epoch)
        return nk
    }

    /** Usa la NK de cualquier nodo; la de un archivo se borra al terminar. */
    private fun <T> withKey(n: DriveNode, block: (ByteArray) -> T): T {
        if (n.folder) return block(folderKey(n.id).nk)
        val parent = folderKey(n.parent ?: throw TreeError("no_key_path"))
        if (belowFloor(n)) throw TreeError("key_rollback")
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
        if (n.wrapKind == WrapKind.SEALED) return NodeName.Sealed
        if (belowFloor(n)) return NodeName.Rollback
        val known = names[n.id]?.takeIf { valid(it, n) } ?: return NodeName.Pending
        return known.name?.let(NodeName::Known) ?: NodeName.Unreadable
    }

    /** Identidad del nodo con su camino de claves actual; null si su nombre no está abierto. */
    fun pathOf(n: DriveNode): Any? = if (peekName(n) is NodeName.Known) names[n.id]?.path else null

    /** Descifra el nombre de los hijos de una carpeta ya comprobada con [assertOpen]. */
    fun decryptNames(batch: List<DriveNode>) {
        for (n in batch) {
            if (peekName(n) != NodeName.Pending) continue
            val name = try {
                withKey(n) { decryptNodeMeta(it, n.id, n.encMeta).name }
            } catch (_: CryptoError) {
                null
            } catch (_: TreeError) {
                null
            }
            names[n.id] = OpenName(n, n.parent?.let { keys[it] }, name)
        }
    }

    /** Lanza [TreeError] o [CryptoError] si la carpeta no se puede abrir por su camino de claves. */
    fun assertOpen(folder: Id) {
        folderKey(folder)
    }

    /** Metadatos de la versión vigente ([TreeError] `version_mismatch` si [v] es otra); con [cvk], también su clave, que borra quien la recibe. */
    fun <T> openVersion(node: Id, v: DriveVersion, block: (cvk: ByteArray, meta: VersionMeta) -> T): T {
        val n = nodes[node]?.takeIf { !it.folder } ?: throw LoginError("not_found")
        // Una versión anterior del archivo es auténtica: solo el árbol dice cuál es la de ahora.
        if (v.id != n.version) throw TreeError("version_mismatch")
        return withKey(n) { nk ->
            val cvk = unwrapContentKey(nk, v.wrappedCvk, v.id, n.id, n.epoch)
            try {
                block(cvk, decryptVersionMeta(cvk, v.blobId, v.encVmeta))
            } finally {
                memzero(cvk)
            }
        }
    }

    /** Suelos nuevos (llavero releído): lo abierto antes se vuelve a comprobar desde cero. */
    fun dropKeys() {
        keys.values.forEach { memzero(it.nk) }
        keys.clear()
        names.clear()
    }

    fun loadKeyring(encPrefs: ByteArray?) = floors.load(mk, userId, encPrefs)

    fun wipe() {
        wiped = true
        dropKeys()
        nodes.clear()
        children.clear()
        memzero(mk)
    }

    companion object {
        /** Tope en memoria del teléfono; por encima se usa la web. */
        const val MAX_NODES = 100_000

        /**
         * Páginas por sincronización: un millón de cambios, lápidas incluidas. Quien tenga más sigue en
         * la siguiente, porque el cursor no se pierde.
         */
        const val MAX_PAGES = 1000

        /** Como `MAX_WALK` de la web. */
        const val MAX_DEPTH = 4096
    }
}
