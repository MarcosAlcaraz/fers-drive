package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.HandoffContext
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.openAppHandoff
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

@OptIn(ExperimentalCoroutinesApi::class)
class NativeLoginTest : CryptoTestBase() {

    private class Host(val server: FakeServer) : LoginHost {
        override var canIsolateTurnstile = true
        override var locked = false
        override var document = 1
        var bridge = true
        val events = ArrayList<Pair<String, JSONObject>>()
        /** Cookies del WebView; null = sin sesión. */
        var installed: List<String>? = null
        var stored: ByteArray? = null
        var onSeal: () -> Unit = {}

        override fun transport() = server.transport("__Host-fd_device=conocido; __Host-fd_session=vieja")
        override fun show(ui: LoginUi?) = Unit
        override fun sendEvent(name: String, payload: JSONObject): Boolean {
            if (bridge) events += name to payload
            return bridge
        }
        var onInstall: suspend () -> Unit = {}
        override suspend fun installCookies(setCookies: List<String>, current: () -> Boolean) {
            onInstall()
            if (!current()) return
            installed = setCookies
        }
        override fun clearSession(session: String) {
            if (installed?.any { CookieJar.sessionOf(it.substringBefore(';')) == session } != true) return
            installed = null
            stored = null
        }
        override suspend fun sealKeys(user: SignedIn): ByteArray? {
            onSeal()
            return byteArrayOf(1)
        }
        override fun storeKeys(sealed: ByteArray) {
            stored = sealed
        }
        fun nonce(): ByteArray = Base64.getUrlDecoder().decode(events.last { it.first == "login.completed" }.second.getString("nonce"))
    }

    private class Case(val scope: TestScope, val server: FakeServer) {
        val host = Host(server)
        val login = NativeLogin(host, ORIGIN, scope.backgroundScope, StandardTestDispatcher(scope.testScheduler), { scope.currentTime })
        val worker = BoxKeyPair.generate()

        fun run() = scope.runCurrent()
        fun signIn(password: String = PASSWORD) {
            login.open(false)
            run()
            login.submit(" Ana ", password, true, null)
            run()
        }
        fun error() = login.ui?.error?.code

        /** Sin sesión en ningún sitio: ni en el WebView, ni en el servidor, ni claves guardadas. */
        fun assertClean() {
            run()
            assertNull(host.installed)
            assertNull(host.stored)
            assertEquals("logout", server.calls.last())
            assertNull(login.claim(ByteArray(32), worker.publicKey))
        }
    }

    private fun case(totp: Boolean = false, block: Case.() -> Unit) = runTest { Case(this, FakeServer(totp)).block() }

    @Test
    fun `entra, entrega la MK una vez y guarda las claves al confirmar`() = case {
        signIn()
        assertEquals(listOf("config", "prelogin", "login", "keys", "unlock"), server.calls)
        // Al servidor solo va authKey; la contraseña no aparece en ninguna petición.
        assertFalse(server.log.any { it.second?.contains(PASSWORD) == true })
        assertEquals("ana", JSONObject(server.log[2].second!!).getString("username"))
        assertEquals(LoginUi.Step.OPENING, login.ui?.step)
        assertEquals(1, host.installed?.size)
        assertTrue(host.events.single().second.getBoolean("remember"))

        val sealed = login.claim(host.nonce(), worker.publicKey)
        assertArrayEquals(server.mk, openAppHandoff(worker, sealed!!, HandoffContext(host.nonce(), ORIGIN, Ids.user)))
        assertNull(host.stored)
        assertTrue(login.finish(host.nonce(), true))
        assertNull(login.ui)
        assertNotNull(host.stored)
        assertNotNull(host.installed)

        // Con la sesión ya abierta no hay más entregas, y el temporizador no la cierra.
        assertNull(login.claim(host.nonce(), worker.publicKey))
        scope.advanceTimeBy(300_000)
        run()
        assertNotNull(host.installed)
        assertFalse("logout" in server.calls)
    }

