package io.github.marcosalcaraz.fersdrive

import io.github.marcosalcaraz.fersdrive.explorer.WebReturn
import io.github.marcosalcaraz.fersdrive.files.PendingOpens
import io.github.marcosalcaraz.fersdrive.files.SaveTargets
import io.github.marcosalcaraz.fersdrive.web.VisitQueue
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.util.concurrent.CyclicBarrier
import kotlin.concurrent.thread

@OptIn(ExperimentalCoroutinesApi::class)
class WebAndFilesTest {
    // --- Selector pendiente ------------------------------------------------------------------

    private val locked = MutableStateFlow(true)
    private val sessions = HashMap(mapOf("a" to "s1", "b" to "t1"))
    private val log = ArrayList<String>()

    private fun TestScope.opens() = PendingOpens(backgroundScope, locked) { sessions[it] }
    private fun PendingOpens.put(account: String, name: String) =
        add(account, sessions[account], { log += "borra $name" }) { log += "abre $name" }

    private fun TestScope.unlock() {
        locked.value = false
        testScheduler.runCurrent()
    }

    @Test fun `espera al desbloqueo y abre`() = runTest {
        val p = opens()
        p.put("a", "1")
        testScheduler.runCurrent()
        assertEquals(emptyList<String>(), log)
        unlock()
        assertEquals(listOf("abre 1"), log)
        p.put("a", "2")
        assertEquals(listOf("abre 1", "abre 2"), log)
    }

    @Test fun `cerrar la sesion o quitar la cuenta borra solo lo suyo`() = runTest {
        val p = opens()
        p.put("a", "1")
        p.put("b", "2")
        testScheduler.runCurrent()
        p.cancel("a")
        assertEquals(listOf("borra 1"), log)
        unlock()
        assertEquals(listOf("borra 1", "abre 2"), log)
    }

    @Test fun `otra sesion en la misma cuenta`() = runTest {
        val p = opens()
        p.put("a", "1")
        testScheduler.runCurrent()
        p.check("a")
        assertEquals(emptyList<String>(), log)
        sessions["a"] = "s2"
        p.check("a")
        assertEquals(listOf("borra 1"), log)
        // Sin que nadie avise: se comprueba al ir a abrir.
        p.put("b", "2")
        testScheduler.runCurrent()
        sessions.remove("b")
        unlock()
        assertEquals(listOf("borra 1", "borra 2"), log)
    }

    @Test fun `guardado por una sesion que ya no esta`() = runTest {
        locked.value = false
        opens().add("a", "s0", { log += "borra" }) { log += "abre" }
        assertEquals(listOf("borra"), log)
    }

    // --- Nombres en Descargas (Android 8 y 9) --------------------------------------------------

    private fun <T> inDir(block: (File) -> T): T {
        val dir = Files.createTempDirectory("saves").toFile()
        try {
            return block(dir)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test fun `nunca pisa un archivo y falla al agotar los nombres`() = inDir { dir ->
        File(dir, "a.txt").writeText("mio")
        assertEquals("a (1).txt", SaveTargets.createNew(dir, "a.txt").name)
        assertEquals(".oculto", SaveTargets.createNew(dir, ".oculto").name)
        for (n in 2..999) File(dir, "a ($n).txt").writeText("mio $n")
        assertThrows(IOException::class.java) { SaveTargets.createNew(dir, "a.txt") }
        assertEquals("mio 999", File(dir, "a (999).txt").readText())
        assertEquals("mio", File(dir, "a.txt").readText())
    }

    @Test fun `a la vez, cada uno el suyo`() = inDir { dir ->
        val names = java.util.Collections.synchronizedList(ArrayList<String>())
        val start = CyclicBarrier(8)
        List(8) {
            thread {
                start.await()
                repeat(50) { names += SaveTargets.createNew(dir, "x.bin").name }
            }
        }.forEach { it.join() }
        assertEquals(400, names.toSet().size)
    }

    // --- Ir a la web y volver ------------------------------------------------------------------

    @Test fun `la visita espera a la web, y solo la ultima`() = runTest {
        val q = VisitQueue(backgroundScope, { log += "va $it" }, { p, _ -> log += "carga $p" })
        q.onReady()
        q.add("/1")
        q.add("/2")
        q.onReady()
        assertEquals(listOf("va /2"), log)
        testScheduler.advanceTimeBy(VisitQueue.TIMEOUT_MS * 2)
        assertEquals(1, log.size)
        q.add("/3")
        testScheduler.advanceTimeBy(VisitQueue.TIMEOUT_MS + 1)
        q.onReady()
        assertEquals(listOf("va /2", "carga /3"), log)
        q.add("/4")
        q.cancel()
        testScheduler.advanceTimeBy(VisitQueue.TIMEOUT_MS + 1)
        q.onReady()
        assertEquals(2, log.size)
    }

    @Test fun `volver al explorador anula tambien la visita que ya esperaba respuesta`() = runTest {
        val wanted = ArrayList<() -> Boolean>()
        val q = VisitQueue(backgroundScope, {}, { _, w -> wanted += w })
        q.add("/1")
        testScheduler.advanceTimeBy(VisitQueue.TIMEOUT_MS + 1)
        assertTrue(wanted[0]())
        q.cancel()
        assertFalse(wanted[0]())
        q.add("/2")
        testScheduler.advanceTimeBy(VisitQueue.TIMEOUT_MS + 1)
        q.add("/3")
        assertFalse(wanted[1]())
    }

    @Test fun `atras vuelve al llegar a la entrada, o al pasarla de un salto`() {
        val r = WebReturn(3)
        // Lo que navega la web por su cuenta no devuelve al explorador.
        assertFalse(r.onMoved(4))
        assertFalse(r.onMoved(3))
        assertFalse(r.onBack(6))
        assertFalse(r.onMoved(5))
        assertFalse(r.onBack(5))
        assertTrue(r.onMoved(2))
        assertFalse(r.onMoved(2))
        assertTrue(r.onBack(4))
        assertTrue(r.onBack(1))
    }
}
