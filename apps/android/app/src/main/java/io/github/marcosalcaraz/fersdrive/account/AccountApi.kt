package io.github.marcosalcaraz.fersdrive.account

import io.github.marcosalcaraz.fersdrive.core.Labels
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.login.LoginApi
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginTransport
import io.github.marcosalcaraz.fersdrive.login.ServerKeys
import io.github.marcosalcaraz.fersdrive.login.ServerText
import io.github.marcosalcaraz.fersdrive.login.USERNAME
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import io.github.marcosalcaraz.fersdrive.login.optStringOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.time.Instant

/** `GET /api/me`. */
data class Me(
    val id: Id,
    val username: String,
    val admin: Boolean,
    val totp: Boolean,
    /** Intentos fallidos de entrar desde el último aviso leído. */
    val failedLogins: Int,
    val lastFailedAt: Long?,
)

class DeviceSession(
    val id: Id,
    val current: Boolean,
    val label: String?,
    val remember: Boolean,
    val createdAt: Long,
    val lastSeen: Long,
)

/** El software del servidor y su aviso de privacidad. [sourceUrl] es https o null. */
class ServerAbout(val version: String, val sourceUrl: String?, val notice: ServerText)

/** Lo que usan los ajustes de la cuenta. Bloquea: siempre fuera del hilo principal. */
class AccountApi(transport: LoginTransport) {
    private val api = LoginApi(transport)

    /** Cookie de dispositivo conocido que mandó el servidor, o null. */
    val deviceCookie: String? get() = api.jar.received().lastOrNull()

    fun keys(): ServerKeys = api.keys()
    fun sessionSecret(user: Id): ByteArray = api.sessionSecret(user)
    fun brandName(): String = Labels.clean(api.brandName()) ?: throw LoginError("bad_response")

    fun me(): Me = api.call("GET", "/api/me") { o ->
        Me(
            id = Id.parse(o.getString("id")),
            username = o.getString("username").also { require(USERNAME.matches(it)) },
            admin = o.getString("role") == "admin",
            totp = o.getBoolean("totpEnabled"),
            failedLogins = o.getInt("failedLogins").coerceAtLeast(0),
            lastFailedAt = o.optStringOrNull("lastFailedLoginAt")?.let { Instant.parse(it).toEpochMilli() },
        )
    }

    fun ackFailedLogins() = api.call("POST", "/api/me/security/ack") { }

    fun changePassword(body: JSONObject) = api.call("POST", "/api/auth/password", body, ::ok)
    fun changeRecoveryKey(body: JSONObject) = api.call("POST", "/api/me/recovery-key", body, ::ok)

    private fun ok(o: JSONObject) {
        if (!o.optBoolean("ok")) throw LoginError("bad_response")
    }

    /** El secreto propuesto, sin comprobar: ver `TotpSecret.of`. */
    fun beginTotp(authKey: ByteArray): String =
        api.call("POST", "/api/me/totp/begin", JSONObject().put("authKey", encodeB64Url(authKey))) { it.getString("secret") }

    fun enableTotp(code: String) = api.call("POST", "/api/me/totp/enable", JSONObject().put("code", code)) { o ->
        if (!o.getBoolean("totpEnabled")) throw LoginError("bad_response")
    }

    fun disableTotp(authKey: ByteArray, code: String) =
        api.call("POST", "/api/me/totp/disable", JSONObject().put("authKey", encodeB64Url(authKey)).put("code", code)) { o ->
            if (o.getBoolean("totpEnabled")) throw LoginError("bad_response")
        }

    fun sessions(): List<DeviceSession> = api.read(api.send("GET", "/api/me/sessions")) { text ->
        val list = JSONArray(text)
        List(list.length()) { list.getJSONObject(it) }.map { o ->
            DeviceSession(
                id = Id.parse(o.getString("id")),
                current = o.getBoolean("current"),
                label = Labels.clean(o.optStringOrNull("label"), 100),
                remember = o.getBoolean("remember"),
                createdAt = Instant.parse(o.getString("createdAt")).toEpochMilli(),
                lastSeen = Instant.parse(o.getString("lastSeen")).toEpochMilli(),
            )
        }
    }

    /** Cierra otra sesión; si ya no existe, también vale. */
    fun closeSession(id: Id) = try {
        api.read(api.send("DELETE", "/api/me/sessions/$id")) { }
    } catch (e: LoginError) {
        if (e.code != "not_found") throw e
        Unit
    }

    fun logout() = api.read(api.send("POST", "/api/auth/logout")) { }
    fun closeAllSessions() = api.read(api.send("POST", "/api/auth/logout-all")) { }

    fun about(): ServerAbout {
        val notice = api.call("GET", "/api/notice") { ServerText(it.optStringOrNull("es"), it.optStringOrNull("en")) }
        return api.call("GET", "/api/about") { o ->
            ServerAbout(
                version = Labels.clean(o.getString("version")) ?: throw LoginError("bad_response"),
                sourceUrl = o.optStringOrNull("sourceUrl")?.takeIf { ServerUrl.originOf(it)?.startsWith("https://") == true },
                notice = notice,
            )
        }
    }
}
