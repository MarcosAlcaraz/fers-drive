package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.explorer.ContentReader.Companion.denied
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException
import java.io.OutputStream

/** Una imagen ya decodificada. */
interface Picture {
    val width: Int
    val height: Int

    /** Tiene más fotogramas: su decodificador sigue vivo mientras se ve. */
    val animated: Boolean get() = false
}

/** Las páginas de un PDF abierto en su decodificador. */
interface PdfPages {
    val count: Int

    /** Ancho entre alto de la primera; las demás se saben al pintarlas. */
    val ratio: Float

    /** La página [index], de unos [width] píxeles de ancho. Lanza [DecodeError] o el fallo de la lectura. */
    suspend fun page(index: Int, width: Int): Picture
}

/** `damaged`, `too_large`, `password`, `timeout` o `gone` (el proceso murió). */
class DecodeError(val code: String) : Exception(code)

/**
 * Decodifica un solo archivo en un proceso sin permisos, que muere con él: si el archivo lo tumba o lo
 * cuelga, la app sigue. Lo que devuelve tampoco es de fiar: se mide antes de reservar nada.
 */
interface Decoder {
    /**
     * Una imagen de [size] bytes, que [fill] escribe. No se empieza a decodificar hasta el `commit`: entonces
     * está entera y comprobada. [derivative]: solo se admite lo que cabe en una vista previa.
     */
    suspend fun image(size: Int, derivative: Boolean, fill: suspend (FileSink) -> Unit): Picture

    /** [reader] sigue siendo de quien llama. */
    suspend fun pdf(reader: ContentReader): PdfPages

    /** Mata el proceso, esté como esté. No espera. */
    fun close()
}

/** Reproduce una fuente. Todo desde el hilo principal. */
interface Playback {
    interface Listener {
        /** No llegan los datos. Tras [Playback.resume] sigue donde iba. */
        fun interrupted(e: Exception)

        /** Los datos llegan, pero este teléfono no los puede reproducir. */
        fun unsupported()
    }

    /** Milisegundos. */
    val position: Long
    fun resume()
    fun release()
}

sealed interface Shown {
    data object Loading : Shown

    /** [reduced]: es la vista previa y no el original. */
    class Image(val picture: Picture, val reduced: Boolean) : Shown
    class Text(val doc: TextDoc) : Shown
    class Pdf(val pages: PdfPages) : Shown
    class Media(val playback: Playback, val video: Boolean) : Shown

    /** Nada que enseñar: `type`, `size`, `unsupported`, `password` o el código de un error. */
    class None(val code: String) : Shown {
        /** Un fallo que quizá no se repita. */
        val retry get() = code !in FINAL
    }

    private companion object {
        val FINAL = setOf("type", "size", "unsupported", "password")
    }
}

class ViewerUi(
    val items: List<Row>,
    val index: Int,
    val shown: Shown = Shown.Loading,
    /** Vista previa, mientras llega el original o de fondo. */
    val poster: Picture? = null,
    val size: Long? = null,
    /** Solo el contenido, sin barras. */
    val fullscreen: Boolean = false,
) {
    val row get() = items[index]
    fun copy(
        items: List<Row> = this.items, index: Int = this.index, shown: Shown = this.shown, poster: Picture? = this.poster,
        size: Long? = this.size, fullscreen: Boolean = this.fullscreen,
    ) = ViewerUi(items, index, shown, poster, size, fullscreen)
}

/**
 * Hasta dónde insistir cuando se corta una reproducción (`MediaView` de la web): cuenta los intentos
 * seguidos sin que avance.
 */
internal class Recovery {
    private var attempts = 0
    private var from = 0L

    /** ¿Se intenta otra vez, parado en [position]? */
    fun again(position: Long): Boolean {
        if (kotlin.math.abs(position - from) >= PROGRESS_MS) attempts = 0
        from = position
        return ++attempts <= MAX
    }

    companion object {
        const val MAX = 2
        private const val PROGRESS_MS = 1000
    }
}

/**
 * Visor a pantalla completa. Vive con el explorador, no con la actividad: girar o recrearla no lo
 * cierra. Abre solo el archivo que se ve, y al pasar a otro borra sus claves, lo descifrado y su proceso.
 * Todo desde el hilo principal.
 */
