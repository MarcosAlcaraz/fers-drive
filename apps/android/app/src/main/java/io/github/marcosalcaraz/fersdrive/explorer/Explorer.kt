package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.login.AccountKeys
import io.github.marcosalcaraz.fersdrive.login.Attempt
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.ServerKeys
import io.github.marcosalcaraz.fersdrive.login.SignedIn
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.IOException

/** Lo que el explorador necesita de la app. Salvo que se diga otra cosa, desde el hilo principal. */
interface ExplorerHost {
    val locked: Boolean

    /** Claves guardadas, o null. Bloquea: fuera del hilo principal. */
    fun openKeys(userId: Id, sessionSecret: ByteArray): AccountKeys?

    /** Envuelve las claves para guardarlas, o null si no se puede. Bloquea: fuera del hilo principal. */
    fun sealKeys(user: SignedIn): ByteArray?
    fun storeKeys(sealed: ByteArray)

    /** Bloquea: fuera del hilo principal. */
    fun loadFloors(userId: String): FloorMarks

    /** Se escribe en orden y sin esperar; desde cualquier hilo. */
    fun saveFloors(text: String)

    /** Clave de ordenación de un nombre en el idioma de la app; desde el hilo de trabajo. */
    fun sortKey(name: String): Comparable<Any>

    /** ¿Se puede guardar ahora en ese destino? Si falta un permiso, lo pide y responde false. */
    fun canSave(mode: SaveMode): Boolean

    /** Lanza [LoginError] `insufficient_storage` si no cabe. */
    fun sink(mode: SaveMode, name: String, mime: String, size: Long): FileSink

    /** Guardado del todo: avisa, o abre el selector de apps (que espera al desbloqueo). */
    fun saved(sink: FileSink)

    /** El servidor ya no acepta la sesión con la que se abrió. */
    fun sessionLost()
}

enum class Step {
    OPENING,

    /** Pide la contraseña. */
    UNLOCK,
    READY,

    /** No se pudo abrir; se puede reintentar. */
    FAILED,

    /** Sin sesión completa o cerrado: manda la web. */
    ENDED,
}

class Crumb(val id: Id, val name: NodeName)

enum class FolderState { LOADING, READY, MISSING, ROLLBACK, UNREADABLE }

data class ExplorerUi(
    val step: Step = Step.OPENING,
    val busy: Boolean = false,
    /** De abrir o desbloquear; con la unidad a la vista, de la última actualización. */
    val error: LoginError? = null,
    val folder: Id? = null,
    val state: FolderState = FolderState.LOADING,
    /** De la carpeta de «Mi unidad» (sin incluirla) a la actual. */
    val crumbs: List<Crumb> = emptyList(),
    val rows: List<Row> = emptyList(),
    val refreshing: Boolean = false,
    val sort: Sort = Sort(),
    /** `keyring_*`: el llavero no es de fiar; lo propio se sigue leyendo. */
    val keyringError: String? = null,
)

class FileMeta(val size: Long, val mime: String?)

data class Transfer(
    val id: Int,
    val node: Id,
    val name: String,
    val mode: SaveMode,
    val size: Long? = null,
    val done: Long = 0,
    val error: String? = null,
)

/**
 * Explorador de una cuenta: abre las claves con la sesión [session], sincroniza el árbol y descarga.
 * Todo se llama desde el hilo principal; la red va en [io] y el árbol en [work], que debe ser de un
 * solo hilo. Nada sobrevive a [close].
 */
