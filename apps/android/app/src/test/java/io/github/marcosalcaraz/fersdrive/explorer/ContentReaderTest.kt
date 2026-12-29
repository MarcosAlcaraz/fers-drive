package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.encryptStream
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.viewer.ContentError
import io.github.marcosalcaraz.fersdrive.viewer.play
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.net.SocketTimeoutException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Lectura por rangos: lo que alimenta al reproductor y al PDF. */
class ContentReaderTest : CryptoTestBase() {
    private val plain = pattern(5 * 1024 * 1024 + 321)
    private val cvk = randomBytes(32)
    private val asked = ArrayList<LongRange>()
    private val pauses = ArrayList<Long>()

    private fun seal(chunkLog2: Int = 16, content: ByteArray = plain) =
        ByteArrayOutputStream().also { out -> ContentKeys(cvk, Ids.blob, chunkLog2).use { encryptStream(it, content.inputStream(), out) } }.toByteArray()

    private fun reader(
        blob: ByteArray, size: Long = plain.size.toLong(), chunkLog2: Int = 16, keys: ContentKeys = ContentKeys(cvk, Ids.blob, chunkLog2), cipher: Long = blob.size.toLong(),
        serve: (Long, Long) -> InputStream = { from, to -> blob.copyOfRange(from.toInt(), minOf(blob.size, to.toInt() + 1)).inputStream() },
    ) = ContentReader(keys, cipher, size, pauses::add) { from, to ->
        asked += from..to
        object : BlobResponse {
            override val input = serve(from, to)
            override fun close() = input.close()
        }
    }

    private fun ContentReader.all(at: Long, count: Int): ByteArray {
        val out = ByteArray(count)
        var n = 0
        while (n < count) {
            val r = read(at + n, out, n, count - n)
            if (r < 0) return out.copyOf(n)
            n += r
        }
        return out
    }

    @Test fun `da lo mismo que el archivo desde cualquier parte y no pasa del final`() {
        for (log in listOf(12, 16, 20, 22)) {
            val r = reader(seal(log), chunkLog2 = log)
            for (at in listOf(0, 1, 65_535, 65_536, 1 shl 20, 3_000_000, plain.size - 5)) {
                assertArrayEquals("$log/$at", plain.copyOfRange(at, minOf(plain.size, at + 70_000)), r.all(at.toLong(), 70_000))
            }
            assertEquals(-1, r.read(plain.size.toLong(), ByteArray(1), 0, 1))
            assertNull(r.failure)
        }
    }

    @Test fun `seguido se pide cada vez mas y tras un salto solo lo necesario`() {
        val r = reader(seal())
        assertArrayEquals(plain, r.all(0, plain.size))
        assertTrue("${asked.size} peticiones", asked.size < 6)
        asked.clear()
        reader(seal()).all(3_000_000, 10)
        // La cabecera y su bloque.
        assertEquals(2, asked.size)
        assertTrue(asked[1].last - asked[1].first < 1_200_000)
    }

    @Test fun `un trozo alterado no se entrega y queda anotado`() {
        val blob = seal()
        blob[3_000_000] = (blob[3_000_000] + 1).toByte()
        val r = reader(blob)
        assertArrayEquals(plain.copyOf(1000), r.all(0, 1000))
        val out = ByteArray(100)
        assertThrows(CryptoError::class.java) { r.read(2_999_000, out, 0, 100) }
        assertArrayEquals("ni un byte sin comprobar", ByteArray(100), out)
        assertNotNull(r.failure)
    }

    @Test fun `un archivo recortado no pasa por entero`() {
        val whole = seal()
        val short = seal(content = plain.copyOf(1 shl 20))
        // El servidor dice la verdad de lo que tiene, pero los metadatos autenticados piden más.
        assertThrows(CryptoError::class.java) { reader(short) }
        // Miente sobre el tamaño y lo sirve cortado.
        val r = reader(whole) { from, to -> whole.copyOfRange(from.toInt(), minOf(4_000_000, to.toInt() + 1).coerceAtLeast(from.toInt())).inputStream() }
        assertThrows(IOException::class.java) { r.all(4_500_000, 10) }
        // Un trozo anterior en lugar del último.
        val q = reader(whole) { from, to -> ByteArray((to - from + 1).toInt()) { whole[(from.toInt() + it) % 1_000_000] }.inputStream() }
        assertThrows(CryptoError::class.java) { q.all(plain.size - 10L, 10) }
    }