class Viewer internal constructor(
    private val link: DriveLink,
    private val host: ExplorerHost,
    private val scope: CoroutineScope,
    /** Para lo que se cierra cuando [scope] ya se canceló. */
    private val outer: CoroutineScope,
    private val synced: () -> Boolean,
    private val onOpened: (Id) -> Unit,
    /** Ya no queda nada que ver. */
    private val onEmpty: () -> Unit,
    items: List<Row>,
    at: Int,
    /** Solo esta versión del único archivo, aunque no sea la vigente. */
    val version: VersionItem? = null,
) {
    private val _ui = MutableStateFlow(ViewerUi(items, at))
    val ui = _ui.asStateFlow()
    private val _current = MutableStateFlow(version?.current == true)

    /** [version] es ahora la vigente; puede cambiar mientras se ve. */
    val current = _current.asStateFlow()
    internal val ids get() = _ui.value.items.map { it.id }

    /** Lo abierto para el archivo que se ve. */
    private inner class Session(val row: Row) {
        var job: Job? = null
        var renewing: Job? = null
        var version: Id? = null
        var reader: ContentReader? = null
        var playback: Playback? = null
        @Volatile var stream: BlobStream? = null
        val recovery = Recovery()

        /** Ya se ve otra cosa. */
        var over = false

        /** Ya no tiene nada abierto: porque [over], o porque falló y se enseña el motivo. */
        var stopped = false
            private set
        private var decoder: Decoder? = null

        fun decoder(): Decoder {
            if (stopped) throw CancellationException()
            return decoder ?: host.decoder().also { decoder = it }
        }

        fun dropDecoder() {
            decoder?.close()
            decoder = null
        }

        fun close() {
            over = true
            stop()
        }

        /** Suelta claves, proceso y reproductor; de este queda la posición. */
        fun stop() {
            if (stopped) return
            stopped = true
            job?.cancel()
            renewing?.cancel()
            val s = stream
            val r = reader
            // Primero la lectura: el reproductor y el decodificador pueden estar esperándola.
            r?.stop()
            // Cortar una conexión toca la red.
            if (s != null || r != null) outer.launch(link.io) {
                s?.cancel()
                r?.close()
            }
            playback?.release()
            dropDecoder()
        }
    }

    private var session = open(0)

    fun close() = onEmpty()

    /** Se queda quieto en otra página. */
    fun show(index: Int) {
        val ui = _ui.value
        if (session.over || index == ui.index || index !in ui.items.indices) return
        session.close()
        _ui.value = ViewerUi(ui.items, index)
        session = open(0)
    }

    fun retry() {
        if (session.over || (_ui.value.shown as? Shown.None)?.retry != true) return
        reload(session.playback?.position ?: 0)
    }

    private fun reload(position: Long) {
        session.close()
        _ui.update { ViewerUi(it.items, it.index, fullscreen = it.fullscreen) }
        session = open(position)
    }

    fun setFullscreen(on: Boolean) = _ui.update { it.copy(fullscreen = on) }

    /** Atrás: primero deja la pantalla completa. */
    fun leaveFullscreen(): Boolean {
        if (!_ui.value.fullscreen) return false
        setFullscreen(false)
        return true
    }

    /** El orden es el de cuando se abrió; [fresh] trae cómo están ahora los que quedan. */
    internal fun refresh(fresh: List<Row>) {
        val ui = _ui.value
        if (version != null) fresh.firstOrNull()?.let { _current.value = it.version == version.id }
        val now = fresh.map { if (version != null) it.of(version.version) else it }.associateBy { it.id }
        val items = ui.items.mapNotNull { old -> now[old.id]?.takeIf(::shows) }
        if (items.isEmpty()) return onEmpty()
        val at = items.indexOfFirst { it.id == ui.row.id }
        if (at >= 0) {
            _ui.value = ui.copy(items = items, index = at)
            // Editado desde otro sitio: se ve lo de ahora. Una reproducción sigue con lo que empezó.
            if (session.version.let { it != null && it != items[at].version } && ui.shown !is Shown.Media) reload(0)
            else if (synced() && (ui.shown as? Shown.None)?.code == "network") reload(session.playback?.position ?: 0)
            return
        }
        // El que se veía ya no está: el que ocupa su lugar.
        session.close()
        val before = ui.items.take(ui.index).count { it.id in now }
        _ui.value = ViewerUi(items, minOf(before, items.lastIndex))
        session = open(0)
    }

    internal fun dispose() {
        session.close()
        // Quien aún lo tenga a mano no conserva nada descifrado.
        _ui.update { ViewerUi(it.items, it.index) }
    }

    // --- Abrir -----------------------------------------------------------------------------

    private fun open(position: Long): Session {
        val s = Session(_ui.value.row)
        s.job = scope.launch {
            try {
                load(s, position)
            } catch (e: Exception) {
                fail(s, e)
            }
        }
        return s
    }

    private fun show(s: Session, shown: Shown) {
        if (!s.stopped) _ui.update { it.copy(shown = shown) }
    }

    private fun fail(s: Session, e: Exception) {
        if (e is CancellationException || s.stopped) return
        s.stop()
        val code = codeOf(e) ?: return link.lost()
        // Sin permiso no queda ni la vista previa.
        val lost = e is TreeError || e is LoginError && (e.denied || e.code == "not_found")
        _ui.update { it.copy(shown = Shown.None(code), poster = if (lost) null else it.poster) }
    }

    /** null: la sesión ya no vale. */
    private fun codeOf(e: Exception): String? = when (e) {
        is DecodeError -> when (e.code) {
            "too_large" -> "size"
            // Auténtico, pero no se entiende: no es lo mismo que alterado.
            "damaged" -> "undecodable"
            else -> e.code
        }
        // Al proceso que decodifica se le escribe como a un archivo.
        is WriteError -> "gone"
        else -> link.errorOf(e).let { if (it.status == 401) null else it.code }
    }

    private suspend fun load(s: Session, position: Long) {
        // La copia del teléfono no dice cuál es la versión vigente.
        if (!synced()) throw LoginError("network")
        onOpened(s.row.id)
        val o = link.openContent(s.row.id, version?.id)
        var kept = false
        try {
            s.version = o.version.id
            val size = o.meta.size
            _ui.update { it.copy(size = size) }
            val name = (s.row.name as? NodeName.Known)?.name.orEmpty()
            val kind = ViewKind.of(name, o.meta.mime)
            if (kind == ViewKind.TEXT) return show(s, if (size > kind.max) Shown.None("size") else Shown.Text(text(s, o, FileKind.extensionOf(name))))
            when (kind) {
                ViewKind.PDF -> {
                    if (size > kind.max) throw DecodeError("too_large")
                    kept = true
                    val r = reader(s, o)
                    show(s, Shown.Pdf(s.decoder().pdf(r)))
                }
                ViewKind.VIDEO, ViewKind.AUDIO -> {
                    kept = true
                    val video = kind == ViewKind.VIDEO
                    val r = reader(s, o)
                    val p = host.playback(r, video, position, Listener(s))
                    s.playback = p
                    show(s, Shown.Media(p, video))
                    poster(s, o)
                    s.dropDecoder()
                }
                else -> {
                    // Primero la pequeña: llega enseguida, y el decodificador hace una cosa cada vez.
                    val shown = picture(s, o, kind, poster(s, o))
                    show(s, shown)
                    // El proceso sigue solo si aún tiene fotogramas que dar.
                    if ((shown as? Shown.Image)?.picture?.animated != true) s.dropDecoder()
                }
            }
        } finally {
            if (!kept) o.close()
        }
    }

    /** Se queda con las claves de [o]. */
    private fun reader(s: Session, o: Opened): ContentReader {
        val v = o.version
        return try {
            ContentReader(
                o.keys, v.cipherSize, o.meta.size,
                // Sin esperar a que el reproductor gaste lo que ya tiene.
                denied = { e -> scope.launch { fail(s, e) } },
            ) { from, to -> link.api.range(v.id, from, to, v.cipherSize) }
        } catch (e: CryptoError) {
            o.close()
            throw e
        }.also { s.reader = it }
    }

    /** El original, o si no se puede, su vista previa. */
    private suspend fun picture(s: Session, o: Opened, kind: ViewKind, poster: Picture?): Shown {
        fun reduced(code: String) = poster?.let { Shown.Image(it, reduced = true) } ?: Shown.None(code)
        if (kind == ViewKind.REDUCED) return reduced("type")
        if (o.meta.size > kind.max) return reduced("size")
        return try {
            Shown.Image(s.decoder().image(o.meta.size.toInt(), derivative = false) { fetch(s, o, it) }, reduced = false)
        } catch (e: Exception) {
            if (e !is DecodeError && e !is WriteError) throw e
            reduced(codeOf(e)!!)
        }
    }

    private suspend fun poster(s: Session, o: Opened): Picture? {
        val v = o.version
        if (DerivativeKind.PREVIEW !in v.derivatives) return null
        return try {
            val sealed = link.api.derivative(v.id, DerivativeKind.PREVIEW).let { cuttable(link.io, it::cancel, it::read) }
            val image = withContext(link.work) {
                link.tree.openVersion(o.node, v, version?.id) { cvk, _ -> Derivatives.open(cvk, v.blobId, DerivativeKind.PREVIEW, sealed) }
            } ?: return null
            val p = s.decoder().image(image.size, derivative = true) { sink ->
                withContext(link.io) {
                    sink.open().use { it.write(image) }
                    sink.commit()
                }
            }
            if (!s.stopped) _ui.update { it.copy(poster = p) }
            p
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if ((e as? LoginError)?.status == 401) throw e
            // Un proceso muerto no sirve para el original: que use otro.
            if (e is WriteError || e is DecodeError && (e.code == "timeout" || e.code == "gone")) s.dropDecoder()
            null
        }
    }

    /** Baja y descifra entero, como una descarga: solo hay `commit` si llegó todo y es auténtico. */
    private suspend fun fetch(s: Session, o: Opened, sink: FileSink) {
        val v = o.version
        val stream = BlobStream(v.cipherSize) { from -> link.api.blob(v.id, from, v.cipherSize) }
        s.stream = stream
        withContext(link.io) { download(o.keys, stream, v.cipherSize, o.meta.size, sink, Publication()) {} }
    }

    private suspend fun text(s: Session, o: Opened, ext: String): TextDoc {
        val sink = MemorySink(o.meta.size.toInt())
        try {
            fetch(s, o, sink)
            return withContext(link.io) { TextDoc.of(sink.bytes, ext) }
        } finally {
            memzero(sink.bytes)
        }
    }

    // --- Mientras se ve --------------------------------------------------------------------

    /** Una página del PDF que se ve, o null si falla: entonces ya se enseña el motivo. */
    suspend fun page(pages: PdfPages, index: Int, width: Int): Picture? {
        val s = session
        return try {
            pages.page(index, width)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            if ((_ui.value.shown as? Shown.Pdf)?.pages === pages) fail(s, e)
            null
        }
    }

    private inner class Listener(private val s: Session) : Playback.Listener {
        override fun interrupted(e: Exception) {
            if (s.stopped) return
            val p = s.playback
            // Lo alterado no mejora repitiéndolo, y sin permiso no se insiste.
            val passing = e is IOException || e is LoginError && (e.status >= 500 || e.status == 429)
            if (p == null || !passing || !s.recovery.again(p.position)) return fail(s, e)
            s.renewing = scope.launch {
                try {
                    // Que se siga pudiendo abrir justo la que se estaba viendo, aunque ya no sea la vigente. Si
                    // no está, se cierra y «Reintentar» abre la de ahora.
                    link.openContent(s.row.id, s.version).close()
                    if (!s.stopped) p.resume()
                } catch (e: Exception) {
                    fail(s, e)
                }
            }
        }

        override fun unsupported() = fail(s, DecodeError("unsupported"))
    }

    internal companion object {
        /** Lo que se puede abrir aquí: con su nombre descifrado y fuera de la papelera. */
        fun shows(row: Row) = !row.folder && !row.trashed && row.name is NodeName.Known
    }
}

/** Un archivo pequeño, en memoria. */
internal class MemorySink(size: Int) : FileSink {
    val bytes = ByteArray(size)
    private var at = 0

    override fun open() = object : OutputStream() {
        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
        override fun write(b: ByteArray, off: Int, len: Int) {
            if (len > bytes.size - at) throw IOException("overflow")
            b.copyInto(bytes, at, off, off + len)
            at += len
        }
    }

    override fun commit() {
        if (at != bytes.size) throw IOException("incomplete")
    }

    override fun abort() = memzero(bytes)
}
