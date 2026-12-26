package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.IOException

/** Lo que los cambios y las subidas necesitan de su explorador. Desde el hilo principal. */
internal interface DriveLink {
    val api: DriveApi
    val tree: DriveTree
    val io: CoroutineDispatcher
    val work: CoroutineDispatcher

    /** Una sincronización empezada después de llamar; lanza su error. */
    suspend fun resync()

    /** Árbol, llavero y rotaciones pendientes al día para escribir; lanza si no se puede. */
    suspend fun freshen()

    /** Versión vigente de un archivo, que es la del árbol. */
    suspend fun freshVersion(node: Id): DriveVersion

    /** El árbol cambió sin sincronizar: hay que volver a pintar la carpeta. */
    fun changed()
    fun errorOf(e: Exception): LoginError

    /** La sesión ya no vale: cierra el explorador. */
    fun lost()
}

enum class ChangeKind { CREATE, RENAME, MOVE, COPY, TRASH, STAR, UNSTAR, UNDO }

/** Un cambio para la barra de avisos. */
data class ChangeUi(
    val id: Int,
    val kind: ChangeKind,
    val total: Int,
    val done: Int,
    val running: Boolean,
    /** Nombre del elemento, si es uno. */
    val name: String? = null,
    /** Carpeta de destino al mover; null es «Mi unidad». */
    val target: String? = null,
    val error: String? = null,
    /** El elemento que falló, para abrirlo en la web. */
    val item: Id? = null,
    val canUndo: Boolean = false,
    /** Al deshacer, algo volvió a «Mi unidad» porque su carpeta ya no está. */
    val toRoot: Boolean = false,
    /** El servidor pide actualizar las claves de algo que se movió: se hace en la web. */
    val rotation: Boolean = false,
)

/**
 * Cambios en el árbol propio, de uno en uno. Comprueban y cifran en el hilo del árbol, justo antes de
 * cada petición. Los ids los elige el teléfono: si una respuesta se pierde, se sincroniza y se mira si
 * el cambio ya ocurrió antes de repetirlo. Todo desde el hilo principal.
 */
internal class Changes(private val link: DriveLink, private val scope: CoroutineScope, private val copyName: (String) -> String) {
    /** Lo hecho y lo elegido sobreviven a un fallo: «Reintentar» sigue desde ahí. */
    private inner class Change(
        val kind: ChangeKind,
        val items: List<Id>,
        val name: String? = null,
        val target: Id? = null,
        val targetName: String? = null,
        val undoes: Change? = null,
    ) {
        val id = ++last
        val done = LinkedHashSet<Id>()

        /** Peticiones que pudieron llegar sin que se sepa. */
        val maybe = HashSet<Id>()

        /** Carpeta de la que salió cada elemento movido. */
        val from = HashMap<Id, Id>()
        val sentNames = ArrayList<ByteArray>()

        /** Ids y nombres de las copias, por original y carpeta. */
        val copies = HashMap<Pair<Id, Id>, Id>()
        val copyNames = HashMap<Id, String>()
        val copied = HashSet<Id>()
        var toRoot = false
        var rotation = false
        var failed: Id? = null
        @Volatile var stopped = false
        var undone = false

        fun ui(running: Boolean, error: String? = null) = ChangeUi(
            id, kind, items.size, done.size, running, name, targetName, error, failed,
            canUndo = !running && !undone && done.isNotEmpty() && (kind == ChangeKind.MOVE || kind == ChangeKind.TRASH),
            toRoot, rotation,
        )
    }

    private var last = 0
    private var shown: Change? = null
    private val mutex = Mutex()
    private val _ui = MutableStateFlow<ChangeUi?>(null)
    val ui = _ui.asStateFlow()

    fun createFolder(parent: Id, name: String) = start(Change(ChangeKind.CREATE, listOf(Id.random()), name, parent))

    fun rename(id: Id, name: String) = start(Change(ChangeKind.RENAME, listOf(id), name))

    fun move(ids: List<Id>, to: Id, name: String?, target: String?) = start(Change(ChangeKind.MOVE, ids, name, to, target))

    fun copy(ids: List<Id>) = start(Change(ChangeKind.COPY, ids))

    fun trash(ids: List<Id>, name: String?) = start(Change(ChangeKind.TRASH, ids, name))

    fun star(ids: List<Id>, on: Boolean) = start(Change(if (on) ChangeKind.STAR else ChangeKind.UNSTAR, ids))

    /** Deshace el aviso [id], si sigue siendo el que se ve. */
    fun undo(id: Int) {
        val c = shown?.takeIf { it.id == id && _ui.value?.canUndo == true } ?: return
        c.undone = true
        start(Change(ChangeKind.UNDO, c.done.toList(), undoes = c))
    }

