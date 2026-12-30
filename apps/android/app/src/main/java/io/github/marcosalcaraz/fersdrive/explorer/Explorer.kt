package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.LocalPurpose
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
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.job
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.IOException
import java.io.InputStream
import java.time.ZoneId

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

    /** Escribe en orden, en su propio hilo; false si no se pudo. */
    suspend fun saveFloors(text: String): Boolean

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

    /** El servidor de la cuenta, tal como se añadió; nunca lo que diga una respuesta. */
    val origin: String

    /** «Copia de …» en el idioma de la app; desde cualquier hilo. */
    fun copyName(name: String): String

    // --- Subidas ---------------------------------------------------------------------------

    /** Registro cifrado de la cola, o null si no hay. Lanza [IOException] si lo hay y no se puede leer. */
    suspend fun loadUploads(): ByteArray?

    /** null lo borra. Escribe en orden; true cuando ya está en disco. */
    suspend fun saveUploads(sealed: ByteArray?): Boolean

    /** El archivo de una subida anterior; sus métodos dicen si aún se puede leer. */
    fun source(ref: String): UploadSource

    /** Quizá haya permisos de lectura que ya no usa ninguna cola. */
    fun sweep()

    // --- Copias en el teléfono -------------------------------------------------------------

    /** Lo último sincronizado con esta sesión, o null. Bloquea: fuera del hilo principal. */
    fun loadTree(): Snapshot?

    /** Bloquea: fuera del hilo principal. */
    fun saveTree(s: Snapshot)

    /** Actividad reciente, cifrada, o null si no hay o no se puede leer. */
    suspend fun loadRecents(): ByteArray?
    suspend fun saveRecents(sealed: ByteArray)

    /** Miniatura guardada, cifrada tal como la dio el servidor. Bloquean: fuera del hilo principal. */
    fun loadThumb(version: Id): ByteArray?
    fun saveThumb(version: Id, sealed: ByteArray)

    /**
     * Miniatura y vista previa de una foto, sin metadatos, o null si no se puede decodificar con los topes de
     * [Derivatives]. [open] da el archivo desde el principio cada vez. Bloquea: fuera del hilo principal.
     */
    fun render(open: () -> InputStream): Map<DerivativeKind, ByteArray>?

    // --- Visor -----------------------------------------------------------------------------

    /** Un proceso aislado para decodificar un solo archivo. */
    fun decoder(): Decoder

    /** Reproductor que lee de [reader], sin quedárselo. Avisa a [listener] en el hilo principal. */
    fun playback(reader: ContentReader, video: Boolean, position: Long, listener: Playback.Listener): Playback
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

enum class FolderState { LOADING, READY, MISSING, UNAVAILABLE, ROLLBACK, UNREADABLE }

/** Lo que se está viendo. */
sealed interface Place {
    data class Folder(val id: Id) : Place
}

enum class Section : Place { SHARED, RECENT, STARRED, TRASH, SEARCH }

data class ExplorerUi(
    val step: Step = Step.OPENING,
    val busy: Boolean = false,
    /** De abrir o desbloquear; con la unidad a la vista, de la última actualización. */
    val error: LoginError? = null,
    val place: Place? = null,
    val state: FolderState = FolderState.LOADING,
    /** De la carpeta de «Mi unidad» (sin incluirla), o de la raíz recibida, a la actual. */
    val crumbs: List<Crumb> = emptyList(),
    val rows: List<Row> = emptyList(),
    val refreshing: Boolean = false,
    val sort: Sort = Sort(),
    /** `keyring_*`: el llavero no es de fiar; lo propio se sigue leyendo. */
    val keyringError: String? = null,
    /** Claves abiertas. Sin ellas solo se ve la copia del teléfono. */
    val open: Boolean = false,
    /** Sincronizado en esta sesión: antes no se cambia ni se descarga nada. */
    val synced: Boolean = false,
    /** La carpeta es de otra persona. */
    val foreign: Boolean = false,
    /** Se puede añadir algo a esta carpeta. */
    val canAdd: Boolean = false,
    val query: SearchQuery = SearchQuery(),
    /** Coincidencias en total; en [rows] van las mejores. */
    val found: Int = 0,
    /** Elementos cuyo nombre aún no se ha podido mirar. */
    val unread: Int = 0,
    /** Grants recibidos de alguien sin aceptar y de alguien cuyas claves cambiaron. */
    val sharesPending: Int = 0,
    val sharesBlocked: Int = 0,
    /** Los dueños de unos y otros, para aceptarlos. */
    val strangers: List<Stranger> = emptyList(),
    val sharedError: String? = null,
    /** Grants que cambiaron y aún no se han vuelto a bajar, y los que no caben en el teléfono. */
    val sharesDown: Int = 0,
    /** Las marcas contra reversiones no caben en disco: no se escribe en lo que protegen. */
    val floorsUnsaved: Boolean = false,
    val sharesLeft: Int = 0,
) {
    val folder get() = (place as? Place.Folder)?.id
}

/** Una carpeta en el selector de destino. */
class Browsed(val state: FolderState, val folder: Id, val crumbs: List<Crumb>, val folders: List<Row>, val foreign: Boolean, val canAdd: Boolean)

/** Lo que hay en marcha, para el servicio en primer plano. */
data class Activity(val uploading: Boolean, val downloading: Boolean, val done: Long, val total: Long) {
    val any get() = uploading || downloading
}

class FileMeta(val size: Long, val mime: String?)

/** Una versión de un archivo, la vigente o la elegida, ya comprobada, con sus claves de contenido: quien la recibe la cierra. */
class Opened(
    val node: Id,
    val version: DriveVersion,
    val keys: ContentKeys,
    val meta: FileMeta,
) : AutoCloseable {
    override fun close() = keys.close()
}