    @Test
    fun `TOTP - un código malo se repite, volver cierra la sesión pendiente`() = case(totp = true) {
        signIn()
        assertEquals(LoginUi.Step.TOTP, login.ui?.step)
        assertNull(host.installed)
        login.submitTotp("000000")
        run()
        assertEquals("invalid_totp", error())
        assertEquals(LoginUi.Step.TOTP, login.ui?.step)
        login.restart()
        run()
        assertEquals(LoginUi.Step.CREDENTIALS, login.ui?.step)
        assertClean()

        login.submit("ana", PASSWORD, false, null)
        run()
        login.submitTotp("123456")
        run()
        assertNotNull(login.claim(host.nonce(), worker.publicKey))
        assertEquals("__Host-fd_session=full; Path=/; Secure; HttpOnly", host.installed?.single())
    }

    @Test
    fun `TOTP caducado vuelve a la contraseña`() = case(totp = true) {
        signIn()
        server.fail = { if (it.endsWith("totp")) FakeServer.error(401, "unauthorized") else null }
        login.submitTotp("123456")
        run()
        assertEquals("totp_expired", error())
        assertEquals(LoginUi.Step.CREDENTIALS, login.ui?.step)
        assertClean()
    }

    @Test
    fun `nada se instala si algo falla antes de comprobar la identidad`() {
        case {
            signIn("otra contraseña")
            assertEquals("invalid_credentials", error())
            assertNull(host.installed)
            assertTrue(host.events.isEmpty())
        }
        case {
            server.memKiB = 8 * 1024
            signIn()
            assertEquals("kdf_below_floor", error())
            assertFalse("login" in server.calls)
        }
        case {
            server.pkEnc = BoxKeyPair.generate().publicKey
            signIn()
            assertEquals("identity_mismatch", error())
            assertClean()
        }
        case {
            server.fail = { if (it.endsWith("unlock")) LoginResponse(302, "") else null }
            signIn()
            assertEquals("redirected", error())
            assertClean()
        }
    }

    @Test
    fun `un intento de entrega que no corresponde lo cierra todo`() {
        case {
            signIn()
            assertNull(login.claim(ByteArray(32), worker.publicKey))
            assertEquals("handoff_failed", error())
            assertNull(login.claim(host.nonce(), worker.publicKey))
            assertClean()
        }
        case {
            signIn()
            assertNotNull(login.claim(host.nonce(), worker.publicKey))
            assertNull(login.claim(host.nonce(), worker.publicKey))
            assertClean()
        }
        case {
            signIn()
            host.locked = true
            assertNull(login.claim(host.nonce(), worker.publicKey))
            assertClean()
        }
        case {
            signIn()
            // Clave pública de orden bajo: no se puede sellar.
            assertNull(login.claim(host.nonce(), ByteArray(32)))
            assertClean()
        }
    }

    @Test
    fun `la entrega caduca, también si la web no confirma`() {
        case {
            signIn()
            scope.advanceTimeBy(60_001)
            assertClean()
            assertEquals("handoff_failed", error())
        }
        case {
            signIn()
            assertNotNull(login.claim(host.nonce(), worker.publicKey))
            scope.advanceTimeBy(60_001)
            run()
            assertNotNull(host.installed)
            scope.advanceTimeBy(60_001)
            assertClean()
            // La confirmación llega tarde: la web tiene que cerrar.
            assertFalse(login.finish(host.nonce(), true))
            assertNull(host.stored)
        }
    }

    @Test
    fun `confirmar sin haber recibido las claves, o decir que falló, cierra la sesión`() {
        for (ok in listOf(true, false)) case {
            signIn()
            login.finish(ByteArray(32), ok)
            assertNotNull(host.installed)
            login.finish(host.nonce(), ok)
            assertClean()
        }
    }

