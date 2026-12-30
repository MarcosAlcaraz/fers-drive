package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.viewer.play
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread
import kotlin.coroutines.resume
import kotlin.coroutines.suspendCoroutine

@OptIn(ExperimentalCoroutinesApi::class)
class ViewerTest : WriteTestBase() {
    private fun TestScope.view(e: Explorer, id: Id): Viewer {
        e.view(e.ui.value.rows.first { it.id == id })
        pass(5)
        return e.viewer.value!!
    }
    private val Viewer.now get() = ui.value
    private val Viewer.code get() = (now.shown as? Shown.None)?.code
    private fun names(v: Viewer) = v.now.items.map { (it.name as NodeName.Known).name }
    private fun closed(r: ContentReader) = runCatching { r.read(0, ByteArray(1), 0, 1) }.isFailure

    /** VP8L de lado [w]. */
    private fun webp(w: Int = 20): ByteArray {
        fun le(v: Int, n: Int) = ByteArray(n) { (v ushr 8 * it).toByte() }
        val data = byteArrayOf(0x2f) + le(w - 1 or (w - 1 shl 14), 4) + ByteArray(7)
        return "RIFF".toByteArray() + le(data.size + 12, 4) + "WEBPVP8L".toByteArray() + le(data.size, 4) + data
    }

    @Test fun `recorre los archivos de la lista en su orden`() = runTest {
        drive.folder(Ids.root, "carpeta")
        val b = drive.file(Ids.root, "b.txt", "segundo".toByteArray())
        drive.file(Ids.root, "c.txt", "tercero".toByteArray())
        drive.file(Ids.root, "a.txt", "primero".toByteArray())
        val e = opened()
        val v = view(e, b)
        assertEquals(listOf("a.txt", "b.txt", "c.txt"), names(v))
        assertEquals(1, v.now.index)
        assertEquals("segundo", (v.now.shown as Shown.Text).doc.all())
        v.show(2)
        assertTrue(v.now.shown is Shown.Loading)
        pass(5)
        assertEquals("tercero", (v.now.shown as Shown.Text).doc.all())
        assertTrue(e.back())
        assertNull(e.viewer.value)
        assertTrue(e.isRoot)
        e.close()
    }

    @Test fun `primero la vista previa y luego el original, cada uno comprobado`() = runTest {
        val content = ByteArray(9000) { it.toByte() }
        val f = drive.file(Ids.root, "a.jpg", content, "image/jpeg")
        drive.illustrate(f, webp(), DerivativeKind.PREVIEW)
        val gate = CompletableDeferred<Unit>()
        host.decoded = { _, derivative ->
            if (!derivative) gate.await()
            FakePicture(if (derivative) 1 else 2)
        }
        val e = opened()
        val v = view(e, f)
        assertEquals(1, v.now.poster!!.width)
        assertTrue(v.now.shown is Shown.Loading)
        gate.complete(Unit)
        pass(5)
        val s = v.now.shown as Shown.Image
        assertEquals(2, s.picture.width)
        assertFalse(s.reduced)
        assertArrayEquals(content, host.decoders.single().images.last().first)
        assertTrue("sin animación, el proceso sobra", host.decoders.single().closed)
        e.close()
    }

    @Test fun `una animacion conserva su proceso hasta que se deja de ver`() = runTest {
        val f = drive.file(Ids.root, "a.gif")
        host.decoded = { _, _ -> FakePicture(animated = true) }
        val e = opened()
        view(e, f)
        assertFalse(host.decoders.single().closed)
        e.closeViewer()
        assertTrue(host.decoders.single().closed)
        e.close()
    }

    @Test fun `nada alterado llega al decodificador ni a la pantalla`() = runTest {
        val content = ByteArray(9000) { it.toByte() }
        val photo = drive.file(Ids.root, "a.jpg", content)
        val text = drive.file(Ids.root, "b.txt", content)
        for (f in listOf(photo, text)) drive.blobs.getValue(drive.versionOf(f)).let { it[8000] = (it[8000] + 1).toByte() }
        val e = opened()
        val v = view(e, photo)
        assertEquals("damaged", v.code)
        assertTrue(host.decoders.all { it.images.isEmpty() && it.closed })
        v.show(1)
        pass(5)
        assertEquals("damaged", v.code)
        e.close()
    }

