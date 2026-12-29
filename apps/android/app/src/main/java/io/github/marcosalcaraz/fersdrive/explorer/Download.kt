package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.decryptStream
import io.github.marcosalcaraz.fersdrive.crypto.plainSizeFromCipherSize
import io.github.marcosalcaraz.fersdrive.login.LoginError
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/** Dónde acaba un archivo descifrado. */
interface FileSink {
    @Throws(IOException::class)
    fun open(): OutputStream

    /** Lo deja visible; si falla, el que llama lo borra con [abort]. */
    @Throws(IOException::class)
    fun commit()

    /** Borra lo escrito; vale en cualquier momento. */
    fun abort()
}

class Cancelled : IOException("cancelled")

/**
 * Quién gana entre cancelar y publicar, desde hilos distintos. Una cancelación aceptada impide
 * publicar; empezada la publicación, ya no se acepta.
 */
class Publication {
    private enum class State { OPEN, CANCELLED, PUBLISHING, PUBLISHED }

    private val state = AtomicReference(State.OPEN)
    val published get() = state.get() == State.PUBLISHED

    /** false si ya es tarde: el archivo sale entero (o falla por su cuenta). */
    fun cancel(): Boolean = state.compareAndSet(State.OPEN, State.CANCELLED) || state.get() == State.CANCELLED

    fun publish(commit: () -> Unit) {
        if (!state.compareAndSet(State.OPEN, State.PUBLISHING)) throw Cancelled()
        commit()
        state.set(State.PUBLISHED)
    }
}

/**
 * Blob cifrado de una versión como un solo flujo: si la red se corta, sigue con `Range` desde el último
 * byte leído. Los blobs son inmutables y cada trozo va autenticado, así que unir dos respuestas no
 * puede colar nada.
 */
class BlobStream(
    private val size: Long,
    pause: ((Long) -> Unit)? = null,
    private val request: (from: Long) -> BlobResponse,
) : InputStream() {
    private var pos = 0L
    private var retries = 0
    private val ended = CountDownLatch(1)

    /** Entre intentos; cancelar la acaba. */
    private val pause: (Long) -> Unit = pause ?: { ended.await(it, TimeUnit.MILLISECONDS) }
    @Volatile private var response: BlobResponse? = null
    @Volatile var cancelled = false
        private set

    /** Desde otro hilo: corta la lectura en curso, también si aún está conectando. Toca la red. */
    fun cancel() {
        cancelled = true
        ended.countDown()
        response?.close()
    }

    override fun read(): Int {
        val b = ByteArray(1)
        return if (read(b, 0, 1) < 0) -1 else b[0].toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        while (pos < size) {
            if (cancelled) throw Cancelled()
            try {
                val r = response ?: request(pos).also {
                    response = it
                    // Todavía no conecta. Cancelado justo antes de guardarla: `cancel` no la vio.
                    if (cancelled) throw Cancelled()
                }
                val n = r.input.read(b, off, minOf(len.toLong(), size - pos).toInt())
                if (n > 0) {
                    pos += n
                    retries = 0
                    return n
                }
                // Fin antes de tiempo: es otro corte.
                throw IOException("eof")
            } catch (e: IOException) {
                drop()
                if (cancelled) throw Cancelled()
                if (++retries > MAX_RETRIES) throw e
                pause(1000L shl (retries - 1))
            } catch (e: LoginError) {
                drop()
                if (e.status < 500 || ++retries > MAX_RETRIES) throw e
                pause(1000L shl (retries - 1))
            }
        }
        return -1
    }

    private fun drop() {
        response?.close()
        response = null
    }

    override fun close() = drop()

    private companion object {
        const val MAX_RETRIES = 5
    }
}

/**
 * Descifra [input] en [sink]. El destino solo se crea con el primer trozo ya comprobado, y ante
 * cualquier fallo no queda nada escrito. Bloquea.
 */
fun download(
    keys: ContentKeys,
    input: BlobStream,
    cipherSize: Long,
    realSize: Long,
    sink: FileSink,
    publication: Publication,
    progress: (Long) -> Unit,
) {
    val out = LazyOutput(sink, progress)
    try {
        val plain = plainSizeFromCipherSize(cipherSize, keys.chunkLog2)
        decryptStream(keys, input, out, plain, realSize)
        out.finish()
        publication.publish(sink::commit)
    } catch (e: Throwable) {
        out.closeQuietly()
        sink.abort()
        throw e
    } finally {
        input.close()
    }
}

/** Fallo del teléfono (sin espacio, sin permiso) y no de la red: no se confunden en el mensaje. */
class WriteError(cause: IOException) : IOException(cause)

private class LazyOutput(private val sink: FileSink, private val progress: (Long) -> Unit) : OutputStream() {
    private var out: OutputStream? = null
    private var written = 0L

    private fun <T> writing(block: () -> T): T = try {
        block()
    } catch (e: IOException) {
        throw WriteError(e)
    }

    override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)

    override fun write(b: ByteArray, off: Int, len: Int) {
        writing { (out ?: sink.open().also { out = it }).write(b, off, len) }
        written += len
        progress(written)
    }

    /** Un archivo vacío también se crea. */
    fun finish() = writing {
        val o = out ?: sink.open()
        out = null
        o.close()
    }

    fun closeQuietly() {
        try {
            out?.close()
        } catch (_: IOException) {
        }
    }
}
