package io.github.marcosalcaraz.fersdrive.bridge

import io.github.marcosalcaraz.fersdrive.login.LoginMode
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import org.json.JSONTokener
import java.util.Base64

/**
 * Contrato del puente web↔nativo, versión 1 (docs/android.md, «Puente nativo»). Los mensajes son
 * cadenas JSON. Petición: `{v:1, id, type, ...}`; respuesta: `{v:1, id, ok, result?|error?}`;
 * evento: `{v:1, type:'event', event, ...}`. Todo se valida de forma estricta: tipo conocido,
 * campos esperados (ni uno más), tamaños acotados.
 */
object BridgeProtocol {
    const val VERSION = 1
    const val CHUNK_BYTES = 512 * 1024
    /** Base64 de un trozo completo (con relleno). */
    const val CHUNK_B64_CHARS = (CHUNK_BYTES + 2) / 3 * 4
    /** Tope de un mensaje entrante: un trozo en base64 más el sobre. */
    const val MAX_MESSAGE_CHARS = 1_000_000
    const val MAX_ID = 64
    const val MAX_HANDLE = 128
    const val MAX_TOKEN = 256
    const val MAX_NAME = 1024
    const val MAX_MIME = 255
    const val MAX_LABEL = 256
    const val MAX_URL = 2048
    /** Tamaño máximo declarado de un archivo a guardar (1 TiB). */
    const val MAX_SAVE_SIZE = 1L shl 40
    private const val MAX_COUNT = 1_000_000_000L
    private val ID = Regex("^[A-Za-z0-9_.:-]{1,64}$")
    private val MIME = Regex("""^[A-Za-z0-9!#$&^_.+-]{1,127}/[A-Za-z0-9!#$&^_.+-]{1,127}$""")
    private val B64 = Regex("^[A-Za-z0-9+/]*={0,2}$")

    private val KEY = Regex("^[A-Za-z0-9_-]{43}$")

    enum class SaveMode { DOWNLOAD, OPEN, SHARE }

    sealed interface Request {
        val id: String

        data class Hello(override val id: String) : Request
        data class SaveBegin(
            override val id: String,
            val name: String,
            val mime: String,
            val size: Long,
            val mode: SaveMode,
        ) : Request

        class SaveChunk(override val id: String, val handle: String, val seq: Long, val data: ByteArray) :
            Request

        data class SaveEnd(override val id: String, val handle: String) : Request
        data class SaveAbort(override val id: String, val handle: String) : Request
        data class AccountsOpen(override val id: String) : Request
        data class UpdateOpen(override val id: String) : Request
        data class SessionChanged(
            override val id: String,
            val signedIn: Boolean,
            val username: String?,
            val serverName: String?,
        ) : Request {
            // Nunca en los registros.
            override fun toString(): String = "SessionChanged(id=$id)"
        }

        data class UploadActivity(override val id: String, val active: Boolean, val done: Long, val total: Long) :
            Request

        data class IncomingRead(override val id: String, val token: String, val offset: Long, val length: Int) :
            Request

        data class IncomingDone(override val id: String, val batch: String) : Request
        data class ExternalOpen(override val id: String, val url: String) : Request
        data class LoginOpen(override val id: String, val expired: Boolean) : Request
        /** Sin `data class`: el enlace no debe acabar en un registro. */
        class AccountOpen(override val id: String, val mode: LoginMode, val token: String?) : Request
        class LoginClaim(override val id: String, val nonce: ByteArray, val pk: ByteArray) : Request
        class LoginFinish(override val id: String, val nonce: ByteArray, val ok: Boolean) : Request
    }

    /** Resultado de leer un mensaje: petición válida, error con `id` al que responder, o nada. */
    sealed interface Parsed {
        data class Ok(val request: Request) : Parsed
        data class Error(val id: String, val code: String) : Parsed
        /** Sin `id` válido: no se puede responder; se descarta en silencio. */
        data object Drop : Parsed
    }

    private class Invalid(val code: String = "invalid_request") : Exception(code)