    @Test fun `una vista previa alterada no se decodifica`() = runTest {
        val f = drive.file(Ids.root, "a.svg", "<svg/>".toByteArray())
        drive.illustrate(f, webp(), DerivativeKind.PREVIEW)
        drive.derivatives.values.single().let { it[it.size - 1] = (it[it.size - 1] + 1).toByte() }
        val e = opened()
        val v = view(e, f)
        assertEquals("type", v.code)
        assertTrue(host.decoders.all { it.images.isEmpty() })
        e.close()
    }

    @Test fun `un svg nunca se decodifica, solo su vista previa`() = runTest {
        val f = drive.file(Ids.root, "a.svg", "<svg onload='x()'/>".toByteArray(), "image/svg+xml")
        drive.illustrate(f, webp(), DerivativeKind.PREVIEW)
        val e = opened()
        val v = view(e, f)
        assertTrue((v.now.shown as Shown.Image).reduced)
        assertTrue(host.decoders.flatMap { it.images }.all { it.second })
        assertTrue("ni se baja", drive.ranges.isEmpty())
        e.close()
    }

    @Test fun `lo que pasa del tope ni se baja`() = runTest {
        val f = drive.file(Ids.root, "a.txt", ByteArray((1 shl 20) + 1), chunkLog2 = 20)
        val e = opened()
        val v = view(e, f)
        assertEquals("size", v.code)
        assertEquals((1L shl 20) + 1, v.now.size)
        assertFalse((v.now.shown as Shown.None).retry)
        assertTrue(drive.ranges.isEmpty() && drive.asked.isEmpty())
        e.close()
    }

    @Test fun `si el original no se puede, la vista previa con su aviso`() = runTest {
        val f = drive.file(Ids.root, "a.jpg")
        drive.illustrate(f, webp(), DerivativeKind.PREVIEW)
        val g = drive.file(Ids.root, "b.jpg")
        host.decoded = { _, derivative -> if (derivative) FakePicture() else throw DecodeError("too_large") }
        val e = opened()
        val v = view(e, f)
        assertTrue((v.now.shown as Shown.Image).reduced)
        v.show(v.now.items.indexOfFirst { it.id == g })
        pass(5)
        assertEquals("size", v.code)
        host.decoded = { _, _ -> throw DecodeError("damaged") }
        v.show(0)
        pass(5)
        assertEquals("undecodable", v.code)
        e.close()
    }

    @Test fun `un proceso que muere con la vista previa no impide el original`() = runTest {
        val f = drive.file(Ids.root, "a.jpg")
        drive.illustrate(f, webp(), DerivativeKind.PREVIEW)
        host.decoded = { _, derivative -> if (derivative) throw DecodeError("gone") else FakePicture() }
        val e = opened()
        val v = view(e, f)
        assertFalse((v.now.shown as Shown.Image).reduced)
        assertEquals(2, host.decoders.size)
        assertTrue(host.decoders.all { it.closed })
        e.close()
    }

    @Test fun `un video se lee por partes y sigue tras un corte`() = runTest {
        val content = ByteArray(3_000_000) { (it * 7).toByte() }
        val f = drive.file(Ids.root, "a.mp4", content, "video/mp4", chunkLog2 = 16)
        val e = opened()
        val v = view(e, f)
        val p = host.playbacks.single()
        assertTrue(p.video)
        val out = ByteArray(1000)
        assertTrue(p.reader.read(2_500_000, out, 0, 1000) > 0)
        assertEquals(content[2_500_000], out[0])
        assertTrue("no se baja entero", drive.asked.sumOf { it.last - it.first + 1 } < 1_300_000 && drive.ranges.isEmpty())
        p.position = 5000
        p.listener.interrupted(IOException())
        pass(5)
        assertEquals(1, p.resumed)
        p.listener.interrupted(IOException())
        pass(5)
        assertEquals(2, p.resumed)
        assertTrue(v.now.shown is Shown.Media)
        p.listener.interrupted(IOException())
        pass(5)
        assertEquals("network", v.code)
        assertTrue(p.released && closed(p.reader))
        v.retry()
        pass(5)
        assertEquals("sigue donde iba", 5000, host.playbacks.last().start)
        assertTrue(v.now.shown is Shown.Media)
        e.close()
        pass(5)
        assertTrue(host.playbacks.last().released && closed(host.playbacks.last().reader))
    }

