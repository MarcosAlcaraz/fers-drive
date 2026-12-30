package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.HandoffContext
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.MasterKeyKind
import io.github.marcosalcaraz.fersdrive.crypto.RecoveryKey
import io.github.marcosalcaraz.fersdrive.crypto.decryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.openAppHandoff
import io.github.marcosalcaraz.fersdrive.crypto.unwrapMasterKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapRootNodeKey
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
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.util.Base64

@OptIn(ExperimentalCoroutinesApi::class)
class AccountFlowTest : CryptoTestBase() {
    private val token = "k".repeat(43)

    private inner class Case(val scope: TestScope) {
        val server = FakeServer()
        val host = FakeHost(server)
        val login = NativeLogin(host, ORIGIN, scope.backgroundScope, StandardTestDispatcher(scope.testScheduler), { scope.currentTime })
        val worker = BoxKeyPair.generate()
        lateinit var shown: String

        fun run() = scope.runCurrent()
        fun step() = login.ui?.step
        fun error() = login.ui?.error?.code
        fun b(o: JSONObject, k: String): ByteArray = Base64.getUrlDecoder().decode(o.getString(k))

        fun open(mode: LoginMode) {
            assertTrue(login.openAccount(mode, token.takeIf { mode != LoginMode.RECOVER }))
            run()
        }

        fun choose(username: String = " Ana ", password: String = NEW_PASSWORD) {
            login.prepare(username, password, true)
            run()
        }

        /** Hasta la clave de recuperación a la vista. */
        fun toKey(mode: LoginMode) {
            if (mode == LoginMode.SETUP) server.link = "setup"
            open(mode)
            if (mode == LoginMode.RECOVER) {
                login.startRecovery("Ana", RecoveryKey.format(server.rk), null, null)
                run()
            }
            choose()
            assertEquals(LoginUi.Step.RECOVERY_KEY, step())
            shown = login.ui!!.key!!.display
        }

        fun confirm() {
            login.confirmKey(login.ui!!.key!!.let { it.display.split('-')[it.index + 1] }, null, "Mi unidad")
            run()
        }

        fun assertNoSession() {
            run()
            assertNull(host.installed)
            assertNull(host.stored)
            assertNull(login.claim(ByteArray(32), worker.publicKey))
        }

        fun sent(path: String) = server.log.filter { it.first == "POST $path" }.map { JSONObject(it.second!!) }
    }

    private fun case(block: Case.() -> Unit) = runTest { Case(this).block() }

    private val submits = setOf("register", "setup", "finish")

    @Test
    fun `alta - no se envía nada hasta confirmar la clave y la cuenta se abre entera`() = case {
        toKey(LoginMode.INVITE)
        assertEquals("Mi Nube", login.ui?.brand)
        assertFalse(server.calls.any { it in submits })
        login.confirmKey("0000", null, "Mi unidad")
        run()
        // (Un grupo que por azar fuera 0000 no se da en la práctica.)
        assertEquals("group_mismatch", error())
        assertFalse(server.calls.any { it in submits })

        confirm()
        assertEquals(LoginUi.Step.OPENING, step())
        assertNull(login.ui?.key)
        val body = sent("/api/auth/register").single()
        assertEquals("ana", body.getString("username"))
        assertEquals(7, body.getInt("noticeVersion"))
        assertEquals(token, body.getString("token"))
        val user = Id.parse(body.getString("userId"))

        // Lo enviado se abre con la contraseña y con la clave de recuperación que se mostró.
        val kdf = body.getJSONObject("kdf")
        val pw = derivePasswordKeys(NEW_PASSWORD, KdfParams(kdf.getLong("memKiB"), kdf.getLong("iterations"), b(kdf, "salt")))
        assertArrayEquals(pw.authKey, b(body, "authKey"))
        val mk = unwrapMasterKey(pw.kekPw, b(body, "wrappedMkPw"), user, MasterKeyKind.PW)
        val rec = RecoveryKey.deriveKeys(RecoveryKey.parse(shown))
        assertArrayEquals(rec.recAuth, b(body, "recAuth"))
        assertArrayEquals(mk, unwrapMasterKey(rec.kekRec, b(body, "wrappedMkRec"), user, MasterKeyKind.REC))
        val root = body.getJSONObject("root")
        val rootId = Id.parse(root.getString("id"))
        val nk = unwrapRootNodeKey(mk, b(root, "wrappedKey"), user, rootId)
        assertEquals("Mi unidad", decryptNodeMeta(nk, rootId, b(root, "encMeta")).name)

        // Ni la contraseña ni la clave de recuperación salen del teléfono.
        assertFalse(server.log.any { it.second?.contains(NEW_PASSWORD) == true || it.second?.contains(shown) == true })

        val sealed = login.claim(host.nonce(), worker.publicKey)
        assertArrayEquals(mk, openAppHandoff(worker, sealed!!, HandoffContext(host.nonce(), ORIGIN, user)))
        assertTrue(login.finish(host.nonce(), true))
        assertNull(login.ui)
        assertNotNull(host.stored)
        assertTrue(host.pages.isEmpty())
    }

