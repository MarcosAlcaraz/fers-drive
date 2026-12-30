package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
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

    /** Para lo que puede quedarse bloqueado en otra app. */
    val files: CoroutineDispatcher

    /** Una sincronización empezada después de llamar, con [shared] también de lo recibido; lanza su error. */
    suspend fun resync(shared: Boolean = false)

    /**
     * Árbol, llavero y rotaciones pendientes al día para escribir; lanza si no se puede. Vale lo de hace
     * unos segundos, salvo con [force]; con [shared], entonces, también los árboles recibidos.
     */
    suspend fun freshen(force: Boolean = false, shared: Boolean = false)

    /**
     * Antes de escribir en algo recibido: pide otra vez los grants y la cadena de [node], sin bajar árboles.
     * Si algo cambió, actualiza lo recibido y lo vuelve a mirar; lanza si no se puede. Vale lo pedido hace
     * unos segundos, salvo con [force].
     */
    suspend fun current(node: Id, force: Boolean = false): DriveTree.Line

    /** Versión vigente de un archivo, que es la del árbol. */
    suspend fun freshVersion(node: Id): DriveVersion

    /**
     * Abre la versión vigente de un archivo, o la que eligió el usuario ([chosen]): el único camino hasta su
     * contenido, para guardarlo o para verlo.
     */
    suspend fun openContent(node: Id, chosen: Id? = null): Opened

    /** Versiones de un archivo, la más reciente primero; la vigente del árbol es una de ellas. */
    suspend fun versions(node: Id): List<DriveVersion>

    /** Se eliminó algo para siempre: el uso es otro. */
    fun freed()

    /** Pide el llavero y lo comprueba; lanza si no se puede leer o no es de fiar. Con [Keyring.lock]. */
    suspend fun readKeyring()

    /** Se guardó uno nuevo desde aquí: la próxima sincronización no tiene que releerlo. */
    fun keyringSaved(version: Long)

    /** Las marcas de epoch, a disco; ¿están ya? */
    suspend fun saveFloors(): Boolean

    /** Al día para escribir en [id], también sus rotaciones pendientes. Espera a que acabe el cambio en marcha. */
    suspend fun writable(id: Id)

    /** El árbol cambió sin sincronizar: hay que volver a pintar la carpeta. */
    fun changed()

    /** Se subió un archivo: cuenta como reciente. */
    fun uploaded(node: Id)
    fun errorOf(e: Exception): LoginError

    /** La sesión ya no vale: cierra el explorador. */
    fun lost()
}

/** ¿Pide el servidor actualizar las claves de algo que se movió? */
enum class Rotation {
    NO,

    /** La confirma o la reintenta el dueño en «Compartir». */
    YES,

    /** No se pudo preguntar; se vuelve a mirar en cada sincronización. */
    UNKNOWN,
}

enum class ChangeKind { CREATE, RENAME, MOVE, COPY, TRASH, STAR, UNSTAR, UNDO, RESTORE, PURGE, RESTORE_VERSION, DELETE_VERSION }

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
    /** El elemento que falló o al que hay que actualizar las claves. */
    val item: Id? = null,
    val canUndo: Boolean = false,
    /** Al deshacer, algo volvió a «Mi unidad» porque su carpeta ya no está. */
    val toRoot: Boolean = false,
    val rotation: Rotation = Rotation.NO,
    /** Al tirar o restaurar: los que ya se habían eliminado del todo en otro sitio. */
    val gone: Int = 0,
    /** Al eliminar: los que alguien sacó antes de la papelera, y se quedan. */
    val kept: Int = 0,
    /** [item] sigue en la papelera. */
    val inTrash: Boolean = false,
)

/**
 * Cambios en lo propio y en lo recibido con permiso, de uno en uno. Comprueban y cifran en el hilo del árbol, justo antes de
 * cada petición. Los ids los elige el teléfono: si una respuesta se pierde, se sincroniza y se mira si
 * el cambio ya ocurrió antes de repetirlo. Todo desde el hilo principal.
 */
