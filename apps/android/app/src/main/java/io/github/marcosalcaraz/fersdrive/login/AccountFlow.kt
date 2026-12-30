package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.MasterKeyKind
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.RecoveryKey
import io.github.marcosalcaraz.fersdrive.crypto.SecretKeyType
import io.github.marcosalcaraz.fersdrive.crypto.constantTimeEqual
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.generateKey
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.signEncryptionKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapMasterKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapMasterKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapRootNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapSecretKey
import org.json.JSONObject
import java.io.IOException
import java.util.Locale

/** Qué se hace en la pantalla nativa de una cuenta. [turnstile] es la acción que espera el servidor. */
enum class LoginMode(val turnstile: String, val link: String) {
    LOGIN("login", ""),
    INVITE("register", "invite"),
    SETUP("setup", "setup"),
    RECOVER("recover", "recover"),
}

/** Respuestas que no dicen si el servidor aplicó lo enviado. */
internal val UNKNOWN_OUTCOME = setOf("http_error", "internal", "bad_response", "redirected")

/** Lo que hace falta saber del servidor antes de empezar. */
class AccountStart(val config: LoginConfig, val brand: String, val link: LinkInfo?)

/**
 * Alta con invitación, primera configuración o recuperación (docs/criptografia.md §2.1 y §2.5). Es
 * el mismo orden que la web: nada se envía hasta que el usuario confirma su clave de recuperación.
 */
class AccountFlow(api: LoginApi, val mode: LoginMode, private val token: String?) : Attempt(api) {
    /** Mismo trámite con el mismo enlace: lo que uno gastó, el otro no lo puede repetir. */
    fun repeats(other: AccountFlow): Boolean = mode == other.mode && token == other.token

    private var link: LinkInfo? = null
    var username = ""
        private set

    private var kdf: KdfParams? = null
    private var authKey: ByteArray? = null
    private var recovery: RecoveryKey.Keys? = null
    private var mk: ByteArray? = null
    private var recovering: RecoveryStart? = null

    /** Lo que se envía; se conserva para reintentar con las mismas claves. */
    private var material: JSONObject? = null

    /** Se envió y no se sabe si el servidor lo aplicó. */
    @Volatile var uncertain = false
        private set

    private var brand = ""

    fun load(): AccountStart {
        val info = if (mode == LoginMode.RECOVER) {
            null
        } else {
            api.link(token ?: throw LoginError("invalid_link")).also {
                if (it.kind != mode.link) throw LoginError("invalid_link")
            }
        }
        link = info
        brand = api.brandName()
        return AccountStart(api.config(), brand, info)
    }

    /** Comprueba la clave en el teléfono, la canjea y abre la MK. */
    fun startRecovery(name: String, key: String, code: String?, turnstile: String?) {
        val clean = name.trim().lowercase(Locale.ROOT)
        if (!USERNAME.matches(clean)) throw LoginError("invalid_recovery")
        val rk = RecoveryKey.parse(key)
        val keys = try {
            RecoveryKey.deriveKeys(rk)
        } finally {
            memzero(rk)
        }
        try {
            val start = api.recoverStart(clean, keys.recAuth, code, turnstile)
            memzero(mk)
            mk = unwrapMasterKey(keys.kekRec, start.wrappedMk, start.userId, MasterKeyKind.REC)
            recovering = start
            username = clean
        } finally {
            memzero(keys.recAuth, keys.kekRec)
        }
    }

    /** Argon2id con sal nueva y una clave de recuperación nueva, que devuelve para mostrarla. */
    fun prepare(name: String, password: String): String {
        username = name
        val params = KdfParams.new()
        val derived = derivePasswordKeys(password, params)
        kdf = params
        kek = derived.kekPw
        authKey = derived.authKey
        val rk = RecoveryKey.generate()
        try {
            recovery = RecoveryKey.deriveKeys(rk)
            return RecoveryKey.format(rk)
        } finally {
            memzero(rk)
        }
    }

    /** Genera la cuenta (o el cambio de contraseña) a partir de lo preparado; sin red. */
    fun build(rootName: String) {
        if (material != null) return
        material = if (mode == LoginMode.RECOVER) recoveryMaterial() else accountMaterial(rootName)
        // Ya va en lo que se envía.
        memzero(authKey, recovery?.recAuth, recovery?.kekRec)
        authKey = null
        recovery = null
    }

    fun beginTotp(): TotpSecret = TotpSecret.of(api.setupTotp(checkNotNull(token)), brand, username)