    @Test
    fun `configuración del admin - TOTP obligatorio, y un código malo no pierde las claves`() = case {
        server.totpRequired = true
        toKey(LoginMode.SETUP)
        confirm()
        assertEquals(LoginUi.Step.TOTP_SETUP, step())
        assertEquals("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", login.ui?.totp?.secret)
        // La dirección es la de la app, no la que mandó el servidor.
        assertTrue(login.ui!!.totp!!.uri, Regex("otpauth://totp/[^/?&#]+:[a-z0-9._-]+\\?issuer=[^&]+&secret=ABCDEFGHIJKLMNOPQRSTUVWXYZ234567&algorithm=SHA1&digits=6&period=30").matches(login.ui!!.totp!!.uri))
        assertTrue(sent("/api/auth/setup").isEmpty())
        login.submitTotpSetup("000000", null)
        run()
        assertEquals("invalid_totp", error())
        login.submitTotpSetup("123456", null)
        run()
        assertEquals(LoginUi.Step.OPENING, step())
        val (first, second) = sent("/api/auth/setup")
        assertEquals(first.getString("wrappedMkRec"), second.getString("wrappedMkRec"))
        assertFalse(second.has("username"))
        assertNotNull(login.claim(host.nonce(), worker.publicKey))
        assertTrue(login.finish(host.nonce(), true))
    }

    @Test
    fun `recuperación - pide TOTP si hace falta, cambia las dos claves y conserva la maestra`() = case {
        server.recoverTotp = true
        open(LoginMode.RECOVER)
        val key = RecoveryKey.format(server.rk)
        val other = key.last().let { if (it == '0') '1' else '0' }
        login.startRecovery("ana", key.dropLast(1) + other, null, null)
        run()
        assertEquals("recovery_checksum", error())
        assertFalse("start" in server.calls)
        login.startRecovery("ana", key.lowercase(), null, null)
        run()
        assertNull(error())
        assertTrue(login.ui!!.needTotp)
        login.startRecovery("ana", key, "123456", null)
        run()
        assertEquals(LoginUi.Step.NEW_PASSWORD, step())
        choose()
        shown = login.ui!!.key!!.display
        assertNotEquals(key, shown)
        assertFalse("finish" in server.calls)
        confirm()
        val new = sent("/api/auth/recover/finish").single().getJSONObject("newRecovery")
        val rec = RecoveryKey.deriveKeys(RecoveryKey.parse(shown))
        assertArrayEquals(server.mk, unwrapMasterKey(rec.kekRec, b(new, "wrappedMkRec"), Ids.user, MasterKeyKind.REC))
        val sealed = login.claim(host.nonce(), worker.publicKey)
        assertArrayEquals(server.mk, openAppHandoff(worker, sealed!!, HandoffContext(host.nonce(), ORIGIN, Ids.user)))
        assertFalse(server.log.any { it.second?.contains(key) == true })
    }