    fun retry(id: Int) {
        val c = shown?.takeIf { it.id == id && _ui.value?.error != null } ?: return
        c.stopped = false
        start(c)
    }

    /** Para un lote entre dos elementos. */
    fun stop(id: Int) {
        shown?.takeIf { it.id == id }?.stopped = true
    }

    fun dismiss(id: Int) {
        if (_ui.value?.id != id || _ui.value?.running == true) return
        _ui.value = null
        shown = null
    }

    private fun start(c: Change) {
        if (c.items.isEmpty()) return
        scope.launch {
            mutex.withLock {
                shown = c
                c.failed = null
                _ui.value = c.ui(running = true)
                val error = try {
                    run(c)
                    null
                } catch (e: Exception) {
                    link.errorOf(e)
                }
                if (error?.status == 401) return@launch link.lost()
                // Lo hecho ya está hecho: si no se puede sincronizar, lo dice la propia lista.
                try {
                    link.resync()
                } catch (e: Exception) {
                    if (link.errorOf(e).status == 401) return@launch link.lost()
                }
                _ui.value = c.ui(running = false, error?.code)
            }
        }
    }

    private suspend fun run(c: Change) {
        // Destacar, tirar y sacar de la papelera no usan ninguna clave.
        if (c.kind !in setOf(ChangeKind.STAR, ChangeKind.UNSTAR, ChangeKind.TRASH) && c.undoes?.kind != ChangeKind.TRASH) link.freshen()
        precheck(c)
        for (id in c.items) {
            if (id in c.done) continue
            if (c.stopped) throw LoginError("stopped")
            c.failed = id
            step(c, id)
            c.failed = null
            c.done += id
            _ui.value = c.ui(running = true)
        }
        if (c.kind == ChangeKind.MOVE || c.kind == ChangeKind.UNDO) c.rotation = marked(c)
    }

    /** Lo que se sabe de antemano que no se puede hacer no deja un lote a medias. */
    private suspend fun precheck(c: Change) {
        val left = c.items.filter { it !in c.done }
        suspend fun each(check: DriveTree.(Id) -> Unit) = left.forEach { id ->
            c.failed = id
            withContext(link.work) { link.tree.check(id) }
        }
        when (c.kind) {
            ChangeKind.MOVE -> each { assertMovable(it, c.target!!) }
            ChangeKind.COPY -> each { assertCopyable(it) }
            ChangeKind.UNDO -> if (c.undoes!!.kind == ChangeKind.MOVE) each { assertMovable(it, c.undoes.from.getValue(it)) }
            else -> Unit
        }
        c.failed = null
    }

    /** ¿Marcó el servidor una rotación en algo de lo movido, aunque el llavero no la pida? */
    private suspend fun marked(c: Change): Boolean = try {
        val pending = withContext(link.io) { link.api.pendingRotations() }
        withContext(link.work) { link.tree.pendingRotations = pending }
        c.done.any { it in pending }
    } catch (e: Exception) {
        if (link.errorOf(e).status == 401) throw e
        false
    }

    private suspend fun step(c: Change, id: Id) {
        val api = link.api
        when (c.kind) {
            ChangeKind.CREATE -> folder(c, c.target!!, id, c.name!!)
            ChangeKind.RENAME -> settle(c, id, { t -> t.node(id)?.let { n -> c.sentNames.any { it.contentEquals(n.encMeta) } } == true }) {
                val (meta, epoch) = work { rename(id, c.name!!) }
                c.sentNames += meta
                put(id, io { api.rename(id, meta, epoch) })
            }
            ChangeKind.MOVE -> {
                work { node(id)?.parent }?.let { c.from.putIfAbsent(id, it) }
                move(c, id, c.target!!)
            }
            ChangeKind.COPY -> {
                val source = work { node(id) } ?: throw LoginError("not_found")
                val parent = source.parent ?: throw LoginError("forbidden")
                val name = c.copyNames[id] ?: work {
                    val taken = childNames(parent).keys
                    val base = copyName(nameOf(source))
                    if (base in taken) keepBothName(base, taken) else base
                }.also { c.copyNames[id] = it }
                copy(c, id, parent, name)
            }
            ChangeKind.TRASH -> settle(c, id, { t -> t.node(id)?.trashed != false }) { put(id, io { api.trash(id) }) }
            ChangeKind.STAR, ChangeKind.UNSTAR -> {
                val on = c.kind == ChangeKind.STAR
                settle(c, id, { t -> t.node(id)?.starred == on }) { io { api.star(id, on) } }
            }
            ChangeKind.UNDO ->
                if (c.undoes!!.kind == ChangeKind.MOVE) move(c, id, c.undoes.from.getValue(id)) else restore(c, id)
        }
    }

