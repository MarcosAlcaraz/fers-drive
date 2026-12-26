package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.MasterKeyKind
import io.github.marcosalcaraz.fersdrive.crypto.SecretKeyType
import io.github.marcosalcaraz.fersdrive.crypto.constantTimeEqual
import io.github.marcosalcaraz.fersdrive.crypto.derivePasswordKeys
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.signPublicKeyFromSeed
import io.github.marcosalcaraz.fersdrive.crypto.unwrapMasterKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapSecretKey
import io.github.marcosalcaraz.fersdrive.crypto.verifyEncryptionKey
import java.util.Locale

/** Claves de una cuenta abierta. Quien las recibe las cierra. */
class AccountKeys(val mk: ByteArray, val skEnc: ByteArray, val signSeed: ByteArray) : AutoCloseable {
    override fun close() = memzero(mk, skEnc, signSeed)
}

/** Sesión completa con la identidad ya comprobada. */
class SignedIn(val userId: Id, val keys: AccountKeys, val sessionSecret: ByteArray) : AutoCloseable {
    override fun close() {
        keys.close()
        memzero(sessionSecret)
    }
}

internal val USERNAME = Regex("^[a-z0-9][a-z0-9._-]{2,31}$")

/**
 * Un intento de abrir una cuenta, con sus cookies aparte. Nada sale de aquí hasta que la identidad
 * cuadra. Bloquea y deriva con Argon2id: siempre fuera del hilo principal.
 */
abstract class Attempt(protected val api: LoginApi) {
    val cookies: List<String> get() = api.jar.received()
    val session: String? get() = api.jar.session

    /** El servidor ya dio la sesión completa: un fallo posterior no se arregla repitiendo el último paso. */
    @Volatile var authenticated = false
        private set

    /** Abre la MK con la contraseña. */
    protected var kek: ByteArray? = null

    protected fun openAccount(): SignedIn {
        authenticated = true
        val server = api.keys()
        val keys = try {
            openKeys(checkNotNull(kek), server)
        } catch (_: CryptoError) {
            throw LoginError("identity_mismatch")
        } catch (_: IllegalArgumentException) {
            throw LoginError("identity_mismatch")
        } finally {
            memzero(kek)
            kek = null
        }
        try {
            return SignedIn(server.userId, keys, api.sessionSecret(server.userId))
        } catch (e: Exception) {
            keys.close()
            throw e
        }
    }

    /** Deja de usar este intento: borra las claves y cierra la sesión que hubiera en el servidor. */
    fun abandon() {
        wipe()
        api.logout()
    }

    protected open fun wipe() {
        memzero(kek)
        kek = null
    }

    companion object {
        /**
         * Abre la MK y la identidad y comprueba que las claves públicas del servidor son las suyas. Con
         * otra contraseña lanza `decrypt_failed`; si la MK se abre y lo demás no cuadra, `identity_mismatch`.
         */
        internal fun openKeys(kek: ByteArray, s: ServerKeys): AccountKeys {
            val mk = unwrapMasterKey(kek, s.wrappedMk, s.userId, MasterKeyKind.PW)
            var skEnc: ByteArray? = null
            var seed: ByteArray? = null
            try {
                skEnc = unwrapSecretKey(mk, s.wrappedSkEnc, s.userId, s.keyVersion, SecretKeyType.ENC)
                seed = unwrapSecretKey(mk, s.wrappedSkSign, s.userId, s.keyVersion, SecretKeyType.SIGN)
                val ok = constantTimeEqual(BoxKeyPair.fromSecret(skEnc).publicKey, s.pkEnc) &&
                    constantTimeEqual(signPublicKeyFromSeed(seed), s.pkSign) &&
                    verifyEncryptionKey(s.pkSign, s.userId, s.pkEnc, s.pkSig)
                if (!ok) throw LoginError("identity_mismatch")
                return AccountKeys(mk, skEnc, seed)
            } catch (e: Exception) {
                memzero(mk, skEnc, seed)
                throw if (e is CryptoError) LoginError("identity_mismatch") else e
            }
        }
    }
}

/** Inicio de sesión: contraseña, TOTP si hace falta y claves. */
class LoginFlow(api: LoginApi) : Attempt(api) {
    /** null si falta el código TOTP. */
    fun password(username: String, password: String, remember: Boolean, turnstile: String?): SignedIn? {
        val name = username.trim().lowercase(Locale.ROOT)
        if (!USERNAME.matches(name) || password.isEmpty()) throw LoginError("invalid_credentials")
        val derived = derivePasswordKeys(password, api.prelogin(name))
        kek = derived.kekPw
        val needsTotp = try {
            api.login(name, derived.authKey, remember, turnstile)
        } finally {
            memzero(derived.authKey)
        }
        return if (needsTotp) null else openAccount()
    }

    fun totp(code: String): SignedIn {
        api.totp(code)
        return openAccount()
    }
}
