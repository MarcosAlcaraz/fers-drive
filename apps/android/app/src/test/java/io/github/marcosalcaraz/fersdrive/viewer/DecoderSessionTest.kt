package io.github.marcosalcaraz.fersdrive.viewer

import io.github.marcosalcaraz.fersdrive.explorer.DecodeError
import io.github.marcosalcaraz.fersdrive.explorer.FileSink
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.async
import kotlinx.coroutines.cancelAndJoin
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong
import kotlin.concurrent.thread

/** La vida del proceso que decodifica, con un servicio falso que no lee, no contesta, no muere o muere a mitad. */
@OptIn(ExperimentalCoroutinesApi::class)
class DecoderSessionTest {
    /** Reloj de las tuberías: esperar en una que no se mueve lo adelanta. */
    private val now = AtomicLong()

    /** Tubería en la app. [real]: espera de verdad, para probar con hilos. */
    private inner class End(val real: Boolean = false) : PipeEnd {
        val sent = ByteArrayOutputStream()
        private val got = ByteArrayOutputStream()
        private var at = 0
        var reads = true
        @Volatile var ended = false
        @Volatile var closed = false
        @Volatile var using = false
        val waiting = CountDownLatch(1)
        var onWait: () -> Unit = {}

        @Synchronized fun answer(block: DecoderOutput.() -> Unit) = DecoderOutput(got).block()

        @Synchronized private fun any() = at < got.size() || ended

        /** Para escribir hay sitio si el otro lado lee. */
        private fun can() = if (this === body) reads || ended else any()

        override fun ready(ms: Int): Boolean {
            check(!closed) { "se usa cerrada" }
            using = true
            waiting.countDown()
            onWait()
            try {
                if (can()) return true
                if (real) Thread.sleep(5)
                now.addAndGet(ms.toLong())
                return can()
            } finally {
                using = false
            }
        }

        @Synchronized override fun read(b: ByteArray, off: Int, len: Int): Int {
            val n = minOf(len, got.size() - at)
            if (n == 0) return -1
            got.toByteArray().copyInto(b, off, at, at + n)
            at += n
            return n
        }

        override fun write(b: ByteArray, off: Int, len: Int) {
            assertTrue("cabe en la tubería", len <= PipeEnd.BLOCK)
            if (ended) throw java.io.IOException("EPIPE")
            sent.write(b, off, len)
        }

        override fun close() {
            assertFalse("cerrada mientras se usa", using)
            closed = true
        }
    }

    private lateinit var body: End

    private inner class Host : DecoderHost<String> {
        val log = ArrayList<String>()
        var session: DecoderSession<String>? = null
        var binds = true
        var connects = true

        /** Muere al pedírselo; si no, cuando se llame a [dead]. */
        var obeys = true
        var dead: () -> Unit = {}
        var real = false
        val answers = ArrayList<End>()
        var onSend: (Request, End) -> Unit = { _, _ -> }

        override fun bind(): Boolean {
            log += "bind"
            if (connects) session!!.connected("p")
            return binds
        }
        override fun unbind() {
            // Como Android.
            require("bind" in log) { "Service not registered" }
            log += "unbind"
        }
        override fun kill(b: String, dead: () -> Unit) {
            log += "kill"
            this.dead = dead
            if (obeys) dead()
        }
        override fun send(b: String, request: Request): Pipes {
            log += "send"
            val a = End(real).also { answers += it }
            body = End(real)
            onSend(request, a)
            return Pipes(a, body.takeIf { request is Request.Image })
        }
    }

    private fun TestScope.session(h: Host = Host(), dying: Dying? = null) =
        DecoderSession(h, dying, StandardTestDispatcher(testScheduler), now::get).also { h.session = it }
    private fun live(h: Host = Host()) = DecoderSession(h.apply { real = true }, null, Dispatchers.IO, now::get).also { h.session = it }

    private suspend fun code(block: suspend () -> Unit): String? = try {
        block()
        null
    } catch (e: DecodeError) {
        e.code
    }

