package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.HEADER_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.VerifiedHeader
import io.github.marcosalcaraz.fersdrive.crypto.decryptRange
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.padme
import io.github.marcosalcaraz.fersdrive.crypto.plainSizeFromCipherSize
import io.github.marcosalcaraz.fersdrive.crypto.planRange
import io.github.marcosalcaraz.fersdrive.login.LoginError
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Una versión ya abierta, leída por cualquier parte: pide rangos cifrados y solo entrega bytes de trozos
 * comprobados. Cuánto mide lo dicen sus metadatos autenticados, no el servidor, así que un archivo
 * recortado falla en vez de acabar antes.
 *
 * Se queda con [keys] y las borra al cerrarse. En memoria hay como mucho [CACHE] bytes en claro, o dos
 * bloques si son mayores. Bloquea; una lectura cada vez.
 */
class ContentReader(
    private val keys: ContentKeys,
    private val cipherSize: Long,
    /** Tamaño real, de los metadatos. */
    val size: Long,
    pause: ((Long) -> Unit)? = null,
    /** El servidor ya no lo da (sesión o permiso), desde el hilo que leía: lo que quede en búferes no debe seguir. */
    private val denied: (LoginError) -> Unit = {},
    /** Bytes cifrados `[from, to]`, ambos incluidos. */
    private val request: (from: Long, to: Long) -> BlobResponse,
) {
    /** Lo que ocupa el blob en claro, con su relleno si lo lleva. */
    private val plain = plainSizeFromCipherSize(cipherSize, keys.chunkLog2)

    /** Se descifra por bloques: un trozo, o varios si son pequeños. */
    private val blockLog2 = maxOf(keys.chunkLog2, BLOCK_LOG2)
    private val blocks = object : LinkedHashMap<Long, ByteArray>(8, 0.75f, true) {
        override fun removeEldestEntry(eldest: Map.Entry<Long, ByteArray>): Boolean {
            if (size <= maxOf(2, CACHE shr blockLog2)) return false
            memzero(eldest.value)
            return true
        }
    }

    private var header: VerifiedHeader? = null

    /** Respuesta a medio leer: el siguiente byte cifrado que dará y el primero que ya no. */
    private var next = 0L
    private var end = 0L
    @Volatile private var response: BlobResponse? = null
    private var ahead = 1
    @Volatile private var closed = false
    private val ended = CountDownLatch(1)

    /** Entre intentos; cancelar la acaba. */
    private val pause: (Long) -> Unit = pause ?: { ended.await(it, TimeUnit.MILLISECONDS) }

    /** El último fallo; lo que dependa de esa lectura no es de fiar. */
    @Volatile var failure: Exception? = null
        private set

    init {
        // Un blob con relleno se comprueba del todo con su cabecera.
        if (size < 0 || plain != size && plain != padme(size)) throw CryptoError(CryptoError.Code.SIZE_MISMATCH, "el tamaño real no corresponde al blob")
    }

    /**
     * Copia en [into] desde la posición [at] y devuelve cuántos bytes: al menos uno, o -1 al final. Lanza
     * [IOException] sin red, [LoginError] si el servidor no lo da y [CryptoError] si está alterado.
     */
    @Synchronized
    fun read(at: Long, into: ByteArray, offset: Int, length: Int): Int {
        if (closed) throw Cancelled()
        require(at >= 0)
        if (at >= size) return -1
        if (length == 0) return 0
        val index = at shr blockLog2
        val block = blocks[index] ?: try {
            fetch(index).also { blocks[index] = it }
        } catch (e: Exception) {
            drop()
            // Cerrar o saltar a otro sitio no es un fallo del archivo.
            if (closed) throw Cancelled()
            if (e !is Cancelled && !e.interrupted) failure = e
            if (e is LoginError && e.denied) denied(e)
            throw e
        }
        val from = (at - (index shl blockLog2)).toInt()
        val n = minOf(length, block.size - from)
        block.copyInto(into, offset, from, from + n)
        return n
    }

    private fun fetch(index: Long): ByteArray {
        val last = (size - 1) shr blockLog2
        fun plan(i: Long) = planRange(plain, i shl blockLog2, minOf((i + 1) shl blockLog2, size) - 1, keys.chunkLog2)
        val plan = plan(index)
        // Seguido, se pide cada vez más de una vez; tras un salto, solo lo necesario.
        val follows = response != null && next == plan.cipherStart || next == plan.cipherStart && next > 0
        if (!follows) ahead = 1
        val until = plan(minOf(last, index + ahead - 1)).cipherEnd + 1
        val verified = header ?: run {
            val head = if (index == 0L) take(0, HEADER_BYTES, until) else take(0, HEADER_BYTES, HEADER_BYTES.toLong())
            VerifiedHeader.verify(keys, head).also { header = it }
        }
        val bytes = take(plan.cipherStart, (plan.cipherEnd - plan.cipherStart + 1).toInt(), until)
        if (next >= end) ahead = minOf(ahead * 2, maxOf(1, AHEAD shr blockLog2))
        return decryptRange(keys, verified, plain, plan, bytes, size)
    }

    /** Exactamente [count] bytes cifrados desde [from]; si hay que pedirlos, hasta [until]. */
    private fun take(from: Long, count: Int, until: Long): ByteArray {
        val out = ByteArray(count)
        var got = 0
        var retries = 0
        if (response != null && next != from) drop()
        while (got < count) {
            if (closed) throw Cancelled()
            // Quien leía ya no lo quiere (el reproductor salta a otro punto).
            if (Thread.interrupted()) throw InterruptedIOException()
            try {
                val r = response ?: request(from + got, until - 1).also {
                    // Todavía no conecta: así `cancel` siempre tiene qué cortar.
                    response = it
                    next = from + got
                    end = until
                    if (closed) throw Cancelled()
                }
                val n = r.input.read(out, got, minOf(count - got, PIECE))
                if (n <= 0) throw IOException("eof")
                got += n
                next += n
                retries = 0
                if (next >= end) drop()
            } catch (e: IOException) {
                if (e.interrupted) throw e
                retry(++retries, e)
            } catch (e: LoginError) {
                // 429: el servidor tiene el cupo de transferencias lleno.
                if (e.status < 500 && e.status != 429) throw e
                retry(++retries, e)
            }
        }
        return out
    }

    private fun retry(count: Int, e: Exception) {
        drop()
        if (closed) throw Cancelled()
        if (count > MAX_RETRIES) throw e
        try {
            pause(1000L shl (count - 1))
        } catch (_: InterruptedException) {
            throw InterruptedIOException()
        }
    }

    private fun drop() {
        response?.close()
        response = null
    }

    /** Desde cualquier hilo y al momento: ya no entrega nada más. */
    fun stop() {
        closed = true
        ended.countDown()
    }

    /** Además corta la lectura en curso, también si aún está conectando. Toca la red. */
    fun cancel() {
        stop()
        response?.close()
    }

    /** Borra las claves y lo descifrado; espera a la lectura en curso, que [cancel] corta. */
    fun close() {
        cancel()
        synchronized(this) {
            drop()
            blocks.values.forEach { memzero(it) }
            blocks.clear()
            keys.close()
        }
    }

    internal companion object {
        /** No es que falle: es que ya no se puede ver. */
        val LoginError.denied get() = status == 401 || status == 403 || status == 404
        const val BLOCK_LOG2 = 20
        const val CACHE = 8 shl 20

        /** Lo que se pide de una vez como mucho al leer seguido. */
        private const val AHEAD = 4 shl 20
        private const val PIECE = 64 * 1024
        const val MAX_RETRIES = 3
    }
}
