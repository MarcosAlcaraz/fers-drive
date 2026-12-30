package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.MasterKeyKind
import io.github.marcosalcaraz.fersdrive.crypto.RecoveryKey
import io.github.marcosalcaraz.fersdrive.crypto.SecretKeyType
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.signEncryptionKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapMasterKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapSecretKey
import org.json.JSONObject
import java.io.IOException
import java.security.GeneralSecurityException
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

const val ORIGIN = "https://drive.example.com"
const val NEW_PASSWORD = "otra frase larga de prueba"
const val PASSWORD = "una frase larga de prueba"

/** Servidor en memoria con una cuenta: habla el mismo JSON que `apps/api`. */
class FakeServer(private val totp: Boolean = false, private val user: Id = Ids.user) {
    val salt = randomBytes(16)
    val mk = randomBytes(32)
    val identity = Identity.generate()
    val secret = randomBytes(32)
    private val derived = derivePasswordKeys(PASSWORD, KdfParams(KdfParams.MEM_KIB, KdfParams.ITERATIONS, salt))

    /** «MÉTODO ruta» de cada petición y su cuerpo. */
    val log = ArrayList<Pair<String, String?>>()
    val calls get() = log.map { it.first.substringAfterLast('/') }
    var config = """{"turnstileSiteKey":null,"turnstileOrigin":null,"maintenance":{"active":false,"message":null}}"""
    var memKiB = KdfParams.MEM_KIB
    var pkEnc = identity.enc.publicKey
    /** Raíz del árbol en `/api/me/keys`. */
    var root: JSONObject? = null
    var fail: (String) -> LoginResponse? = { null }
    val authKey = encodeB64Url(derived.authKey)

    fun transport(cookies: String? = null) = object : LoginTransport {
        override val jar = CookieJar(cookies)
        override fun send(method: String, path: String, json: String?): LoginResponse {
            log += "$method $path" to json
            fail(path)?.let { return it }
            val body = JSONObject(json ?: "{}")
            return when (path) {
                "/api/auth/config" -> ok(config)
                "/api/auth/prelogin" -> ok(
                    """{"kdf":{"alg":"argon2id13","memKiB":$memKiB,"iterations":3,"parallelism":1,"salt":"${encodeB64Url(salt)}"}}""",
                )
                "/api/auth/login" -> {
                    if (body.getString("authKey") != authKey) return error(401, "invalid_credentials")
                    jar.accept("__Host-fd_session=${if (totp) "pend" else "full"}; Path=/; Secure; HttpOnly")
                    ok("""{"stage":"${if (totp) "pending_totp" else "full"}"}""")
                }
                "/api/auth/totp" -> {
                    if (body.getString("code") != "123456") return error(401, "invalid_totp")
                    jar.accept("__Host-fd_session=full; Path=/; Secure; HttpOnly")
                    ok("""{"stage":"full"}""")
                }
                "/api/instance" -> ok("""{"brand":{"name":"Mi Nube"}}""")
                "/api/auth/link" -> if (link == null) error(404, "invalid_link") else ok(
                    """{"kind":"$link","expiresAt":"x","notice":{"version":7,"es":"Aviso","en":"Notice"},"totpRequired":$totpRequired""" +
                        (if (link == "setup") ""","username":"admin","userId":"$user"}""" else "}"),
                )
                "/api/auth/setup/totp" -> ok("""{"secret":"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567","uri":"otpauth://totp/x?secret=OTRO&digits=8"}""")
                "/api/auth/register", "/api/auth/setup", "/api/auth/recover/finish" -> complete(jar, body)
                "/api/auth/recover/start" -> {
                    val keys = RecoveryKey.deriveKeys(rk)
                    when {
                        body.getString("recAuth") != encodeB64Url(keys.recAuth) -> error(401, "invalid_recovery")
                        recoverTotp && !body.has("totpCode") -> error(401, "totp_required")
                        else -> ok(
                            JSONObject().put("token", "t".repeat(43)).put("userId", user.toString())
                                .put("wrappedMkRec", encodeB64Url(wrapMasterKey(keys.kekRec, mk, user, MasterKeyKind.REC))).toString(),
                        )
                    }
                }
                "/api/me/keys" -> ok(account?.let(::accountKeys) ?: keys())
                "/api/session/unlock" -> ok("""{"userId":"${opened()}","sessionSecret":"${encodeB64Url(secret)}"}""")
                "/api/auth/logout" -> {
                    jar.accept("__Host-fd_session=; Max-Age=0; Path=/")
                    LoginResponse(204, "")
                }
                else -> throw IOException(path)
            }
        }
    }

