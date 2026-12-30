package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.util.Base64

/** Error del inicio de sesión con el código del servidor (o uno propio); sin datos del usuario. */
class LoginError(val code: String, val retryAfter: Int? = null, val status: Int = 0) : Exception(code)

class LoginResponse(val status: Int, val body: String)

/** Peticiones de un inicio de sesión, con sus cookies aparte de las del WebView. */
interface LoginTransport {
    val jar: CookieJar

    @Throws(IOException::class)
    fun send(method: String, path: String, json: String?): LoginResponse
}

/**
 * Cookies de un inicio de sesión en curso. Empieza con las del perfil (dispositivo conocido) menos la
 * de sesión, y guarda tal cual las que manda el servidor para instalarlas al final.
 */
open class CookieJar(initial: String?) {
    private val values = LinkedHashMap<String, String>()
    private val received = LinkedHashMap<String, String>()

    init {
        initial?.split(';')?.forEach { part ->
            val name = part.substringBefore('=').trim()
            if (name.isNotEmpty() && '=' in part && name != SESSION_COOKIE) values[name] = part.substringAfter('=').trim()
        }
    }

    open fun accept(setCookie: String) {
        val pair = setCookie.substringBefore(';')
        val name = pair.substringBefore('=').trim()
        if (name.isEmpty() || '=' !in pair) return
        val value = pair.substringAfter('=').trim()
        if (value.isEmpty()) values.remove(name) else values[name] = value
        received[name] = setCookie
    }

    open fun header(): String? = values.entries.joinToString("; ") { "${it.key}=${it.value}" }.ifEmpty { null }

    /** `Set-Cookie` recibidas, la última de cada nombre. */
    fun received(): List<String> = received.values.toList()

    val session: String? get() = values[SESSION_COOKIE]
    val hasSession: Boolean get() = session != null

    companion object {
        const val SESSION_COOKIE = "__Host-fd_session"
        const val DEVICE_COOKIE = "__Host-fd_device"

        /** Valor de la cookie de sesión en una cabecera `Cookie`, o null. */
        fun sessionOf(header: String?): String? = header?.split(';')?.map(String::trim)
            ?.firstOrNull { it.startsWith("$SESSION_COOKIE=") }?.substringAfter('=')?.ifEmpty { null }

        const val CLEAR_SESSION = "$SESSION_COOKIE=; Path=/; Max-Age=0; Secure; HttpOnly; SameSite=Strict"
    }
}

/** Una sesión ya abierta: siempre las mismas cookies, aunque el servidor mande otras. Sin estado: vale entre hilos. */
class FixedCookies(private val cookies: String) : CookieJar(null) {
    override fun accept(setCookie: String) = Unit
    override fun header(): String = cookies
}

/** Como [FixedCookies], pero guarda la de dispositivo conocido, que cambia con la contraseña. */
class SettingsCookies(private val cookies: String) : CookieJar(null) {
    override fun accept(setCookie: String) {
        if (setCookie.substringBefore('=').trim() == DEVICE_COOKIE) super.accept(setCookie)
    }
    override fun header(): String = cookies
}

/** HTTPS sin redirecciones, sin caché y con respuestas acotadas. */
class LoginHttp(
    private val origin: String,
    private val userAgent: String,
    override val jar: CookieJar,
    private val maxBody: Int = MAX_BODY,
    private val readMs: Int = 30_000,
) : LoginTransport {
    override fun send(method: String, path: String, json: String?): LoginResponse {
        require(origin.startsWith("https://"))
        val conn = URL(origin + path).openConnection() as HttpURLConnection
        try {
            conn.requestMethod = method
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 15_000
            conn.readTimeout = readMs
            conn.useCaches = false
            conn.setRequestProperty("Accept", "application/json")
            conn.setRequestProperty("User-Agent", userAgent)
            jar.header()?.let { conn.setRequestProperty("Cookie", it) }
            if (method != "GET") {
                conn.setRequestProperty("x-fd-csrf", "1")
                val body = (json ?: "{}").toByteArray(Charsets.UTF_8)
                conn.setRequestProperty("Content-Type", "application/json")
                conn.doOutput = true
                conn.setFixedLengthStreamingMode(body.size)
                conn.outputStream.use { it.write(body) }
                body.fill(0)
            }
            val status = conn.responseCode
            conn.headerFields.forEach { (name, list) ->
                if (name.equals("Set-Cookie", ignoreCase = true)) list.forEach(jar::accept)
            }
            val stream = if (status >= 400) conn.errorStream else conn.inputStream
            return LoginResponse(status, stream?.use { readBounded(it, maxBody) } ?: "")
        } finally {
            conn.disconnect()
        }
    }

    internal companion object {
        private const val MAX_BODY = 256 * 1024

        fun readBounded(input: InputStream, maxBody: Int): String {
            val out = ByteArrayOutputStream()
            val chunk = ByteArray(8192)
            while (true) {
                val n = input.read(chunk)
                if (n < 0) return out.toString("UTF-8")
                out.write(chunk, 0, n)
                if (out.size() > maxBody) throw IOException("too_large")
            }
        }
    }
}