    @Test
    fun `otra página, un puente perdido o quitar la cuenta no dejan media sesión`() {
        case {
            signIn()
            host.document++
            login.onNewDocument()
            assertClean()
        }
        case {
            // La página cambia mientras se envuelven las claves.
            host.onSeal = {
                host.document++
                login.onNewDocument()
            }
            signIn()
            assertClean()
            assertTrue(host.events.isEmpty())
        }
        case {
            host.bridge = false
            signIn()
            assertClean()
        }
        case {
            signIn()
            login.close()
            assertNull(login.ui)
            assertClean()
        }
        case {
            // Cerrada mientras el servidor respondía.
            login.open(false)
            run()
            login.submit("ana", PASSWORD, false, null)
            login.close()
            assertClean()
        }
    }

    @Test
    fun `cambiar de página a mitad anula el intento para la página nueva`() {
        case {
            // Mientras el servidor responde a la contraseña.
            login.open(false)
            run()
            login.submit("ana", PASSWORD, false, null)
            host.document++
            login.onNewDocument()
            login.open(false)
            assertClean()
            assertTrue(host.events.isEmpty())
            assertEquals(LoginUi.Step.CREDENTIALS, login.ui?.step)
        }
        case(totp = true) {
            signIn()
            host.document++
            login.onNewDocument()
            assertNull(login.ui)
            login.submitTotp("123456")
            assertClean()
            assertFalse("totp" in server.calls)
        }
        case {
            // Sin aviso de la página nueva, tampoco se envía la contraseña para ella.
            login.open(false)
            run()
            host.document++
            login.submit("ana", PASSWORD, false, null)
            run()
            assertEquals(listOf("config"), server.calls)
        }
    }

    @Test
    fun `tras una recarga se puede volver a entrar en la página nueva`() = case {
        signIn()
        host.document++
        login.onNewDocument()
        run()
        login.open(false)
        login.submit("ana", PASSWORD, false, null)
        run()
        assertNotNull(login.claim(host.nonce(), worker.publicKey))
        assertTrue(login.finish(host.nonce(), true))
    }

    @Test
    fun `deshacer un intento viejo no cierra una sesión posterior`() = case {
        val other = listOf("__Host-fd_session=posterior; Path=/; Secure; HttpOnly")
        val gate = kotlinx.coroutines.CompletableDeferred<Unit>()
        host.onInstall = { gate.await() }
        signIn()
        login.close()
        // Otra sesión se abre antes de que siga la instalación pendiente: ni la pisa ni la borra.
        host.installed = other
        gate.complete(Unit)
        run()
        assertEquals(other, host.installed)
        assertEquals("logout", server.calls.last())

        host.onInstall = {}
        signIn()
        host.installed = other
        login.close()
        run()
        assertEquals(other, host.installed)
    }

    @Test
    fun `Turnstile sin perfiles usa el formulario web`() = case {
        server.config = """{"turnstileSiteKey":"0xabc","turnstileOrigin":"https://t.example.com","maintenance":{"active":false}}"""
        login.open(true)
        run()
        assertEquals("https://t.example.com", login.ui?.turnstile?.origin)
        assertTrue(login.ui!!.expired)
        login.close()
        host.canIsolateTurnstile = false
        login.open(false)
        run()
        assertNull(login.ui)
        assertEquals("login.dismissed", host.events.single().first)
    }

    @Test
    fun `sin red se puede reintentar y la sesión web cierra la pantalla`() = case {
        server.fail = { LoginResponse(502, "<html>") }
        login.open(false)
        run()
        assertEquals("http_error", error())
        login.submit("ana", PASSWORD, false, null)
        run()
        assertEquals(listOf("config"), server.calls)
        server.fail = { null }
        login.loadConfig()
        run()
        assertTrue(login.ui!!.ready)
        login.onSignedIn()
        assertNull(login.ui)
    }
}