    private val FIELDS = mapOf(
        "hello" to setOf(),
        "save.begin" to setOf("name", "mime", "size", "mode"),
        "save.chunk" to setOf("handle", "seq", "dataB64"),
        "save.end" to setOf("handle"),
        "save.abort" to setOf("handle"),
        "accounts.open" to setOf(),
        "update.open" to setOf(),
        "session.changed" to setOf("state", "username", "serverName"),
        "upload.activity" to setOf("active", "done", "total"),
        "incoming.read" to setOf("token", "offset", "length"),
        "incoming.done" to setOf("batch"),
        "external.open" to setOf("url"),
        "login.open" to setOf("expired"),
        "account.open" to setOf("mode", "token"),
        "login.claim" to setOf("nonce", "pk"),
        "login.finish" to setOf("nonce", "ok"),
    )
    private val LINK_TOKEN = Regex("^[A-Za-z0-9_-]{43}$")
    private val ENVELOPE = setOf("v", "id", "type")

    fun parse(raw: String?): Parsed {
        if (raw == null || raw.length > MAX_MESSAGE_CHARS || !shallow(raw)) return Parsed.Drop
        val obj = try {
            JSONTokener(raw).nextValue() as? JSONObject ?: return Parsed.Drop
        } catch (_: JSONException) {
            return Parsed.Drop
        }
        val id = obj.opt("id") as? String
        if (id == null || !ID.matches(id)) return Parsed.Drop
        if (obj.opt("v") != VERSION) return Parsed.Error(id, "unsupported_version")
        val type = obj.opt("type") as? String ?: return Parsed.Error(id, "invalid_request")
        val allowed = FIELDS[type] ?: return Parsed.Error(id, "unknown_type")
        for (key in obj.keys()) {
            if (key !in ENVELOPE && key !in allowed) return Parsed.Error(id, "invalid_request")
        }
        return try {
            Parsed.Ok(build(id, type, obj))
        } catch (e: Invalid) {
            Parsed.Error(id, e.code)
        }
    }