internal class Changes(
    private val link: DriveLink,
    private val rotations: Rotations,
    private val keyring: Keyring,
    private val scope: CoroutineScope,
    private val copyName: (String) -> String,
) {
    /** Lo hecho y lo elegido sobreviven a un fallo: «Reintentar» sigue desde ahí. */
    private inner class Change(
        val kind: ChangeKind,
        val items: List<Id>,
        val name: String? = null,
        val target: Id? = null,
        val targetName: String? = null,
        val undoes: Change? = null,
        val version: Id? = null,
    ) {
        val id = ++last

        /** Toca algo de otra persona: lo recibido se vuelve a pedir entero para comprobarlo. */
        var shared = false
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

        /** Versiones que se pidieron para cada copia, y copias que ya están en el servidor. */
        val versions = HashMap<Id, HashSet<Id>>()
        val landed = HashSet<Id>()

        /** Los que ya no existen: no se pueden sacar de la papelera. */
        val gone = HashSet<Id>()
        val kept = HashSet<Id>()
        var toRoot = false

        /** Uno de los movidos que tiene una rotación pendiente. */
        var rotated: Id? = null

        /** Tiene el turno de los cambios: puede rotar sin pedirlo. */
        var exclusive = true
        var failed: Id? = null
        @Volatile var stopped = false
        var undone = false

        fun ui(running: Boolean, error: String? = null) = ChangeUi(
            id, kind, items.size, done.size, running, name, targetName, error, failed ?: rotated,
            canUndo = !running && !undone && !(shared && kind == ChangeKind.TRASH) && done.size > gone.size && (kind == ChangeKind.MOVE || kind == ChangeKind.TRASH),
            toRoot,
            if (rotated != null) Rotation.YES else if (moved.values.any { it.by === this }) Rotation.UNKNOWN else Rotation.NO,
            gone.size,
            kept.size,
            inTrash = failed != null && (kind == ChangeKind.RESTORE || kind == ChangeKind.PURGE || undoes?.kind == ChangeKind.TRASH),
        )
    }

    private class Moved(val by: Change)

    /** Lo que se intentó mover y aún no se sabe si el servidor marcó para rotar. */
    private val moved = LinkedHashMap<Id, Moved>()
    val unchecked get() = moved.isNotEmpty()

    private var last = 0
    private var shown: Change? = null
    private val mutex = Mutex()
    private val _ui = MutableStateFlow<ChangeUi?>(null)
    val ui = _ui.asStateFlow()

    fun createFolder(parent: Id, name: String) = start(Change(ChangeKind.CREATE, listOf(Id.random()), name, parent))

    fun rename(id: Id, name: String) = start(Change(ChangeKind.RENAME, listOf(id), name))

    fun move(ids: List<Id>, to: Id, name: String?, target: String?) = start(Change(ChangeKind.MOVE, ids, name, to, target))

    /** Cada uno en su misma carpeta, o a [to] con su mismo nombre. */
    fun copy(ids: List<Id>, to: Id? = null) = start(Change(ChangeKind.COPY, ids, target = to))

    fun trash(ids: List<Id>, name: String?) = start(Change(ChangeKind.TRASH, ids, name))

    fun star(ids: List<Id>, on: Boolean) = start(Change(if (on) ChangeKind.STAR else ChangeKind.UNSTAR, ids))

    /** Cada uno a su carpeta o, si ya no está, a «Mi unidad». */
    fun restore(ids: List<Id>) = start(Change(ChangeKind.RESTORE, ids))

    /** Elimina para siempre [ids], y solo eso: lo que haya llegado después a la papelera se queda. */
    fun purge(ids: List<Id>) = start(Change(ChangeKind.PURGE, ids))

    fun restoreVersion(id: Id, version: Id) = start(Change(ChangeKind.RESTORE_VERSION, listOf(id), version = version))

    fun deleteVersion(id: Id, version: Id) = start(Change(ChangeKind.DELETE_VERSION, listOf(id), version = version))

    /** Deshace el aviso [id], si sigue siendo el que se ve. */
    fun undo(id: Int) {
        val c = shown?.takeIf { it.id == id && _ui.value?.canUndo == true } ?: return
        c.undone = true
        start(Change(ChangeKind.UNDO, c.done.filter { it !in c.gone }, undoes = c))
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

    /** Espera su turno: ni otro cambio ni otra rotación van a la vez. */
    suspend fun <T> exclusive(block: suspend () -> T): T = mutex.withLock { block() }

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
                // Lo hecho ya está hecho: si no se puede sincronizar, lo dice la propia lista. También tras un
                // fallo: con la sincronización se mira si lo que sí se movió necesita claves nuevas. Lo de otros,
                // que se baja entero, solo si algo no cuadró.
                try {
                    link.resync(c.shared && error != null)
                } catch (e: Exception) {
                    if (link.errorOf(e).status == 401) return@launch link.lost()
                }
                _ui.value = c.ui(running = false, error?.code)
                // También si se quedó a medias.
                if (c.kind == ChangeKind.PURGE || c.kind == ChangeKind.DELETE_VERSION) link.freed()
            }
        }
    }

    private suspend fun run(c: Change) {
        if (!link.tree.synced) link.resync()
        // En un reintento puede faltar lo que antes era de otro.
        val here = work { ((if (c.kind == ChangeKind.CREATE) emptyList() else c.items) + listOfNotNull(c.target)).map(::node) }
        if (c.shared && null in here) link.resync(shared = true)
        c.shared = c.shared || here.any { it?.foreign == true }
        // Esto no cifra nada; sacar algo a «Mi unidad», sí, y lo pone al día por su cuenta.
        if (c.kind !in KEYLESS && c.undoes?.kind != ChangeKind.TRASH) link.freshen()
        // Irreversible, y al acabar se quita del llavero lo de cada uno: con el de ahora.
        if (c.kind == ChangeKind.PURGE) link.freshen(force = true)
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
        if (c.kind == ChangeKind.PURGE) try {
            // Lo que otro dispositivo sacó de ahí justo antes no se eliminó.
            link.resync()
            tidy()
        } catch (e: Exception) {
            // Lo eliminado, eliminado está: lo que falte se olvida en la próxima sincronización.
            if (link.errorOf(e).status == 401) throw e
        }
    }

    /**
     * Quita del llavero, y después de este teléfono, los permisos, las rotaciones comprometidas y los suelos de
     * lo que se eliminó para siempre desde aquí. Solo de lo que ya no está tras pedirlo; si se corta, se retoma
     * tras sincronizar. Con el turno de los cambios ([exclusive]).
     */
    suspend fun tidy() {
        val gone = work { purgedSince() }
        if (gone.isEmpty()) return
        val ids = gone.values.flatMapTo(HashSet()) { it }
        if (ids.isNotEmpty()) keyring.update { forget(ids) }
        work { gone.forEach(floors::purged) }
        link.saveFloors()
    }

    /** Lo que se sabe de antemano que no se puede hacer no deja un lote a medias. */
    private suspend fun precheck(c: Change) {
        val left = c.items.filter { it !in c.done }
        suspend fun each(check: DriveTree.(Id) -> Unit) = left.forEach { id ->
            c.failed = id
            withContext(link.work) { link.tree.check(id) }
        }
        // Lo que haya pendiente de rotar se termina antes: con la clave antigua no se escribe.
        suspend fun ready(ids: Collection<Id>) = ids.toSet().forEach { rotations.ensureWritable(it) }
        if (c.kind == ChangeKind.MOVE) ready(left + c.target!!)
        if (c.undoes?.kind == ChangeKind.MOVE) ready(left + left.map(c.undoes.from::getValue))
        when (c.kind) {
            ChangeKind.MOVE -> each { assertMovable(it, c.target!!) }
            ChangeKind.COPY -> each { assertCopyable(it, c.target) }
            ChangeKind.TRASH -> each { assertTrashable(it) }
            ChangeKind.RESTORE -> each { assertInMyTrash(it) }
            ChangeKind.PURGE -> each { assertInMyTrash(it) }
            ChangeKind.UNDO -> if (c.undoes!!.kind == ChangeKind.MOVE) each { assertMovable(it, c.undoes.from.getValue(it)) }
            else -> Unit
        }
        c.failed = null
    }

    /**
     * ¿Marcó el servidor una rotación en algo de lo movido, aunque el llavero no la pida? Si no responde no
     * se da por que no: queda para la próxima vez. Va en cada sincronización, y cada movimiento lleva una
     * antes y el lote otra al acabar. Solo lanza si la sesión ya no vale.
     */
    suspend fun recheck() {
        if (moved.isEmpty()) return
        val asked = moved.toMap()
        val pending = try {
            io { link.api.pendingRotations() }.also { work { pendingRotations = it } }
        } catch (e: Exception) {
            if (link.errorOf(e).status == 401) throw e
            return
        }
        for ((id, m) in asked) {
            moved.remove(id, m)
            if (id in pending) m.by.rotated = id
        }
        val now = _ui.value
        if (now?.running == true) return
        val c = shown
        when {
            now != null && c != null -> {
                // Con otro aviso a la vista, lo dice ese.
                if (c.rotated == null) c.rotated = asked.values.firstNotNullOfOrNull { it.by.rotated }
                _ui.value = c.ui(running = false, now.error)
            }
            else -> asked.values.firstOrNull { it.by.rotated != null }?.let {
                shown = it.by
                _ui.value = it.by.ui(running = false)
            }
        }
    }

    private suspend fun step(c: Change, id: Id) {
        val api = link.api
        when (c.kind) {
            ChangeKind.CREATE -> folder(c, c.target!!, id, c.name!!)
            ChangeKind.RENAME -> settle(c, id, { t -> t.node(id)?.let { n -> c.sentNames.any { it.contentEquals(n.encMeta) } } == true }) {
                current(c, id)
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
                val parent = c.target ?: source.parent ?: throw LoginError("forbidden")
                val name = c.copyNames[id] ?: work {
                    val taken = childNames(parent).keys
                    val base = nameOf(source).let { if (c.target == null) copyName(it) else it }
                    if (base in taken) keepBothName(base, taken) else base
                }.also { c.copyNames[id] = it }
                copyAll(c, id, parent, name)
            }
            ChangeKind.TRASH -> trash(c, id)
            ChangeKind.RESTORE -> bringBack(c, id)
            ChangeKind.PURGE -> purge(c, id)
            ChangeKind.RESTORE_VERSION -> restoreVersion(c, id, c.version!!)
            ChangeKind.DELETE_VERSION -> deleteVersion(c, id, c.version!!)
            ChangeKind.STAR, ChangeKind.UNSTAR -> {
                val on = c.kind == ChangeKind.STAR
                settle(c, id, { t -> t.node(id)?.starred == on }) {
                    io { api.star(id, on) }
                    // Lo propio lo trae la sincronización; lo de otros no va en ella.
                    work { node(id)?.takeIf { it.foreign }?.let { upsert(it.starred(on)) } }
                }
            }
            ChangeKind.UNDO ->
                if (c.undoes!!.kind == ChangeKind.MOVE) move(c, id, c.undoes.from.getValue(id)) else restore(c, id)
        }
    }

    private suspend fun move(c: Change, id: Id, to: Id) {
        rotating(c, id, to) {
            settle(c, id, { t -> t.node(id)?.parent == to }) {
                // Mover puede quitar acceso a alguien: siempre con lo último que sabe el servidor.
                link.freshen(force = true)
                // Lo pendiente en lo propio ya se terminó, y la de este elemento va después.
                if (c.shared) current(c, id, to, force = true)
                val at = work { node(id)?.parent }
                if (at == to) return@settle
                if (at != null) c.from[id] = at
                val keys = work { rewrap(id, to) }
                moved[id] = Moved(c)
                put(id, io { link.api.move(id, keys) })
            }
        }
    }

    /** Cuelga [id] de [to] y, si con ello alguien pierde el acceso, rota. Lo movido queda movido aunque la rotación falle. */
    private suspend fun rotating(c: Change, id: Id, to: Id, change: suspend () -> Unit) {
        var pending: Exception? = null
        rotations.withAccessCheck(id, to, { pending = it }, change)
        // Sin respuesta, se vuelve a mirar en la próxima sincronización.
        if (pending == null) moved.remove(id) else if (!uncertain(pending)) c.rotated = id
    }

    private suspend fun trash(c: Change, id: Id) {
        try {
            settle(c, id, { t -> t.node(id)?.trashed != false }) {
                if (c.shared) work { node(id)?.parent }?.let { current(c, it) }
                val n = io { link.api.trash(id) }
                if (!n.trashed) throw LoginError("bad_response")
                put(id, n)
            }
        } catch (e: LoginError) {
            if (e.code != "not_found") throw e
            link.resync(c.shared)
            if (work { node(id) } != null) throw e
        }
        // Lo que ya no está no está en la papelera: se eliminó del todo.
        if (work { node(id) } == null) c.gone += id
    }

    /** A su carpeta o, si ya no está, a «Mi unidad». */
    private suspend fun restore(c: Change, id: Id) = settle(c, id, { t -> t.node(id)?.trashed == false }) {
        val n = work { node(id) } ?: throw LoginError("not_found")
        try {
            put(id, restored(io { link.api.restore(id, n.epoch) }))
        } catch (e: LoginError) {
            if (e.code != "parent_unavailable") throw e
            // `withAccessCheck` de la web: si con ello alguien pierde el acceso, se anota antes y se rota después.
            val root = work { rootId }
            rotating(c, id, root) {
                val keys = work { rewrap(id, root) }
                moved[id] = Moved(c)
                put(id, restored(io { link.api.restore(id, keys) }), keys.to)
            }
            c.toRoot = true
        }
    }

    private fun restored(n: DriveNode): DriveNode = if (n.trashed) throw LoginError("bad_response") else n

    /** Restaurar desde la papelera: lo que ya no existe o ya se sacó en otro sitio no para el lote. */
    private suspend fun bringBack(c: Change, id: Id) {
        if (work { node(id) }?.trashed == true) try {
            return restore(c, id)
        } catch (e: LoginError) {
            if (e.code != "not_found" && e.code != "not_trashed") throw e
            link.resync()
            if (work { node(id) }?.trashed == true) throw e
        }
        if (work { node(id) } == null) c.gone += id
    }

    /** Irreversible: solo se pide si aquí también consta en la papelera, justo antes de cada petición. */
    private suspend fun purge(c: Change, id: Id) {
        // Sin ninguna petición anterior de la que no se sepa nada: un rechazo dice que no se eliminó.
        var first = false
        try {
            settle(c, id, { t -> t.node(id)?.trashed != true }) {
                if (work { node(id) }?.trashed != true) return@settle
                val noted = work {
                    first = id !in floors.purging
                    purging(id)
                    id in floors.purging
                }
                // Si se cortara sin constar en disco, nadie sabría qué olvidar.
                if (noted && !link.saveFloors()) {
                    if (first) work { floors.purged(id, emptySet()) }
                    throw LoginError("purge_unsaved")
                }
                try {
                    io { link.api.purge(id) }
                } catch (e: Exception) {
                    // Sin respuesta puede llegar después: la nota se queda, y no se vuelve a pedir sin el usuario.
                    if (!uncertain(e) && (e as? LoginError)?.run { code == "not_trashed" || first && code != "not_found" } == true) {
                        work { floors.purged(id, emptySet()) }
                        link.saveFloors()
                    }
                    throw e
                }
                work { purged(id) }
                link.changed()
            }
        } catch (e: LoginError) {
            // Se fue con su carpeta, o alguien lo eliminó o lo restauró antes.
            if (e.code != "not_found" && e.code != "not_trashed") throw e
            link.resync()
            if (work { node(id) }?.trashed == true) throw e
        }
        if (work { node(id) }?.trashed == false) c.kept += id
    }

    private suspend fun restoreVersion(c: Change, id: Id, v: Id) = settle(c, id, { t -> t.node(id)?.version == v }) {
        suspend fun ask() = io { link.api.versions(id) }.firstOrNull { it.id == v }
        val epoch = work { node(id)?.epoch }
        var chosen = ask()
        latest(c, id)
        // Se cambiaron las claves entre medias, quizá aquí mismo: la de antes ya no abre.
        if (work { node(id)?.epoch } != epoch) {
            chosen = ask()
            latest(c, id)
        }
        work { assertVersionChange(id, v, delete = false) }
        if (work { node(id)?.version } == v) return@settle
        if (chosen == null) throw LoginError("version_gone")
        // Una que no se abre dejaría el archivo ilegible. El contenido no se baja: si estuviera dañado, la
        // vigente de ahora queda en la lista y se puede volver a ella.
        work { openVersion(id, chosen, v) { _, _ -> } }
        val n = io { link.api.restoreVersion(id, v) }
        if (n.version != v) throw LoginError("bad_response")
        put(id, n)
    }

    private suspend fun deleteVersion(c: Change, id: Id, v: Id) {
        try {
            settle(c, id, { false }) {
                latest(c, id)
                work { assertVersionChange(id, v, delete = true) }
                put(id, io { link.api.deleteVersion(id, v) })
            }
        } catch (e: LoginError) {
            // El árbol no dice qué versiones hay: un «no existe» puede ser que ya se borró.
            if (e.code != "not_found") throw e
            link.resync()
            if (work { node(id) } == null || v in io { link.api.versionIds(id) }) throw e
        }
    }

    private suspend fun folder(c: Change, parent: Id, id: Id, name: String) = settle(c, id, { t -> t.node(id) != null }) {
        current(c, parent)
        val n = work { newFolder(parent, id, name) }
        put(id, io { link.api.createFolder(n) }, parent)
    }

    /** Crea una carpeta para una subida; [memo] recuerda la que quizá ya se creó. */
    inner class Folders {
        private val change = Change(ChangeKind.CREATE, emptyList()).also { it.exclusive = false }
        private val ids = HashMap<String, Id>()

        suspend fun create(key: String, parent: Id, name: String): Id {
            change.shared = work { node(parent)?.foreign == true }
            val id = ids.getOrPut(key) { Id.random() }
            if (id !in change.done) folder(change, parent, id, name)
            change.done += id
            return id
        }
    }

    /** Lo que contenía al empezar: lo que se va creando no se vuelve a copiar, esté donde esté. */
    private suspend fun copyAll(c: Change, source: Id, parent: Id, name: String) {
        val into = HashMap<Id, Id>()
        for (n in work { contents(source) }) {
            if (n.id == source) into[n.id] = copy(c, n, parent, name)
            else into[n.id] = copy(c, n, into.getValue(n.parent!!), work { nameOf(n) })
        }
    }

    /** Copia un elemento sin lo que contiene, y dice con qué id. */
    private suspend fun copy(c: Change, from: DriveNode, parent: Id, name: String): Id {
        if (c.stopped) throw LoginError("stopped")
        val source = from.id
        val id = c.copies.getOrPut(source to parent) { Id.random() }
        val versions = c.versions.getOrPut(id) { HashSet() }
        if (id !in c.copied) {
            if (from.folder) folder(c, parent, id, name)
            else {
                if (id !in c.landed) settle(c, id, { t -> t.node(id)?.version != null }) {
                    val v = link.freshVersion(source)
                    val version = Id.random().also { versions += it }
                    current(c, parent)
                    val (n, cvk) = work { copyOf(source, v, parent, id, version, name) }
                    put(id, io { link.api.copy(source, n, version, cvk, v.id) }, parent)
                }
                c.landed += id
                if (!opens(id, versions)) {
                    // La siguiente vez, otra copia.
                    c.copies.remove(source to parent)
                    throw LoginError("copy_mismatch")
                }
            }
            c.copied += id
        }
        return id
    }

    /**
     * ¿Se abre la copia con la clave que se envolvió? Los metadatos van ligados a esa clave y a su blob: si
     * el servidor copió otra versión, no. Una copia ilegible va a la papelera. Si no se puede saber, lanza: el
     * reintento la comprueba otra vez, en lugar de hacer otra.
     */
    private suspend fun opens(id: Id, versions: Set<Id>): Boolean {
        val all = patiently { link.api.versions(id) }
        val made = all.firstOrNull { it.id in versions } ?: throw LoginError("bad_response")
        try {
            work { openVersion(id, made) { _, _ -> } }
            return true
        } catch (_: CryptoError) {
        }
        if (all.size == 1) try {
            put(id, io { link.api.trash(id) })
        } catch (e: Exception) {
            // Se queda a la vista, sin poder abrirse.
            if (link.errorOf(e).status == 401) throw e
        }
        return false
    }

    /** Una lectura, con la misma paciencia que las escrituras. */
    private suspend fun <T> patiently(block: () -> T): T {
        var cuts = 0
        var waits = 0
        while (true) {
            try {
                return io(block)
            } catch (e: IOException) {
                if (++cuts >= MAX_CUTS) throw e
                delay(500L shl cuts)
            } catch (e: LoginError) {
                val wait = e.retryAfter
                if (e.status != 429 || wait == null || ++waits > MAX_WAITS) throw e
                delay(minOf(wait, 60) * 1000L)
            }
        }
    }

    // --- Peticiones ------------------------------------------------------------------------

    /** Lo último de cada sitio de otra persona donde se va a escribir; en lo propio, sus rotaciones pendientes. */
    private suspend fun current(c: Change, vararg at: Id, force: Boolean = false) {
        for (id in at) {
            val n = work { node(id) }
            when {
                n?.foreign == false -> if (c.exclusive) rotations.ensureWritable(id) else link.writable(id)
                c.shared -> link.current(id, force)
            }
        }
    }

    /** Llavero, rotaciones, grant y cadena, pedidos ahora: justo antes de cada intento. */
    private suspend fun latest(c: Change, id: Id) {
        link.freshen(force = true)
        current(c, id, force = true)
    }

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
        var reopened = false
        var refused: Exception? = null
        while (true) {
            if (id in c.maybe) {
                link.resync(c.shared)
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
                        link.freshen(force = true, shared = c.shared)
                    }
                    // El original tiene otra versión: una vez más, con la clave de esa.
                    !reopened && error?.code == "version_changed" -> {
                        reopened = true
                        c.maybe += id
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
        val KEYLESS = setOf(
            ChangeKind.STAR, ChangeKind.UNSTAR, ChangeKind.TRASH, ChangeKind.RESTORE, ChangeKind.PURGE,
            ChangeKind.RESTORE_VERSION, ChangeKind.DELETE_VERSION,
        )
    }
}
