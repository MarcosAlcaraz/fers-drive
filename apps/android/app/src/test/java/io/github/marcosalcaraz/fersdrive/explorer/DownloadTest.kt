package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.encryptStream
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.login.LoginError
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

class DownloadTest : CryptoTestBase() {
    private val plain = pattern(30_000)
    private val keys = ContentKeys(randomBytes(32), Ids.blob, 12)
    private val blob = ByteArrayOutputStream().also { encryptStream(keys, ByteArrayInputStream(plain), it) }.toByteArray()
    private val sink = FakeSink(SaveMode.DOWNLOAD, "f", "")
    private val publication = Publication()
    private val froms = ArrayList<Long>()
    private val pauses = ArrayList<Long>()

    /** Sirve [blob] y corta cada respuesta tras `cut` bytes. */
    private fun stream(cut: (Int) -> Int?) = BlobStream(blob.size.toLong(), pauses::add) { from ->
        froms += from
        val end = cut(froms.size)?.let { minOf(blob.size, from.toInt() + it) } ?: blob.size
        if (end == from.toInt()) throw IOException("sin red")
        object : BlobResponse {
            override val input: InputStream = ByteArrayInputStream(blob, from.toInt(), end - from.toInt())
            override fun close() = Unit
        }
    }

    private fun run(s: BlobStream) = download(keys, s, blob.size.toLong(), plain.size.toLong(), sink, publication) {}

    @Test fun `sigue desde el ultimo byte tras cada corte`() {
        run(stream { if (it < 4) 7001 else null })
        assertArrayEquals(plain, sink.out!!.toByteArray())
        assertTrue(sink.committed)
        assertEquals(listOf(0L, 7001L, 14002L, 21003L), froms)
        // Con avance de por medio, la espera no crece.
        assertEquals(listOf(1000L, 1000L, 1000L), pauses)
    }

    @Test fun `se rinde tras varios cortes seguidos`() {
        assertThrows(IOException::class.java) { run(stream { if (it == 1) 9000 else 0 }) }
        assertEquals(6, froms.size)
        assertTrue(sink.aborted)
        assertNull(sink.out)
    }

    @Test fun `una respuesta de error del servidor no se reintenta`() {
        val s = BlobStream(blob.size.toLong(), pauses::add) { throw LoginError("http_error", status = 404) }
        assertThrows(LoginError::class.java) { run(s) }
        assertTrue(pauses.isEmpty())
    }

    @Test fun `con la cabecera mala no se crea el destino`() {
        blob[40] = (blob[40].toInt() xor 1).toByte()
        assertThrows(CryptoError::class.java) { run(stream { null }) }
        assertNull(sink.out)
        assertTrue(sink.aborted)
    }

    @Test fun `cancelar corta y borra`() {
        lateinit var s: BlobStream
        s = stream { 7001 }
        assertThrows(Cancelled::class.java) {
            download(keys, s, blob.size.toLong(), plain.size.toLong(), sink, publication) { if (it > 8000) s.cancel() }
        }
        assertTrue(sink.aborted)
    }

    @Test fun `cancelar corta tambien mientras conecta o espera para insistir`() {
        for (opening in listOf(true, false)) {
            val waiting = CountDownLatch(1)
            val cut = CountDownLatch(1)
            val s = BlobStream(blob.size.toLong()) {
                object : BlobResponse {
                    override val input: InputStream get() {
                        waiting.countDown()
                        if (opening) cut.await(10, TimeUnit.SECONDS)
                        throw IOException("sin red")
                    }
                    override fun close() {
                        // Sin conexión, lo que queda es la pausa: a la tercera, de cuatro segundos.
                        cut.countDown()
                    }
                }
            }
            var error: Throwable? = null
            val t = thread { error = runCatching { run(s) }.exceptionOrNull() }
            assertTrue(waiting.await(5, TimeUnit.SECONDS))
            if (!opening) Thread.sleep(3500)
            val from = System.nanoTime()
            s.cancel()
            t.join(8000)
            assertTrue("$opening", !t.isAlive && error is Cancelled)
            assertTrue("$opening", (System.nanoTime() - from) / 1_000_000 < 2000)
        }
    }

    @Test fun `un archivo vacio tambien se crea`() {
        val empty = ByteArrayOutputStream().also { encryptStream(keys, ByteArrayInputStream(ByteArray(0)), it) }.toByteArray()
        val s = BlobStream(empty.size.toLong(), pauses::add) {
            object : BlobResponse {
                override val input: InputStream = ByteArrayInputStream(empty)
                override fun close() = Unit
            }
        }
        download(keys, s, empty.size.toLong(), 0, sink, publication) {}
        assertEquals(0, sink.out!!.size())
        assertTrue(sink.committed)
    }

    @Test fun `cancelar con todo escrito no publica`() {
        sink.onClose = { assertTrue(publication.cancel()) }
        assertThrows(Cancelled::class.java) { run(stream { null }) }
        assertFalse(sink.committed)
        assertTrue(sink.aborted)
        assertFalse(publication.published)
    }

    @Test fun `publicandose ya no se cancela`() {
        sink.onCommit = { assertFalse(publication.cancel()) }
        run(stream { null })
        assertTrue(sink.committed)
        assertFalse(sink.aborted)
        assertTrue(publication.published)
        assertFalse(publication.cancel())
    }

    @Test fun `cancelar y publicar a la vez, gana uno`() {
        repeat(500) {
            val p = Publication()
            val start = CyclicBarrier(2)
            var accepted = false
            var committed = false
            val other = thread {
                start.await()
                accepted = p.cancel()
            }
            start.await()
            try {
                p.publish { committed = true }
            } catch (_: Cancelled) {
            }
            other.join()
            assertTrue(accepted != committed)
        }
    }
}
