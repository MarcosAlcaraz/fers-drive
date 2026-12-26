package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.MasterKeyKind
import io.github.marcosalcaraz.fersdrive.crypto.SecretKeyType
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.signEncryptionKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapMasterKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapSecretKey
import org.json.JSONObject
import java.io.IOException

const val ORIGIN = "https://drive.example.com"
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
                "/api/me/keys" -> ok(keys())
                "/api/session/unlock" -> ok("""{"userId":"$user","sessionSecret":"${encodeB64Url(secret)}"}""")
                "/api/auth/logout" -> {
                    jar.accept("__Host-fd_session=; Max-Age=0; Path=/")
                    LoginResponse(204, "")
                }
                else -> throw IOException(path)
            }
        }
    }

    private fun keys(): String {
        val kek = derived.kekPw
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
            .toString()
    }

    companion object {
        fun ok(body: String) = LoginResponse(200, body)
        fun error(status: Int, code: String) = LoginResponse(status, """{"error":"$code"}""")
    }
}