class TurnstileConfig(val siteKey: String, /** Origen dedicado, o null si el widget va en el de la cuenta. */ val origin: String?)

/** Texto del servidor en los dos idiomas. */
class ServerText(private val es: String?, private val en: String?) {
    fun text(language: String): String? = if (language == "es") es ?: en else en ?: es
}

class LoginConfig(val turnstile: TurnstileConfig?, val maintenance: ServerText?)

/** Lo que devuelve `GET /api/me/keys` y hace falta para abrir y comprobar la identidad. */
class ServerKeys(
    val userId: Id,
    val wrappedMk: ByteArray,
    val wrappedSkEnc: ByteArray,
    val wrappedSkSign: ByteArray,
    val pkEnc: ByteArray,
    val pkSign: ByteArray,
    val pkSig: ByteArray,
    val keyVersion: Long,
    /** Para volver a derivar la contraseña al desbloquear. */
    val kdf: KdfParams? = null,
    val rootId: Id? = null,
)

/** Enlace de invitación o de configuración (`POST /api/auth/link`). */
class LinkInfo(
    val kind: String,
    /** Solo en configuración: la cuenta ya existe. */
    val username: String?,
    val userId: Id?,
    val totpRequired: Boolean,
    val noticeVersion: Int,
    val notice: ServerText,
)

/** Secreto TOTP propuesto por el servidor. No es un `data class`: su `toString` no lo enseña. */
class TotpSecret private constructor(val secret: String, val uri: String) {
    companion object {
        private val SECRET = Regex("^[A-Z2-7]{26,128}$")

        /**
         * La dirección se construye aquí, con los parámetros de `totp.ts` del servidor, y no se usa la suya:
         * otra podría dar códigos que no valen o abrir otra cosa en la app de códigos.
         */
        fun of(secret: String, issuer: String, username: String): TotpSecret {
            if (!SECRET.matches(secret)) throw LoginError("bad_response")
            val name = encode(issuer)
            return TotpSecret(
                secret,
                "otpauth://totp/$name:${encode(username)}?issuer=$name&secret=$secret&algorithm=SHA1&digits=6&period=30",
            )
        }

        private fun encode(text: String) = text.toByteArray().joinToString("") {
            val c = (it.toInt() and 0xff).toChar()
            if (c in 'A'..'Z' || c in 'a'..'z' || c in '0'..'9' || c in "-_.~") c.toString() else "%%%02X".format(c.code)
        }
    }
}

class RecoveryStart(val token: String, val userId: Id, val wrappedMk: ByteArray)

/** API de autenticación del servidor. Bloquea: siempre fuera del hilo principal. */
class LoginApi(private val transport: LoginTransport) {
    val jar: CookieJar get() = transport.jar

    fun config(): LoginConfig = call("GET", "/api/auth/config") { o ->
        val siteKey = o.optStringOrNull("turnstileSiteKey")
        val turnstile = siteKey?.let {
            if (!SITE_KEY.matches(it)) throw LoginError("bad_response")
            val dedicated = o.optStringOrNull("turnstileOrigin")?.let { url ->
                ServerUrl.originOf(url)?.takeIf { origin -> origin.startsWith("https://") } ?: throw LoginError("bad_response")
            }
            TurnstileConfig(it, dedicated)
        }
        val m = o.optJSONObject("maintenance")?.takeIf { it.optBoolean("active") }
        val text = m?.optJSONObject("message")
        LoginConfig(turnstile, m?.let { ServerText(text?.optStringOrNull("es"), text?.optStringOrNull("en")) })
    }

    fun prelogin(username: String): KdfParams =
        call("POST", "/api/auth/prelogin", JSONObject().put("username", username)) { o ->
            kdf(o.getJSONObject("kdf"))
        }

    private fun kdf(k: JSONObject) =
        KdfParams(k.getLong("memKiB"), k.getLong("iterations"), k.b64("salt"), k.getString("alg"), k.getInt("parallelism"))

    /** true si falta el código TOTP. */
    fun login(username: String, authKey: ByteArray, remember: Boolean, turnstile: String?): Boolean {
        val body = JSONObject().put("username", username).put("authKey", encodeB64Url(authKey)).put("remember", remember)
        if (turnstile != null) body.put("turnstile", turnstile)
        return call("POST", "/api/auth/login", body) { o ->
            when (o.getString("stage")) {
                "full" -> false
                "pending_totp" -> true
                else -> throw LoginError("bad_response")
            }
        }
    }

    fun totp(code: String) = call("POST", "/api/auth/totp", JSONObject().put("code", code)) { o ->
        if (o.getString("stage") != "full") throw LoginError("bad_response")
    }

