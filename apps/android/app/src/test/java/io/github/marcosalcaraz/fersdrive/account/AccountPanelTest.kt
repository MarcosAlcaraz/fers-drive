package io.github.marcosalcaraz.fersdrive.account

import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.MasterKeyKind
import io.github.marcosalcaraz.fersdrive.crypto.RecoveryKey
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.unwrapMasterKey
import io.github.marcosalcaraz.fersdrive.login.AccountKeys
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginResponse
import io.github.marcosalcaraz.fersdrive.login.LoginTransport
import io.github.marcosalcaraz.fersdrive.login.NEW_PASSWORD
import io.github.marcosalcaraz.fersdrive.login.PASSWORD
import io.github.marcosalcaraz.fersdrive.login.SettingsCookies
import io.github.marcosalcaraz.fersdrive.login.TotpSecret
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files
import java.time.Instant
import java.util.Base64

/** Qué le pasa a un envío. */
private enum class Fault { NONE, /** Llega y se aplica, sin respuesta. */ LOST_REPLY, /** No llega. */ LOST, /** Se aplica y responde 500. */ BROKEN_REPLY }

/** Lo que los ajustes usan de `apps/api`, con la misma semántica. */
private class SettingsServer {
    val base = FakeServer()
    private val first = JSONObject(base.transport().send("GET", "/api/me/keys", null).body)
    var kdf: JSONObject = first.getJSONObject("kdf")
    var wrappedMkPw: String = first.getString("wrappedMkPw")
    var authKey = base.authKey
    var recovery: JSONObject? = null
    var totp = false
    var admin = false
    var failed = 0
    var alive = true
    var uri = "https://example.com/"
    var secret = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"
    val sessions = linkedMapOf(Ids.user to true, Ids.folder to false, Ids.file to false)
    val log = ArrayList<Pair<String, String?>>()

    /** Fallo de cada envío, por orden, de los que cambian algo; luego, ninguno. */
    val faults = ArrayDeque<Fault>()
    /** Respuesta forzada, antes de mirar nada. */
    var fail: (String) -> LoginResponse? = { null }

    val transport = object : LoginTransport {
        override val jar = SettingsCookies("__Host-fd_session=s; __Host-fd_device=viejo")
        override fun send(method: String, path: String, json: String?): LoginResponse {
            log += "$method $path" to json
            fail("$method $path")?.let { return it }
            if (method == "GET" || path == "/api/session/unlock") return handle(path, method, JSONObject())
            return when (faults.removeFirstOrNull() ?: Fault.NONE) {
                Fault.NONE -> handle(path, method, JSONObject(json ?: "{}"))
                Fault.LOST -> throw IOException("lost")
                Fault.LOST_REPLY -> {
                    handle(path, method, JSONObject(json ?: "{}"))
                    throw IOException("lost reply")
                }
                Fault.BROKEN_REPLY -> {
                    handle(path, method, JSONObject(json ?: "{}"))
                    LoginResponse(500, "<html>")
                }
            }
        }
    }

    private fun err(status: Int, code: String) = FakeServer.error(status, code)
    private fun ok(o: JSONObject) = LoginResponse(200, o.toString())