    @Test fun `un plazo agotado tambien se recupera donde iba`() = runTest {
        val f = drive.file(Ids.root, "a.mp4", ByteArray(10_000))
        val e = opened()
        val v = view(e, f)
        val p = host.playbacks.single()
        p.position = 7000
        val drop = drive.onRange
        drive.onRange = { _, _, _ -> throw java.net.SocketTimeoutException() }
        val late = ContentReader(io.github.marcosalcaraz.fersdrive.crypto.ContentKeys(ByteArray(32), Ids.blob, 12), drive.blobs.getValue(drive.versionOf(f)).size.toLong(), 10_000, pause = {}) { a, b -> drive.range(drive.versionOf(f), a, b, 0) }
        val error = assertThrows(io.github.marcosalcaraz.fersdrive.viewer.ContentError::class.java) { late.play(0, ByteArray(1), 0, 1) }
        drive.onRange = drop
        p.listener.interrupted(io.github.marcosalcaraz.fersdrive.viewer.contentError(RuntimeException(error))!!.cause)
        pass(5)
        assertEquals(1, p.resumed)
        assertEquals(7000, p.position)
        assertTrue(v.now.shown is Shown.Media && !p.released)
        e.close()
    }

    @Test fun `al cerrar se corta la lectura antes de soltar el reproductor`() {
        val f = drive.file(Ids.root, "a.mp4", ByteArray(10_000))
        host.remember()
        val main = java.util.concurrent.Executors.newSingleThreadExecutor()
        val scope = kotlinx.coroutines.CoroutineScope(main.asCoroutineDispatcher() + kotlinx.coroutines.Job())
        fun <T> onMain(block: () -> T): T = main.submit(java.util.concurrent.Callable(block)).get(20, TimeUnit.SECONDS)
        fun until(what: () -> Boolean) {
            val end = System.nanoTime() + 10_000_000_000
            while (!onMain(what)) {
                assertTrue("no llega", System.nanoTime() < end)
                Thread.sleep(10)
            }
        }
        try {
            val e = onMain { Explorer(host, "full", drive, scope, Dispatchers.IO, Dispatchers.IO.limitedParallelism(1)).also { it.open() } }
            until { e.ui.value.rows.isNotEmpty() && e.ui.value.synced }
            onMain { e.view(e.ui.value.rows.first { it.id == f }) }
            until { host.playbacks.isNotEmpty() }
            val p = host.playbacks.single()
            // El servidor acepta la petición y no contesta nunca.
            drive.stuck = CountDownLatch(1)
            val loading = thread { runCatching { p.reader.read(0, ByteArray(1), 0, 1) } }
            assertTrue(drive.stuckStarted.await(5, TimeUnit.SECONDS))
            var waited = true
            // Como soltar ExoPlayer: espera a su hilo de carga.
            p.onRelease = {
                loading.join(5000)
                waited = loading.isAlive
            }
            onMain { e.closeViewer() }
            assertFalse("se esperó a una lectura sin cortar", waited)
            assertTrue(p.released)
            until { closed(p.reader) }
            onMain { e.close() }
        } finally {
            scope.cancel()
            main.shutdown()
        }
    }

    // --- Permiso retirado ------------------------------------------------------------------

    @Test fun `si dejan de compartirlo se cierra al enterarse`() = runTest {
        val ana = drive.Person(Ids.user2, "ana")
        val team = drive.folder(ana.root, "Equipo")
        val video = drive.file(team, "a.mp4", ByteArray(10_000))
        drive.illustrate(video, webp(), DerivativeKind.PREVIEW)
        drive.accept(ana)
        val s = drive.share(ana, team)
        val e = opened()
        e.openSection(Section.SHARED)
        settle()
        e.openFolder(team)
        settle()
        val v = view(e, video)
        val p = host.playbacks.single()
        assertTrue(v.now.shown is Shown.Media && v.now.poster != null && !closed(p.reader))
        // Sigue sonando con lo que ya tiene: ninguna lectura falla.
        drive.shares.remove(s.id)
        e.pull()
        settle()
        assertNull(e.viewer.value)
        assertTrue(p.released && closed(p.reader) && host.decoders.all { it.closed })
        assertTrue(v.now.poster == null && v.now.shown is Shown.Loading)
        e.close()
    }

    @Test fun `un error de permiso al leer para la reproduccion sin gastar el bufer`() = runTest {
        val f = drive.file(Ids.root, "a.mp4", ByteArray(10_000))
        drive.illustrate(f, webp(), DerivativeKind.PREVIEW)
        val e = opened()
        val v = view(e, f)
        val p = host.playbacks.single()
        assertNotNull(v.now.poster)
        drive.onRange = { _, _, _ -> throw io.github.marcosalcaraz.fersdrive.login.LoginError("not_found", status = 404) }
        // El reproductor aún no dice nada: tiene segundos de sobra en su búfer.
        runCatching { p.reader.read(0, ByteArray(1), 0, 1) }
        settle()
        assertEquals("not_found", v.code)
        assertNull(v.now.poster)
        assertTrue(p.released && closed(p.reader))
        // Lo que falle después por haberlo cerrado no cambia el motivo.
        p.listener.interrupted(Cancelled())
        settle()
        assertEquals("not_found", v.code)
        e.close()
    }