    fun keys(): ServerKeys = call("GET", "/api/me/keys") { o ->
        ServerKeys(
            userId = Id.parse(o.getString("userId")),
            wrappedMk = o.b64("wrappedMkPw"),
            wrappedSkEnc = o.b64("wrappedSkEnc"),
            wrappedSkSign = o.b64("wrappedSkSign"),
            pkEnc = o.b64("pkEnc"),
            pkSign = o.b64("pkSign"),
            pkSig = o.b64("pkSig"),
            keyVersion = o.getLong("identityKeyVersion"),
            kdf = o.optJSONObject("kdf")?.let(::kdf),
            rootId = o.optJSONObject("root")?.let { Id.parse(it.getString("id")) },
        )
    }

    /** Secreto de la sesión (32 bytes): envuelve lo que se guarda en el teléfono. */
    fun sessionSecret(user: Id): ByteArray = call("POST", "/api/session/unlock", JSONObject()) { o ->
        if (Id.parse(o.getString("userId")) != user) throw LoginError("bad_response")
        o.b64("sessionSecret").also { if (it.size != 32) throw LoginError("bad_response") }
    }

    fun brandName(): String = call("GET", "/api/instance") { it.getJSONObject("brand").getString("name") }

    fun link(token: String): LinkInfo = call("POST", "/api/auth/link", JSONObject().put("token", token)) { o ->
        val notice = o.getJSONObject("notice")
        LinkInfo(
            kind = o.getString("kind"),
            username = o.optStringOrNull("username"),
            userId = o.optStringOrNull("userId")?.let(Id::parse),
            totpRequired = o.getBoolean("totpRequired"),
            noticeVersion = notice.getInt("version"),
            notice = ServerText(notice.optStringOrNull("es"), notice.optStringOrNull("en")),
        ).also { if (it.kind == "setup" && (it.userId == null || it.username == null)) throw LoginError("bad_response") }
    }

    /** El secreto propuesto, sin comprobar: ver [TotpSecret.of]. */
    fun setupTotp(token: String): String = call("POST", "/api/auth/setup/totp", JSONObject().put("token", token)) { it.getString("secret") }

    fun recoverStart(username: String, recAuth: ByteArray, code: String?, turnstile: String?): RecoveryStart {
        val body = JSONObject().put("username", username).put("recAuth", encodeB64Url(recAuth))
        if (code != null) body.put("totpCode", code)
        if (turnstile != null) body.put("turnstile", turnstile)
        return call("POST", "/api/auth/recover/start", body) { o ->
            RecoveryStart(o.getString("token"), Id.parse(o.getString("userId")), o.b64("wrappedMkRec"))
        }
    }

    /** Registro, configuración o fin de la recuperación: responden con la sesión ya abierta. */
    fun complete(path: String, body: JSONObject) = call("POST", path, body) { o ->
        if (o.getString("stage") != "full") throw LoginError("bad_response")
    }

    /** Cierra la sesión si la hay; los fallos no importan (caduca sola). */
    fun logout() {
        if (!jar.hasSession) return
        try {
            transport.send("POST", "/api/auth/logout", null)
        } catch (_: IOException) {
        }
    }

    internal fun send(method: String, path: String): LoginResponse = transport.send(method, path, null)

    internal fun <T> call(method: String, path: String, body: JSONObject? = null, read: (JSONObject) -> T): T =
        read(transport.send(method, path, body?.toString())) { read(JSONObject(it)) }

    /** Comprueba el estado y lee el cuerpo, tenga la forma que tenga. */
    internal fun <T> read(res: LoginResponse, read: (String) -> T): T {
        if (res.status in 300..399) throw LoginError("redirected")
        if (res.status !in 200..299) throw errorOf(res)
        return try {
            read(res.body)
        } catch (e: LoginError) {
            throw e
        } catch (_: Exception) {
            // JSON, base64 o id con otra forma: no es la API que se espera.
            throw LoginError("bad_response")
        }
    }

    private fun errorOf(res: LoginResponse): LoginError {
        val o = try {
            JSONObject(res.body)
        } catch (_: Exception) {
            return LoginError("http_error", status = res.status)
        }
        val code = o.optStringOrNull("error")?.takeIf(CODE::matches) ?: "http_error"
        return LoginError(code, o.optInt("retryAfter", 0).takeIf { it in 1..86_400 }, res.status)
    }

    private companion object {
        val SITE_KEY = Regex("^[A-Za-z0-9_-]{1,100}$")
        val CODE = Regex("^[a-z0-9_]{1,64}$")
    }
}

/** `optString` devuelve «null» para un null de JSON: aquí solo cadenas de verdad y no vacías. */
internal fun JSONObject.optStringOrNull(key: String): String? = (opt(key) as? String)?.ifEmpty { null }

internal fun JSONObject.b64(key: String): ByteArray = Base64.getUrlDecoder().decode(getString(key))

internal fun encodeB64Url(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)