    private fun handle(path: String, method: String, body: JSONObject): LoginResponse {
        if (!alive) return err(401, "unauthorized")
        fun wrong(key: String) = body.getString(key) != authKey
        return when {
            path == "/api/me" -> ok(
                JSONObject().put("id", Ids.user.toString()).put("username", "ana").put("role", if (admin) "admin" else "user").put("totpEnabled", totp)
                    .put("failedLogins", failed).put("lastFailedLoginAt", if (failed > 0) "2026-01-02T03:04:05.000Z" else JSONObject.NULL),
            )
            path == "/api/me/keys" -> ok(JSONObject(first.toString()).put("kdf", kdf).put("wrappedMkPw", wrappedMkPw))
            path == "/api/session/unlock" || path == "/api/instance" -> base.transport().send(method, path, null)
            path == "/api/auth/password" -> {
                if (wrong("oldAuthKey")) return err(401, "invalid_credentials")
                authKey = body.getString("newAuthKey")
                kdf = body.getJSONObject("kdf")
                wrappedMkPw = body.getString("wrappedMkPw")
                sessions.values.removeIf { !it }
                transport.jar.accept("__Host-fd_device=nuevo; Path=/")
                transport.jar.accept("__Host-fd_session=otra; Path=/")
                ok(JSONObject().put("ok", true))
            }
            path == "/api/me/recovery-key" -> {
                if (wrong("authKey")) return err(401, "invalid_credentials")
                recovery = body
                ok(JSONObject().put("ok", true))
            }
            path == "/api/me/totp/begin" -> if (wrong("authKey")) err(401, "invalid_credentials") else ok(JSONObject().put("secret", secret).put("uri", uri))
            path == "/api/me/totp/enable" -> when {
                totp -> err(409, "conflict")
                body.getString("code") != "123456" -> err(400, "invalid_totp")
                else -> ok(JSONObject().put("totpEnabled", true)).also { totp = true }
            }
            path == "/api/me/totp/disable" -> when {
                !totp -> err(409, "conflict")
                wrong("authKey") -> err(401, "invalid_credentials")
                body.getString("code") != "123456" -> err(401, "invalid_totp")
                else -> ok(JSONObject().put("totpEnabled", false)).also { totp = false }
            }
            path == "/api/me/sessions" -> LoginResponse(200, JSONArray(sessions.map { (id, current) ->
                JSONObject().put("id", id.toString()).put("current", current).put("label", "Chrome\u202e").put("remember", true)
                    .put("createdAt", "2026-01-02T03:04:05.000Z").put("lastSeen", "2026-01-02T03:04:05.000Z")
            }).toString())
            method == "DELETE" -> if (sessions.remove(Id.parse(path.substringAfterLast('/'))) == null) err(404, "not_found") else LoginResponse(204, "")
            path == "/api/me/security/ack" -> LoginResponse(200, """{"failedLogins":0}""").also { failed = 0 }
            path == "/api/auth/logout" -> LoginResponse(204, "").also { alive = false }
            path == "/api/auth/logout-all" -> LoginResponse(204, "").also { alive = false }
            path == "/api/notice" -> LoginResponse(200, """{"version":1,"es":"Aviso","en":"Notice"}""")
            path == "/api/about" -> LoginResponse(200, """{"version":"1.2.3","license":"AGPL","sourceUrl":"javascript:alert(1)"}""")
            else -> throw IOException(path)
        }
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class AccountPanelTest : CryptoTestBase() {
    private inner class Case(val scope: TestScope) : PanelHost {
        val server = SettingsServer()
        val events = ArrayList<String>()
        /** MK guardada en el teléfono. */
        var savedMk: ByteArray? = server.base.mk
        var onScore: () -> Unit = {}
        /** Con la contraseña ya comprobada y lo nuevo a medio preparar. */
        var onOpenKeys: () -> Unit = {}
        var onSaveDoubt: (Doubt) -> Unit = {}
        /** El disco no deja escribir la nota. */
        var diskFull = false
        var webClears = true

        override fun openKeys(userId: Id, sessionSecret: ByteArray): AccountKeys? {
            assertArrayEquals(server.base.secret, sessionSecret)
            onOpenKeys()
            return savedMk?.let { AccountKeys(it.copyOf(), ByteArray(32), ByteArray(32)) }
        }
        override val canScorePasswords = true
        override suspend fun scorePassword(password: String, inputs: List<String>): Int? {
            onScore()
            assertEquals(listOf("ana", "Mi Nube"), inputs)
            return if (password == NEW_PASSWORD) 4 else 1
        }
        override fun closeMeter() = Unit
        override var doubt = Doubt()
        override suspend fun saveDoubt(doubt: Doubt) {
            if (diskFull) throw LoginError("doubt_unsaved")
            this.doubt = doubt
            onSaveDoubt(doubt)
        }
        override fun deviceCookie(setCookie: String) { events += "cookie $setCookie" }
        override fun accountChanged() { events += "changed" }
        override fun sessionLost() { events += "lost" }
        override fun signedOut(everywhere: Boolean) { events += if (everywhere) "out all" else "out here" }
        override suspend fun clearLocalData(user: Id): Boolean {
            events += "clear $user"
            return webClears
        }
        override suspend fun forgetMarks(user: Id): Boolean {
            events += "marks $user"
            return webClears
        }

        var panel = open()
        val ui get() = panel.ui.value
        val error get() = ui.error?.code

        /** Los ajustes desde cero, como al volver a abrir la app. */
        fun open() = AccountPanel(this, server.transport, scope.backgroundScope, StandardTestDispatcher(scope.testScheduler))
            .also { it.start() }
        fun run() = scope.runCurrent()
        /** Con los reintentos. */
        fun settle() {
            scope.advanceTimeBy(20_000)
            scope.runCurrent()
        }
        fun change(current: String = PASSWORD, next: String = NEW_PASSWORD) {
            run()
            panel.changePassword(current, next)
            settle()
        }
        fun posts0(path: String) = server.log.count { it.first == "POST $path" }
        fun posts(path: String) = server.log.filter { it.first == "POST $path" }.map { it.second!! }

        /** La cuenta se abre con [password] y con ninguna de [not]. */
        fun assertOpens(password: String, vararg not: String) {
            fun keys(p: String) = derivePasswordKeys(p, KdfParams(server.kdf.getLong("memKiB"), server.kdf.getLong("iterations"), b(server.kdf.getString("salt"))))
            val good = keys(password)
            assertEquals(server.authKey, encodeB64Url(good.authKey))
            assertArrayEquals(server.base.mk, unwrapMasterKey(good.kekPw, b(server.wrappedMkPw), Ids.user, MasterKeyKind.PW))
            not.forEach { assertFalse(server.authKey == encodeB64Url(keys(it).authKey)) }
        }
        fun b(s: String): ByteArray = Base64.getUrlDecoder().decode(s)

        fun toKey(password: String = PASSWORD, despiteDoubt: Boolean = false): String {
            run()
            panel.open(Page.RECOVERY)
            panel.newKey(password, despiteDoubt)
            run()
            return ui.key!!.display
        }
        fun confirm() {
            panel.confirmKey(ui.key!!.let { it.display.split('-')[it.index + 1] })
            settle()
        }
        fun assertRecovers(key: String) {
            val rec = RecoveryKey.deriveKeys(RecoveryKey.parse(key))
            assertEquals(encodeB64Url(rec.recAuth), server.recovery!!.getString("recAuth"))
            assertArrayEquals(server.base.mk, unwrapMasterKey(rec.kekRec, b(server.recovery!!.getString("wrappedMkRec")), Ids.user, MasterKeyKind.REC))
        }
    }

    private fun case(block: Case.() -> Unit) = runTest { Case(this).block() }

    // --- Contraseña ------------------------------------------------------------------------

    @Test
    fun `contraseña - se cambia sobre la misma MK, sin salir del teléfono y con solo la cookie de dispositivo`() = case {
        change()
        assertEquals(Done.PASSWORD_CHANGED, ui.done)
        assertNull(error)
        assertOpens(NEW_PASSWORD, PASSWORD)
        assertEquals(listOf("cookie __Host-fd_device=nuevo; Path=/"), events)
        assertFalse(doubt.any)
        assertFalse(server.log.any { it.second?.contains(PASSWORD) == true || it.second?.contains(NEW_PASSWORD) == true })
    }

    @Test
    fun `contraseña - una equivocada, una débil o unas claves que no cuadran no envían nada`() = case {
        change(current = "no es esta ni de lejos")
        assertEquals("wrong_password", error)
        change(next = "larga pero adivinable")
        assertEquals("weak_password", error)
        savedMk = randomBytes(32)
        change()
        assertEquals("identity_mismatch", error)
        assertTrue(posts("/api/auth/password").isEmpty())
        assertFalse(doubt.any)
        assertOpens(PASSWORD)
    }

    @Test
    fun `contraseña - sin respuesta se mira qué quedó, se aplicara o no`() {
        for (fault in listOf(Fault.LOST_REPLY, Fault.BROKEN_REPLY)) case {
            server.faults += fault
            change()
            assertEquals(Done.PASSWORD_CHANGED, ui.done)
            assertEquals(1, posts("/api/auth/password").size)
            assertOpens(NEW_PASSWORD, PASSWORD)
            assertFalse(doubt.any)
        }
        case {
            server.faults += listOf(Fault.LOST, Fault.LOST)
            change()
            assertEquals(Done.PASSWORD_CHANGED, ui.done)
            // Siempre el mismo envío: si llegara uno atrasado, el resultado sería el mismo.
            assertEquals(3, posts("/api/auth/password").size)
            assertEquals(1, posts("/api/auth/password").toSet().size)
            assertOpens(NEW_PASSWORD, PASSWORD)
        }
    }

    @Test
    fun `contraseña - sin red después, queda en duda, se dice y se resuelve al comprobar`() = case {
        run()
        var cut = false
        server.fail = { call ->
            if (call == "POST /api/auth/password") cut = true
            if (cut && call.startsWith("GET")) throw IOException() else null
        }
        server.faults += listOf(Fault.LOST_REPLY, Fault.LOST, Fault.LOST)
        change()
        assertEquals("password_maybe", error)
        assertNotNull(doubt.password)
        panel.check()
        run()
        assertEquals("network", error)
        assertNotNull(ui.doubt.password)
        server.fail = { null }
        panel.check()
        run()
        assertNull(error)
        assertEquals(Done.PASSWORD_CHANGED, ui.settled)
        assertFalse(doubt.any)
        assertOpens(NEW_PASSWORD, PASSWORD)
    }

    @Test
    fun `contraseña - la app muere a mitad y al volver se sabe cuál quedó`() {
        for (fault in listOf(Fault.LOST_REPLY, Fault.LOST)) case {
            run()
            var saved: Doubt? = null
            onSaveDoubt = {
                if (it.password != null && saved == null) {
                    // Anotado antes de enviar nada.
                    assertTrue(posts("/api/auth/password").isEmpty())
                    saved = it
                }
            }
            server.faults += listOf(fault, Fault.LOST, Fault.LOST)
            panel.changePassword(PASSWORD, NEW_PASSWORD)
            run()
            panel.close()
            settle()
            onSaveDoubt = {}
            doubt = Doubt.parse(saved!!.serialize())
            panel = open()
            run()
            if (fault == Fault.LOST_REPLY) {
                assertEquals(Done.PASSWORD_CHANGED, ui.settled)
                assertOpens(NEW_PASSWORD, PASSWORD)
            } else {
                // Vale la anterior ahora mismo, pero pase el tiempo que pase no consta que el cambio no llegue.
                scope.advanceTimeBy(100L * 24 * 3600 * 1000)
                panel.check()
                run()
                assertTrue(ui.oldPassword)
                assertNull(ui.settled)
                assertNotNull(doubt.password)
                assertOpens(PASSWORD, NEW_PASSWORD)
                // Un cambio posterior comprobado lo deja resuelto.
                server.faults.clear()
                change()
                assertEquals(Done.PASSWORD_CHANGED, ui.done)
                assertFalse(ui.oldPassword)
            }
            assertFalse(doubt.any)
        }
    }

    @Test
    fun `contraseña - si otro dispositivo se adelanta no se dice que se cambió`() = case {
        run()
        server.fail = { call ->
            if (call == "POST /api/auth/password") {
                server.authKey = "otra"
                server.kdf = JSONObject(server.kdf.toString()).put("salt", encodeB64Url(randomBytes(16)))
            }
            null
        }
        change()
        assertEquals("conflict", error)
        assertNull(ui.done)
        assertFalse(doubt.any)
    }

    @Test
    fun `contraseña - un rechazo claro es un rechazo, y un servidor que dice que sí sin guardarlo no cuela`() = case {
        server.fail = { if (it == "POST /api/auth/password") LoginResponse(429, """{"error":"rate_limited"}""") else null }
        change()
        assertEquals("rate_limited", error)
        assertFalse(doubt.any)
        server.fail = { if (it == "POST /api/auth/password") LoginResponse(200, """{"ok":true}""") else null }
        change()
        assertEquals("password_maybe", error)
        assertNotNull(doubt.password)
        assertNull(ui.done)
    }

    @Test
    fun `contraseña - al bloquear antes de enviar no se envía`() = case {
        run()
        onScore = { panel.hide() }
        change()
        assertEquals("interrupted", error)
        assertTrue(posts("/api/auth/password").isEmpty())
        assertFalse(doubt.any)
    }

    @Test
    fun `sin poder escribir la nota no se envía ningún cambio`() = case {
        run()
        diskFull = true
        change()
        assertEquals("doubt_unsaved", error)
        val key = toKey()
        confirm()
        assertEquals("doubt_unsaved", error)
        panel.open(Page.TOTP)
        panel.beginTotp(PASSWORD)
        run()
        panel.enableTotp("123456")
        run()
        assertEquals("doubt_unsaved", error)
        for (path in listOf("/api/auth/password", "/api/me/recovery-key", "/api/me/totp/enable")) assertTrue(path, posts(path).isEmpty())
        assertFalse(key.isEmpty())
    }

    @Test
    fun `contraseña - un «sí» sin poder leer qué quedó sigue en duda`() = case {
        run()
        var sent = false
        server.fail = { call ->
            if (call == "POST /api/auth/password") sent = true
            if (sent && call == "GET /api/me/keys") throw IOException() else null
        }
        // El que dice que sí puede no haber guardado nada.
        change()
        assertEquals("password_maybe", error)
        assertNull(ui.done)
        assertNotNull(doubt.password)
        server.fail = { null }
        panel.check()
        run()
        assertEquals(Done.PASSWORD_CHANGED, ui.settled)
        assertFalse(doubt.any)
    }

    @Test
    fun `contraseña - el usuario puede darla por resuelta`() = case {
        doubt = Doubt(password = Doubt.Salts(b(server.kdf.getString("salt")), randomBytes(16)), recovery = true)
        panel = open()
        run()
        assertTrue(ui.oldPassword)
        panel.resolve { copy(password = null) }
        run()
        assertNull(doubt.password)
        assertFalse(ui.oldPassword)
        assertTrue(doubt.recovery)
    }

    // --- Clave de recuperación -------------------------------------------------------------

    @Test
    fun `recuperación - nada se envía hasta confirmar, y lo guardado se abre con la clave mostrada`() = case {
        val key = toKey()
        assertTrue(posts("/api/me/recovery-key").isEmpty())
        panel.confirmKey("0000")
        assertEquals("group_mismatch", error)
        assertTrue(posts("/api/me/recovery-key").isEmpty())
        confirm()
        assertEquals(Done.KEY_SAVED, ui.done)
        assertNull(ui.key)
        assertRecovers(key)
        assertFalse(server.log.any { it.second?.contains(key) == true })
    }

    @Test
    fun `recuperación - sin respuesta se repite lo mismo, y si sigue en duda se conservan las dos`() = case {
        val key = toKey()
        server.faults += listOf(Fault.LOST_REPLY, Fault.LOST, Fault.LOST)
        confirm()
        assertEquals("recovery_maybe", error)
        assertTrue(ui.canResend)
        assertTrue(doubt.recovery)
        panel.resendKey()
        settle()
        assertEquals(Done.KEY_SAVED, ui.done)
        assertEquals(1, posts("/api/me/recovery-key").toSet().size)
        assertFalse(doubt.any)
        assertRecovers(key)
    }

    @Test
    fun `recuperación - rechazar otra clave no borra la duda de la anterior`() = case {
        toKey()
        server.faults += listOf(Fault.LOST_REPLY, Fault.LOST, Fault.LOST)
        confirm()
        assertTrue(panel.back())
        assertFalse(ui.canResend)
        toKey(despiteDoubt = true)
        server.fail = { if (it.startsWith("POST /api/me/rec")) LoginResponse(429, """{"error":"rate_limited"}""") else null }
        confirm()
        assertEquals("rate_limited", error)
        assertEquals(Done.KEY_DISCARDED, ui.done)
        assertTrue(doubt.recovery)
    }

    @Test
    fun `recuperación - con un envío que aún puede llegar no se da por buena otra clave hasta cambiar la contraseña`() = case {
        val first = toKey()
        server.faults += listOf(Fault.LOST, Fault.LOST, Fault.LOST)
        confirm()
        val held = posts("/api/me/recovery-key").first()
        panel.back()
        panel.open(Page.RECOVERY)
        panel.newKey(PASSWORD)
        run()
        assertEquals("recovery_pending", error)
        assertNull(ui.key)
        toKey(despiteDoubt = true)
        confirm()
        assertEquals(Done.KEY_SAVED_MAYBE, ui.done)
        assertTrue(doubt.recovery)
        // La petición retenida llega ahora: la clave que vale es la primera.
        server.transport.send("POST", "/api/me/recovery-key", held)
        assertRecovers(first)
        // Con otra contraseña ya no puede llegar, y la siguiente clave es definitiva.
        change()
        assertEquals(Done.PASSWORD_CHANGED, ui.done)
        assertTrue(doubt.recovery)
        val last = toKey(NEW_PASSWORD)
        confirm()
        assertEquals(Done.KEY_SAVED, ui.done)
        assertFalse(doubt.any)
        assertEquals(401, server.transport.send("POST", "/api/me/recovery-key", held).status)
        assertRecovers(last)
    }

    @Test
    fun `recuperación - al bloquear o salir la clave a la vista se descarta y se dice`() = case {
        toKey()
        val shown = ui.key!!
        panel.hide()
        assertNull(ui.key)
        assertTrue(shown.discarded)
        assertEquals(Done.KEY_DISCARDED, ui.done)
        panel.resendKey()
        settle()
        assertTrue(posts("/api/me/recovery-key").isEmpty())
    }

    @Test
    fun `bloquear mientras se prepara una clave o un secreto no los enseña después`() = case {
        run()
        onOpenKeys = { panel.hide() }
        panel.newKey(PASSWORD)
        run()
        assertEquals("interrupted", error)
        assertNull(ui.key)
        panel.beginTotp(PASSWORD)
        run()
        assertEquals("interrupted", error)
        assertNull(ui.totp)
    }

    // --- Dos pasos -------------------------------------------------------------------------

    @Test
    fun `dos pasos - se activa, se desactiva y la web de debajo se entera`() = case {
        run()
        panel.beginTotp("no es esta ni de lejos")
        run()
        assertEquals("wrong_password", error)
        assertTrue(posts("/api/me/totp/begin").isEmpty())
        panel.beginTotp(PASSWORD)
        run()
        assertEquals(server.secret, ui.totp?.secret)
        panel.enableTotp("000000")
        run()
        assertEquals("invalid_totp", error)
        assertNotNull(ui.totp)
        panel.enableTotp("123456")
        run()
        assertEquals(Done.TOTP_ON, ui.done)
        assertNull(ui.totp)
        assertTrue(ui.me!!.totp)
        panel.disableTotp(PASSWORD, "123456")
        run()
        assertEquals(Done.TOTP_OFF, ui.done)
        assertEquals(listOf("changed", "changed"), events)
    }

    @Test
    fun `dos pasos - sin respuesta no se afirma que se activó con esta clave ni que no`() {
        // Aplicada o no, y también si la activó otro dispositivo con otra clave: la cuenta no lo distingue.
        for ((fault, on, code) in listOf(
            Triple(Fault.LOST_REPLY, false, "totp_which"), Triple(Fault.LOST, true, "totp_which"),
            Triple(Fault.NONE, true, "totp_which"), Triple(Fault.LOST, false, "totp_maybe"),
        )) case {
            run()
            panel.open(Page.TOTP)
            panel.beginTotp(PASSWORD)
            run()
            server.totp = on
            server.faults += fault
            panel.enableTotp("123456")
            run()
            assertEquals(code, error)
            assertNull(ui.done)
            assertTrue(doubt.totp)
            assertEquals(server.totp, ui.me!!.totp)
            // Salir no dice que no se activó.
            panel.back()
            assertNull(ui.done)
            // Al volver a abrir la app sigue avisado.
            doubt = Doubt.parse(doubt.serialize())
            panel = open()
            run()
            assertTrue(ui.doubt.totp)
            if (server.totp) {
                // La salida: un código que vale la desactiva.
                panel.disableTotp(PASSWORD, "123456")
                run()
                assertEquals(Done.TOTP_OFF, ui.done)
            } else {
                panel.beginTotp(PASSWORD)
                run()
            }
            assertFalse(doubt.any)
        }
    }

    @Test
    fun `dos pasos - bloquear con la activación en camino no pide borrar la clave`() {
        for (fault in listOf(Fault.LOST_REPLY, Fault.LOST, Fault.NONE)) case {
            run()
            panel.beginTotp(PASSWORD)
            run()
            var during: Done? = Done.TOTP_DISCARDED
            server.faults += fault
            server.fail = {
                if (it == "POST /api/me/totp/enable") {
                    panel.hide()
                    during = ui.done
                }
                null
            }
            panel.enableTotp("123456")
            run()
            assertNull(during)
            assertNull(ui.totp)
            assertEquals(if (fault == Fault.NONE) Done.TOTP_ON else null, ui.done)
            assertEquals(fault != Fault.NONE, doubt.totp)
        }
    }

    @Test
    fun `dos pasos - una desactivación sin respuesta se comprueba`() = case {
        server.totp = true
        run()
        server.faults += listOf(Fault.LOST, Fault.LOST_REPLY)
        panel.disableTotp(PASSWORD, "123456")
        run()
        assertEquals("totp_off_maybe", error)
        assertTrue(ui.me!!.totp)
        panel.disableTotp(PASSWORD, "123456")
        run()
        assertEquals(Done.TOTP_OFF, ui.done)
    }

    @Test
    fun `la administracion se ofrece solo a quien el servidor dice que lo es`() = case {
        assertFalse(ui.admin)
        run()
        assertFalse(ui.admin)
        server.admin = true
        panel.refresh()
        run()
        assertTrue(ui.admin)
    }

    @Test
    fun `dos pasos - el administrador no puede quitarla y el secreto no sobrevive al bloqueo`() = case {
        server.admin = true
        run()
        panel.beginTotp(PASSWORD)
        run()
        panel.hide()
        assertNull(ui.totp)
        assertEquals(Done.TOTP_DISCARDED, ui.done)
        server.totp = true
        panel.disableTotp(PASSWORD, "123456")
        run()
        assertTrue(posts("/api/me/totp/disable").isEmpty())
    }

    @Test
    fun `dos pasos - la dirección para la app de códigos la construye esta app`() = case {
        run()
        server.uri = "otpauth://totp/x?secret=${server.secret}&algorithm=SHA512&digits=8&period=60&image=https://example.com"
        panel.beginTotp(PASSWORD)
        run()
        assertEquals(
            "otpauth://totp/Mi%20Nube:ana?issuer=Mi%20Nube&secret=${server.secret}&algorithm=SHA1&digits=6&period=30",
            ui.totp!!.uri,
        )
        // Nada de la marca se sale de su sitio.
        assertEquals(
            "otpauth://totp/a%26secret%3DB%23%C3%B1%3A:ana?issuer=a%26secret%3DB%23%C3%B1%3A&secret=${server.secret}&algorithm=SHA1&digits=6&period=30",
            TotpSecret.of(server.secret, "a&secret=B#ñ:", "ana").uri,
        )
        for (bad in listOf("", "ABCDEFGH", server.secret + "\n", server.secret + "&digits=8", server.secret.lowercase(), "A".repeat(129))) {
            val e = runCatching { TotpSecret.of(bad, "x", "ana") }.exceptionOrNull()
            assertEquals(bad, "bad_response", (e as? LoginError)?.code)
        }
    }

    // --- Sesiones y avisos -----------------------------------------------------------------

    @Test
    fun `sesiones - se cierra una o las demás, nunca la actual`() = case {
        run()
        panel.open(Page.SESSIONS)
        run()
        assertEquals(3, ui.sessions!!.size)
        assertEquals("Chrome", ui.sessions!![0].label)
        panel.closeSession(Ids.user)
        run()
        assertEquals(3, server.sessions.size)
        panel.closeSession(Ids.folder)
        run()
        assertEquals(listOf(Ids.user, Ids.file), ui.sessions!!.map { it.id })
        // Una que entró después de enseñar la lista también se cierra.
        server.sessions[Ids.folder] = false
        panel.closeOthers()
        run()
        assertEquals(setOf(Ids.user), server.sessions.keys)
        assertEquals(Done.SESSIONS_CLOSED, ui.done)
    }

    @Test
    fun `sesiones - un servidor que no cierra lo que dice no cuela`() = case {
        run()
        server.fail = { if (it.startsWith("DELETE")) LoginResponse(204, "") else null }
        panel.closeOthers()
        run()
        assertEquals("bad_response", error)
        assertNull(ui.done)
    }

    @Test
    fun `sesiones - cerrarlas todas solo se da por hecho si el servidor lo confirma`() {
        case {
            run()
            // Ni sin red ni con una respuesta rota después: no consta y no se toca nada.
            for (after in listOf<() -> LoginResponse?>({ throw IOException() }, { LoginResponse(500, "") })) {
                server.fail = { if (it == "POST /api/auth/logout-all") LoginResponse(204, "") else if (it == "GET /api/me") after() else null }
                panel.closeAll()
                run()
                assertEquals("sessions_maybe", error)
                assertTrue(ui.canLeave)
                assertTrue(events.isEmpty())
            }
            // El usuario puede limpiar solo este teléfono, y es lo que se dice.
            panel.leaveHere()
            run()
            assertEquals(listOf("out here"), events)
            assertEquals(1, posts0("/api/auth/logout"))
        }
        case {
            run()
            server.faults += Fault.LOST
            panel.closeAll()
            run()
            assertEquals("sessions_maybe", error)
            panel.closeAll()
            run()
            assertEquals(listOf("out all"), events)
        }
        // La sesión ya no vale, pero no consta que se cerraran las demás.
        case {
            run()
            server.alive = false
            panel.closeAll()
            run()
            assertEquals(listOf("out here"), events)
        }
    }

    @Test
    fun `una sesión perdida se avisa una vez y cerrado no se toca nada más`() = case {
        run()
        server.alive = false
        panel.changePassword(PASSWORD, NEW_PASSWORD)
        run()
        assertEquals(listOf("lost"), events)
        panel.close()
        panel.closeAll()
        panel.forgetMarks()
        run()
        assertEquals(listOf("lost"), events)
    }

    @Test
    fun `intentos fallidos - se enseñan y al leerlos se avisa al servidor`() = case {
        server.failed = 3
        run()
        assertEquals(3, ui.me?.failedLogins)
        assertEquals(Instant.parse("2026-01-02T03:04:05Z").toEpochMilli(), ui.me?.lastFailedAt)
        panel.ackFailedLogins()
        assertEquals(0, ui.me?.failedLogins)
        run()
        assertEquals(0, server.failed)
        assertEquals(listOf("changed"), events)
    }

    @Test
    fun `sin red se dice y se puede reintentar, y del servidor solo se enlaza https`() = case {
        server.fail = { throw IOException() }
        run()
        assertEquals("network", error)
        assertFalse(ui.loading)
        server.fail = { null }
        panel.refresh()
        run()
        assertEquals("ana", ui.me?.username)
        panel.open(Page.ABOUT)
        run()
        assertEquals("1.2.3", ui.about?.version)
        assertNull(ui.about?.sourceUrl)
    }

    @Test
    fun `atrás vuelve al índice y luego deja salir, pero no con algo en marcha`() = case {
        run()
        panel.open(Page.DATA)
        panel.clearLocalData()
        assertTrue(panel.back())
        assertEquals(Page.DATA, ui.page)
        run()
        assertEquals(listOf("clear ${Ids.user}"), events)
        assertEquals(Done.DATA_CLEARED, ui.done)
        assertTrue(panel.back())
        assertEquals(Page.INDEX, ui.page)
        assertFalse(panel.back())
    }

    @Test
    fun `si los datos de la web no se borran se avisa y no se da por hecho`() = case {
        run()
        webClears = false
        panel.open(Page.DATA)
        panel.clearLocalData()
        run()
        assertEquals("web_data", error)
        assertNull(ui.done)
        panel.forgetMarks()
        run()
        assertEquals("web_data", error)
        assertEquals(listOf("clear ${Ids.user}", "marks ${Ids.user}"), events)
    }

    @Test
    fun `lo que hace una operación en la app no alcanza a otra sesión ni a otra pantalla`() {
        var session: String? = "a"
        var onScreen = true
        val done = ArrayList<String>()
        val bound = SessionBound("a", { session }) { onScreen }
        assertTrue(bound.run { done += "claves" })
        bound.navigate { done += "pantalla" }
        // Con otra cuenta a la vista se limpia la suya, sin moverse de donde está el usuario.
        onScreen = false
        assertTrue(bound.run { done += "claves" })
        bound.navigate { done += "pantalla" }
        for (other in listOf("b", null)) {
            session = other
            assertFalse(bound.run { done += "otra" })
        }
        assertEquals(listOf("claves", "pantalla", "claves"), done)
    }

    @Test
    fun `una nota ilegible es una duda, y una que no se escribe se dice`() {
        val dir = Files.createTempDirectory("doubts").toFile()
        try {
            val (a, b) = "a".repeat(32) to "b".repeat(32)
            val store = DoubtStore(dir)
            File(dir, a).writeText("{")
            // Un directorio con su nombre: está y no se puede leer.
            File(dir, b).mkdir()
            val back = store.load(setOf(a, b, "c".repeat(32)))
            assertEquals(setOf(a, b), back.keys)
            assertTrue(back.values.all { it.unreadable && it.any && it.recoveryPending })
            // Otra duda encima no borra que hubo una ilegible.
            store.save(a, back[a]!!.copy(recovery = true))
            assertTrue(store.load(setOf(a))[a]!!.unreadable)
            File(dir, "$b/x").writeText("")
            assertEquals("doubt_unsaved", (runCatching { store.save(b, Doubt(recovery = true)) }.exceptionOrNull() as? LoginError)?.code)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `un aviso resuelto no reaparece aunque el archivo no se deje borrar`() {
        val dir = Files.createTempDirectory("doubts").toFile()
        try {
            val id = "a".repeat(32)
            // Borrar falla; escribir encima, no.
            val store = DoubtStore(dir) { }
            store.save(id, Doubt(recovery = true))
            store.save(id, Doubt())
            assertTrue(File(dir, id).exists())
            assertTrue(DoubtStore(dir).load(setOf(id)).isEmpty())
            // Ni lo uno ni lo otro: un directorio con algo dentro.
            File(dir, id).delete()
            File(dir, "$id/x").apply { parentFile!!.mkdir() }.writeText("")
            assertEquals("doubt_unsaved", (runCatching { DoubtStore(dir).save(id, Doubt()) }.exceptionOrNull() as? LoginError)?.code)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun `si no se puede guardar que está resuelto se dice y el aviso sigue`() = case {
        doubt = Doubt(recovery = true)
        panel = open()
        run()
        diskFull = true
        panel.resolve { copy(recovery = false) }
        run()
        assertEquals("doubt_kept", error)
        assertTrue(ui.doubt.recovery)
        diskFull = false
        panel.resolve { copy(recovery = false) }
        run()
        assertNull(error)
        assertFalse(ui.doubt.any)
    }

    @Test
    fun `lo que queda en duda se guarda sin secretos y por cuenta`() {
        val dir = Files.createTempDirectory("doubts").toFile()
        try {
            val (a, b) = "a".repeat(32) to "b".repeat(32)
            val store = DoubtStore(dir)
            val salts = Doubt.Salts(randomBytes(16), randomBytes(16))
            store.save(a, Doubt(salts, recovery = true))
            store.save(b, Doubt(recovery = true))
            val back = DoubtStore(dir).load(setOf(a, b))
            assertArrayEquals(salts.new, back[a]?.password?.new)
            assertTrue(back[a]!!.recovery)
            assertNull(back[b]?.password)
            assertEquals(Doubt.Outcome.OTHER, salts.outcome(randomBytes(16)))
            store.save(a, Doubt())
            store.retain(setOf(a))
            assertTrue(store.load(setOf(a, b)).isEmpty())
        } finally {
            dir.deleteRecursively()
        }
    }
}
