package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.files.GrantStore
import io.github.marcosalcaraz.fersdrive.files.Grants
import io.github.marcosalcaraz.fersdrive.files.PhoneFiles
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.upload.ServiceCover
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.nio.channels.ClosedChannelException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** Lo que decide sobre permisos, registros, lecturas y servicio sin necesitar Android. */
class PhonePiecesTest {
    @get:Rule val tmp = TemporaryFolder()

    // --- Permisos ---------------------------------------------------------------------------

    private class Store : GrantStore {
        val uris = LinkedHashSet<String>()
        override fun held() = uris.toSet()
        override fun take(uri: String) = uris.add(uri)
        override fun drop(uri: String) {
            uris -= uri
        }
    }

    private val store = Store()

    /** Lo de dentro de una carpeta usa el permiso de la carpeta. */
    private val grants = Grants(store) { it.substringBefore('/') }

    @Test fun `un permiso se suelta solo si no lo usa ninguna cola`() {
        for (g in listOf("a", "b", "tree")) assertTrue(grants.keep(g))
        grants.sweep(grants.epoch, listOf(setOf("a"), setOf("tree/x")))
        assertEquals(setOf("a", "tree"), store.uris)
        // Una cola ilegible, o de una cuenta cerrada: no se suelta nada.
        grants.sweep(grants.epoch, listOf(emptySet(), null))
        assertEquals(setOf("a", "tree"), store.uris)
        grants.sweep(grants.epoch, emptyList())
        assertEquals(emptySet<String>(), store.uris)
    }

    @Test fun `lo elegido despues de mirar las colas no se suelta`() {
        val before = grants.epoch
        grants.keep("a")
        grants.sweep(before, listOf(emptySet()))
        assertEquals(setOf("a"), store.uris)
    }

    @Test fun `con demasiados permisos no se piden mas`() {
        repeat(Grants.MAX) { assertTrue(grants.keep("$it")) }
        assertFalse(grants.keep("uno mas"))
        assertTrue(grants.keep("0"))
        assertEquals(Grants.MAX, store.uris.size)
    }

    @Test fun `demasiados archivos se rechazan antes de tocar ninguno`() {
        var touched = 0
        val e = assertThrows(LoginError::class.java) {
            PhoneFiles.gather(List(PhoneFiles.MAX_FILES + 1) { it }) {
                touched++
                null
            }
        }
        assertEquals("too_many_files", e.code)
        assertEquals(0, touched)
        assertEquals(2, PhoneFiles.gather(listOf(1, 1, 2)) { null }.skipped)
    }

    // --- Colas guardadas --------------------------------------------------------------------

    private val id = "a".repeat(16)

    @Test fun `un guardado tardio no recrea la cola borrada`() {
        val q = SessionFiles(AccountFiles(File(tmp.root, "q")))
        val old = q.open(id)
        assertTrue(q.save(id, old, byteArrayOf(1)))
        q.forget(id)
        // Antes y después de que se borre.
        assertFalse(q.save(id, old, byteArrayOf(2)))
        val next = q.open(id)
        assertNull(q.load(id, next))
        q.purge(id)
        assertFalse(q.save(id, old, byteArrayOf(2)))
        assertEquals(emptySet<String>(), q.ids())
        assertNull(q.load(id, next))
    }

    @Test fun `borrar tarde no se lleva la cola de la sesion siguiente`() {
        val q = SessionFiles(AccountFiles(File(tmp.root, "q")))
        q.save(id, q.open(id), byteArrayOf(1))
        q.forget(id)
        val next = q.open(id)
        assertTrue(q.save(id, next, byteArrayOf(2)))
        q.purge(id)
        assertArrayEquals(byteArrayOf(2), q.load(id, next))
    }

    @Test fun `una cola que no se puede leer no parece vacia`() {
        val dir = File(tmp.root, "q")
        // Un directorio en su sitio: existe y no se lee.
        File(dir, id).mkdirs()
        val q = SessionFiles(AccountFiles(dir))
        assertThrows(IOException::class.java) { q.load(id, q.open(id)) }
        assertEquals(setOf(id), q.ids())
    }

    // --- Lecturas ---------------------------------------------------------------------------