    private suspend fun DecoderSession<String>.image(fill: suspend (FileSink) -> Unit = { s -> s.open().write(ByteArray(10_000)); s.commit() }) =
        picture(Request.Image(10_000, false), 100, 10_000, fill) { head, input, frames ->
            input.pixels(head) { _, _, _ -> }
            frames
        }
    private suspend fun DecoderSession<String>.page() = picture(Request.Page(0, 10), 100, 10_000) { head, input, _ -> input.pixels(head) { _, _, _ -> } }

    private fun DecoderOutput.frame(w: Int = 10, h: Int = 10) = pixels(w, h) { _, _, _ -> }
    private fun DecoderOutput.whole(animated: Boolean = false) {
        head(10, 10, animated)
        frame()
    }

    @Test fun `lo normal`() = runTest {
        val h = Host()
        val s = session(h)
        h.onSend = { _, a -> a.answer { whole() } }
        assertNull(s.image())
        assertEquals(10_001, body.sent.size())
        assertEquals(DecoderWire.COMMIT, body.sent.toByteArray().last().toInt())
        assertTrue(body.closed && h.answers.single().closed)
        s.close()
        s.close()
        assertEquals(listOf("bind", "send", "unbind", "kill"), h.log)
        assertEquals("gone", code { s.image() })
    }

    // --- El plazo (B1) ---------------------------------------------------------------------

    @Test fun `un proceso que no lee el archivo muere a su plazo`() = runTest {
        val h = Host()
        val s = session(h)
        h.onSend = { _, _ -> body.reads = false }
        assertEquals("timeout", code { s.image() })
        assertEquals(DecoderSession.LIMIT_MS, now.get())
        assertTrue("kill" in h.log && body.closed && h.answers.single().closed)
    }

    @Test fun `el plazo es uno para leer y contestar`() = runTest {
        val h = Host()
        val s = session(h)
        h.onSend = { _, _ -> body.onWait = { now.addAndGet(5000) } }
        // Tres bloques, a cinco segundos cada uno, y luego no contesta.
        assertEquals("timeout", code { s.image() })
        assertTrue("${now.get()}", now.get() <= DecoderSession.LIMIT_MS + Budget.SLICE)
        assertTrue("kill" in h.log)
    }

    @Test fun `una red lenta no gasta el plazo del decodificador`() = runTest {
        val h = Host()
        val s = session(h)
        h.onSend = { _, a -> a.answer { whole() } }
        assertNull(code {
            s.image { sink ->
                val out = sink.open()
                repeat(10) {
                    now.addAndGet(30_000)
                    out.write(ByteArray(1000))
                }
                sink.commit()
            }
        })
        assertFalse("kill" in h.log)
    }

    @Test fun `las lecturas de un pdf por la red tampoco, pero no sin fin`() = runTest {
        for ((wait, result) in listOf(60_000L to null, Budget.MAX_NETWORK to "timeout")) {
            val h = Host()
            val s = session(h)
            h.onSend = { _, a ->
                a.onWait = {
                    a.onWait = {}
                    s.network.during { now.addAndGet(wait) }
                    a.answer { pdf(3, 10, 10) }
                }
            }
            assertEquals(result, code { s.ask(Request.Pdf(0)) { input, _ -> input.pdf() } })
        }
    }

    @Test fun `si muere a mitad se sabe enseguida`() = runTest {
        val h = Host()
        val s = session(h)
        h.onSend = { _, a ->
            a.answer { head(10, 10, false) }
            a.ended = true
        }
        assertEquals("gone", code { s.image() })
        assertEquals(0, now.get())
        h.onSend = { _, _ -> body.ended = true }
        assertEquals("gone", code { s.image() })
        assertTrue(h.answers.all { it.closed } && body.closed)
    }

    @Test fun `cerrar suelta a quien espera, escribiendo o leyendo, y cierra el que esperaba`() = runTest {
        for (writing in listOf(true, false)) withContext(Dispatchers.Default.limitedParallelism(1)) {
            val h = Host()
            val s = live(h)
            h.onSend = { _, _ -> body.reads = !writing }
            val job = launch { assertEquals("gone", code { s.image { sink -> withContext(Dispatchers.IO) { sink.open().write(ByteArray(10)); sink.commit() } } }) }
            while (h.answers.isEmpty()) kotlinx.coroutines.yield()
            val end = if (writing) body else h.answers.single()
            withContext(Dispatchers.IO) { assertTrue(end.waiting.await(5, TimeUnit.SECONDS)) }
            s.close()
            withTimeout(5000) { job.join() }
            assertTrue(body.closed && h.answers.single().closed)
            assertTrue("kill" in h.log)
        }
    }