class Explorer(
    private val host: ExplorerHost,
    val session: String,
    transport: DriveTransport,
    private val outer: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val work: CoroutineDispatcher,
    sort: Sort = Sort(),
) {
    private val api = DriveApi(transport)
    private val scope = CoroutineScope(outer.coroutineContext + SupervisorJob(outer.coroutineContext.job))

    private val _ui = MutableStateFlow(ExplorerUi(sort = sort))
    val ui = _ui.asStateFlow()
    private val _metas = MutableStateFlow<Map<Id, FileMeta>>(emptyMap())

    /** Tamaño y tipo exactos por versión, de lo que se ha ido viendo. */
    val metas = _metas.asStateFlow()
    private val _transfers = MutableStateFlow<List<Transfer>>(emptyList())
    val transfers = _transfers.asStateFlow()

    @Volatile private var closed = false
    @Volatile private var tree: DriveTree? = null
    private var rootId: Id? = null
    private val stack = ArrayList<Id>()

    private val scroll = HashMap<Id, Pair<Int, Int>>()

    /** Posición de una carpeta del camino, para volver al mismo sitio. */
    fun scrollOf(folder: Id): Pair<Int, Int> = scroll[folder] ?: (0 to 0)

    /** La pantalla lo guarda al dejar la carpeta; de una de la que ya se salió con «atrás», no. */
    fun keepScroll(folder: Id, index: Int, offset: Int) {
        if (folder in stack) scroll[folder] = index to offset
    }

    val downloading get() = running.isNotEmpty()

    // --- Abrir y desbloquear ---------------------------------------------------------------

    private var opening: Job? = null

    fun open() {
        if (closed || tree != null || opening?.isActive == true) return
        _ui.value = _ui.value.copy(step = Step.OPENING, error = null, busy = false)
        opening = scope.launch {
            try {
                val opened = withContext(io) {
                    val server = api.account.keys()
                    val secret = api.account.sessionSecret(server.userId)
                    try {
                        host.openKeys(server.userId, secret)?.let { install(server, it) } != null
                    } finally {
                        memzero(secret)
                    }
                }
                if (opened) ready() else _ui.value = _ui.value.copy(step = Step.UNLOCK)
            } catch (e: Exception) {
                val error = errorOf(e)
                // Sin sesión completa (nunca la hubo o se está iniciando en la web): manda la web.
                _ui.value = if (error.status == 401) ExplorerUi(Step.ENDED) else _ui.value.copy(step = Step.FAILED, error = error)
            }
        }
    }

    /** Se acaban de guardar claves de esta cuenta (inicio de sesión nativo). */
    fun keysStored() {
        if (_ui.value.step == Step.UNLOCK && !_ui.value.busy) open()
    }

    fun unlock(password: String) {
        if (_ui.value.step != Step.UNLOCK || opening?.isActive == true || password.isEmpty()) return
        _ui.value = _ui.value.copy(busy = true, error = null)
        opening = scope.launch {
            try {
                val sealed = withContext(io) { unlockBlocking(password) }
                sealed?.let(host::storeKeys)
                ready()
            } catch (e: Exception) {
                val error = errorOf(e)
                if (error.status == 401) lost()
                else _ui.value = _ui.value.copy(busy = false, error = error)
            }
        }
    }

    /** Deriva en el teléfono y comprueba la identidad: al servidor no le llega nada de la contraseña. */
    private fun unlockBlocking(password: String): ByteArray? {
        val server = api.account.keys()
        val derived = derivePasswordKeys(password, server.kdf ?: throw LoginError("bad_response"))
        val keys = try {
            Attempt.openKeys(derived.kekPw, server)
        } catch (e: CryptoError) {
            throw if (e.code == CryptoError.Code.DECRYPT_FAILED) LoginError("wrong_password") else LoginError("identity_mismatch")
        } catch (_: IllegalArgumentException) {
            throw LoginError("identity_mismatch")
        } finally {
            memzero(derived.authKey, derived.kekPw)
        }
        try {
            return SignedIn(server.userId, keys, api.account.sessionSecret(server.userId)).use { user ->
                val sealed = host.sealKeys(user)
                install(server, keys)
                sealed
            }
        } finally {
            keys.close()
        }
    }

    /** El árbol se queda su copia de la MK; el resto de claves no hace falta para leer. */
    private fun install(server: ServerKeys, keys: AccountKeys) = keys.use {
        val root = server.rootId ?: throw LoginError("bad_response")
        val t = DriveTree(server.userId, root, it.mk, EpochFloors(host.loadFloors(server.userId.toString())))
        rootId = root
        tree = t
        // Cerrado mientras tanto: `close` pudo no verlo.
        if (closed) t.wipe()
    }

    private fun ready() {
        val root = checkNotNull(rootId)
        stack.clear()
        stack += root
        _ui.value = ExplorerUi(Step.READY, folder = root, sort = _ui.value.sort)
        refresh()
    }

    // --- Sincronizar -----------------------------------------------------------------------

    private var syncing: Job? = null
    private var synced = false
    private var keyringVersion = -1L

    fun refresh() {
        if (_ui.value.step == Step.FAILED) return open()
        val t = tree ?: return
        if (closed || _ui.value.step != Step.READY || syncing?.isActive == true) return
        _ui.value = _ui.value.copy(refreshing = true)
        syncing = scope.launch {
            try {
                var changed = !synced
                var page: SyncPage
                do {
                    val since = withContext(work) { t.since }
                    page = withContext(io) { api.sync(since) }
                    changed = withContext(work) { t.apply(page) } || changed
                } while (page.hasMore)
                if (page.prefsVersion != keyringVersion) changed = loadKeyring(t, page.prefsVersion) || changed
                synced = true
                failedMetas.clear()
                _ui.value = _ui.value.copy(refreshing = false, error = null)
                if (changed || _ui.value.state != FolderState.READY) list()
            } catch (e: Exception) {
                val error = errorOf(e)
                when {
                    error.status == 401 -> lost()
                    error.code == "too_many_nodes" -> {
                        dispose()
                        _ui.value = ExplorerUi(Step.FAILED, error = error)
                    }
                    else -> _ui.value = _ui.value.copy(refreshing = false, error = error)
                }
            }
        }
    }

    /** true si los suelos pueden haber cambiado. Sin llavero, lo propio se sigue leyendo. */
    private suspend fun loadKeyring(t: DriveTree, version: Long): Boolean {
        try {
            val blob = withContext(io) { api.prefs() }
            withContext(work) {
                t.dropKeys()
                t.loadKeyring(blob)
            }
            keyringVersion = version
            _ui.value = _ui.value.copy(keyringError = null)
            return true
        } catch (e: KeyringError) {
            _ui.value = _ui.value.copy(keyringError = e.code)
            return true
        } catch (_: CryptoError) {
            _ui.value = _ui.value.copy(keyringError = "keyring_unreadable")
            return true
        } catch (e: LoginError) {
            if (e.status == 401) throw e
        } catch (_: IOException) {
            // Se vuelve a pedir en la próxima sincronización.
        }
        return false
    }

    // --- Carpetas --------------------------------------------------------------------------

    private var listing: Job? = null

    private class Listing(val state: FolderState, val crumbs: List<Crumb> = emptyList(), val rows: List<Row> = emptyList())

    /** Lee la carpeta actual y va descifrando sus nombres por lotes, sin ocupar el hilo principal. */
    private fun list() {
        val t = tree ?: return
        val folder = stack.lastOrNull() ?: return
        if (!synced) return
        val sort = _ui.value.sort
        listing?.cancel()
        listing = scope.launch {
            val nodes = withContext(work) { if (open(t, folder) == null) t.childrenOf(folder).toMutableList() else ArrayList() }
            val pending = withContext(work) { nodes.filter { t.peekName(it) == NodeName.Pending } }
            if (pending.size > BATCH) show(folder, withContext(work) { read(t, folder, sort) })
            var shownAt = 0
            var done = 0
            for (batch in pending.chunked(BATCH)) {
                withContext(work) { if (open(t, folder) == null) t.decryptNames(batch) }
                done += batch.size
                // Ordenar todo en cada lote sería cuadrático: se enseña cada vez que se dobla.
                if (done >= shownAt * 2 && done < pending.size) {
                    shownAt = done
                    show(folder, withContext(work) { read(t, folder, sort) })
                }
            }
            show(folder, withContext(work) { read(t, folder, sort) })
            withContext(work) { t.floors.pendingSave() }?.let(host::saveFloors)
        }
    }

    /** null si la carpeta se puede enseñar. */
    private fun open(t: DriveTree, folder: Id): FolderState? {
        t.path(folder) ?: return FolderState.MISSING
        return try {
            t.assertOpen(folder)
            null
        } catch (e: TreeError) {
            if (e.code == "key_rollback") FolderState.ROLLBACK else FolderState.UNREADABLE
        } catch (_: CryptoError) {
            FolderState.UNREADABLE
        }
    }

    private fun read(t: DriveTree, folder: Id, sort: Sort): Listing {
        val failed = open(t, folder)
        val path = t.path(folder)?.drop(1) ?: return Listing(FolderState.MISSING)
        if (failed == null) t.decryptNames(path)
        val crumbs = path.map { Crumb(it.id, t.peekName(it)) }
        if (failed != null) return Listing(failed, crumbs)
        val rows = t.childrenOf(folder).map { n ->
            val name = t.peekName(n)
            val text = (name as? NodeName.Known)?.name
            Row(
                id = n.id,
                folder = n.folder,
                name = name,
                kind = FileKind.of(n.folder, text, null),
                size = if (n.folder) null else DriveApi.estimatePlainSize(n.cipherBytes),
                updatedAt = n.updatedAt,
                starred = n.starred,
                shared = n.shared,
                version = n.version,
                sortKey = text?.let(host::sortKey),
            )
        }
        return Listing(FolderState.READY, crumbs, rows.sortedWith(sort.comparator()))
    }

    private fun show(folder: Id, l: Listing) {
        if (closed || stack.lastOrNull() != folder) return
        _ui.value = _ui.value.copy(folder = folder, state = l.state, crumbs = l.crumbs, rows = l.rows)
    }

    private fun changeFolder() {
        val folder = stack.last()
        _ui.value = _ui.value.copy(folder = folder, state = FolderState.LOADING, crumbs = emptyList(), rows = emptyList())
        list()
    }

    fun openFolder(id: Id) {
        if (_ui.value.step != Step.READY || stack.last() == id) return
        // Subir por la ruta deshace el camino; no lo alarga.
        val at = stack.indexOf(id)
        if (at >= 0) while (stack.size > at + 1) scroll.remove(stack.removeAt(stack.lastIndex))
        else stack += id
        changeFolder()
    }

    fun openRoot() {
        rootId?.let(::openFolder)
    }

    val isRoot get() = stack.size <= 1

    /** Atrás dentro del explorador; false en «Mi unidad». */
    fun back(): Boolean {
        if (_ui.value.step != Step.READY || isRoot) return false
        scroll.remove(stack.removeAt(stack.lastIndex))
        changeFolder()
        return true
    }

    fun setSort(sort: Sort) {
        if (sort == _ui.value.sort) return
        _ui.value = _ui.value.copy(sort = sort)
        list()
    }

    // --- Tamaño y tipo exactos -------------------------------------------------------------

    private val metaJobs = HashMap<Id, Job>()
    private val failedMetas = HashSet<Id>()
    private val metaSlots = Semaphore(4)

    /** Archivos a la vista: se piden sus metadatos y se deja de pedir los que ya no se ven. */
    fun visible(rows: List<Row>) {
        val t = tree ?: return
        val wanted = rows.filter { it.version != null && it.name is NodeName.Known }.associateBy { it.version!! }
        metaJobs.filterKeys { it !in wanted }.forEach { (id, job) ->
            job.cancel()
            metaJobs.remove(id)
        }
        for ((version, row) in wanted) {
            if (version in metaJobs || version in failedMetas || version in _metas.value) continue
            metaJobs[version] = scope.launch {
                try {
                    val meta = metaSlots.withPermit {
                        val v = withContext(io) { api.currentVersion(row.id) }
                        if (v.id == version) withContext(work) { t.openVersion(row.id, v) { _, m -> metaOf(m.size, m.fields["mime"]) } }
                        else null
                    }
                    if (meta == null) failedMetas += version
                    else _metas.update { old -> (if (old.size >= MAX_METAS) emptyMap() else old) + (version to meta) }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // Queda el tamaño aproximado hasta la próxima sincronización.
                    failedMetas += version
                    if ((e as? LoginError)?.status == 401) lost()
                } finally {
                    if (metaJobs[version] === coroutineContext.job) metaJobs.remove(version)
                }
            }
        }
    }

    private fun metaOf(size: Long, mime: Any?) = FileMeta(size, (mime as? String)?.takeIf(MIME::matches))

    // --- Descargar -------------------------------------------------------------------------

    private class Running(val job: Job) {
        @Volatile var stream: BlobStream? = null
    }

    private val running = HashMap<Int, Running>()
    private var nextTransfer = 1
    private val downloadSlots = Semaphore(2)

    fun save(node: Id, name: String, mode: SaveMode) {
        val t = tree ?: return
        if (closed || host.locked || _transfers.value.any { it.node == node && it.mode == mode && it.error == null }) return
        if (!host.canSave(mode)) return
        val id = nextTransfer++
        _transfers.update { it + Transfer(id, node, name, mode) }
        val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            var keys: ContentKeys? = null
            var target: FileSink? = null
            try {
                val sink = downloadSlots.withPermit {
                    val v = withContext(io) { api.currentVersion(node) }
                    // `keys` se asigna dentro: si se cancela al volver, el `finally` las borra igual.
                    val meta = withContext(work) {
                        t.openVersion(node, v) { cvk, m ->
                            keys = ContentKeys(cvk, v.blobId, v.chunkLog2)
                            metaOf(m.size, m.fields["mime"])
                        }
                    }
                    change(id) { it.copy(size = meta.size) }
                    val sink = host.sink(mode, name, meta.mime.orEmpty(), meta.size).also { target = it }
                    val stream = BlobStream(v.cipherSize) { from -> api.blob(v.id, from, v.cipherSize) }
                    running[id]?.stream = stream
                    withContext(io) { download(keys!!, stream, v.cipherSize, meta.size, sink, progress(id, meta.size)) }
                    sink
                }
                _transfers.update { list -> list.filter { it.id != id } }
                host.saved(sink)
            } catch (e: CancellationException) {
                // También si se canceló justo antes de empezar o justo al terminar: no queda nada.
                target?.let { outer.launch(io) { it.abort() } }
                throw e
            } catch (_: Cancelled) {
                _transfers.update { list -> list.filter { it.id != id } }
            } catch (e: Exception) {
                val error = errorOf(e)
                if (error.status == 401) lost() else change(id) { it.copy(error = error.code) }
            } finally {
                keys?.close()
                running.remove(id)
            }
        }
        running[id] = Running(job)
        job.start()
    }

    private fun change(id: Int, block: (Transfer) -> Transfer) =
        _transfers.update { list -> list.map { if (it.id == id) block(it) else it } }

    /** Como mucho cinco avisos por segundo, desde el hilo de la descarga. */
    private fun progress(id: Int, size: Long): (Long) -> Unit {
        var last = 0L
        return { done ->
            val now = System.nanoTime()
            if (now - last > 200_000_000 || done == size) {
                last = now
                change(id) { it.copy(done = done) }
            }
        }
    }

    /** Cancela una descarga o quita una que falló. */
    fun cancel(id: Int) {
        running[id]?.let(::stop)
        _transfers.update { list -> list.filter { it.id != id } }
    }

    private fun stop(r: Running) {
        // Primero el trabajo: si aún no hay flujo, ya no llega a crearlo.
        r.job.cancel()
        r.stream?.let { s -> outer.launch(io) { s.cancel() } }
    }

    fun retry(id: Int) {
        val t = _transfers.value.firstOrNull { it.id == id && it.error != null } ?: return
        cancel(id)
        save(t.node, t.name, t.mode)
    }

    // --- Cerrar ----------------------------------------------------------------------------

    private fun lost() {
        if (closed) return
        close()
        host.sessionLost()
    }

    /** Para todo y borra claves y datos. [keepFloors]: guardar las marcas que falten. */
    fun close(keepFloors: Boolean = true) {
        if (closed) return
        dispose(keepFloors)
        _ui.value = ExplorerUi(Step.ENDED)
    }

    private fun dispose(keepFloors: Boolean = true) {
        closed = true
        running.values.toList().forEach(::stop)
        scope.cancel()
        _transfers.value = emptyList()
        _metas.value = emptyMap()
        scroll.clear()
        stack.clear()
        // Detrás de lo que el hilo de trabajo tenga entre manos.
        outer.launch(work) {
            val t = tree ?: return@launch
            if (keepFloors) t.floors.pendingSave()?.let(host::saveFloors)
            t.wipe()
        }
    }

    private fun errorOf(e: Exception): LoginError = when (e) {
        is CancellationException -> throw e
        is LoginError -> e
        is TreeError -> LoginError(e.code)
        is CryptoError -> LoginError(if (e.code.id.startsWith("kdf_")) e.code.id else "damaged")
        is WriteError -> LoginError("write_failed")
        is IOException -> LoginError("network")
        else -> LoginError("internal")
    }

    private companion object {
        const val BATCH = 200
        const val MAX_METAS = 2000
        val MIME = Regex("^[A-Za-z0-9!#$&^_.+-]{1,127}/[A-Za-z0-9!#$&^_.+-]{1,127}$")
    }
}