    @Test fun `sigue tras los cortes desde donde iba`() {
        val blob = seal()
        var n = 0
        val r = reader(blob) { from, to ->
            if (++n % 2 == 0) throw IOException("sin red")
            blob.copyOfRange(from.toInt(), minOf(to.toInt() + 1, from.toInt() + 700_000)).inputStream()
        }
        assertArrayEquals(plain, r.all(0, plain.size))
        assertNull(r.failure)
        assertTrue(pauses.isNotEmpty())
    }

    @Test fun `el cupo lleno se espera y un permiso retirado no`() {
        val blob = seal()
        var n = 0
        val busy = reader(blob) { from, to ->
            if (++n == 1) throw LoginError("transfer_concurrency", status = 429)
            blob.copyOfRange(from.toInt(), to.toInt() + 1).inputStream()
        }
        assertArrayEquals(plain.copyOf(10), busy.all(0, 10))
        assertEquals(1, pauses.size)
        asked.clear()
        val denied = reader(blob) { _, _ -> throw LoginError("not_found", status = 404) }
        assertThrows(LoginError::class.java) { denied.all(0, 10) }
        assertEquals(1, asked.size)
        asked.clear()
        val down = reader(blob) { _, _ -> throw IOException() }
        assertThrows(IOException::class.java) { down.all(0, 10) }
        assertEquals(1 + ContentReader.MAX_RETRIES, asked.size)
    }

    @Test fun `al cerrar borra las claves y ya no lee`() {
        val keys = ContentKeys(cvk, Ids.blob, 16)
        val r = reader(seal(), keys = keys)
        r.all(0, 10)
        r.close()
        assertThrows(Exception::class.java) { r.read(0, ByteArray(1), 0, 1) }
        assertThrows(Exception::class.java) { encryptStream(keys, ByteArray(10).inputStream(), ByteArrayOutputStream()) }
        r.close()
    }

    @Test fun `cerrar corta una lectura en marcha`() {
        val waiting = CountDownLatch(1)
        val cut = CountDownLatch(1)
        val r = reader(seal()) { _, _ ->
            object : InputStream() {
                override fun read(): Int {
                    waiting.countDown()
                    cut.await(10, TimeUnit.SECONDS)
                    throw IOException("cerrado")
                }
                override fun close() = cut.countDown()
            }
        }
        var error: Exception? = null
        val t = thread { error = runCatching { r.read(0, ByteArray(1), 0, 1) }.exceptionOrNull() as Exception? }
        assertTrue(waiting.await(5, TimeUnit.SECONDS))
        r.close()
        t.join(5000)
        assertFalse(t.isAlive)
        assertNotNull(error)
        assertNull("cerrarlo no es un fallo", r.failure)
        assertTrue(pauses.isEmpty())
    }

    /** Una respuesta que no llega hasta que la cortan. */
    private inner class Silent(val waiting: CountDownLatch = CountDownLatch(1), val cut: CountDownLatch = CountDownLatch(1)) : BlobResponse {
        override val input: InputStream get() {
            waiting.countDown()
            cut.await(10, TimeUnit.SECONDS)
            throw IOException("cerrado")
        }
        override fun close() = cut.countDown()
    }

    @Test fun `cerrar corta tambien mientras conecta y borra las claves`() {
        val blob = seal()
        val keys = ContentKeys(cvk, Ids.blob, 16)
        val silent = Silent()
        val r = ContentReader(keys, blob.size.toLong(), plain.size.toLong(), pauses::add) { _, _ -> silent }
        val reading = thread { runCatching { r.read(0, ByteArray(1), 0, 1) } }
        assertTrue(silent.waiting.await(5, TimeUnit.SECONDS))
        val closing = thread { r.close() }
        closing.join(3000)
        assertFalse("esperando a que conecte", closing.isAlive)
        reading.join(3000)
        assertFalse(reading.isAlive)
        assertThrows(Exception::class.java) { encryptStream(keys, ByteArray(10).inputStream(), ByteArrayOutputStream()) }
        assertNull(r.failure)
    }