    // --- Pedirlo y soltarlo (B2, B5) -------------------------------------------------------

    @Test fun `cerrar mientras muere el anterior no suelta lo que no se pidio`() = runTest {
        val dying = Dying(DecoderSession.DEATH_MS)
        val first = Host().apply { obeys = false; onSend = { _, a -> a.answer { whole() } } }
        session(first, dying).run {
            image()
            close()
        }
        val h = Host()
        val s = session(h, dying)
        val job = async { code { s.image() } }
        testScheduler.runCurrent()
        assertEquals(DecoderSession.State.WAITING, s.state)
        s.close()
        first.dead()
        assertEquals("gone", job.await())
        assertEquals(emptyList<String>(), h.log)
        // Cerrado sin haber pedido nada, tampoco.
        session(h, dying).close()
        assertEquals(emptyList<String>(), h.log)
    }

    @Test fun `si contesta despues de cerrar muere sin recibir nada`() = runTest {
        val h = Host().apply { connects = false }
        val s = session(h)
        val job = async { code { s.image() } }
        testScheduler.runCurrent()
        s.close()
        s.connected("p")
        assertEquals("gone", job.await())
        assertEquals(listOf("bind", "unbind", "kill"), h.log)
    }

    @Test fun `si no hay proceso se dice`() = runTest {
        val no = Host().apply { binds = false; connects = false }
        val s = session(no)
        assertEquals("gone", code { s.image() })
        s.close()
        assertEquals(listOf("bind", "unbind"), no.log)
        assertEquals("gone", code { session(Host().apply { connects = false }).image() })
    }

    @Test fun `sin saber que el anterior murio no se manda otro archivo, y luego si`() = runTest {
        val dying = Dying(DecoderSession.DEATH_MS)
        val first = Host().apply { obeys = false; onSend = { _, a -> a.answer { whole() } } }
        session(first, dying).run {
            image()
            close()
        }
        repeat(3) {
            val h = Host()
            assertEquals("gone", code { session(h, dying).image() })
            assertEquals(emptyList<String>(), h.log)
        }
        // Se volvió a pedir cada vez: aunque el primer aviso se perdiera, el siguiente vale.
        assertEquals(4, first.log.count { it == "kill" })
        first.obeys = true
        val h = Host().apply { onSend = { _, a -> a.answer { whole() } } }
        assertNull(code { session(h, dying).image() })
        assertEquals(listOf("bind", "send"), h.log)
    }

    @Test fun `quien deja de esperar no impide que otro lo pida`() = runTest {
        val dying = Dying(DecoderSession.DEATH_MS)
        val first = Host().apply { obeys = false; onSend = { _, a -> a.answer { whole() } } }
        session(first, dying).run {
            image()
            close()
        }
        val h = Host().apply { onSend = { _, a -> a.answer { whole() } } }
        val s = session(h, dying)
        val gone = launch { s.page() }
        testScheduler.runCurrent()
        gone.cancelAndJoin()
        val next = async { code { s.page() } }
        testScheduler.runCurrent()
        first.dead()
        assertNull(next.await())
        assertEquals(1, h.log.count { it == "bind" })
    }

    // --- Fotogramas (B3) -------------------------------------------------------------------

    @Test fun `un fotograma que no llega acaba, pero uno lento se espera`() = runTest {
        val h = Host()
        val s = session(h)
        h.onSend = { _, a -> a.answer { whole(animated = true) } }
        val frames = s.image()!!
        val a = h.answers.single()
        assertFalse(a.closed)
        a.onWait = {
            if (now.get() >= DecoderWire.MAX_FRAME_MS) {
                a.onWait = {}
                a.answer { more(true); frame() }
            }
        }
        assertTrue(frames.next { _, _, _ -> })
        val from = now.get()
        assertEquals("timeout", code { frames.next { _, _, _ -> } })
        assertEquals(DecoderSession.FRAME_MS, now.get() - from)
        s.close()
        assertTrue(a.closed && "kill" in h.log)
        assertEquals("gone", code { frames.next { _, _, _ -> } })
    }