    @Test
    fun `contraseña débil, corta, aviso sin aceptar o medidor caído no avanzan`() = case {
        open(LoginMode.INVITE)
        login.prepare("ana", NEW_PASSWORD, false)
        login.prepare("A!", NEW_PASSWORD, true)
        run()
        assertEquals(LoginUi.Step.FORM, step())
        choose(password = "contraseña2024")
        assertEquals("weak_password", error())
        host.score = { 4 }
        choose(password = "corta")
        assertEquals("weak_password", error())
        host.score = { null }
        choose()
        assertEquals("strength_unavailable", error())
        assertEquals(LoginUi.Step.FORM, step())
        // Todavía se puede seguir en la web.
        login.dismiss()
        assertEquals("login.dismissed", host.events.single().first)
        assertFalse(server.calls.any { it in submits })
    }

    @Test
    fun `lo que la app no puede hacer igual va a la web`() {
        case {
            host.canScorePasswords = false
            assertFalse(login.openAccount(LoginMode.INVITE, token))
            assertNull(login.ui)
        }
        case {
            host.score = { null }
            open(LoginMode.INVITE)
            assertNull(login.ui)
            assertEquals("login.dismissed", host.events.single().first)
        }
        case {
            host.canIsolateTurnstile = false
            server.config = """{"turnstileSiteKey":"0xabc","turnstileOrigin":null}"""
            open(LoginMode.INVITE)
            assertNull(login.ui)
        }
        case {
            // Un enlace de otro tipo o gastado.
            open(LoginMode.SETUP)
            assertEquals(LoginUi.Step.INVALID_LINK, step())
            login.leave()
            assertEquals(listOf("/login"), host.pages)
        }
    }

    @Test
    fun `cambiar de página o cerrar antes de confirmar no crea nada`() {
        for (mode in listOf(LoginMode.INVITE, LoginMode.SETUP, LoginMode.RECOVER)) case {
            toKey(mode)
            host.document++
            login.onNewDocument()
            assertNull(login.ui)
            login.confirmKey(shown.split('-')[1], null, "Mi unidad")
            run()
            assertFalse(server.calls.any { it in submits })
            assertNoSession()
        }
        case {
            // Sin aviso de la página nueva tampoco se envía para ella.
            toKey(LoginMode.INVITE)
            host.document++
            confirm()
            assertNull(login.ui)
            assertFalse("register" in server.calls)
        }
        case {
            // Con la clave a la vista no se salta a la web, y atrás no la descarta.
            toKey(LoginMode.INVITE)
            login.dismiss()
            assertTrue(login.back())
            assertEquals(shown, login.ui?.key?.display)
            login.cancel()
            run()
            assertEquals(LoginUi.Step.FORM, step())
            choose()
            assertNotEquals(shown, login.ui?.key?.display)
        }
    }

    @Test
    fun `anulada mientras se creaba - sin sesión, y el siguiente inicio de sesión lo explica`() = case {
        toKey(LoginMode.INVITE)
        login.confirmKey(login.ui!!.key!!.let { it.display.split('-')[it.index + 1] }, null, "Mi unidad")
        host.document++
        login.onNewDocument()
        assertNull(login.ui)
        run()
        assertNotNull(server.account)
        assertEquals("logout", server.calls.last())
        assertNoSession()
        login.open(false)
        run()
        assertEquals("account_ready", login.ui?.notice)
        assertEquals("ana", login.ui?.username)
    }

    @Test
    fun `anulada mientras se creaba y de vuelta en el alta - se va a iniciar sesión`() {
        fun Case.lose() {
            toKey(LoginMode.INVITE)
            login.confirmKey(login.ui!!.key!!.let { it.display.split('-')[it.index + 1] }, null, "Mi unidad")
            host.document++
            login.onNewDocument()
        }
        case {
            // El enlace se vuelve a abrir cuando ya se sabe que la cuenta existe.
            lose()
            run()
            server.fail = { if (it.endsWith("link")) FakeServer.error(400, "invalid_link") else null }
            open(LoginMode.INVITE)
            assertEquals(listOf("/login"), host.pages)
            assertNull(login.ui)
            login.open(false)
            assertEquals("account_ready", login.ui?.notice)
            assertEquals("ana", login.ui?.username)
        }
        case {
            // O antes: la página nueva ya enseña el formulario cuando llega la respuesta.
            lose()
            login.openAccount(LoginMode.INVITE, token)
            run()
            assertEquals(listOf("/login"), host.pages)
            login.open(false)
            assertEquals("account_ready", login.ui?.notice)
        }
    }