    @Test fun `cerrar no espera a la pausa entre intentos`() {
        val blob = seal()
        val asked = CountDownLatch(3)
        // Las dos primeras pausas son de 1 y 2 segundos; la tercera, de 4.
        val r = ContentReader(ContentKeys(cvk, Ids.blob, 16), blob.size.toLong(), plain.size.toLong()) { _, _ ->
            asked.countDown()
            throw IOException("sin red")
        }
        val t = thread { runCatching { r.read(0, ByteArray(1), 0, 1) } }
        assertTrue(asked.await(10, TimeUnit.SECONDS))
        val from = System.nanoTime()
        r.close()
        t.join(5000)
        assertFalse(t.isAlive)
        assertTrue((System.nanoTime() - from) / 1_000_000 < 2000)
    }

    @Test fun `un plazo agotado es un fallo y no una cancelacion`() {
        val late = reader(seal()) { _, _ -> throw SocketTimeoutException("timeout") }
        // El reproductor lo recibe como un corte del que recuperarse.
        val e = assertThrows(ContentError::class.java) { late.play(0, ByteArray(1), 0, 1) }
        assertTrue(e.cause is SocketTimeoutException)
        assertEquals(1 + ContentReader.MAX_RETRIES, asked.size)
        assertTrue("una página pintada así está incompleta", late.failure is SocketTimeoutException)
        val left = reader(seal())
        Thread.currentThread().interrupt()
        val i = assertThrows(InterruptedIOException::class.java) { left.play(0, ByteArray(1), 0, 1) }
        assertFalse(i is SocketTimeoutException)
        Thread.interrupted()
        assertNull(left.failure)
    }

    @Test fun `avisa en cuanto el servidor lo niega, y solo entonces`() {
        for ((status, told) in listOf(401 to true, 403 to true, 404 to true, 500 to false)) {
            val blob = seal()
            val seen = ArrayList<Int>()
            val r = ContentReader(ContentKeys(cvk, Ids.blob, 16), blob.size.toLong(), plain.size.toLong(), pauses::add, { seen += it.status }) { _, _ -> throw LoginError("x", status = status) }
            assertThrows(LoginError::class.java) { r.read(0, ByteArray(1), 0, 1) }
            assertEquals("$status", if (told) listOf(status) else emptyList(), seen)
        }
    }

    @Test fun `saltar a otro punto no es un fallo`() {
        val r = reader(seal())
        Thread.currentThread().interrupt()
        assertThrows(InterruptedIOException::class.java) { r.read(0, ByteArray(1), 0, 1) }
        Thread.interrupted()
        assertNull(r.failure)
        assertArrayEquals(plain.copyOf(10), r.all(0, 10))
    }

    @Test fun `guarda poco en memoria`() {
        val big = pattern(ContentReader.CACHE + (3 shl 20))
        val r = reader(seal(content = big), size = big.size.toLong())
        assertArrayEquals(big, r.all(0, big.size))
        val field = ContentReader::class.java.getDeclaredField("blocks").apply { isAccessible = true }
        assertTrue((field.get(r) as Map<*, *>).values.sumOf { (it as ByteArray).size } <= ContentReader.CACHE)
    }

    @Test fun `la respuesta a un rango tiene que ser ese rango`() {
        checkRange(206, "bytes 10-19/100", 10, 10, 19, 100)
        val bad = listOf(
            Triple(200, null, 100L), Triple(200, "bytes 10-19/100", 10L), Triple(206, null, 10L), Triple(206, "bytes 0-9/100", 10L),
            Triple(206, "bytes 10-20/100", 11L), Triple(206, "bytes 10-19/200", 10L), Triple(206, "bytes 10-19/100", 11L), Triple(206, "bytes */100", 10L),
        )
        for ((status, range, length) in bad) {
            assertThrows("$status $range $length", Exception::class.java) { checkRange(status, range, length, 10, 19, 100) }
        }
    }
}