    private fun <T> limited(w: Watch, limitMs: Long, block: () -> T): T = runBlocking {
        watched(CoroutineScope(Dispatchers.IO), Dispatchers.IO, Dispatchers.IO, w, limitMs, block)
    }

    /** Da un byte tras cada espera de [gate], o termina si se cierra. */
    private class Slow(val gate: () -> Unit) : InputStream() {
        val closed = CountDownLatch(1)
        override fun read(): Int = 1.also { gate() }
        override fun read(b: ByteArray, off: Int, len: Int): Int {
            if (closed.count == 0L) throw IOException("closed")
            gate()
            b[off] = 1
            return 1
        }
        override fun close() = closed.countDown()
    }

    @Test fun `una lectura parada se corta cerrandola desde fuera`() {
        val ended = CountDownLatch(1)
        lateinit var s: Slow
        s = Slow { s.closed.await() }
        val w = Watch()
        val e = assertThrows(SourceError::class.java) {
            limited(w, 100) {
                try {
                    PhoneFiles.StreamReader(w) { s }.read(0, ByteArray(10), 10)
                } finally {
                    ended.countDown()
                }
            }
        }
        assertEquals("source_stalled", e.code)
        assertTrue("el hilo queda libre", ended.await(5, TimeUnit.SECONDS))
    }

    @Test fun `una lectura lenta que avanza no se corta`() {
        val w = Watch()
        val buf = ByteArray(40)
        limited(w, 400) { PhoneFiles.StreamReader(w) { Slow { Thread.sleep(30) } }.read(0, buf, 40) }
        assertArrayEquals(ByteArray(40) { 1 }, buf)
        val slow = Slow { Thread.sleep(30) }
        assertEquals("source_gone", assertThrows(SourceError::class.java) { limited(w, 400) { PhoneFiles.StreamReader(w) { slow }.count(20) } }.code)
    }

    @Test fun `lo que se corta no se cierra dos veces`() {
        var closes = 0
        val s = object : InputStream() {
            override fun read() = 1
            override fun close() {
                closes++
            }
        }
        val w = Watch()
        val r = PhoneFiles.StreamReader(w) { s }
        r.read(0, ByteArray(1), 1)
        w.abort()
        r.close()
        assertEquals(1, closes)
    }

    @Test fun `leer cero bytes para siempre se corta`() {
        val zero = object : InputStream() {
            override fun read() = 0
            override fun read(b: ByteArray, off: Int, len: Int) = 0
        }
        val r = PhoneFiles.StreamReader(Watch()) { zero }
        assertEquals("source_stalled", assertThrows(SourceError::class.java) { r.read(0, ByteArray(5), 5) }.code)
        assertEquals("source_stalled", assertThrows(SourceError::class.java) { r.count(5) }.code)
    }

    @Test fun `un archivo se lee por posicion y cortarlo lo cierra`() {
        val f = tmp.newFile().apply { writeBytes(ByteArray(100) { it.toByte() }) }
        val w = Watch()
        val channel = RandomAccessFile(f, "r").channel
        val r = PhoneFiles.FileReader(channel, w)
        val buf = ByteArray(10)
        r.read(50, buf, 10)
        assertArrayEquals(ByteArray(10) { (50 + it).toByte() }, buf)
        assertTrue(r.endsAt(100))
        assertEquals("source_changed", assertThrows(SourceError::class.java) { r.read(95, buf, 10) }.code)
        w.abort()
        assertThrows(ClosedChannelException::class.java) { channel.size() }
        // Lo que se abra después de cortar se cierra en el acto.
        val late = Slow { }
        assertThrows(SourceError::class.java) { w.hold(late) }
        assertEquals(0, late.closed.count)
    }

    // --- Servicio ---------------------------------------------------------------------------

    @Test fun `sin servicio se pausa solo cuando la app no se ve`() {
        val c = ServiceCover()
        assertTrue(c.onRefused())
        c.onVisible()
        assertFalse(c.onRefused())
        assertTrue(c.onHidden())
        // A la vista un momento, sin llegar a arrancar.
        c.onVisible()
        assertTrue(c.onHidden())
        c.onVisible()
        c.onStarted()
        assertFalse(c.onHidden())
    }
}