    /** Envía todo en una petición y abre la cuenta con lo que guardó el servidor. */
    fun submit(code: String?, turnstile: String?): SignedIn {
        val body = JSONObject(checkNotNull(material).toString())
        if (code != null) body.put("totpCode", code)
        if (turnstile != null) body.put("turnstile", turnstile)
        val path = when (mode) {
            LoginMode.INVITE -> "/api/auth/register"
            LoginMode.SETUP -> "/api/auth/setup"
            LoginMode.RECOVER -> "/api/auth/recover/finish"
            LoginMode.LOGIN -> error("mode")
        }
        try {
            api.complete(path, body)
        } catch (e: IOException) {
            uncertain = true
            throw e
        } catch (e: LoginError) {
            // El enlace es de un solo uso: si un envío anterior quedó sin respuesta, fue ese.
            if (e.code == "invalid_link" && uncertain) throw LoginError("account_maybe")
            if (e.code in UNKNOWN_OUTCOME) uncertain = true
            throw e
        }
        val user = openAccount()
        if (!constantTimeEqual(user.keys.mk, checkNotNull(mk))) {
            user.close()
            throw LoginError("identity_mismatch")
        }
        return user
    }

    private fun accountMaterial(rootName: String): JSONObject {
        val info = checkNotNull(link)
        val user = info.userId ?: Id.random()
        val key = generateKey()
        memzero(mk)
        mk = key
        val identity = Identity.generate()
        val root = Id.random()
        val nk = generateKey()
        try {
            val o = JSONObject()
                .put("kdf", kdfJson())
                .put("authKey", b(checkNotNull(authKey)))
                .put("recAuth", b(checkNotNull(recovery).recAuth))
                .put("wrappedMkPw", b(wrapMasterKey(checkNotNull(kek), key, user, MasterKeyKind.PW)))
                .put("wrappedMkRec", b(wrapMasterKey(checkNotNull(recovery).kekRec, key, user, MasterKeyKind.REC)))
                .put("pkEnc", b(identity.enc.publicKey))
                .put("pkSign", b(identity.signPublicKey))
                .put("pkSig", b(signEncryptionKey(identity.signSeed, user, identity.enc.publicKey)))
                .put("wrappedSkEnc", b(wrapSecretKey(key, identity.enc.secretKey, user, KEY_VERSION, SecretKeyType.ENC)))
                .put("wrappedSkSign", b(wrapSecretKey(key, identity.signSeed, user, KEY_VERSION, SecretKeyType.SIGN)))
                .put(
                    "root",
                    JSONObject().put("id", root.toString())
                        .put("encMeta", b(encryptNodeMeta(nk, root, NodeMeta(mapOf("name" to rootName)))))
                        .put("wrappedKey", b(wrapRootNodeKey(key, nk, user, root))),
                )
                .put("noticeVersion", info.noticeVersion)
                .put("token", token)
            if (mode == LoginMode.INVITE) o.put("userId", user.toString()).put("username", username)
            return o
        } finally {
            memzero(nk, identity.enc.secretKey, identity.signSeed)
        }
    }

    private fun recoveryMaterial(): JSONObject {
        val start = checkNotNull(recovering)
        val key = checkNotNull(mk)
        val new = checkNotNull(recovery)
        return JSONObject()
            .put("token", start.token)
            .put("newAuthKey", b(checkNotNull(authKey)))
            .put("kdf", kdfJson())
            .put("wrappedMkPw", b(wrapMasterKey(checkNotNull(kek), key, start.userId, MasterKeyKind.PW)))
            .put(
                "newRecovery",
                JSONObject().put("recAuth", b(new.recAuth))
                    .put("wrappedMkRec", b(wrapMasterKey(new.kekRec, key, start.userId, MasterKeyKind.REC))),
            )
    }

    private fun kdfJson(): JSONObject {
        val k = checkNotNull(kdf)
        return JSONObject().put("alg", k.alg).put("memKiB", k.memKiB).put("iterations", k.iterations)
            .put("parallelism", k.parallelism).put("salt", b(k.salt))
    }

    override fun wipe() {
        super.wipe()
        memzero(authKey, mk, recovery?.recAuth, recovery?.kekRec)
        authKey = null
        mk = null
        recovery = null
        material = null
    }

    private companion object {
        const val KEY_VERSION = 1L
        fun b(x: ByteArray) = encodeB64Url(x)
    }
}
