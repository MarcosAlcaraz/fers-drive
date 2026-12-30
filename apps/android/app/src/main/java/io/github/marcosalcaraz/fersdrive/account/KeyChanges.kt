package io.github.marcosalcaraz.fersdrive.account

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.MasterKeyKind
import io.github.marcosalcaraz.fersdrive.crypto.RecoveryKey
import io.github.marcosalcaraz.fersdrive.crypto.constantTimeEqual
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.unwrapMasterKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapMasterKey
import io.github.marcosalcaraz.fersdrive.login.AccountKeys
import io.github.marcosalcaraz.fersdrive.login.Attempt
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.ServerKeys
import io.github.marcosalcaraz.fersdrive.login.UNKNOWN_OUTCOME
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.json.JSONObject
import java.io.IOException

/** Claves guardadas en el teléfono para ese usuario y ese secreto de sesión, o null. Bloquea. */
typealias SavedKeys = (Id, ByteArray) -> AccountKeys?

/** Contraseña actual ya comprobada en el teléfono. Quien lo recibe lo cierra. */
internal class Reauth(val server: ServerKeys, val kdf: KdfParams, val authKey: ByteArray, val keys: AccountKeys) : AutoCloseable {
    override fun close() {
        memzero(authKey)
        keys.close()
    }

    companion object {
        /**
         * Deriva la contraseña y abre con ella la MK y la identidad: una equivocada no llega a salir. Si el
         * teléfono tiene las claves guardadas, la MK tiene que ser la misma.
         */
        fun of(api: AccountApi, password: String, saved: SavedKeys): Reauth {
            val server = api.keys()
            val kdf = server.kdf ?: throw LoginError("bad_response")
            val derived = derivePasswordKeys(password, kdf)
            var keys: AccountKeys? = null
            try {
                keys = try {
                    Attempt.openKeys(derived.kekPw, server)
                } catch (e: CryptoError) {
                    throw LoginError(if (e.code == CryptoError.Code.DECRYPT_FAILED) "wrong_password" else "identity_mismatch")
                } catch (_: IllegalArgumentException) {
                    throw LoginError("identity_mismatch")
                }
                val secret = api.sessionSecret(server.userId)
                val known = try {
                    saved(server.userId, secret)
                } finally {
                    memzero(secret)
                }
                known?.use { if (!constantTimeEqual(it.mk, keys.mk)) throw LoginError("identity_mismatch") }
                return Reauth(server, kdf, derived.authKey, keys)
            } catch (e: Exception) {
                memzero(derived.authKey)
                keys?.close()
                throw e
            } finally {
                memzero(derived.kekPw)
            }
        }
    }
}

/**
 * Lo que se envía para cambiar una clave de la cuenta, preparado una sola vez. Repetir el envío es seguro:
 * va siempre lo mismo, así que todos los intentos llevan al mismo resultado. Bloquea.
 */
abstract class KeyChange {
    /** Algún envío quedó sin respuesta clara: pudo aplicarse. */
    @Volatile var uncertain = false
        protected set

    /**
     * true si el servidor lo aplicó; false si no se sabe. Lanza si es seguro que no, o si ya no se puede
     * preguntar porque la sesión no vale.
     */
    abstract fun send(api: AccountApi): Boolean

    abstract fun wipe()

    /** Envía y devuelve el error, o null; anota si el resultado queda en duda. */
    protected fun attempt(post: () -> Unit): Exception? = try {
        post()
        null
    } catch (e: IOException) {
        uncertain = true
        e
    } catch (e: LoginError) {
        if (e.code in UNKNOWN_OUTCOME) uncertain = true
        e
    }
}