    @Test
    fun `el resultado de un alta no interrumpe otro enlace`() {
        val other = "B".repeat(43)
        for (invalid in listOf(false, true)) case {
            toKey(LoginMode.INVITE)
            login.confirmKey(login.ui!!.key!!.let { it.display.split('-')[it.index + 1] }, null, "Mi unidad")
            host.document++
            login.onNewDocument()
            if (invalid) run()
            val link = if (invalid) FakeServer.error(404, "invalid_link") else FakeServer.ok(
                """{"kind":"invite","notice":{"version":7,"es":"Aviso","en":"Notice"},"totpRequired":false}""",
            )
            server.fail = { if (it.endsWith("link")) link else null }
            assertTrue(login.openAccount(LoginMode.INVITE, other))
            run()
            assertTrue(host.pages.isEmpty())
            assertEquals(if (invalid) LoginUi.Step.INVALID_LINK else LoginUi.Step.FORM, step())
            // El aviso espera al inicio de sesión.
            login.open(false)
            assertEquals("account_ready", login.ui?.notice)
        }
    }

    @Test
    fun `la clave solo se descarta si el intento se anula, no al confirmarla`() {
        case {
            toKey(LoginMode.INVITE)
            val key = login.ui!!.key!!
            assertFalse(key.discarded)
            confirm()
            assertFalse(key.discarded)
        }
        case {
            toKey(LoginMode.INVITE)
            val key = login.ui!!.key!!
            login.cancel()
            assertTrue(key.discarded)
        }
        case {
            toKey(LoginMode.INVITE)
            val key = login.ui!!.key!!
            host.document++
            login.onNewDocument()
            assertTrue(key.discarded)
        }
    }

    @Test
    fun `creada pero sin poder abrirse - se deshace la sesión y se pide entrar`() {
        case {
            toKey(LoginMode.INVITE)
            confirm()
            login.finish(host.nonce(), false)
            assertNoSession()
            assertNull(login.ui)
            assertEquals(listOf("/login"), host.pages)
            assertEquals("logout", server.calls.last())
            login.open(true)
            run()
            assertEquals("account_ready", login.ui?.notice)
        }
        case {
            toKey(LoginMode.RECOVER)
            confirm()
            scope.advanceTimeBy(60_001)
            assertNoSession()
            assertEquals(listOf("/login"), host.pages)
        }
        case {
            toKey(LoginMode.INVITE)
            server.fail = { if (it.endsWith("unlock")) LoginResponse(503, "") else null }
            confirm()
            assertNoSession()
            assertEquals(listOf("/login"), host.pages)
        }
        case {
            // El servidor devuelve otras claves públicas.
            toKey(LoginMode.INVITE)
            server.fail = {
                if (!it.endsWith("me/keys")) null
                else FakeServer.ok(
                    JSONObject(server.account.toString()).put("identityKeyVersion", 1)
                        .put("pkEnc", encodeB64Url(BoxKeyPair.generate().publicKey)).toString(),
                )
            }
            confirm()
            assertNoSession()
            login.open(false)
            assertEquals("identity_mismatch", login.ui?.notice)
        }
    }