    private suspend fun move(c: Change, id: Id, to: Id) {
        if (work { node(id)?.parent } == to) return
        settle(c, id, { t -> t.node(id)?.parent == to }) {
            val keys = work { rewrap(id, to) }
            put(id, io { link.api.move(id, keys) })
        }
    }

    /** A su carpeta o, si ya no está, a «Mi unidad». */
    private suspend fun restore(c: Change, id: Id) = settle(c, id, { t -> t.node(id)?.trashed == false }) {
        val n = work { node(id) } ?: throw LoginError("not_found")
        try {
            put(id, io { link.api.restore(id, n.epoch) })
        } catch (e: LoginError) {
            if (e.code != "parent_unavailable") throw e
            link.freshen()
            val keys = work { rewrap(id, rootId) }
            put(id, io { link.api.restore(id, keys) })
            c.toRoot = true
        }
    }

    private suspend fun folder(c: Change, parent: Id, id: Id, name: String) = settle(c, id, { t -> t.node(id) != null }) {
        val n = work { newFolder(parent, id, name) }
        put(id, io { link.api.createFolder(n) }, parent)
    }

    /** Crea una carpeta para una subida; [memo] recuerda la que quizá ya se creó. */
    inner class Folders {
        private val change = Change(ChangeKind.CREATE, emptyList())
        private val ids = HashMap<String, Id>()

        suspend fun create(key: String, parent: Id, name: String): Id {
            val id = ids.getOrPut(key) { Id.random() }
            if (id !in change.done) folder(change, parent, id, name)
            change.done += id
            return id
        }
    }

    private suspend fun copy(c: Change, source: Id, parent: Id, name: String) {
        if (c.stopped) throw LoginError("stopped")
        val folder = (work { node(source) } ?: throw LoginError("not_found")).folder
        val id = c.copies.getOrPut(source to parent) { Id.random() }
        if (id !in c.copied) {
            if (folder) folder(c, parent, id, name)
            else {
                settle(c, id, { t -> t.node(id)?.version != null }) {
                    val v = link.freshVersion(source)
                    val version = Id.random()
                    val (n, cvk) = work { copyOf(source, v, parent, id, version, name) }
                    put(id, io { link.api.copy(source, n, version, cvk) }, parent)
                }
            }
            c.copied += id
        }
        if (!folder) return
        val children = work {
            val all = childrenOf(source)
            decryptNames(all)
            all.map { it.id to nameOf(it) }
        }
        for ((child, childName) in children) copy(c, child, id, childName)
    }

    // --- Peticiones ------------------------------------------------------------------------

    private suspend fun <T> work(block: DriveTree.() -> T): T = withContext(link.work) { link.tree.block() }

    private suspend fun <T> io(block: () -> T): T = withContext(link.io) { block() }

    private suspend fun put(id: Id, node: DriveNode, parent: Id? = null) {
        if (node.id != id || parent != null && node.parent != parent) throw LoginError("bad_response")
        work { upsert(node) }
        link.changed()
    }

    /**
     * Repite [send] ante un corte, pero solo después de sincronizar y ver que no llegó. [send] vuelve a
     * comprobar y a cifrar cada vez.
     */
    private suspend fun settle(c: Change, id: Id, landed: (DriveTree) -> Boolean, send: suspend () -> Unit) {
        var cuts = 0
        var waits = 0
        var refreshed = false
        var refused: Exception? = null
        while (true) {
            if (id in c.maybe) {
                link.resync()
                if (work(landed)) {
                    c.maybe -= id
                    return
                }
                c.maybe -= id
            }
            refused?.let { throw it }
            try {
                c.maybe += id
                send()
                c.maybe -= id
                return
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                val error = e as? LoginError
                val unknown = e is IOException || error != null && (error.status >= 500 || error.code == "bad_response")
                if (unknown) {
                    if (++cuts >= MAX_CUTS) throw e
                    delay(500L shl cuts)
                    continue
                }
                c.maybe -= id
                val wait = error?.retryAfter
                when {
                    error?.status == 429 && wait != null && ++waits <= MAX_WAITS -> delay(minOf(wait, 60) * 1000L)
                    // El árbol o el llavero cambiaron mientras tanto: una vez más, con lo nuevo.
                    !refreshed && (error?.code == "stale_key" || (e as? TreeError)?.code == "keyring_stale") -> {
                        refreshed = true
                        link.resync()
                        link.freshen()
                    }
                    // Un rechazo tras un corte puede ser el primer intento, que sí llegó.
                    cuts > 0 && error?.status == 409 -> {
                        refused = e
                        c.maybe += id
                    }
                    else -> throw e
                }
            }
        }
    }

    private companion object {
        const val MAX_CUTS = 3
        const val MAX_WAITS = 120
    }
}