    @Test fun `un trozo alterado para el video sin insistir`() = runTest {
        val f = drive.file(Ids.root, "a.mp4", ByteArray(10_000))
        val e = opened()
        val v = view(e, f)
        val p = host.playbacks.single()
        drive.onRange = { data, from, to -> data.copyOfRange(from.toInt(), to.toInt() + 1).also { it[it.size - 1] = (it[it.size - 1] + 1).toByte() } }
        val error = assertThrows(Exception::class.java) { p.reader.read(9000, ByteArray(10), 0, 10) }
        p.listener.interrupted(error)
        pass(5)
        assertEquals("damaged", v.code)
        assertEquals(0, p.resumed)
        e.close()
    }

    @Test fun `tras un corte sigue la version con la que empezo, o se cierra`() = runTest {
        val old = ByteArray(10_000) { 1 }
        val new = ByteArray(12_000) { 2 }
        val f = drive.file(Ids.root, "a.mp4", old)
        val e = opened()
        val v = view(e, f)
        val p = host.playbacks.single()
        fun first(r: ContentReader) = ByteArray(1).also { r.read(0, it, 0, 1) }[0].toInt()
        // Otro dispositivo sube otra versión durante el corte: sigue la de antes.
        drive.edit(f, new)
        p.listener.interrupted(IOException())
        pass(5)
        assertEquals(1, p.resumed)
        assertEquals(1, first(p.reader))
        assertEquals(10_000L, p.reader.size)
        // Y si la de antes ya no existe, no se da por buena mirando la nueva.
        drive.older.clear()
        p.position = 5000
        p.listener.interrupted(IOException())
        pass(5)
        assertEquals(1, p.resumed)
        assertEquals("version_gone", v.code)
        assertTrue(p.released && closed(p.reader))
        v.retry()
        pass(5)
        val q = host.playbacks.last()
        assertTrue(q !== p)
        assertEquals(12_000L, q.reader.size)
        assertEquals(2, first(q.reader))
        e.close()
    }

    @Test fun `al seguir se comprueba que el archivo se puede abrir`() = runTest {
        val f = drive.file(Ids.root, "a.mp4", ByteArray(10_000))
        val e = opened()
        val v = view(e, f)
        val p = host.playbacks.single()
        drive.onCall = { if (it.endsWith("/versions")) io.github.marcosalcaraz.fersdrive.login.FakeServer.error(404, "not_found") else null }
        p.listener.interrupted(IOException())
        pass(5)
        assertEquals(0, p.resumed)
        assertEquals("not_found", v.code)
        assertTrue(p.released)
        e.close()
    }

    @Test fun `un formato que no se admite se dice`() = runTest {
        val f = drive.file(Ids.root, "a.avi", ByteArray(100))
        val e = opened()
        val v = view(e, f)
        host.playbacks.single().listener.unsupported()
        assertEquals("unsupported", v.code)
        assertFalse((v.now.shown as Shown.None).retry)
        e.close()
    }

    @Test fun `un pdf se abre por partes y sus fallos se explican`() = runTest {
        val f = drive.file(Ids.root, "a.pdf", ByteArray(10_000))
        var reader: ContentReader? = null
        var broken: Exception? = null
        host.pdf = {
            reader = it
            object : PdfPages {
                override val count = 3
                override val ratio = 0.7f
                override suspend fun page(index: Int, width: Int): Picture = broken?.let { e -> throw e } ?: FakePicture(width, 10)
            }
        }
        val e = opened()
        val v = view(e, f)
        val pages = (v.now.shown as Shown.Pdf).pages
        assertEquals(500, v.page(pages, 1, 500)!!.width)
        assertFalse(host.decoders.single().closed)
        broken = IOException()
        assertNull(v.page(pages, 2, 500))
        pass(5)
        assertEquals("network", v.code)
        assertTrue(host.decoders.single().closed && closed(reader!!))
        host.pdf = { throw DecodeError("password") }
        v.retry()
        pass(5)
        assertEquals("password", v.code)
        e.close()
    }