    @Test
    fun `respuesta perdida - se reintenta con las mismas claves y, si ya se aplicó, se pide entrar`() {
        case {
            toKey(LoginMode.INVITE)
            server.fail = { if (it.endsWith("register")) throw IOException("sin red") else null }
            confirm()
            assertEquals("network", error())
            assertEquals(LoginUi.Step.SUBMIT, step())
            server.fail = { null }
            login.retrySubmit(null)
            run()
            assertEquals(LoginUi.Step.OPENING, step())
            val (a, b) = sent("/api/auth/register")
            assertEquals(a.toString(), b.toString())
        }
        case {
            toKey(LoginMode.INVITE)
            server.fail = {
                if (it.endsWith("register")) {
                    server.link = null
                    throw IOException("respuesta perdida")
                } else {
                    null
                }
            }
            confirm()
            login.dismiss()
            assertEquals(LoginUi.Step.SUBMIT, step())
            server.fail = { null }
            login.retrySubmit(null)
            run()
            assertNull(login.ui)
            assertEquals(listOf("/login"), host.pages)
            login.open(false)
            assertEquals("account_maybe", login.ui?.notice)
        }
    }

    @Test
    fun `respuesta perdida y página recargada - el inicio de sesión lo explica`() = case {
        toKey(LoginMode.RECOVER)
        server.fail = { if (it.endsWith("finish")) throw IOException("respuesta perdida") else null }
        confirm()
        host.document++
        login.onNewDocument()
        assertNull(login.ui)
        login.open(false)
        assertEquals("account_maybe", login.ui?.notice)
        assertNoSession()
    }

    @Test
    fun `nombre ocupado vuelve al formulario y un enlace gastado termina`() {
        case {
            toKey(LoginMode.INVITE)
            server.fail = { if (it.endsWith("register")) FakeServer.error(409, "username_taken") else null }
            confirm()
            assertEquals(LoginUi.Step.FORM, step())
            assertEquals("username_taken", error())
            server.fail = { null }
            choose("otra")
            assertNotEquals(shown, login.ui!!.key!!.display)
            confirm()
            assertEquals("otra", server.account?.getString("username"))
        }
        case {
            toKey(LoginMode.INVITE)
            server.link = null
            confirm()
            assertEquals(LoginUi.Step.INVALID_LINK, step())
        }
        case {
            toKey(LoginMode.RECOVER)
            server.link = null
            confirm()
            assertEquals(LoginUi.Step.RECOVER, step())
            assertEquals("recovery_expired", error())
        }
    }

    @Test
    fun `la clave mostrada no aparece en el estado, y se confirma como en la web`() {
        val key = ShownKey(RecoveryKey.format(ByteArray(16) { it.toByte() }), "ana", "Mi nube ñ")
        assertFalse(LoginUi(key = key).toString().contains(key.display))
        assertFalse(LoginUi(totp = TotpSecret.of("ABCDEFGHIJKLMNOPQRSTUVWXYZ234567", "Nube", "ana")).toString().contains("ABCD"))
        val group = key.display.split('-')[key.index + 1]
        assertTrue(key.confirms(" ${group.lowercase().chunked(2).joinToString("-")} "))
        assertEquals("0110", ShownKey.normalizeGroup("o.i_l O"))
        assertEquals("Mi-nube--recovery-ana.txt", key.fileName)
    }

    @Test
    fun `mensaje account_open y enlace pegado - solo lo esperado`() {
        fun parse(fields: String) = BridgeProtocol.parse("""{"v":1,"id":"1","type":"account.open",$fields}""")
        assertTrue(parse(""""mode":"invite","token":"$token"""") is BridgeProtocol.Parsed.Ok)
        assertTrue(parse(""""mode":"recover"""") is BridgeProtocol.Parsed.Ok)
        for (bad in listOf(""""mode":"invite"""", """"mode":"login"""", """"mode":"recover","token":"$token"""", """"mode":"setup","token":"corto"""")) {
            assertTrue(bad, parse(bad) is BridgeProtocol.Parsed.Error)
        }
        val link = ServerUrl.accountLink(" https://Drive.example.com/invite#$token ")!!
        assertEquals(ORIGIN, link.origin)
        assertEquals("/invite#$token", link.path)
        assertFalse(link.toString().contains(token))
        for (bad in listOf("http://drive.example.com/invite#$token", "$ORIGIN/otra#$token", "$ORIGIN/x/setup#$token", "$ORIGIN/setup#abc", ORIGIN)) {
            assertNull(bad, ServerUrl.accountLink(bad))
        }
    }
}
