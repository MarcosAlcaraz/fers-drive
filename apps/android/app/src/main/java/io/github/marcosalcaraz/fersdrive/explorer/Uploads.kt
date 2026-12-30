package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CHUNK_OVERHEAD
import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.DEFAULT_CHUNK_LOG2
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.LocalPurpose
import io.github.marcosalcaraz.fersdrive.crypto.VersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.chunkCount
import io.github.marcosalcaraz.fersdrive.crypto.encryptChunk
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.security.MessageDigest

enum class UploadStatus {
    QUEUED,
    UPLOADING,

    /** Se está completando: ya no se puede parar. */
    FINISHING,
    PAUSED,

    /** Hay que volver a elegir el archivo. */
    NEEDS_FILE,
    ERROR,
}

/** Por qué espera una subida que sigue sola. */
enum class UploadWait { TURN, NETWORK }

data class UploadUi(
    val id: Int,
    val name: String,
    val size: Long,
    val sent: Long,
    val status: UploadStatus,
    val wait: UploadWait?,
    val error: String?,
    /** Si Android cierra la app habrá que volver a elegir el archivo. */
    val volatile: Boolean,
)

/** Un archivo con el nombre de algo que ya está en la carpeta. */
class Duplicate(val id: Int, val name: String, val canReplace: Boolean)

data class UploadsUi(
    /** Las primeras; [count] dice cuántas quedan. */
    val items: List<UploadUi> = emptyList(),
    val count: Int = 0,
    /** Terminadas desde que la cola estuvo vacía. */
    val done: Int = 0,
    val sentBytes: Long = 0,
    val totalBytes: Long = 0,
    /** Alguna sube o espera su turno sin que haya que hacer nada. */
    val active: Boolean = false,
    /** Creando carpetas y buscando duplicados. */
    val preparing: Boolean = false,
    val prepareError: String? = null,
    val question: Duplicate? = null,

    /** Elegidos que no se pudieron leer. */
    val skipped: Int = 0,
)

/**
 * Cola de subidas de una cuenta, con las reglas de `apps/web/src/transfer/uploader.ts`: cifra en el
 * teléfono por grupos de trozos y los envía con su resumen. Una clave de contenido solo cifra un
 * contenido: si el archivo cambió, se empieza de cero. Todo se llama desde el hilo principal.
 */
