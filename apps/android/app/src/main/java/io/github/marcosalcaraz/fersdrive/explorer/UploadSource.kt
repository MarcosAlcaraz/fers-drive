package io.github.marcosalcaraz.fersdrive.explorer

import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import java.io.Closeable
import java.io.InputStream

/** Lo que identifica el contenido de un archivo del teléfono sin leerlo. */
data class SourceInfo(
    val name: String,
    val size: Long,
    /** Última modificación (ms), o null si su proveedor no la da: entonces no se puede reanudar. */
    val mtime: Long?,
)

/** El archivo de origen ya no se puede leer (`source_gone`) o no es el mismo (`source_changed`). */
class SourceError(val code: String) : Exception(code)

/**
 * Vigila las llamadas a la app que da un archivo, que pueden bloquearse para siempre. Quien lee avisa de
 * cada avance con [tick] y deja en [hold] lo que haya que cerrar para cortar; [abort] lo cierra desde otro
 * hilo y ya nada continúa.
 */
class Watch {
    private val open = LinkedHashSet<AutoCloseable>()
    private var aborted = false

    @Volatile var progress = 0L
        private set

    @Synchronized
    fun tick() {
        if (aborted) throw SourceError("source_stalled")
        progress++
    }

    fun <C : AutoCloseable> hold(c: C): C {
        val late = synchronized(this) { if (!aborted) open += c; aborted }
        if (late) {
            close(c)
            throw SourceError("source_stalled")
        }
        return c
    }

    /** false si ya lo cerró [abort]: no hay que cerrarlo otra vez. */
    @Synchronized
    fun drop(c: AutoCloseable): Boolean = open.remove(c)

    fun abort() {
        val all = synchronized(this) {
            aborted = true
            open.toList().also { open.clear() }
        }
        all.forEach(::close)
    }

    private fun close(c: AutoCloseable) {
        try {
            c.close()
        } catch (_: Exception) {
            // Otra app puede lanzar cualquier cosa.
        }
    }
}

/**
 * Ejecuta [block], que bloquea, sin quedar atrapado en él: si pasan [limitMs] sin ningún avance, o se
 * cancela, se cierra lo que tuviera abierto y se abandona su hilo.
 */
internal suspend fun <T> watched(
    outer: CoroutineScope,
    files: CoroutineDispatcher,
    io: CoroutineDispatcher,
    w: Watch,
    limitMs: Long,
    block: () -> T,
): T {
    val result = CompletableDeferred<T>()
    outer.launch(files) {
        try {
            result.complete(block())
        } catch (e: Exception) {
            result.completeExceptionally(e)
        }
    }
    try {
        var seen = w.progress
        while (true) {
            withTimeoutOrNull(limitMs) { result.join() }
            if (result.isCompleted) return result.await()
            if (w.progress == seen) throw SourceError("source_stalled")
            seen = w.progress
        }
    } finally {
        // Aparte: cerrar también puede bloquear, y los hilos de lectura pueden estar todos ocupados.
        if (!result.isCompleted) outer.launch(io) { w.abort() }
    }
}

/** Un archivo del teléfono que se va a subir. Sus métodos bloquean. */
interface UploadSource {
    /** Con qué volver a encontrarlo si Android cierra la app; null si no se puede. */
    val ref: String?

    /** Cómo está ahora; lanza [SourceError] si ya no se puede leer. */
    fun info(w: Watch): SourceInfo

    /** El lector queda en [w]: cortarla lo cierra. */
    fun open(w: Watch): SourceReader
}

interface SourceReader : Closeable {
    /** Lee justo [length] bytes desde [at]; lanza [SourceError] si no están. */
    fun read(at: Long, into: ByteArray, length: Int)

    /** ¿Acaba el archivo justo en [size]? */
    fun endsAt(size: Long): Boolean
}

/** El archivo entero desde el principio, para quien solo sabe leer seguido. */
class SourceStream(private val reader: SourceReader, private val size: Long) : InputStream() {
    private var at = 0L

    override fun read(): Int {
        val one = ByteArray(1)
        return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        val n = minOf(len.toLong(), size - at, 64L * 1024).toInt()
        if (n <= 0) return -1
        val part = if (off == 0) b else ByteArray(n)
        reader.read(at, part, n)
        if (off != 0) part.copyInto(b, off, 0, n)
        at += n
        return n
    }

    override fun close() = reader.close()
}

/** Un archivo elegido, con las carpetas desde la que se eligió. */
class Picked(val source: UploadSource, val info: SourceInfo, val mime: String? = null, val dirs: List<String> = emptyList())

/** Lo elegido de una vez; [skipped] no se pudieron leer. */
class Gathered(val files: List<Picked>, val skipped: Int = 0)