    @Test fun `cerrar no espera a la lectura de un fotograma`() = runTest {
        withContext(Dispatchers.Default.limitedParallelism(1)) {
            val h = Host()
            val s = live(h)
            h.onSend = { _, a -> a.answer { whole(animated = true) } }
            val frames = s.image()!!
            val a = h.answers.single()
            val again = CountDownLatch(1)
            val go = CountDownLatch(1)
            a.onWait = {
                again.countDown()
                go.await(10, TimeUnit.SECONDS)
            }
            val t = thread { runCatching { frames.next { _, _, _ -> } } }
            assertTrue(again.await(5, TimeUnit.SECONDS))
            var error: Throwable? = null
            val c = thread { error = runCatching { s.close() }.exceptionOrNull() }
            c.join(3000)
            assertFalse("el hilo principal espera a la lectura", c.isAlive)
            assertNull("la cierra quien la usa", error)
            assertFalse(a.closed)
            go.countDown()
            t.join(5000)
            assertTrue(!t.isAlive && a.closed)
        }
    }

    @Test fun `cerrada justo al llegar no deja la tuberia abierta`() = runTest {
        val h = Host()
        val s = session(h)
        h.onSend = { _, a -> a.answer { whole(animated = true) } }
        runCatching {
            s.picture(Request.Image(1, false), 100, 10_000, { it.open().write(0); it.commit() }) { head, input, _ ->
                input.pixels(head) { _, _, _ -> }
                s.close()
            }
        }
        assertTrue(h.answers.single().closed)
    }

    // --- Páginas (B4) ----------------------------------------------------------------------

    @Test fun `una pagina cancelada se deja enseguida y la siguiente tiene tiempo para las dos`() = runTest {
        val h = Host()
        val s = session(h)
        val seen = CompletableDeferred<Unit>()
        var job: kotlinx.coroutines.Job? = null
        h.onSend = { _, a ->
            if (h.answers.size == 1) a.onWait = {
                if (now.get() >= 1000 && !seen.isCompleted) {
                    seen.complete(Unit)
                    job!!.cancel()
                }
            } else a.onWait = {
                // La anterior aún tarda quince segundos, y esta otros diez.
                if (now.get() >= 26_000) {
                    a.onWait = {}
                    a.answer { whole() }
                }
            }
        }
        var error: Throwable? = null
        job = launch {
            try {
                s.page()
            } catch (e: Throwable) {
                error = e
            }
        }
        job.join()
        assertTrue("$error", error is CancellationException)
        assertTrue("${now.get()}", now.get() <= 1000 + 2 * Budget.SLICE)
        assertTrue(h.answers.single().closed)
        assertFalse("el proceso sigue para las demás", "kill" in h.log)
        assertNull(code { s.page() })
        // Y si no contesta, no espera para siempre.
        h.onSend = { _, _ -> }
        val from = now.get()
        assertEquals("timeout", code { s.page() })
        assertEquals(DecoderSession.LIMIT_MS, now.get() - from)
        assertTrue("kill" in h.log)
    }

    // --- Dueño (B6) ------------------------------------------------------------------------

    @Test fun `lo creado al cancelar se suelta`() = runTest {
        val freed = ArrayList<Int>()
        val d = StandardTestDispatcher(testScheduler)
        lateinit var job: kotlinx.coroutines.Job
        job = launch {
            owned<Int>(d, { freed.add(it) }) {
                job.cancel()
                7
            }
        }
        job.join()
        assertEquals(listOf(7), freed)
        assertEquals(8, owned<Int>(d, { freed.add(it) }) { 8 })
        assertEquals("quien lo recibe lo suelta", 1, freed.size)
        assertTrue(runCatching { owned<Int>(d, { freed.add(it) }) { throw DecodeError("gone") } }.isFailure)
        assertEquals(1, freed.size)
    }
}
