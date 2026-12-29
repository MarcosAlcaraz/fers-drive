package io.github.marcosalcaraz.fersdrive.explorer

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.net.InetAddress
import java.net.ServerSocket
import java.net.URL
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/** Cortar una petición de verdad, contra un servidor que acepta y no contesta. */
class ExchangeTest {
    @Test fun `se corta mientras espera la respuesta`() {
        ServerSocket(0, 5, InetAddress.getByName("127.0.0.1")).use { server ->
            val accepted = CountDownLatch(1)
            thread(isDaemon = true) {
                runCatching {
                    // Reintentos del cliente incluidos.
                    val kept = ArrayList<java.net.Socket>()
                    while (true) {
                        kept += server.accept()
                        accepted.countDown()
                    }
                }
            }
            val x = Exchange(URL("http://127.0.0.1:${server.localPort}/"))
            var error: Throwable? = null
            val t = thread { error = runCatching { x.run { it.responseCode } }.exceptionOrNull() ?: AssertionError("sin error") }
            assertTrue("$error", accepted.await(5, TimeUnit.SECONDS))
            x.cut()
            t.join(4000)
            assertFalse(t.isAlive)
            assertTrue("$error", error is Cancelled)
        }
    }

    @Test fun `cortada antes de empezar ni conecta`() {
        val x = Exchange(URL("http://127.0.0.1:9/"))
        x.cut()
        var ran = false
        assertThrows(Cancelled::class.java) { x.run { ran = true } }
        assertFalse(ran)
    }

    @Test fun `si se corta mientras acaba no se entrega`() {
        val x = Exchange(URL("http://127.0.0.1:9/"))
        assertThrows(Cancelled::class.java) {
            x.run {
                // Desde otro hilo, que insiste hasta que esto acaba.
                val c = thread { x.cut() }
                Thread.sleep(200)
                assertTrue(c.isAlive)
            }
        }
    }

    @Test fun `cancelar la espera corta lo que bloquea`() = runBlocking {
        val started = CountDownLatch(1)
        val cut = CountDownLatch(1)
        val job = launch(Dispatchers.Default) {
            cuttable(Dispatchers.IO, cut::countDown) {
                started.countDown()
                cut.await(20, TimeUnit.SECONDS)
            }
        }
        while (started.count > 0) delay(5)
        job.cancel()
        withTimeout(5000) { job.join() }
        var cuts = 0
        assertEquals(7, cuttable(Dispatchers.IO, { cuts++ }) { 7 })
        delay(50)
        assertEquals("acabada no se corta", 0, cuts)
    }
}