/** Contraseña nueva sobre la misma MK (docs/criptografia.md §2.4). */
class PasswordChange private constructor(
    private val before: ServerKeys,
    private val oldAuthKey: ByteArray,
    private val newAuthKey: ByteArray,
    private val kdf: KdfParams,
    private val wrappedMk: ByteArray,
) : KeyChange() {
    /** Sales de antes y de después: públicas, y bastan para saber cuál quedó. */
    val oldSalt: ByteArray get() = checkNotNull(before.kdf).salt
    val newSalt: ByteArray get() = kdf.salt

    override fun send(api: AccountApi): Boolean {
        val body = JSONObject().put("oldAuthKey", encodeB64Url(oldAuthKey)).put("newAuthKey", encodeB64Url(newAuthKey))
            .put(
                "kdf",
                JSONObject().put("alg", kdf.alg).put("memKiB", kdf.memKiB).put("iterations", kdf.iterations)
                    .put("parallelism", kdf.parallelism).put("salt", encodeB64Url(kdf.salt)),
            )
            .put("wrappedMkPw", encodeB64Url(wrappedMk))
        val error = attempt { api.changePassword(body) }
        if ((error as? LoginError)?.code == "unauthorized") throw error
        // Diga lo que diga la respuesta, manda lo que quedó guardado.
        val now = try {
            api.keys()
        } catch (e: IOException) {
            return unchecked(error)
        } catch (e: LoginError) {
            if (e.code == "unauthorized") throw e
            return unchecked(error)
        }
        val salt = now.kdf?.salt ?: return unchecked(error)
        return when {
            salt.contentEquals(newSalt) -> {
                if (now.wrappedMk.contentEquals(wrappedMk)) return true
                uncertain = true
                throw LoginError("bad_response")
            }
            // Otro cambio se adelantó: este ya no puede aplicarse.
            !salt.contentEquals(oldSalt) -> {
                uncertain = false
                throw LoginError("conflict")
            }
            // Dijo que sí y no está: se repite.
            error == null -> {
                uncertain = true
                false
            }
            // Uno anterior sin respuesta podría estar aún en camino.
            uncertain -> false
            else -> throw error
        }
    }

    /** No se pudo mirar qué quedó. */
    private fun unchecked(error: Exception?): Boolean = when {
        // Un «sí» sin poder leer lo que quedó no es una comprobación.
        error == null -> {
            uncertain = true
            false
        }
        uncertain -> false
        else -> throw error
    }

    override fun wipe() = memzero(oldAuthKey, newAuthKey)

    companion object {
        fun prepare(api: AccountApi, current: String, next: String, saved: SavedKeys): PasswordChange =
            Reauth.of(api, current, saved).use { now ->
                val kdf = KdfParams.new()
                val derived = derivePasswordKeys(next, kdf)
                try {
                    val user = now.server.userId
                    val wrapped = wrapMasterKey(derived.kekPw, now.keys.mk, user, MasterKeyKind.PW)
                    checkOpens(derived.kekPw, wrapped, user, MasterKeyKind.PW, now.keys.mk)
                    PasswordChange(now.server, now.authKey.copyOf(), derived.authKey.copyOf(), kdf, wrapped)
                } finally {
                    memzero(derived.authKey, derived.kekPw)
                }
            }
    }
}

/** Clave de recuperación nueva sobre la misma MK. */
class RecoveryChange private constructor(
    private val authKey: ByteArray,
    private val recAuth: ByteArray,
    private val wrappedMk: ByteArray,
) : KeyChange() {
    override fun send(api: AccountApi): Boolean {
        val body = JSONObject().put("authKey", encodeB64Url(authKey)).put("recAuth", encodeB64Url(recAuth))
            .put("wrappedMkRec", encodeB64Url(wrappedMk))
        val error = attempt { api.changeRecoveryKey(body) } ?: return true
        // El servidor no dice qué clave tiene: solo una respuesta afirmativa quita la duda.
        if (!uncertain || (error as? LoginError)?.code == "unauthorized") throw error
        return false
    }

    override fun wipe() = memzero(authKey, recAuth)

    companion object {
        /** El cambio, sin enviar, y la clave para mostrarla. */
        fun prepare(api: AccountApi, password: String, saved: SavedKeys): Pair<RecoveryChange, String> =
            Reauth.of(api, password, saved).use { now ->
                val rk = RecoveryKey.generate()
                try {
                    val new = RecoveryKey.deriveKeys(rk)
                    try {
                        val user = now.server.userId
                        val wrapped = wrapMasterKey(new.kekRec, now.keys.mk, user, MasterKeyKind.REC)
                        checkOpens(new.kekRec, wrapped, user, MasterKeyKind.REC, now.keys.mk)
                        RecoveryChange(now.authKey.copyOf(), new.recAuth.copyOf(), wrapped) to RecoveryKey.format(rk)
                    } finally {
                        memzero(new.recAuth, new.kekRec)
                    }
                } finally {
                    memzero(rk)
                }
            }
    }
}

/** Antes de cambiar lo único que abre la cuenta, se comprueba que lo nuevo la abre. */
private fun checkOpens(kek: ByteArray, wrapped: ByteArray, user: Id, kind: MasterKeyKind, mk: ByteArray) {
    val back = unwrapMasterKey(kek, wrapped, user, kind)
    try {
        check(constantTimeEqual(back, mk))
    } finally {
        memzero(back)
    }
}