    /** Contraseña de la cuenta creada o recuperada (lo que guardó el servidor), o null. */
    var account: JSONObject? = null
    /** Tipo de enlace vigente; null = gastado. */
    var link: String? = "invite"
    var totpRequired = false
    val rk = RecoveryKey.generate()
    var recoverTotp = false

    private fun complete(jar: CookieJar, body: JSONObject): LoginResponse {
        if (link == null) return error(400, "invalid_link")
        if (totpRequired && body.optString("totpCode") != "123456") return error(400, "invalid_totp")
        link = null
        account = body
        jar.accept("__Host-fd_session=full; Path=/; Secure; HttpOnly")
        return ok("""{"stage":"full"}""")
    }

    private fun opened(): String = account?.optString("userId").orEmpty().ifEmpty { user.toString() }

    private fun accountKeys(a: JSONObject): String {
        if (!a.has("pkEnc")) return JSONObject(keys(derived.kekPw)).put("wrappedMkPw", a.getString("wrappedMkPw")).toString()
        return JSONObject(a.toString()).put("userId", opened()).put("identityKeyVersion", 1).toString()
    }

    private fun keys(kek: ByteArray = derived.kekPw): String {
        fun b(x: ByteArray) = encodeB64Url(x)
        return JSONObject()
            .put("userId", user.toString())
            .put("wrappedMkPw", b(wrapMasterKey(kek, mk, user, MasterKeyKind.PW)))
            .put("wrappedSkEnc", b(wrapSecretKey(mk, identity.enc.secretKey, user, 1, SecretKeyType.ENC)))
            .put("wrappedSkSign", b(wrapSecretKey(mk, identity.signSeed, user, 1, SecretKeyType.SIGN)))
            .put("pkEnc", b(pkEnc))
            .put("pkSign", b(identity.signPublicKey))
            .put("pkSig", b(signEncryptionKey(identity.signSeed, user, identity.enc.publicKey)))
            .put("identityKeyVersion", 1)
            .put(
                "kdf",
                JSONObject().put("alg", "argon2id13").put("memKiB", memKiB).put("iterations", 3).put("parallelism", 1).put("salt", b(salt)),
            )
            .put("root", root ?: JSONObject.NULL)
            .toString()
    }

    companion object {
        fun ok(body: String) = LoginResponse(200, body)
        fun error(status: Int, code: String) = LoginResponse(status, """{"error":"$code"}""")
    }
}

/** La cuenta (WebView, cookies, puente) en memoria. */
class FakeHost(val server: FakeServer) : LoginHost {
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

    override var canScorePasswords = true
    var score: suspend (String) -> Int? = { if (it == PASSWORD || it == NEW_PASSWORD || it == "x") 4 else 1 }
    override suspend fun scorePassword(password: String, inputs: List<String>) = score(password)
    val pages = ArrayList<String>()
    override fun openPage(path: String) {
        pages += path
    }
}

/** El Keystore, en memoria. */
class MemoryKeys(var broken: Boolean = false) : DeviceKeys {
    val keys = HashMap<String, ByteArray>()
    private fun run(mode: Int, alias: String, iv: ByteArray, data: ByteArray, aad: ByteArray): ByteArray {
        val key = keys[alias] ?: throw GeneralSecurityException()
        return Cipher.getInstance("AES/GCM/NoPadding").run {
            init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(128, iv))
            updateAAD(aad)
            doFinal(data)
        }
    }
    override fun create(alias: String) {
        if (broken) throw IllegalStateException("keystore")
        keys[alias] = randomBytes(32)
    }
    override fun encrypt(alias: String, plain: ByteArray, aad: ByteArray): ByteArray {
        val iv = randomBytes(12)
        return iv + run(Cipher.ENCRYPT_MODE, alias, iv, plain, aad)
    }
    override fun decrypt(alias: String, data: ByteArray, aad: ByteArray) =
        run(Cipher.DECRYPT_MODE, alias, data.copyOf(12), data.copyOfRange(12, data.size), aad)
    override fun delete(alias: String) {
        keys.remove(alias)
    }
}