    private val PEEK_ID = Regex(""""id"\s*:\s*"([A-Za-z0-9_.:-]{1,64})"""")

    /** `id` de un mensaje sin leerlo entero (para rechazarlo por exceso de peticiones). */
    fun peekId(raw: String): String? = PEEK_ID.find(raw.take(512))?.groupValues?.get(1)

    /** Profundidad de anidamiento ≤ [MAX_DEPTH] fuera de cadenas (el tokenizador es recursivo). */
    const val MAX_DEPTH = 4

    internal fun shallow(raw: String): Boolean {
        var depth = 0
        var inString = false
        var escaped = false
        for (c in raw) {
            if (inString) {
                when {
                    escaped -> escaped = false
                    c == '\\' -> escaped = true
                    c == '"' -> inString = false
                }
                continue
            }
            when (c) {
                '"' -> inString = true
                '{', '[' -> if (++depth > MAX_DEPTH) return false
                '}', ']' -> depth--
            }
        }
        return true
    }

    private fun build(id: String, type: String, o: JSONObject): Request = when (type) {
        "hello" -> Request.Hello(id)
        "save.begin" -> {
            val name = str(o, "name", MAX_NAME)
            if (name.isBlank()) throw Invalid()
            val mimeRaw = str(o, "mime", MAX_MIME, allowEmpty = true)
            val mime = when {
                mimeRaw.isEmpty() -> "application/octet-stream"
                MIME.matches(mimeRaw) -> mimeRaw.lowercase()
                else -> throw Invalid()
            }
            val size = long(o, "size", 0, MAX_SAVE_SIZE)
            val mode = when (str(o, "mode", 16)) {
                "download" -> SaveMode.DOWNLOAD
                "open" -> SaveMode.OPEN
                "share" -> SaveMode.SHARE
                else -> throw Invalid()
            }
            Request.SaveBegin(id, name, mime, size, mode)
        }
        "save.chunk" -> {
            val handle = str(o, "handle", MAX_HANDLE)
            val seq = long(o, "seq", 0, MAX_COUNT)
            val b64 = str(o, "dataB64", CHUNK_B64_CHARS)
            if (b64.length % 4 != 0 || !B64.matches(b64)) throw Invalid()
            val data = try {
                Base64.getDecoder().decode(b64)
            } catch (_: IllegalArgumentException) {
                throw Invalid()
            }
            if (data.isEmpty() || data.size > CHUNK_BYTES) throw Invalid()
            Request.SaveChunk(id, handle, seq, data)
        }
        "save.end" -> Request.SaveEnd(id, str(o, "handle", MAX_HANDLE))
        "save.abort" -> Request.SaveAbort(id, str(o, "handle", MAX_HANDLE))
        "accounts.open" -> Request.AccountsOpen(id)
        "update.open" -> Request.UpdateOpen(id)
        "session.changed" -> {
            val signedIn = when (str(o, "state", 16)) {
                "signed_in" -> true
                "signed_out" -> false
                else -> throw Invalid()
            }
            Request.SessionChanged(
                id,
                signedIn,
                if (signedIn) optStr(o, "username", MAX_LABEL) else null,
                if (signedIn) optStr(o, "serverName", MAX_LABEL) else null,
            )
        }
        "upload.activity" -> {
            Request.UploadActivity(id, bool(o, "active"), long(o, "done", 0, MAX_COUNT), long(o, "total", 0, MAX_COUNT))
        }
        "incoming.read" -> Request.IncomingRead(
            id,
            str(o, "token", MAX_TOKEN),
            long(o, "offset", 0, Long.MAX_VALUE / 2),
            long(o, "length", 1, CHUNK_BYTES.toLong()).toInt(),
        )
        "incoming.done" -> Request.IncomingDone(id, str(o, "batch", MAX_HANDLE))
        "external.open" -> {
            val url = str(o, "url", MAX_URL)
            if (!io.github.marcosalcaraz.fersdrive.core.NavigationPolicy.isExternalOpenAllowed(url)) {
                throw Invalid("url_not_allowed")
            }
            Request.ExternalOpen(id, url)
        }
        "login.open" -> Request.LoginOpen(id, bool(o, "expired"))
        "account.open" -> {
            val mode = when (str(o, "mode", 16)) {
                "invite" -> LoginMode.INVITE
                "setup" -> LoginMode.SETUP
                "recover" -> LoginMode.RECOVER
                else -> throw Invalid()
            }
            val token = if (mode == LoginMode.RECOVER) null else str(o, "token", 43).also { if (!LINK_TOKEN.matches(it)) throw Invalid() }
            if (token == null && o.has("token")) throw Invalid()
            Request.AccountOpen(id, mode, token)
        }
        "login.claim" -> Request.LoginClaim(id, key(o, "nonce"), key(o, "pk"))
        "login.finish" -> Request.LoginFinish(id, key(o, "nonce"), bool(o, "ok"))
        else -> throw Invalid("unknown_type")
    }

    private fun str(o: JSONObject, key: String, max: Int, allowEmpty: Boolean = false): String {
        val v = o.opt(key) as? String ?: throw Invalid()
        if (v.length > max || (!allowEmpty && v.isEmpty())) throw Invalid()
        return v
    }

    private fun bool(o: JSONObject, key: String): Boolean = o.opt(key) as? Boolean ?: throw Invalid()

    /** 32 bytes en base64url sin relleno. */
    private fun key(o: JSONObject, key: String): ByteArray {
        val v = str(o, key, 43)
        if (!KEY.matches(v)) throw Invalid()
        return Base64.getUrlDecoder().decode(v)
    }

    private fun optStr(o: JSONObject, key: String, max: Int): String? {
        if (!o.has(key)) return null
        val v = o.opt(key) as? String ?: throw Invalid()
        if (v.length > max) throw Invalid()
        return v.ifEmpty { null }
    }

    private fun long(o: JSONObject, key: String, min: Long, max: Long): Long {
        val n = o.opt(key) as? Number ?: throw Invalid()
        val v = when (n) {
            is Int, is Long, is Short, is Byte -> n.toLong()
            is java.math.BigInteger -> if (n.bitLength() < 63) n.toLong() else throw Invalid()
            else -> {
                val d = n.toDouble()
                if (d.isNaN() || d.isInfinite() || d != Math.floor(d) || d > 9.007199254740991E15) throw Invalid()
                d.toLong()
            }
        }
        if (v < min || v > max) throw Invalid()
        return v
    }

    // --- Salida --------------------------------------------------------------------------------

    fun ok(id: String, result: JSONObject = JSONObject()): String =
        JSONObject().put("v", VERSION).put("id", id).put("ok", true).put("result", result).toString()

    fun error(id: String, code: String): String = JSONObject()
        .put("v", VERSION).put("id", id).put("ok", false)
        .put("error", JSONObject().put("code", code))
        .toString()

    fun event(name: String, payload: JSONObject): String {
        payload.put("v", VERSION).put("type", "event").put("event", name)
        return payload.toString()
    }

    fun helloResult(appVersion: String, features: List<String>): JSONObject = JSONObject()
        .put("appVersion", appVersion)
        .put("platform", "android")
        .put("features", JSONArray(features))

    fun encodeChunk(bytes: ByteArray, length: Int = bytes.size): String =
        Base64.getEncoder().encodeToString(if (length == bytes.size) bytes else bytes.copyOf(length))
}