data class Transfer(
    val id: Int,
    val node: Id,
    val name: String,
    val mode: SaveMode,
    val size: Long? = null,
    val done: Long = 0,
    val error: String? = null,
    /** La versión elegida; null, la vigente. */
    val version: Id? = null,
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
    /** Lecturas de archivos de otras apps, que pueden dejar bloqueado su hilo. */
    private val files: CoroutineDispatcher = io,
) {
    private val api = DriveApi(transport)
    private val scope = CoroutineScope(outer.coroutineContext + SupervisorJob(outer.coroutineContext.job))

    private val _ui = MutableStateFlow(ExplorerUi(sort = sort))
    val ui = _ui.asStateFlow()
    private val _metas = MutableStateFlow<Map<MetaKey, FileMeta>>(emptyMap())

    /** Tamaño y tipo exactos de lo que se ha ido viendo. */
    val metas = _metas.asStateFlow()
    private val _transfers = MutableStateFlow<List<Transfer>>(emptyList())
    val transfers = _transfers.asStateFlow()
    private val _thumbs = MutableStateFlow<Map<MetaKey, Thumb>>(emptyMap())
    val thumbs = _thumbs.asStateFlow()

    @Volatile private var closed = false
    @Volatile private var tree: DriveTree? = null
    var rootId: Id? = null
        private set

    /** Usuario de esta sesión, en cuanto se sabe; se conserva al cerrar. */
    var userId: Id? = null
        private set

    /** El primero es siempre «Mi unidad». */
    private val stack = ArrayList<Place>()

    private val scroll = HashMap<Place, Pair<Int, Int>>()

    /** Posición de un sitio del camino, para volver al mismo punto. */
    fun scrollOf(place: Place): Pair<Int, Int> = scroll[place] ?: (0 to 0)

    /** La pantalla lo guarda al dejar el sitio; de uno del que ya se salió con «atrás», no. */
    fun keepScroll(place: Place, index: Int, offset: Int) {
        if (place in stack) scroll[place] = index to offset
    }

    /** Tiene transferencias que cerrarlo cortaría. */
    val busy get() = running.isNotEmpty() || uploads.busy || changes.ui.value?.running == true || people.busy

    // --- Cambios y subidas -----------------------------------------------------------------

    private val link: DriveLink = object : DriveLink {
        private val self = this@Explorer
        override val api get() = self.api
        override val tree get() = checkNotNull(self.tree)
        override val io get() = self.io
        override val work get() = self.work
        override val files get() = self.files
        override suspend fun resync(shared: Boolean) = self.resync(shared)
        override suspend fun freshen(force: Boolean, shared: Boolean) = self.freshen(force, shared)
        override suspend fun current(node: Id, force: Boolean) = self.current(tree, node, force)
        override suspend fun freshVersion(node: Id) = self.freshVersion(tree, node)
        override suspend fun openContent(node: Id, chosen: Id?) = self.openContent(tree, node, chosen)
        override suspend fun readKeyring() = self.readKeyring()
        override fun keyringSaved(version: Long) {
            keyringVersion = version
            keyringStale = false
        }
        override suspend fun saveFloors() = self.saveFloors(tree)
        override suspend fun writable(id: Id) {
            freshen()
            if (withContext(work) { tree.pendingOn(id) }.run { first.isNotEmpty() || second.isNotEmpty() }) changes.exclusive { rotations.ensureWritable(id) }
        }
        override suspend fun versions(node: Id) = self.versions(tree, node)
        override fun freed() {
            self.measure()
            _details.value?.reload()
        }
        override fun changed() = self.changed()
        override fun uploaded(node: Id) = self.record(node, Recents.Kind.UPLOAD)
        override fun errorOf(e: Exception) = self.errorOf(e)
        override fun lost() = self.lost()
    }
    private val keyring = Keyring(link)
    internal val rotations: Rotations = Rotations(link, keyring)
    internal val changes: Changes = Changes(link, rotations, keyring, scope, host::copyName)
    private val shareOps = ShareOps(link, keyring, rotations, host.origin)
    internal val people: Sharing = Sharing(link, shareOps, rotations, changes, scope) { _details.value?.reshare() }
    internal val uploads = Uploads(link, { changes.Folders() }, scope, outer, host)
    private val _viewer = MutableStateFlow<Viewer?>(null)

    /** Lo que se está viendo a pantalla completa, o null. */
    val viewer = _viewer.asStateFlow()

    /** Abre [row] en el visor, para pasar por los archivos de la lista en el orden en que están. */
    fun view(row: Row) {
        if (closed || host.locked || _ui.value.step != Step.READY) return
        val items = _ui.value.rows.filter(Viewer::shows)
        val at = items.indexOfFirst { it.id == row.id }
        if (at < 0) return
        closeViewer()
        _viewer.value = Viewer(link, host, scope, outer, { _ui.value.synced }, ::opened, ::closeViewer, items, at)
    }

    fun closeViewer() {
        _viewer.value?.dispose()
        _viewer.value = null
    }

    private val _details = MutableStateFlow<Details?>(null)

    /** El panel de detalles, encima de la lista o del visor, o null. */
    val details = _details.asStateFlow()

    fun openDetails(ids: List<Id>) {
        val t = tree ?: return
        if (closed || host.locked || _ui.value.step != Step.READY || ids.isEmpty()) return
        closeDetails()
        val d = Details(link, host, scope, outer, { _ui.value.synced }, { tree, nodes -> rows(tree, nodes) }, shareOps::access, ids, ::closeDetails)
        _details.value = d
        scope.launch { d.refresh(t) }
        // Cuántas versiones se conservan.
        if (_storage.value == null) measure()
    }

    fun closeDetails() {
        _details.value?.dispose()
        _details.value = null
    }

    /**
     * Deja de verse, o se bloquea: fuera lo que enseñara algo descifrado a pantalla completa y «Compartir». Los
     * detalles, que son nombres como los de la lista, se quedan.
     */
    fun hide() {
        _details.value?.closeViewer()
        closeViewer()
        people.hide()
    }

    val change get() = changes.ui
    val uploadsUi get() = uploads.ui

    private val _selection = MutableStateFlow<Set<Id>>(emptySet())

    /** Elementos marcados de la carpeta que se ve. */
    val selection = _selection.asStateFlow()

    fun select(ids: Set<Id>) {
        _selection.value = ids
    }

    private val _shared = MutableStateFlow<List<Picked>?>(null)

    /** Compartido desde otra app, a la espera de que se elija la carpeta. */
    val shared = _shared.asStateFlow()

    fun offer(files: List<Picked>) {
        if (!closed) _shared.update { it.orEmpty() + files }
    }

    /** Sube lo compartido a [folder]; null lo descarta. */
    fun takeShared(folder: Id?) {
        val files = _shared.value ?: return
        _shared.value = null
        if (folder != null) uploads.add(folder) { Gathered(files) }
    }

    private var painting: Job? = null

    /** Muchos cambios seguidos pintan una vez. */
    private fun changed() {
        unlisted = true
        checkDetails()
        if (painting?.isActive == true) return
        painting = scope.launch {
            delay(300)
            if (unlisted) list()
        }
    }

    /** Lanza el error de una sincronización empezada después de llamar. */
    private suspend fun resync(shared: Boolean = false) {
        // Una en curso pudo empezar antes del cambio.
        syncing?.join()
        if (shared) sharedDue = true
        refresh()
        syncing?.join()
        if (shared) sharing?.join()
        val error = _ui.value.error?.code ?: _ui.value.sharedError.takeIf { shared }
        if (error == "network") throw IOException("network")
        if (error != null) throw _ui.value.error ?: LoginError(error)
        // Aún se están abriendo las claves.
        if (!synced) throw IOException("network")
    }

    private var pendingAt = 0L

    private suspend fun freshen(force: Boolean, shared: Boolean) {
        val t = checkNotNull(tree)
        val now = System.nanoTime()
        val old = force || pendingAt == 0L || now - pendingAt > FRESH_NANOS
        // Los árboles recibidos vienen enteros: solo si hace falta de verdad.
        if (old || keyringStale) resync(shared && force)
        _ui.value.keyringError?.let { throw LoginError(it) }
        // Sin llavero no se conocen los suelos.
        if (keyringStale) throw IOException("keyring")
        // Antes de escribir, lo que se haya visto hasta ahora queda en disco.
        saveFloors(t)
        if (!old) return
        val pending = withContext(io) { api.pendingRotations() }
        withContext(work) { t.pendingRotations = pending }
        pendingAt = now
    }

    /** Lo último pedido para escribir en lo de otros: la lista de grants y cada elemento de una cadena. */
    private var grantsNow: Pair<Long, Map<Id, Received>>? = null
    private val nodesNow = HashMap<Id, Pair<Long, DriveNode>>()
    private val checking = Mutex()

    private suspend fun current(t: DriveTree, node: Id, force: Boolean): DriveTree.Line = checking.withLock {
        val start = System.nanoTime()
        suspend fun check(fresh: Boolean): DriveTree.Line? {
            fun old(at: Long) = if (fresh) at < start else start - at > FRESH_NANOS
            val line = withContext(work) { t.line(node) } ?: return null
            val grants = grantsNow?.takeIf { !old(it.first) }?.second ?: run {
                val at = System.nanoTime()
                withContext(io) { api.received() }.associateBy { it.id }.also { grantsNow = at to it }
            }
            if (line.grants.any { g -> grants[g.id]?.same(g) != true }) return null
            val root = line.grants.last().id
            val ask = line.chain.filter { n -> nodesNow[n.id]?.let { (at, seen) -> !old(at) && seen.sameKeyPath(n) } != true }
            if (nodesNow.size > MAX_METAS) nodesNow.clear()
            for (some in ask.chunked(4)) {
                val at = System.nanoTime()
                val now = coroutineScope {
                    some.map { n ->
                        async(io) {
                            try {
                                api.receivedNode(root, n.id)
                            } catch (e: LoginError) {
                                if (e.status != 404) throw e
                                null
                            }
                        }
                    }.awaitAll()
                }
                for ((n, new) in some.zip(now)) {
                    if (new == null || new.trashed || !new.received(new.parent).sameKeyPath(n)) return null
                    nodesNow[n.id] = at to n
                }
            }
            return line
        }
        check(force) ?: run {
            // Con lo de antes no se escribe nada.
            resync(shared = true)
            check(true) ?: throw if (withContext(work) { t.line(node) } == null) TreeError("share_unavailable") else LoginError("stale_key")
        }
    }

    /** Carpetas de [folder] para elegir destino, sin las de [hidden]. */
    suspend fun browse(folder: Id?, hidden: Set<Id>): Browsed {
        val t = checkNotNull(tree)
        val at = folder ?: checkNotNull(rootId)
        val l = withContext(work) { read(t, Place.Folder(at), Sort()) }
        return Browsed(
            l.state, at, l.crumbs, l.rows.filter { it.folder && it.id !in hidden && it.name is NodeName.Known }, l.foreign, l.canAdd,
        )
    }

    /** Transferencias en marcha: todas las subidas y las descargas grandes. */
    val activity: Flow<Activity> = combine(uploads.ui, _transfers) { up, down ->
        val big = down.filter { it.error == null && (it.size ?: 0) >= BIG_DOWNLOAD }
        val sending = up.active || up.preparing
        Activity(
            sending,
            big.isNotEmpty(),
            (if (sending) up.sentBytes else 0) + big.sumOf { it.done },
            (if (sending) up.totalBytes else 0) + big.sumOf { it.size ?: 0 },
        )
    }

    /** «Detener» o el límite de Android: nada se pierde, y las subidas quedan en pausa. */
    fun halt(reason: String) {
        uploads.pauseAll(reason)
        for ((id, r) in running.toMap()) {
            if ((_transfers.value.firstOrNull { it.id == id }?.size ?: 0) < BIG_DOWNLOAD || !stop(r)) continue
            change(id) { it.copy(error = reason) }
        }
    }

    /** De nuevo a la vista: sigue lo que paró el límite de Android. */
    fun resumed() {
        uploads.resumeAll(TIME_LIMIT)
        uploads.resumeAll(NO_SERVICE)
        if (changes.unchecked) refresh()
    }

    // --- Abrir y desbloquear ---------------------------------------------------------------

    private var opening: Job? = null

    /** Ya se miró si había una copia. */
    private var copyTried = false

    /** Hay algo que enseñar antes de sincronizar. */
    private var hasCopy = false

    fun open() {
        if (closed || _ui.value.open || opening?.isActive == true) return
        if (tree == null) _ui.value = _ui.value.copy(step = Step.OPENING, error = null, busy = false)
        opening = scope.launch {
            if (!copyTried) {
                copyTried = true
                showCopy()
            }
            var keys: AccountKeys? = null
            try {
                val server = withContext(io) {
                    val server = api.account.keys()
                    val secret = api.account.sessionSecret(server.userId)
                    try {
                        keys = host.openKeys(server.userId, secret)
                    } finally {
                        memzero(secret)
                    }
                    server
                }
                userId = server.userId
                val found = keys
                if (found != null) {
                    install(server, found)
                    ready()
                } else {
                    drop()
                    _ui.value = ExplorerUi(Step.UNLOCK, sort = _ui.value.sort)
                }
            } catch (e: Exception) {
                val error = errorOf(e)
                _ui.value = when {
                    // Con una copia hubo sesión, y el servidor ya no la acepta: fuera todo.
                    error.status == 401 && tree != null -> return@launch lost()
                    // Nunca la hubo o se está iniciando en la web: manda la web.
                    error.status == 401 -> ExplorerUi(Step.ENDED)
                    // Sin red queda la copia, para consultar.
                    tree != null -> _ui.value.copy(error = error)
                    else -> _ui.value.copy(step = Step.FAILED, error = error)
                }
            } finally {
                keys?.close()
            }
        }
    }

    /** Lo último sincronizado, antes de pedir nada a la red. */
    private suspend fun showCopy() {
        val (copy, marks) = withContext(io) {
            val copy = host.loadTree() ?: return@withContext null
            copy to host.loadFloors(copy.userId.toString())
        } ?: return
        withContext(work) {
            if (closed) return@withContext
            tree = DriveTree(copy.userId, copy.rootId, null, EpochFloors(marks)).apply { restore(copy) }
        }
        if (closed) return
        hasCopy = true
        rootId = copy.rootId
        userId = copy.userId
        stack += Place.Folder(copy.rootId)
        _ui.value = ExplorerUi(Step.READY, place = stack.last(), sort = _ui.value.sort)
        list()
    }

    /** Quita el árbol que hubiera. */
    private suspend fun drop() {
        listing?.cancel()
        val t = tree ?: return
        tree = null
        hasCopy = false
        stack.clear()
        scroll.clear()
        withContext(work) { t.wipe() }
    }

    /** Se acaban de guardar claves de esta cuenta (inicio de sesión nativo). */
    fun keysStored() {
        if (_ui.value.step == Step.UNLOCK && !_ui.value.busy) open()
    }

    fun unlock(password: String) {
        if (_ui.value.step != Step.UNLOCK || opening?.isActive == true || password.isEmpty()) return
        _ui.value = _ui.value.copy(busy = true, error = null)
        opening = scope.launch {
            var keys: AccountKeys? = null
            try {
                val (server, sealed) = withContext(io) { unlockBlocking(password) { keys = it } }
                install(server, keys!!)
                sealed?.let(host::storeKeys)
                ready()
            } catch (e: Exception) {
                val error = errorOf(e)
                if (error.status == 401) lost()
                else _ui.value = _ui.value.copy(busy = false, error = error)
            } finally {
                keys?.close()
            }
        }
    }

    /** Deriva en el teléfono y comprueba la identidad: al servidor no le llega nada de la contraseña. */
    private fun unlockBlocking(password: String, opened: (AccountKeys) -> Unit): Pair<ServerKeys, ByteArray?> {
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
        opened(keys)
        val secret = api.account.sessionSecret(server.userId)
        try {
            return server to host.sealKeys(SignedIn(server.userId, keys, secret))
        } finally {
            memzero(secret)
        }
    }

    /** El árbol se queda sus copias de las claves de la cuenta. */
    private suspend fun install(server: ServerKeys, keys: AccountKeys) {
        val root = server.rootId ?: throw LoginError("bad_response")
        // La copia de otro usuario u otra unidad no vale.
        if (tree?.let { it.userId != server.userId || it.rootId != root } == true) drop()
        val marks = if (tree == null) withContext(io) { host.loadFloors(server.userId.toString()) } else null
        withContext(work) {
            // Cerrado mientras tanto: `close` pudo no verlo.
            if (closed) return@withContext
            val t = tree ?: DriveTree(server.userId, root, null, EpochFloors(marks!!)).also { it.synced = false }
            t.unlock(keys.mk, keys.skEnc, server.keyVersion, keys.signSeed)
            tree = t
        }
        rootId = root
    }

    private fun ready() {
        val root = checkNotNull(rootId)
        if (stack.isEmpty()) {
            stack += Place.Folder(root)
            _ui.value = ExplorerUi(Step.READY, place = stack.last(), sort = _ui.value.sort, open = true)
        } else _ui.value = _ui.value.copy(open = true, error = null)
        refresh()
    }

    // --- Sincronizar -----------------------------------------------------------------------

    private var syncing: Job? = null

    /** Lo recibido va aparte: por mucho que tarde, no frena lo propio. */
    private var sharing: Job? = null
    private var shareAgain = false
    private var synced = false

    private var keyringVersion = -1L

    /** Alguna página anunció otro llavero y aún no se ha releído. */
    private var keyringStale = true

    /** El árbol ha cambiado desde la última lista; también si la sincronización falló a mitad. */
    private var unlisted = true

    /** El usuario tira de la lista: también lo recibido. */
    fun pull() {
        sharedDue = true
        refresh()
    }

    fun refresh() {
        if (closed || _ui.value.step != Step.READY && _ui.value.step != Step.FAILED) return
        if (!_ui.value.open) return open()
        val t = tree ?: return
        if (syncing?.isActive == true) return
        _ui.value = _ui.value.copy(refreshing = true)
        syncing = scope.launch {
            try {
                var page: SyncPage
                var pages = 0
                try {
                    do {
                        if (++pages > DriveTree.MAX_PAGES) throw LoginError("bad_response")
                        val since = withContext(work) { t.since }
                        page = withContext(io) { api.sync(since) }
                        // Cada página, no solo la última: basta un anuncio para releerlo.
                        if (page.prefsVersion != keyringVersion) keyringStale = true
                        val outdated = keyringStale
                        val news = withContext(work) {
                            if (outdated) t.floors.outdated()
                            t.apply(page)
                        }
                        if (news) changedTree()
                    } while (page.hasMore)
                } finally {
                    withContext(NonCancellable + work) { t.prune() }
                }
                if (keyringStale && keyring.lock.withLock { !keyringStale || loadKeyring(t) }) changedTree()
                if (!synced) {
                    withContext(work) { t.synced = true }
                    synced = true
                    changedTree()
                    loadRecents(t)
                }
                failedMetas.clear()
                _ui.value = _ui.value.copy(error = null, synced = true)
                if (unlisted || _ui.value.state != FolderState.READY) list()
                if (unindexed) index(t)
                share(t)
                uploads.restore()
                uploads.resumeAll("network")
                changes.recheck()
                people.synced()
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

    /** Una empezada después de llamar: si hay otra en marcha, se repite al acabar. */
    private fun share(t: DriveTree) {
        shareAgain = true
        if (sharing?.isActive == true) return
        sharing = scope.launch {
            try {
                while (shareAgain) {
                    shareAgain = false
                    syncShared(t)
                }
                if (syncing?.isActive != true) _ui.value = _ui.value.copy(refreshing = false)
                if (unlisted) list()
                if (unindexed || copyDue) index(t)
            } catch (e: Exception) {
                val error = errorOf(e)
                if (error.status == 401) lost()
                else _ui.value = _ui.value.copy(refreshing = false, sharedError = error.code)
            }
        }
    }

    private fun changedTree() {
        unlisted = true
        unindexed = true
        checkDetails()
    }

    private fun checkDetails() {
        val t = tree ?: return
        val d = _details.value ?: return
        scope.launch { d.changed(t) }
    }

    /** true si los suelos pueden haber cambiado. Sin llavero, lo propio se sigue leyendo. */
    private suspend fun loadKeyring(t: DriveTree): Boolean {
        try {
            val got = withContext(io) { api.keyring() }
            withContext(work) {
                t.dropKeys()
                t.loadKeyring(got.enc, got.version)
            }
            keyringVersion = got.version
            keyringStale = false
            keyringReads++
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

    private var keyringReads = 0

    private suspend fun readKeyring() {
        val t = checkNotNull(tree)
        val before = keyringReads
        if (loadKeyring(t)) changedTree()
        _ui.value.keyringError?.let { throw LoginError(it) }
        if (keyringReads == before || !withContext(work) { t.floors.fresh }) throw IOException("keyring")
    }

    // --- Compartido conmigo ----------------------------------------------------------------

    /** Hay que volver a pedir los árboles aunque la lista de grants no haya cambiado. */
    private var sharedDue = true

    /** Lo que había de otros y se quitó hasta volver a bajarlo: su grant cambió. */
    private var unavailable = emptySet<Id>()

    /** Los grants de confianza con los que se pidieron. */
    private var sharedList: List<Received>? = null
    private var sharedAt = 0L

    /**
     * `syncShared` de la web. Un fallo aquí no afecta a lo propio, y deja lo recibido como estaba. Solo lanza
     * si la sesión ya no vale.
     */
    private suspend fun syncShared(t: DriveTree) {
        var wanted: List<Received>? = null
        try {
            val all = withContext(io) { api.received() }
            val seen = withContext(work) { if (t.floors.fresh) all.map { t.floors.check(it.owner) } else null }
            val trust = seen?.map { it.trust }
            if (trust == null) {
                // Con un llavero que no es de fiar no se abre nada de otros. Si solo faltó la red, queda lo de antes.
                if (_ui.value.keyringError == null) throw IOException("keyring")
                if (sharedList?.isEmpty() != true) put(t, emptyList(), emptyList())
                _ui.value = _ui.value.copy(sharesPending = 0, sharesBlocked = 0, strangers = emptyList(), sharesDown = 0, sharesLeft = 0, sharedError = null)
                return
            }
            val trusted = all.filterIndexed { i, _ -> trust[i] == Trust.PINNED }.associateBy { it.node }.values.toList()
            wanted = trusted
            _ui.value = _ui.value.copy(
                sharesPending = trust.count { it == Trust.NEW },
                sharesBlocked = trust.count { it == Trust.CHANGED },
                strangers = all.zip(seen).filter { it.second.trust != Trust.PINNED }.map { (g, i) -> Stranger(g.owner, i) }.distinctBy { it.owner.id to it.fingerprint },
            )
            val before = sharedList
            val same = before != null && before.size == trusted.size && before.zip(trusted).all { (a, b) -> a.same(b) }
            if (same && !sharedDue && System.nanoTime() - sharedAt < SHARED_NANOS) return
            // Lo que se retiró o cambió (rol, epoch o clave) deja de valer ya, aunque luego falle la bajada.
            val now = trusted.associateBy { it.id }
            val gone = withContext(work) {
                val changed = t.shared.count { g -> now[g.id]?.same(g) == false }
                t.keepShared { g -> now[g.id]?.same(g) == true }.also { t.prune() } to changed
            }
            if (gone.first.isNotEmpty() || gone.second > 0) {
                sharedList = null
                unavailable = unavailable + gone.first
                _ui.value = _ui.value.copy(sharesDown = gone.second)
                changedTree()
                list()
            }
            sharedAt = System.nanoTime()
            // Antes de pedirlos: quien los quiera mientras tanto quiere otros más nuevos.
            sharedDue = false
            for (attempt in 1..3) {
                val edits = withContext(work) { t.foreignEdits }
                val room = withContext(work) { DriveTree.MAX_NODES - t.size }
                val r = SharedFetch(api, io, room).trees(trusted)
                if (put(t, r.lists, trusted, edits)) {
                    _ui.value = _ui.value.copy(sharesLeft = r.left.size, sharesDown = 0)
                    break
                }
                if (attempt == 3) sharedDue = true
            }
            _ui.value = _ui.value.copy(sharedError = null)
        } catch (e: Exception) {
            val error = errorOf(e)
            if (error.status == 401) throw e
            // Lo enorme no se repite en cada sincronización: es mucho para volver a bajarlo.
            if (error.code == "too_many_shared") put(t, emptyList(), wanted) else sharedDue = true
            _ui.value = _ui.value.copy(sharedError = error.code)
        }
    }

    /**
     * false, sin tocar nada, si ya no van [edits] cambios (los de la lista serían anteriores y los desharían
     * a la vista) o si mientras llegaba se leyó otro llavero y alguien ya no es de confianza.
     */
    private suspend fun put(t: DriveTree, lists: List<Pair<Received, List<DriveNode>>>, list: List<Received>?, edits: Int? = null): Boolean {
        val done = withContext(work) {
            if (edits != null && edits != t.foreignEdits) return@withContext false
            if (lists.any { t.floors.trust(it.first.owner) != Trust.PINNED }) return@withContext false
            t.setShared(lists)
            t.prune()
            true
        }
        if (!done) return false
        sharedList = list
        unavailable = emptySet()
        changedTree()
        return true
    }

    // --- Nombres para buscar y copia en el teléfono ----------------------------------------

    /** Hay elementos cuyo nombre quizá no se ha descifrado. */
    private var unindexed = true
    private var indexing: Job? = null

    /** Descifra en segundo plano los nombres que falten y guarda la copia. */
    private fun index(t: DriveTree) {
        unindexed = false
        indexing?.cancel()
        indexing = scope.launch {
            // Por carpetas: la clave de cada una se comprueba una vez por lote.
            val all = withContext(work) { t.all() }
            val pending = withContext(io) { all.sortedBy { it.parent.hashCode() } }
            for (batch in pending.chunked(BATCH)) withContext(work) { t.decryptNames(batch) }
            if (_ui.value.place == Section.SEARCH && _ui.value.unread > 0) list()
            saveFloors(t)
            // Con lo recibido por llegar, a medias no se guarda.
            copyDue = sharing?.isActive == true
            if (!copyDue) keepCopy(t)
        }
    }

    private var copyDue = false
    private var copyDirty = false
    private var copying: Job? = null

    /** Muchos cambios seguidos guardan una vez; cuanto más grande, más espaciado. */
    private fun keepCopy(t: DriveTree) {
        copyDirty = true
        if (copying?.isActive == true) return
        copying = scope.launch {
            while (copyDirty) {
                copyDirty = false
                val s = withContext(work) { t.snapshot() }
                withContext(io) { host.saveTree(s) }
                delay(maxOf(COPY_MS, s.nodes.size * 3L))
            }
        }
    }

    // --- Recientes -------------------------------------------------------------------------

    /** Solo desde el hilo de trabajo. */
    private val recents = Recents()
    private var recentsLoaded = false
    private var recentsSaver: Job? = null

    private suspend fun loadRecents(t: DriveTree) {
        val sealed = host.loadRecents()
        withContext(work) {
            try {
                sealed?.let { recents.load(t.openLocal(LocalPurpose.RECENT, it)) }
            } catch (_: CryptoError) {
                // De otro usuario o dañado: se empieza de cero.
            }
        }
        recentsLoaded = true
        // Lo hecho mientras tanto aún no está en disco.
        if (recentsDirty) saveRecents(t)
    }

    /** Se abrió, se descargó o se subió. */
    private fun record(node: Id, kind: Recents.Kind) {
        val t = tree ?: return
        if (closed) return
        scope.launch {
            withContext(work) { recents.record(node, kind, System.currentTimeMillis()) }
            if (_ui.value.place == Section.RECENT) list()
            recentsDirty = true
            saveRecents(t)
        }
    }

    private var recentsDirty = false

    private fun saveRecents(t: DriveTree) {
        // Sin haber leído lo de antes, esto lo pisaría: se guarda al leerlo.
        if (!recentsLoaded || recentsSaver?.isActive == true) return
        recentsSaver = scope.launch {
            while (recentsDirty) {
                delay(1000)
                recentsDirty = false
                // Sin saber qué hay de otros, no se olvida nada.
                val known = sharedList != null && _ui.value.sharedError == null && _ui.value.sharesLeft == 0 && _ui.value.keyringError == null
                host.saveRecents(
                    withContext(work) {
                        if (known) recents.retain { t.node(it) != null }
                        t.sealLocal(LocalPurpose.RECENT, recents.save())
                    },
                )
            }
        }
    }

    /** Abierto en el visor. */
    internal fun opened(node: Id) = record(node, Recents.Kind.OPEN)

    // --- Carpetas y vistas -----------------------------------------------------------------

    private var listing: Job? = null

    private class Listing(
        val state: FolderState,
        val crumbs: List<Crumb> = emptyList(),
        val rows: List<Row> = emptyList(),
        val foreign: Boolean = false,
        val canAdd: Boolean = false,
    )

    /** Lee lo que se está viendo y va descifrando sus nombres por lotes, sin ocupar el hilo principal. */
    private fun list() {
        val t = tree ?: return
        val place = stack.lastOrNull() ?: return
        if (!synced && !hasCopy) return
        unlisted = false
        val sort = _ui.value.sort
        listing?.cancel()
        listing = scope.launch {
            // Lo primero: si se retiró el permiso de lo que se está viendo, no espera a que se lea la carpeta.
            refreshViewer(t)
            if (place == Section.SEARCH) return@launch find(t, _ui.value.query)
            val nodes = withContext(work) { if (open(t, place) == null) nodesOf(t, place) else emptyList() }
            val pending = withContext(work) { nodes.filter { t.peekName(it) == NodeName.Pending } }
            if (pending.size > BATCH) show(place, withContext(work) { read(t, place, sort, nodes) })
            var shownAt = 0
            var done = 0
            for (batch in pending.chunked(BATCH)) {
                withContext(work) { if (open(t, place) == null) t.decryptNames(batch) }
                done += batch.size
                // Ordenar todo en cada lote sería cuadrático: se enseña cada vez que se dobla.
                if (done >= shownAt * 2 && done < pending.size) {
                    shownAt = done
                    show(place, withContext(work) { read(t, place, sort, nodes) })
                }
            }
            show(place, withContext(work) { read(t, place, sort) })
            saveFloors(t)
        }
    }

    /** Lo que pasa a los archivos del visor mientras está abierto: otro nombre, destacado, o que ya no están. */
    private suspend fun refreshViewer(t: DriveTree) {
        for (v in listOfNotNull(_viewer.value, _details.value?.viewer?.value)) refreshViewer(t, v)
        _details.value?.refresh(t)
    }

    private suspend fun refreshViewer(t: DriveTree, v: Viewer) {
        val ids = v.ids
        val fresh = withContext(work) {
            val trashed = HashMap<Id, Boolean>()
            val nodes = ids.mapNotNull(t::node).filter { !t.isTrashed(it, trashed) }
            t.decryptNames(nodes)
            rows(t, nodes)
        }
        if (!closed && (_viewer.value === v || _details.value?.viewer?.value === v)) v.refresh(fresh)
    }

    /** Las marcas siguen pendientes, para el próximo guardado, hasta que se confirma su escritura. */
    private suspend fun saveFloors(t: DriveTree): Boolean {
        val pending = withContext(work) { t.floors.pendingSave() } ?: return true
        val ok = host.saveFloors(pending.text)
        withContext(work) { if (ok) t.floors.saved(pending) else t.floors.notSaved() }
        if (_ui.value.floorsUnsaved == ok) _ui.value = _ui.value.copy(floorsUnsaved = !ok)
        if (ok || savingFloors?.isActive == true) return ok
        savingFloors = scope.launch {
            var wait = FLOORS_MS
            while (_ui.value.floorsUnsaved) {
                delay(wait)
                wait = minOf(wait * 2, FLOORS_MAX_MS)
                saveFloors(t)
            }
        }
        return false
    }

    private var savingFloors: Job? = null

    private fun nodesOf(t: DriveTree, place: Place): List<DriveNode> = when (place) {
        is Place.Folder -> t.childrenOf(place.id)
        Section.SHARED -> t.sharedRoots()
        Section.RECENT -> recents.list(t)
        Section.STARRED -> t.starred()
        Section.TRASH -> t.trashed()
        else -> emptyList()
    }

    /** null si se puede enseñar. */
    private fun open(t: DriveTree, place: Place): FolderState? {
        val folder = (place as? Place.Folder)?.id ?: return null
        t.path(folder) ?: return if (folder in unavailable) FolderState.UNAVAILABLE else FolderState.MISSING
        return try {
            t.assertOpen(folder)
            null
        } catch (e: TreeError) {
            if (e.code == "key_rollback") FolderState.ROLLBACK else FolderState.UNREADABLE
        } catch (_: CryptoError) {
            FolderState.UNREADABLE
        }
    }

    private fun read(t: DriveTree, place: Place, sort: Sort, known: List<DriveNode>? = null): Listing {
        val failed = open(t, place)
        var crumbs = emptyList<Crumb>()
        var foreign = false
        var canAdd = false
        if (place is Place.Folder) {
            val all = t.path(place.id) ?: return Listing(failed ?: FolderState.MISSING)
            foreign = all[0].foreign
            // La raíz propia tiene nombre fijo; una recibida, el suyo.
            val path = if (foreign) all else all.drop(1)
            if (failed == null) t.decryptNames(path)
            crumbs = path.map { Crumb(it.id, t.peekName(it)) }
            canAdd = failed == null && t.access(all.last()).write
        }
        if (failed != null) return Listing(failed, crumbs, foreign = foreign)
        val rows = rows(t, known ?: nodesOf(t, place), if (place == Section.RECENT) System.currentTimeMillis() else null)
        // Los recientes ya vienen ordenados.
        return Listing(FolderState.READY, crumbs, if (place == Section.RECENT) rows else rows.sortedWith(sort.comparator()), foreign, canAdd)
    }

    private fun rows(t: DriveTree, nodes: List<DriveNode>, now: Long? = null, where: ((DriveNode) -> List<String>)? = null): List<Row> {
        val memo = HashMap<Id, Access>()
        val zone = ZoneId.systemDefault()
        return nodes.map { n ->
            val name = t.peekName(n)
            val text = (name as? NodeName.Known)?.name
            val access = t.access(n, memo)
            Row(
                id = n.id,
                folder = n.folder,
                name = name,
                kind = FileKind.of(n.folder, text, null),
                size = if (n.folder) null else DriveApi.estimatePlainSize(n.cipherBytes),
                updatedAt = n.updatedAt,
                starred = n.starred,
                shared = n.shared,
                parent = n.parent,
                foreign = n.foreign,
                owner = access.owner?.username,
                canWrite = access.write,
                canStructure = access.structure,
                trashed = n.trashed,
                where = where?.invoke(n),
                bucket = now?.let { Recents.bucket(recents.at(n), it, zone) },
                version = n.version,
                sortKey = text?.let(host::sortKey),
                path = t.pathOf(n),
                canShare = !n.foreign && n.parent != null && !n.trashed && n.wrapKind == WrapKind.PARENT,
                received = !n.foreign && n.wrapKind == WrapKind.SEALED_REQUEST,
                trashedAt = n.trashedAt.takeIf { n.trashed && it > 0 },
            )
        }
    }

    private fun show(place: Place, l: Listing) {
        if (closed || stack.lastOrNull() != place) return
        _ui.value = _ui.value.copy(place = place, state = l.state, crumbs = l.crumbs, rows = l.rows, foreign = l.foreign, canAdd = l.canAdd)
        // Lo que ya no está no sigue marcado.
        if (_selection.value.isNotEmpty()) _selection.update { old -> l.rows.mapNotNullTo(HashSet()) { r -> r.id.takeIf { it in old } } }
    }

    private fun changeFolder() {
        _selection.value = emptySet()
        _ui.value = _ui.value.copy(
            place = stack.last(), state = FolderState.LOADING, crumbs = emptyList(), rows = emptyList(), foreign = false, canAdd = false,
            found = 0, unread = 0,
        )
        list()
    }

    private fun go(place: Place) {
        if (_ui.value.step != Step.READY || stack.last() == place) return
        // Subir por la ruta deshace el camino; no lo alarga.
        val at = stack.indexOf(place)
        if (at >= 0) while (stack.size > at + 1) scroll.remove(stack.removeAt(stack.lastIndex))
        else stack += place
        changeFolder()
    }

    fun openFolder(id: Id) = go(Place.Folder(id))

    fun openRoot() {
        rootId?.let(::openFolder)
    }

    /** Una vista del menú; atrás vuelve a «Mi unidad». */
    fun openSection(section: Section) {
        if (_ui.value.step != Step.READY || stack.last() == section) return
        if (section !in stack) while (stack.size > 1) scroll.remove(stack.removeAt(stack.lastIndex))
        if (section == Section.SEARCH && section !in stack) _ui.value = _ui.value.copy(query = SearchQuery())
        go(section)
        // Al entrar, lo que haya ahora.
        if (section == Section.SHARED) pull()
        // Los días que quedan salen de la política del servidor.
        if (section == Section.TRASH) measure()
    }

    val isRoot get() = stack.size <= 1

    /** Atrás dentro del explorador; false en «Mi unidad». */
    fun back(): Boolean {
        val panel = _details.value
        (if (panel != null) panel.viewer.value else _viewer.value)?.let {
            if (!it.leaveFullscreen()) it.close()
            return true
        }
        if (panel != null) {
            closeDetails()
            return true
        }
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

    // --- Buscar ----------------------------------------------------------------------------

    fun search(query: SearchQuery) {
        val q = query.copy(text = query.text.take(MAX_QUERY))
        if (q == _ui.value.query) return
        _ui.value = _ui.value.copy(query = q)
        if (_ui.value.place == Section.SEARCH) list()
    }

    /** Todo en el teléfono: ni la consulta ni los resultados provocan ninguna petición. */
    private suspend fun find(t: DriveTree, q: SearchQuery) {
        fun result(rows: List<Row>, found: Int, unread: Int) {
            if (closed || stack.lastOrNull() != Section.SEARCH) return
            show(Section.SEARCH, Listing(FolderState.READY, rows = rows))
            _ui.value = _ui.value.copy(found = found, unread = unread)
        }
        if (q.empty) return result(emptyList(), 0, 0)
        // Mientras se escribe no se busca con cada letra.
        delay(SEARCH_MS)
        val pass = SearchPass(t, q, System.currentTimeMillis(), ZoneId.systemDefault(), _metas.value)
        for (chunk in withContext(work) { t.all() }.chunked(SCAN)) withContext(work) { pass.scan(chunk) }
        val best = withContext(work) { pass.best() }
        val paths = HashMap<Id?, List<String>>()
        fun where(n: DriveNode) = paths.getOrPut(n.parent) {
            val path = n.parent?.let(t::path).orEmpty().filter { it.id != t.rootId }
            t.decryptNames(path)
            path.map { (t.peekName(it) as? NodeName.Known)?.name ?: "…" }
        }
        val rows = ArrayList<Row>()
        for (batch in best.chunked(BATCH)) {
            rows += withContext(work) {
                // Un nombre guardado solo da candidatos: se enseña lo que se descifra ahora.
                t.decryptNames(batch)
                rows(t, batch.filter { n -> t.node(n.id) === n && t.peekName(n) is NodeName.Known && score(t.searchName(n)!!, pass.tokens) >= 0 }, where = ::where)
            }
            if (rows.size == batch.size && best.size > BATCH) result(rows.toList(), pass.total, pass.unread)
        }
        result(rows, pass.total - best.size + rows.size, pass.unread)
    }

    // --- Tamaño y tipo exactos -------------------------------------------------------------

    private val metaJobs = HashMap<MetaKey, Job>()
    private val failedMetas = HashSet<MetaKey>()
    private val metaSlots = Semaphore(4)

    /** Versiones sin miniatura, o con una que no se admite. */
    private val noThumb = HashSet<MetaKey>()

    /**
     * Archivos a la vista: se piden sus metadatos (y sus miniaturas, con [thumbs]) y se deja de pedir los que
     * ya no se ven. En una búsqueda no se pide nada: diría al servidor qué se encontró.
     */
    fun visible(all: List<Row>, thumbs: Boolean = false) {
        val t = tree ?: return
        val rows = if (_ui.value.place == Section.SEARCH || !synced) emptyList() else all
        val wanted = rows.filter { it.metaKey != null }.associateBy { it.metaKey!! }
        metaJobs.filterKeys { it !in wanted }.forEach { (key, job) ->
            job.cancel()
            metaJobs.remove(key)
        }
        for ((key, row) in wanted) {
            val illustrated = !thumbs || key in noThumb || key in _thumbs.value
            if (key in metaJobs || key in failedMetas || key in _metas.value && illustrated) continue
            metaJobs[key] = scope.launch {
                try {
                    metaSlots.withPermit {
                        val v = withContext(io) { api.currentVersion(row.id) }
                        val meta = withContext(work) {
                            // El camino pudo cambiar desde que se hizo la lista.
                            if (t.node(row.id)?.let(t::pathOf) !== row.path || v.id != row.version) null
                            else t.openVersion(row.id, v) { _, m -> metaOf(m.size, m.fields["mime"]) }
                        }
                        if (meta == null) failedMetas += key
                        else {
                            _metas.update { old -> (if (old.size >= MAX_METAS) emptyMap() else old) + (key to meta) }
                            if (!illustrated) illustrate(t, row.id, key, v)
                        }
                    }
                } catch (e: CancellationException) {
                    throw e
                } catch (e: Exception) {
                    // Queda el tamaño aproximado hasta la próxima sincronización.
                    failedMetas += key
                    if ((e as? LoginError)?.status == 401) lost()
                } finally {
                    if (metaJobs[key] === coroutineContext.job) metaJobs.remove(key)
                }
            }
        }
    }

    /** Miniatura de la versión vigente: la guardada, o la del servidor. */
    private suspend fun illustrate(t: DriveTree, node: Id, key: MetaKey, v: DriveVersion) {
        suspend fun open(sealed: ByteArray) = withContext(work) {
            try {
                t.openVersion(node, v) { cvk, _ -> Derivatives.open(cvk, v.blobId, DerivativeKind.THUMB, sealed) }
            } catch (_: CryptoError) {
                null
            }
        }
        var image: ByteArray? = null
        if (DerivativeKind.THUMB in v.derivatives) {
            image = withContext(io) { host.loadThumb(v.id) }?.let { open(it) }
            if (image == null) {
                val sealed = api.derivative(v.id, DerivativeKind.THUMB).let { cuttable(io, it::cancel, it::read) }
                image = open(sealed)
                if (image != null) withContext(io) { host.saveThumb(v.id, sealed) }
            }
        }
        if (image == null) {
            if (noThumb.size >= MAX_METAS) noThumb.clear()
            noThumb += key
            return
        }
        _thumbs.update { old ->
            val now = LinkedHashMap(old)
            now[key] = Thumb(image)
            var size = now.values.sumOf { it.image.size }
            // La que se acaba de poner es la última.
            while (size > MAX_THUMBS) size -= now.remove(now.keys.first())!!.image.size
            now
        }
    }

    private fun metaOf(size: Long, mime: Any?) = FileMeta(size, (mime as? String)?.takeIf(MIME::matches))

    // --- Descargar -------------------------------------------------------------------------

    private class Running(val job: Job) {
        val publication = Publication()
        @Volatile var stream: BlobStream? = null
    }

    private val running = HashMap<Int, Running>()
    private var nextTransfer = 1
    private val downloadSlots = Semaphore(2)

    /** [version]: una concreta, en vez de la vigente. */
    fun save(node: Id, name: String, mode: SaveMode, version: Id? = null) {
        val t = tree ?: return
        if (closed || !synced || host.locked) return
        if (_transfers.value.any { it.node == node && it.version == version && it.mode == mode && it.error == null }) return
        if (!host.canSave(mode)) return
        if (version == null) record(node, Recents.Kind.OPEN)
        val id = nextTransfer++
        _transfers.update { it + Transfer(id, node, name, mode, version = version) }
        lateinit var me: Running
        val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) {
            var opened: Opened? = null
            var target: FileSink? = null
            try {
                val sink = downloadSlots.withPermit {
                    val o = openContent(t, node, version).also { opened = it }
                    val v = o.version
                    val meta = o.meta
                    change(id) { it.copy(size = meta.size) }
                    val sink = host.sink(mode, name, meta.mime.orEmpty(), meta.size).also { target = it }
                    val stream = BlobStream(v.cipherSize) { from -> api.blob(v.id, from, v.cipherSize) }
                    me.stream = stream
                    withContext(io) { download(o.keys, stream, v.cipherSize, meta.size, sink, me.publication, progress(id, meta.size)) }
                    sink
                }
                _transfers.update { list -> list.filter { it.id != id } }
                host.saved(sink)
            } catch (e: CancellationException) {
                // También si se canceló antes de empezar a bajar. Lo ya publicado en Descargas se queda;
                // lo que esperaba a otra app, no.
                if (!me.publication.published || mode != SaveMode.DOWNLOAD) target?.let { outer.launch(io) { it.abort() } }
                throw e
            } catch (_: Cancelled) {
                // Una detenida se queda, para poder repetirla.
                _transfers.update { list -> list.filter { it.id != id || it.error != null } }
            } catch (e: Exception) {
                val error = errorOf(e)
                if (error.status == 401) lost() else change(id) { it.copy(error = error.code) }
            } finally {
                opened?.close()
                running.remove(id)
            }
        }
        me = Running(job)
        running[id] = me
        job.start()
    }

    /**
     * Versión actual según el servidor, que debe ser la del árbol. Si no coincide, puede ser una
     * edición recién hecha desde otro dispositivo: se sincroniza una vez y se vuelve a mirar.
     */
    private suspend fun freshVersion(t: DriveTree, node: Id): DriveVersion {
        suspend fun ask(): DriveVersion? {
            val v = withContext(io) { api.currentVersion(node) }
            return v.takeIf { withContext(work) { (t.node(node) ?: throw LoginError("not_found")).version } == v.id }
        }
        ask()?.let { return it }
        resync(withContext(work) { t.node(node)?.foreign == true })
        ask()?.let { return it }
        throw LoginError("version_mismatch")
    }

    /**
     * Las versiones según el servidor, si entre ellas está la que el árbol da por vigente. Si no, puede ser
     * una edición de otro dispositivo: como en [freshVersion].
     */
    private suspend fun versions(t: DriveTree, node: Id): List<DriveVersion> {
        suspend fun ask(): List<DriveVersion>? {
            val all = withContext(io) { api.versions(node) }
            val current = withContext(work) { (t.node(node) ?: throw LoginError("not_found")).version }
            return all.takeIf { l -> l.any { it.id == current } }
        }
        ask()?.let { return it }
        resync(withContext(work) { t.node(node)?.foreign == true })
        return ask() ?: throw LoginError("version_mismatch")
    }

    /** La versión vigente, o la elegida, abierta por el camino de claves de ahora. */
    private suspend fun openContent(t: DriveTree, node: Id, chosen: Id? = null): Opened {
        val v = if (chosen == null) freshVersion(t, node)
        else versions(t, node).firstOrNull { it.id == chosen } ?: throw LoginError("version_gone")
        var opened: Opened? = null
        try {
            return withContext(work) {
                t.openVersion(node, v, chosen) { cvk, m ->
                    Opened(node, v, ContentKeys(cvk, v.blobId, v.chunkLog2), metaOf(m.size, m.fields["mime"])).also { opened = it }
                }
            }
        } catch (e: Throwable) {
            // Cancelado justo al volver: nadie más las cerraría.
            opened?.close()
            throw e
        }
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

    /** Cancela una descarga o quita una que falló. Si ya se está publicando, la deja terminar. */
    fun cancel(id: Int) {
        running[id]?.let { if (!stop(it)) return }
        _transfers.update { list -> list.filter { it.id != id } }
    }

    /** false si ya es tarde para cancelarla. */
    private fun stop(r: Running): Boolean {
        if (!r.publication.cancel()) return false
        // Primero el trabajo: si aún no hay flujo, ya no llega a crearlo.
        r.job.cancel()
        r.stream?.let { s -> outer.launch(io) { s.cancel() } }
        return true
    }

    fun retry(id: Int) {
        val t = _transfers.value.firstOrNull { it.id == id && it.error != null } ?: return
        cancel(id)
        save(t.node, t.name, t.mode, t.version)
    }

    // --- Almacenamiento --------------------------------------------------------------------

    private val _storage = MutableStateFlow<Storage?>(null)

    /** Lo último que dijo el servidor, o null si aún no se sabe. */
    val storage = _storage.asStateFlow()
    private var measuring: Job? = null
    private var measureAgain = false

    /** Al abrir el menú y tras liberar espacio. Si falla, queda lo de antes. */
    fun measure() {
        if (closed || !_ui.value.open) return
        // Lo que esté en camino pudo contarse antes del cambio.
        measureAgain = true
        if (measuring?.isActive == true) return
        measuring = scope.launch {
            while (measureAgain) {
                measureAgain = false
                measureNow()
            }
        }
    }

    private suspend fun measureNow() {
        try {
            val mine = withContext(io) { api.storage() }
            // Sin cuota, el límite es el del servidor, que solo conoce un administrador.
            val left = if (mine.quota != null) mine.left else try {
                withContext(io) { api.serverLeft() }
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                null
            }
            _storage.value = mine.copy(left = left)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if (errorOf(e).status == 401) lost()
        }
    }

    // --- Cerrar ----------------------------------------------------------------------------

    private fun lost() {
        if (closed) return
        close()
        host.sessionLost()
    }

    /**
     * Para todo y borra claves y datos. [keepFloors]: guardar las marcas que falten. [forget]: la cuenta
     * sale de este teléfono y sus subidas no se reanudarán.
     */
    fun close(keepFloors: Boolean = true, forget: Boolean = false) {
        if (closed) return
        dispose(keepFloors, forget)
        _ui.value = ExplorerUi(Step.ENDED)
    }

    private fun dispose(keepFloors: Boolean = true, forget: Boolean = false) {
        closed = true
        closeDetails()
        closeViewer()
        people.close()
        uploads.close(forget)
        _selection.value = emptySet()
        _shared.value = null
        running.values.toList().forEach(::stop)
        scope.cancel()
        _transfers.value = emptyList()
        _metas.value = emptyMap()
        _thumbs.value = emptyMap()
        scroll.clear()
        stack.clear()
        // Detrás de lo que el hilo de trabajo tenga entre manos.
        outer.launch(work) {
            val t = tree ?: return@launch
            val pending = if (keepFloors) t.floors.pendingSave() else null
            t.wipe()
            pending?.let { host.saveFloors(it.text) }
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

    internal companion object {
        private const val BATCH = 200
        const val TIME_LIMIT = "time_limit"

        /** Android no deja arrancar el servicio que mantiene viva la app en segundo plano. */
        const val NO_SERVICE = "no_service"

        /** Lo que se espera a la app que comparte sin que avance. */
        const val SHARE_MS = 30_000L

        /** Las menores acaban enseguida: no arrancan el servicio. */
        const val BIG_DOWNLOAD = 8L shl 20
        private const val FLOORS_MS = 5_000L
        private const val FLOORS_MAX_MS = 5 * 60_000L
        private const val FRESH_NANOS = 10_000_000_000L
        private const val MAX_METAS = 2000

        /** Bytes de miniaturas comprimidas en memoria. */
        private const val MAX_THUMBS = 16 shl 20

        /** Lo recibido no se sincroniza por partes: entero, como mucho cada cinco minutos si nada lo pide. */
        private const val SHARED_NANOS = 300_000_000_000L
        private const val COPY_MS = 10_000L
        private const val SEARCH_MS = 150L

        /** Elementos por trozo de búsqueda, antes de ceder el hilo. */
        private const val SCAN = 5000
        val MIME = Regex("^[A-Za-z0-9!#$&^_.+-]{1,127}/[A-Za-z0-9!#$&^_.+-]{1,127}$")
    }
}