    @Test fun `bloquear o perder la sesion cierra y borra`() = runTest {
        val f = drive.file(Ids.root, "a.mp4", ByteArray(10_000))
        val e = opened()
        val v = view(e, f)
        val p = host.playbacks.single()
        e.closeViewer()
        pass(5)
        assertNull(e.viewer.value)
        assertTrue(p.released && closed(p.reader))
        assertTrue("quien lo tenga a mano no ve nada", v.now.shown is Shown.Loading && v.now.poster == null)
        host.locked = true
        e.view(e.ui.value.rows.first())
        assertNull("bloqueada no se abre", e.viewer.value)
        host.locked = false

        view(e, f)
        val q = host.playbacks.last()
        drive.revoked = true
        q.listener.interrupted(IOException())
        pass(5)
        assertEquals(1, host.lost)
        assertNull(e.viewer.value)
        assertTrue(q.released && closed(q.reader))
    }

    @Test fun `lo que se cierra a medias no se ensena despues`() = runTest {
        val f = drive.file(Ids.root, "a.jpg")
        val g = drive.file(Ids.root, "b.txt", "texto".toByteArray())
        // Como una lectura del otro proceso: acaba aunque ya nadie la espere.
        var finish = {}
        host.decoded = { _, _ -> suspendCoroutine { c -> finish = { c.resume(FakePicture()) } } }
        val e = opened()
        val v = view(e, f)
        v.show(v.now.items.indexOfFirst { it.id == g })
        pass(5)
        finish()
        pass(5)
        assertTrue(v.now.shown is Shown.Text)
        assertNull(v.now.poster)
        e.close()
    }

    @Test fun `sin conexion se dice, y al volver se abre solo`() = runTest {
        val f = drive.file(Ids.root, "a.txt", "hola".toByteArray())
        opened().close()
        pass(5)
        drive.offline = true
        val e = opened()
        assertFalse(e.ui.value.synced)
        val v = view(e, f)
        assertEquals("network", v.code)
        assertTrue("sin saber cuál es la vigente no se pide", drive.calls.none { it.endsWith("/versions") })
        drive.offline = false
        e.refresh()
        pass(5)
        assertEquals("hola", (v.now.shown as Shown.Text).doc.all())
        e.close()
    }

    @Test fun `sigue los cambios de la lista sin perder el sitio`() = runTest {
        val a = drive.file(Ids.root, "a.txt", "a".toByteArray())
        val b = drive.file(Ids.root, "b.txt", "b".toByteArray())
        val c = drive.file(Ids.root, "c.txt", "c".toByteArray())
        val e = opened()
        val v = view(e, b)
        // Otro nombre: mismo sitio y mismo contenido, sin volver a abrirlo.
        val shown = v.now.shown
        drive.put(b, Ids.root, "z.txt", false)
        drive.nodes.getValue(b).put("cipherBytes", 1)
        e.pull()
        pass(5)
        assertEquals(listOf("a.txt", "z.txt", "c.txt"), names(v))
        assertTrue(shown === v.now.shown)
        // Editado en otro sitio: lo de ahora.
        drive.edit(b, "nuevo".toByteArray())
        e.pull()
        pass(5)
        assertEquals("nuevo", (v.now.shown as Shown.Text).doc.all())
        // A la papelera: el siguiente.
        e.changes.trash(listOf(b), "z.txt")
        pass(5)
        assertEquals(c, v.now.row.id)
        assertEquals("c", (v.now.shown as Shown.Text).doc.all())
        drive.purge(c)
        e.pull()
        pass(5)
        assertEquals(a, v.now.row.id)
        drive.purge(a)
        e.pull()
        pass(5)
        assertNull("no queda nada", e.viewer.value)
        e.close()
    }

    @Test fun `atras sale primero de la pantalla completa`() = runTest {
        val f = drive.file(Ids.root, "a.txt")
        val e = opened()
        val v = view(e, f)
        v.setFullscreen(true)
        assertTrue(e.back())
        assertFalse(v.now.fullscreen)
        assertNotNull(e.viewer.value)
        assertTrue(e.back())
        assertNull(e.viewer.value)
        assertFalse(e.back())
        e.close()
    }

    @Test fun `lo que se ve queda en recientes`() = runTest {
        val f = drive.file(Ids.root, "a.txt")
        val e = opened()
        pass(5)
        assertNull(host.recents)
        view(e, f)
        assertNotNull(host.recents)
        e.close()
    }
}