internal class Uploads(
    private val link: DriveLink,
    private val folders: () -> Changes.Folders,
    private val scope: CoroutineScope,
    /** Sobrevive al cierre del explorador, para cortar conexiones. */
    private val outer: CoroutineScope,
    private val host: ExplorerHost,
) {
    private sealed interface Target {
        class New(val parent: Id, val name: String) : Target
        class Version(val node: Id) : Target
    }

    private class Item(val id: Int, val target: Target, var source: UploadSource?, var info: SourceInfo, var mime: String?) {
        var status = UploadStatus.QUEUED
        var wait: UploadWait? = null
        var error: String? = null
        var sent = 0L
        var node = if (target is Target.Version) target.node else Id.random()
        var version = Id.random()
        var blob = Id.random()

        /** La creación pudo llegar al servidor. */
        var maybe = false
        var upload: UploadState? = null
        var keys: ContentKeys? = null
        var restarts = 0

        /** Versión con la que está en el registro guardado. */
        var recorded: Id? = null

        /** Corta las lecturas de este intento. */
        var watch = Watch()
        var job: Job? = null
        @Volatile var call: PutCall? = null

        /** Quitada de la cola: al acabar lo que tenga entre manos se borran sus claves. */
        var dropped = false

        /** Va a algo de otra persona. */
        var shared = false

        /** Con qué permiso se cifró: si cambia antes de acabar, no se completa. */
        var line: DriveTree.Line? = null
        val name get() = (target as? Target.New)?.name ?: info.name

        /** Lo que hubiera en el servidor ya no sirve: ids nuevos, y la clave no se vuelve a usar. */
        fun renew() {
            if (target is Target.New) node = Id.random()
            version = Id.random()
            blob = Id.random()
            forgetKeys()
            upload = null
            maybe = false
            sent = 0
        }

        fun forgetKeys() {
            keys?.close()
            keys = null
        }
    }

    private val items = LinkedHashMap<Int, Item>()
    private var last = 0
    private var done = 0
    private var doneBytes = 0L
    private var perRequest = 4
    private var closed = false

    private val _ui = MutableStateFlow(UploadsUi())
    val ui = _ui.asStateFlow()

    /** Hay algo en marcha que se perdería o se pararía al cerrar el explorador. */
    val busy get() = _ui.value.active || _ui.value.preparing

    private fun emit() {
        if (closed) return
        val all = items.values
        _ui.value = _ui.value.copy(
            // Primero lo que se mueve y lo que pide algo.
            items = all.sortedBy { if (it.job != null) 0 else if (it.error != null) 1 else 2 }.take(SHOWN).map {
                UploadUi(it.id, it.name, it.info.size, it.sent, it.status, it.wait, it.error, it.source?.ref == null)
            },
            count = all.size,
            done = done,
            sentBytes = doneBytes + all.sumOf { it.sent },
            totalBytes = doneBytes + all.sumOf { it.info.size },
            active = all.any { it.status == UploadStatus.QUEUED || it.job != null },
        )
    }

    // --- Preparar: carpetas y duplicados ---------------------------------------------------

    private class Plan(val parent: Id, val folders: Changes.Folders, val read: (Watch) -> Gathered) {
        var files: List<Picked>? = null
    }

    private val plans = ArrayDeque<Plan>()
    private var planning: Job? = null
    private var answer: CompletableDeferred<Pair<Boolean, Boolean>?>? = null

    /** Archivos elegidos de nuevo que se están leyendo: aún no se sabe qué permisos usan. */
    private var reading = 0

    private suspend fun <T> watched(w: Watch, limitMs: Long, block: () -> T): T = watched(outer, link.files, link.io, w, limitMs, block)

    private suspend fun gather(read: (Watch) -> Gathered): Gathered = Watch().let { w -> watched(w, OPEN_MS) { read(w) } }

    /**
     * Sube a [parent] lo que dé [read], que bloquea. Las carpetas que ya existen se reutilizan; un nombre
     * repetido se pregunta.
     */
    fun add(parent: Id, read: (Watch) -> Gathered) {
        if (closed) return
        plans += Plan(parent, folders(), read)
        prepare()
    }

    private fun prepare() {
        if (planning?.isActive == true || _ui.value.prepareError != null) return
        val plan = plans.firstOrNull() ?: return
        _ui.value = _ui.value.copy(preparing = true)
        planning = scope.launch {
            var error: LoginError? = null
            try {
                val files = plan.files ?: gather(plan.read).let {
                    if (it.skipped > 0) _ui.value = _ui.value.copy(skipped = _ui.value.skipped + it.skipped)
                    it.files.also { files -> plan.files = files }
                }
                enqueue(resolve(plan, files))
            } catch (e: SourceError) {
                error = LoginError(e.code)
            } catch (e: Exception) {
                error = link.errorOf(e)
            }
            if (error?.status == 401) return@launch link.lost()
            if (error == null) plans.removeFirst()
            _ui.value = _ui.value.copy(preparing = false, prepareError = error?.code, question = null)
            planning = null
            // Lo que no llegó a la cola no necesita su permiso.
            host.sweep()
            if (error == null) prepare()
        }
    }

    /** Vuelve a intentar lo que no se pudo preparar; las carpetas ya creadas se aprovechan. */
    fun retryPrepare() {
        _ui.value = _ui.value.copy(prepareError = null)
        prepare()
    }

    fun dropPrepare() {
        if (_ui.value.prepareError == null) return
        plans.removeFirstOrNull()
        host.sweep()
        retryPrepare()
    }

    fun dismissSkipped() {
        _ui.value = _ui.value.copy(skipped = 0)
    }

    /** Respuesta a un duplicado: reemplazar o conservar ambos, quizá para todos; null no sube nada del lote. */
    fun answer(id: Int, replace: Boolean?, all: Boolean = false) {
        if (_ui.value.question?.id != id) return
        _ui.value = _ui.value.copy(question = null)
        answer?.complete(replace?.let { it to all })
    }

    private suspend fun resolve(plan: Plan, files: List<Picked>): List<Item> {
        if (files.isEmpty()) return emptyList()
        link.freshen()
        val names = HashMap<Id, HashMap<String, DriveNode?>>()
        suspend fun namesIn(folder: Id) = names[folder] ?: run {
            link.writable(folder)
            HashMap<String, DriveNode?>(
                withContext(link.work) {
                    link.tree.assertWritable(folder)
                    link.tree.childNames(folder)
                },
            ).also { names[folder] = it }
        }

        val dirs = HashMap<List<String>, Id>()
        val placed = ArrayList<Triple<Picked, Id, DriveNode?>>()
        for (f in files) {
            var parent = plan.parent
            for (depth in 1..f.dirs.size) {
                val path = f.dirs.subList(0, depth)
                parent = dirs[path] ?: run {
                    val name = path.last()
                    val existing = namesIn(parent)[name]
                    if (existing?.folder == true) existing.id
                    else plan.folders.create(path.joinToString("/") { "${it.length}:$it" }, parent, name)
                }.also { dirs[path.toList()] = it }
            }
            placed += Triple(f, parent, namesIn(parent)[f.info.name])
        }
        var all: Boolean? = null
        val replace = HashSet<Picked>()
        for ((f, _, existing) in placed) {
            if (existing == null) continue
            // Sin aceptar, su clave es de quien lo mandó: nunca una versión nueva.
            val can = !existing.folder && existing.wrapKind == WrapKind.PARENT
            val choice = all ?: run {
                val reply = CompletableDeferred<Pair<Boolean, Boolean>?>()
                answer = reply
                _ui.value = _ui.value.copy(question = Duplicate(++last, f.info.name, can))
                val (value, forAll) = reply.await() ?: return emptyList()
                if (forAll) all = value
                value
            }
            if (choice && can) replace += f
        }
        return placed.map { (f, parent, existing) ->
            val target = if (f in replace) Target.Version(existing!!.id)
            else {
                val taken = namesIn(parent)
                val name = if (f.info.name in taken) keepBothName(f.info.name, taken.keys) else f.info.name
                taken[name] = null
                Target.New(parent, name)
            }
            Item(++last, target, f.source, f.info, f.mime)
        }
    }

    private fun enqueue(new: List<Item>) {
        if (new.isEmpty()) return
        if (items.isEmpty()) {
            done = 0
            doneBytes = 0
        }
        new.associateByTo(items) { it.id }
        persist()
        emit()
        pump()
    }

    // --- Cola ------------------------------------------------------------------------------

    private fun pump() {
        if (closed) return
        while (items.values.count { it.job != null } < CONCURRENCY) {
            val item = items.values.firstOrNull { it.status == UploadStatus.QUEUED && it.job == null } ?: break
            item.status = UploadStatus.UPLOADING
            val job = scope.launch(start = kotlinx.coroutines.CoroutineStart.LAZY) { run(item) }
            item.job = job
            // También si se cancela antes de empezar.
            job.invokeOnCompletion { ended(item) }
            job.start()
        }
        emit()
    }

    private fun ended(item: Item) {
        item.job = null
        item.call = null
        // Si se cortó justo al abrir, nadie más cerraría el archivo.
        item.watch.let { w -> outer.launch(link.io) { w.abort() } }
        item.wait = null
        if (item.dropped || closed) item.forgetKeys()
        if (!closed) pump()
    }

    fun pause(id: Int) {
        items[id]?.let { halt(it, UploadStatus.PAUSED, null) }
        persist()
        emit()
    }

    /** Pausa todo lo que esté en marcha; [reason] sale en cada fila. */
    fun pauseAll(reason: String) {
        items.values.forEach { halt(it, UploadStatus.PAUSED, reason) }
        persist()
        emit()
    }

    /** Sigue con lo que se paró por [reason]; con `network`, lo que falló por falta de conexión. */
    fun resumeAll(reason: String) {
        items.values.filter { it.error == reason && it.status in RESUMABLE }.forEach(::requeue)
        pump()
    }

    fun resume(id: Int) {
        items[id]?.takeIf { it.status in RESUMABLE }?.let(::requeue) ?: return
        persist()
        pump()
    }

    private fun requeue(item: Item) {
        item.status = UploadStatus.QUEUED
        item.error = null
        item.restarts = 0
    }

    private fun halt(item: Item, status: UploadStatus, reason: String?) {
        if (item.status != UploadStatus.QUEUED && item.status != UploadStatus.UPLOADING) return
        item.status = status
        item.error = reason
        stop(item)
    }

    private fun stop(item: Item) {
        item.job?.cancel()
        // Primero el trabajo: si aún no hay petición, ya no llega a crearla.
        item.call?.let { call -> outer.launch(link.io) { call.cancel() } }
    }

    /** Quita una subida y lo que tuviera en el servidor. Si ya se está completando, la deja terminar. */
    fun cancel(id: Int) {
        val item = items[id] ?: return
        if (item.status == UploadStatus.FINISHING) return
        val job = item.job
        items.remove(id)
        item.dropped = true
        stop(item)
        if (job == null) item.forgetKeys()
        host.sweep()
        persist()
        emit()
        pump()
        scope.launch {
            job?.join()
            try {
                // Un final sin respuesta pudo llegar: entonces el archivo existe y se queda.
                abandon(item)
            } catch (e: Exception) {
                // Caduca sola en el servidor.
                if (link.errorOf(e).status == 401) link.lost()
            }
        }
    }

    fun clearDone() {
        doneBytes = 0
        done = 0
        emit()
    }

    fun cancelAll() = items.keys.toList().forEach(::cancel)

    /** El usuario volvió a elegir el archivo de una subida interrumpida. */
    fun provide(id: Int, read: (Watch) -> Gathered) {
        scope.launch {
            reading++
            val file = try {
                gather(read).files.firstOrNull()
            } catch (_: SourceError) {
                null
            } finally {
                reading--
            }
            val item = items[id]?.takeIf { it.status == UploadStatus.NEEDS_FILE }
            if (file == null || item == null) return@launch host.sweep()
            item.source = file.source
            item.mime = file.mime
            requeue(item)
            // Si no es el mismo, `run` lo ve y empieza de cero.
            persist()
            host.sweep()
            pump()
        }
    }

    // --- Una subida ------------------------------------------------------------------------

    private suspend fun run(item: Item) {
        item.watch = Watch()
        try {
            while (true) {
                try {
                    transfer(item)
                    illustrate(item)
                    break
                } catch (_: Finished) {
                    break
                } catch (e: SourceError) {
                    // Cambió mientras subía: lo enviado mezcla dos contenidos.
                    if (e.code != "source_changed" || ++item.restarts > MAX_RESTARTS) throw e
                    item.status = UploadStatus.UPLOADING
                    abandon(item)
                } catch (e: LoginError) {
                    // Las claves de la carpeta cambiaron: ni la creación ni el final valen ya.
                    if (e.code != "stale_key" || ++item.restarts > MAX_RESTARTS) throw e
                    item.status = UploadStatus.UPLOADING
                    // Pudo completarse con las de antes y perderse la respuesta: entonces ya está.
                    if (retrying(item) { landed(item) }) break
                    abandon(item)
                }
            }
            items.remove(item.id)
            done++
            doneBytes += item.info.size
            item.dropped = true
            host.sweep()
            link.uploaded(item.node)
            link.changed()
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Pausada o cancelada: el corte de su conexión no es un fallo.
            currentCoroutineContext().ensureActive()
            val error = if (e is SourceError) LoginError(e.code) else link.errorOf(e)
            if (error.status == 401) return link.lost()
            item.status = if (error.code == "source_gone") UploadStatus.NEEDS_FILE else UploadStatus.ERROR
            item.error = error.code
        }
        persist()
        emit()
    }

    private suspend fun transfer(item: Item) {
        val place = (item.target as? Target.New)?.parent ?: item.node
        item.shared = withContext(link.work) { link.tree.node(place)?.foreign == true }
        checkSource(item)
        val upload = retrying(item) {
            link.writable(place)
            existing(item) ?: create(item)
        }
        if (upload.chunks != chunkCount(item.info.size)) throw LoginError("bad_response")
        item.upload = upload
        send(item, upload)
        finish(item, upload)
    }

    private fun meta(item: Item) = VersionMeta(
        linkedMapOf<String, Any?>("size" to item.info.size).apply {
            item.info.mtime?.let { put("mtime", it) }
            item.mime?.let { put("mime", it) }
            put("srcName", item.info.name)
        },
    )

    private suspend fun infoOf(item: Item): SourceInfo {
        val source = item.source ?: throw SourceError("source_gone")
        val w = item.watch
        return watched(w, OPEN_MS) { source.info(w) }
    }

    /** Lo enviado solo vale si el archivo de origen sigue siendo el mismo. */
    private suspend fun checkSource(item: Item) {
        val now = infoOf(item)
        // Sin fecha no se sabe si cambió.
        if ((item.upload != null || item.maybe) && (now != item.info || now.mtime == null)) {
            // Lo pedido pudo quedar hecho con el contenido de antes.
            if (retrying(item) { landed(item) }) throw Finished
            abandon(item)
        }
        if (now == item.info) return
        item.info = now
        persist()
    }

    /** Borra lo que haya en el servidor de este intento y prepara otro con ids y clave nuevos. */
    private suspend fun abandon(item: Item) {
        val sent = item.upload?.id
        if (sent != null || item.maybe) {
            retrying(item) {
                val id = sent ?: withContext(link.io) { link.api.uploads(setOf(item.version)) }.firstOrNull { it.node == item.node }?.id
                if (id != null) {
                    try {
                        withContext(link.io) { link.api.cancelUpload(id) }
                    } catch (e: LoginError) {
                        if (e.code != "not_found") throw e
                    }
                }
            }
        }
        item.renew()
        persist()
    }

    /** ¿Se completó ya, aunque la respuesta no llegara? */
    private suspend fun landed(item: Item): Boolean {
        link.resync(item.shared)
        val node = withContext(link.work) { link.tree.node(item.node) } ?: return false
        if (node.version == item.version) return true
        return node.version != null && item.version in withContext(link.io) { link.api.versionIds(item.node) }
    }

    /** Resulta que ya estaba terminada. */
    private object Finished : Exception() {
        private fun readResolve(): Any = Finished
    }

    /** La subida que ya hay en el servidor para este intento, comprobada, o null si no hay ninguna. */
    private suspend fun existing(item: Item): UploadState? {
        val known = item.upload
        if (known == null && !item.maybe) return null
        val found = if (known != null) {
            try {
                withContext(link.io) { link.api.upload(known.id) }
            } catch (e: LoginError) {
                if (e.code != "not_found") throw e
                null
            }
        } else {
            withContext(link.io) { link.api.uploads(setOf(item.version)) }.firstOrNull { it.node == item.node }
        }
        if (found == null) {
            if (landed(item)) throw Finished
            // Caducó o se canceló desde otro sitio.
            item.renew()
            persist()
            return null
        }
        if (found.node != item.node || found.version != item.version || found.blob != item.blob) throw LoginError("conflict")
        if (withContext(link.work) { link.tree.node(item.node) } == null) link.resync(item.shared)
        item.line = current(item)
        val (keys, meta) = try {
            withContext(link.work) { link.tree.openUpload(found) }
        } catch (e: TreeError) {
            if (e.code != "stale_key") throw e
            // Otro dispositivo rotó las claves: con la epoch de antes nunca podrá completarse.
            item.upload = found
            abandon(item)
            return null
        }
        item.forgetKeys()
        item.keys = keys
        item.upload = found
        if (meta.fields != meta(item).fields) {
            abandon(item)
            return null
        }
        return found
    }

    /** Lo último de donde va, si es de otra persona. */
    private suspend fun current(item: Item, force: Boolean = false): DriveTree.Line? =
        if (!item.shared) null else link.current((item.target as? Target.New)?.parent ?: item.node, force)

    private suspend fun create(item: Item): UploadState {
        val meta = meta(item)
        item.line = current(item)
        // Clave de contenido, clave de nodo y nonces nuevos en cada intento.
        val send: () -> Pair<DriveNode?, UploadState> = when (val t = item.target) {
            is Target.New -> {
                val (node, version, keys) = withContext(link.work) {
                    link.tree.newFile(t.parent, item.node, t.name, item.version, item.blob, meta)
                }
                item.forgetKeys()
                item.keys = keys
                ({ link.api.createFile(node, version) })
            }
            is Target.Version -> {
                val (version, keys) = withContext(link.work) { link.tree.newVersion(t.node, item.version, item.blob, meta) }
                item.forgetKeys()
                item.keys = keys
                ({ null to link.api.createVersion(t.node, version) })
            }
        }
        commit(item)
        item.maybe = true
        val (node, upload) = try {
            withContext(link.io) { send() }
        } catch (e: LoginError) {
            // Rechazada: no hay nada que buscar.
            if (e.status in 400..499) item.maybe = false
            throw e
        }
        if (upload.node != item.node || upload.version != item.version || upload.blob != item.blob) throw LoginError("bad_response")
        if (node != null) {
            if (node.id != item.node) throw LoginError("bad_response")
            withContext(link.work) { link.tree.upsert(node) }
        }
        return upload
    }

    private class Group(val from: Long, val count: Int, val data: ByteArray, val sha256: String)

    /** Cifra un grupo mientras viaja el anterior: como mucho dos en memoria. */
    private suspend fun send(item: Item, upload: UploadState) {
        val size = item.info.size
        val missing = upload.missing()
        item.sent = minOf(size, (upload.chunks - missing.sumOf { it.second - it.first }) shl DEFAULT_CHUNK_LOG2)
        emit()
        if (missing.isEmpty()) return
        val source = item.source ?: throw SourceError("source_gone")
        val keys = item.keys!!
        val w = item.watch
        val reader = watched(w, OPEN_MS) { source.open(w) }
        try {
            coroutineScope {
                val groups = missing.asSequence().flatMap { (from, to) ->
                    sequence {
                        var at = from
                        while (at < to) {
                            val count = minOf(perRequest.toLong(), to - at).toInt()
                            yield(at to count)
                            at += count
                        }
                    }
                }.iterator()

                fun next() = if (!groups.hasNext()) null else groups.next().let { (from, count) ->
                    async { encrypt(w, reader, keys, size, upload.chunks, from, count) }
                }
                var ahead = next()
                while (ahead != null) {
                    val group = ahead.await()
                    ahead = next()
                    val started = System.nanoTime()
                    retrying(item) { put(item, upload.id, group) }
                    adapt(group.count, System.nanoTime() - started)
                    item.sent = minOf(size, item.sent + (group.count.toLong() shl DEFAULT_CHUNK_LOG2))
                    emit()
                }
            }
            if (!watched(w, STALL_MS) { reader.endsAt(size) }) throw SourceError("source_changed")
        } finally {
            // Sin esperar: la otra app puede bloquear también el cierre.
            outer.launch(link.files) { closeQuietly(reader) }
        }
    }

    private fun closeQuietly(reader: SourceReader) = try {
        reader.close()
    } catch (_: IOException) {
    }

    private suspend fun encrypt(w: Watch, reader: SourceReader, keys: ContentKeys, size: Long, chunks: Long, from: Long, count: Int): Group {
        val start = from shl DEFAULT_CHUNK_LOG2
        val plain = minOf(size, (from + count) shl DEFAULT_CHUNK_LOG2) - start
        val out = ByteArray(Math.toIntExact(plain + count.toLong() * CHUNK_OVERHEAD))
        val chunk = ByteArray(minOf(plain, 1L shl DEFAULT_CHUNK_LOG2).toInt())
        var written = 0
        try {
            for (i in from until from + count) {
                val at = i shl DEFAULT_CHUNK_LOG2
                val length = minOf(size - at, 1L shl DEFAULT_CHUNK_LOG2).toInt()
                watched(w, STALL_MS) { reader.read(at, chunk, length) }
                val sealed = withContext(link.io) { encryptChunk(keys, i, i == chunks - 1, chunk, length) }
                sealed.copyInto(out, written)
                written += sealed.size
            }
        } finally {
            memzero(chunk)
        }
        val sha = withContext(link.io) { MessageDigest.getInstance("SHA-256").digest(out) }.joinToString("") { "%02x".format(it.toInt() and 0xff) }
        return Group(from, count, out, sha)
    }

    private suspend fun put(item: Item, upload: Id, g: Group) {
        val call = link.api.chunks(upload, g.from, g.count, g.data, g.sha256)
        item.call = call
        try {
            withContext(link.io) { link.api.check(call.send()) }
        } finally {
            item.call = null
        }
    }

    /** Que cada petición dure unos 15 segundos. */
    private fun adapt(chunks: Int, nanos: Long) {
        val each = maxOf(1, nanos / chunks)
        perRequest = (TARGET_NANOS / each).coerceIn(1, MAX_PER_REQUEST).toInt()
    }

    private suspend fun finish(item: Item, upload: UploadState) {
        // Una subida larga pudo empezar horas antes: suelos y rotaciones, de nuevo al día.
        retrying(item) { link.writable(item.node) }
        if (infoOf(item) != item.info) throw SourceError("source_changed")
        withContext(link.work) { link.tree.assertWritable(item.node) }
        item.status = UploadStatus.FINISHING
        emit()
        var waited = false
        val node = retrying(item) {
            // Durante la espera otro dispositivo pudo empezar una rotación.
            if (waited) link.freshen(force = true)
            waited = true
            link.writable(item.node)
            val line = current(item, force = true)
            // Lo subido lleva la clave de antes: no se completa, se empieza otra vez con la de ahora.
            if (line != null && item.line?.same(line) != true) throw LoginError("stale_key")
            withContext(link.work) {
                link.tree.assertWritable(item.node)
                if (link.tree.node(item.node)!!.epoch != upload.epoch) throw LoginError("stale_key")
            }
            withContext(link.io) { link.api.complete(upload.id) }
        }
        if (node.id != item.node || node.version != item.version) throw LoginError("bad_response")
        withContext(link.work) { link.tree.upsert(node) }
    }

    private val rendering = Mutex()

    /**
     * Miniatura y vista previa de una foto ya subida, si el archivo sigue siendo el mismo. Una cada vez, por
     * memoria. Si algo falla, las hará la web: la subida ya está hecha.
     */
    private suspend fun illustrate(item: Item) {
        val source = item.source ?: return
        if (!Derivatives.wanted(item.name, item.mime, item.info.size)) return
        try {
            withTimeoutOrNull(RENDER_MS) {
                rendering.withLock {
                    val w = item.watch
                    val size = item.info.size
                    val images = watched(w, STALL_MS) {
                        // Dos lecturas: las dimensiones y, reducida, la imagen.
                        host.render { SourceStream(source.open(w), size) }
                    } ?: return@withLock
                    if (infoOf(item) != item.info) return@withLock
                    val v = withContext(link.io) { link.api.currentVersion(item.node) }
                    if (v.id != item.version) return@withLock
                    for ((kind, image) in images) {
                        val sealed = withContext(link.work) { link.tree.openVersion(item.node, v) { cvk, _ -> Derivatives.seal(cvk, v.blobId, kind, image) } }
                        val call = link.api.putDerivative(v.id, kind, sealed)
                        cuttable(link.io, call::cancel) { link.api.check(call.send()) }
                    }
                }
            }
        } catch (e: CancellationException) {
            throw e
        } catch (_: Exception) {
        }
    }

    /** Reintentos de la web. */
    private suspend fun <T> retrying(item: Item, block: suspend () -> T): T {
        var failures = 0
        var waits = 0
        while (true) {
            val wait: Long
            try {
                return block().also { waiting(item, null) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                currentCoroutineContext().ensureActive()
                val error = e as? LoginError
                // El final pudo llegar aunque se perdiera la respuesta.
                if (error?.code == "not_found" && item.status == UploadStatus.FINISHING && landed(item)) throw Finished
                val offline = e is IOException
                val turn = error?.status == 429 && error.retryAfter != null
                val again = offline || error != null &&
                    (error.status >= 500 || error.status == 429 || error.code == "upload_busy" || error.code == "checksum_mismatch")
                if (!again) throw e
                if (turn && ++waits <= MAX_WAITS) waiting(item, UploadWait.TURN)
                else {
                    if (++failures >= if (offline) MAX_OFFLINE else MAX_ATTEMPTS) throw e
                    waiting(item, if (offline) UploadWait.NETWORK else null)
                }
                wait = error?.retryAfter?.let { minOf(it, MAX_RETRY_AFTER) * 1000L } ?: minOf(30_000L, 500L shl minOf(failures, 10))
            }
            delay(wait)
        }
    }

    private fun waiting(item: Item, wait: UploadWait?) {
        if (item.wait == wait) return
        item.wait = wait
        emit()
    }

    // --- Registro para reanudar --------------------------------------------------------------

    /** Hasta leer el registro de antes no se escribe otro encima. */
    private var restored = false
    private var restoring: Job? = null
    private var revision = 0L
    private var saved = 0L
    private var saver: Job? = null
    private val writing = Mutex()

    /** Guarda la cola dentro de poco; muchos cambios seguidos, una vez. */
    private fun persist() {
        if (closed) return
        revision++
        if (!restored || saver?.isActive == true) return
        saver = scope.launch {
            while (saved < revision) {
                val ok = write()
                delay(if (ok) maxOf(SAVE_MS, items.size.toLong()) else RESAVE_MS)
            }
        }
    }

    /**
     * Escribe la cola entera, cifrada (una URI puede llevar el nombre), y dice si ya está en disco. También
     * lo que no se podrá volver a leer: saldrá pidiendo el archivo.
     */
    private suspend fun write(): Boolean = writing.withLock {
        if (closed) return@withLock false
        val at = revision
        val all = items.values.map { it to it.version }
        val list = all.map { record(it.first) }
        val sealed = if (list.isEmpty()) null
        else withContext(link.work) { link.tree.sealLocal(LocalPurpose.UPLOADS, mapOf("v" to 1L, "items" to list)) }
        if (!host.saveUploads(sealed)) return@withLock false
        saved = at
        for ((item, version) in all) item.recorded = version
        true
    }

    /**
     * Los ids de este intento, en disco antes de que el servidor los conozca: si no, se perderían al morir la
     * app. Son los mismos hasta completar.
     */
    private suspend fun commit(item: Item) {
        if (!restored) restoring?.join()
        if (item.recorded == item.version) return
        if (!restored || !write()) throw LoginError("queue_unsaved")
    }

    private fun record(i: Item): Map<String, Any?> = linkedMapOf(
        "ref" to i.source?.ref,
        "src" to i.info.name,
        "size" to i.info.size,
        "mtime" to i.info.mtime,
        "mime" to i.mime,
        "parent" to (i.target as? Target.New)?.parent?.toString(),
        "name" to (i.target as? Target.New)?.name,
        "node" to i.node.toString(),
        "version" to i.version.toString(),
        "blob" to i.blob.toString(),
        "paused" to (i.status == UploadStatus.PAUSED && i.error == null),
    )

    private fun parse(value: Any?): List<Item> = ((value as Map<*, *>)["items"] as List<*>).map { o ->
        o as Map<*, *>
        val node = Id.parse(o["node"] as String)
        val parent = (o["parent"] as String?)?.let(Id::parse)
        Item(
            ++last,
            if (parent == null) Target.Version(node) else Target.New(parent, o["name"] as String),
            (o["ref"] as String?)?.let(host::source),
            SourceInfo(o["src"] as String, o["size"] as Long, o["mtime"] as Long?),
            o["mime"] as String?,
        ).apply {
            this.node = node
            version = Id.parse(o["version"] as String)
            blob = Id.parse(o["blob"] as String)
            maybe = true
            recorded = version
            if (source == null) {
                status = UploadStatus.NEEDS_FILE
                error = "source_gone"
            } else if (o["paused"] == true) status = UploadStatus.PAUSED
        }
    }

    /** Recupera la cola de antes de cerrarse la app, con el árbol ya sincronizado. */
    fun restore() {
        if (closed || restored || restoring?.isActive == true) return
        restoring = scope.launch {
            val sealed = try {
                host.loadUploads()
            } catch (_: IOException) {
                // Está, pero no se puede leer: ni se pisa ni se da por vacía. Se repite al sincronizar.
                return@launch
            }
            val found = if (sealed == null) emptyList() else try {
                parse(withContext(link.work) { link.tree.openLocal(LocalPurpose.UPLOADS, sealed) })
            } catch (_: CryptoError) {
                // De otro usuario o dañado.
                emptyList()
            } catch (_: ClassCastException) {
                emptyList()
            } catch (_: IllegalArgumentException) {
                emptyList()
            } catch (_: NullPointerException) {
                emptyList()
            }
            if (found.isEmpty()) {
                restored = true
                persist()
                // Lo que se pidió soltar mientras no se sabía qué había en la cola.
                return@launch host.sweep()
            }
            // Una sola consulta para saber cuáles llegaron a crearse.
            try {
                val created = withContext(link.io) { link.api.uploads(found.mapTo(HashSet()) { it.version }) }.mapTo(HashSet()) { it.version }
                for (i in found) i.maybe = i.version in created || withContext(link.work) { link.tree.node(i.node) } != null
            } catch (e: Exception) {
                // Sin respuesta, cada una lo mira al empezar.
                if (link.errorOf(e).status == 401) return@launch link.lost()
            }
            restored = true
            enqueue(found)
            host.sweep()
        }
    }

    /** Archivos que hacen falta, también de lo que se está preparando; null si ahora no se sabe. */
    val refs: Set<String>?
        get() = if (!restored || reading > 0 || plans.any { it.files == null }) null
        else (items.values.map { it.source } + plans.flatMap { it.files.orEmpty() }.map { it.source }).mapNotNullTo(HashSet()) { it?.ref }

    /**
     * Para todo. Con [forget] (cerrar la sesión, quitar la cuenta) también intenta cancelar en el servidor
     * lo empezado; sin él, el registro queda para reanudar.
     */
    fun close(forget: Boolean) {
        if (closed) return
        closed = true
        val all = items.values.toList()
        all.forEach { item ->
            item.dropped = true
            val running = item.job != null
            stop(item)
            if (!running) item.forgetKeys()
        }
        items.clear()
        plans.clear()
        _ui.value = UploadsUi()
        if (!forget) return
        val started = all.mapNotNull { it.upload?.id }.take(MAX_FAREWELL)
        if (started.isNotEmpty()) outer.launch(link.io) {
            for (id in started) {
                try {
                    link.api.cancelUpload(id)
                } catch (e: LoginError) {
                    // Caduca sola; sin sesión, todas.
                    if (e.status == 401) break
                } catch (_: IOException) {
                    break
                }
            }
        }
    }

    private companion object {
        const val CONCURRENCY = 2

        /** 8 MiB por petición: con dos archivos y uno por adelantado, unos 32 MiB en memoria. */
        const val MAX_PER_REQUEST = 8L
        const val TARGET_NANOS = 15_000_000_000L
        const val MAX_ATTEMPTS = 6

        /** Sin conexión se insiste unos diez minutos. */
        const val MAX_OFFLINE = 25
        const val MAX_WAITS = 1200
        const val MAX_RETRY_AFTER = 600
        const val MAX_RESTARTS = 2
        const val SHOWN = 100
        const val SAVE_MS = 1000L
        const val RESAVE_MS = 10_000L

        /** Una app con el archivo en la nube puede bajarlo entero antes de abrirlo. */
        const val OPEN_MS = 10 * 60_000L

        /** Sin que llegue ni un byte. */
        const val STALL_MS = 2 * 60_000L
        const val RENDER_MS = 60_000L
        const val MAX_FAREWELL = 20
        val RESUMABLE = setOf(UploadStatus.PAUSED, UploadStatus.ERROR)
    }
}
