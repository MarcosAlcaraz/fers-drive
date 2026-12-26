package io.github.marcosalcaraz.fersdrive.login

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.blake2b
import io.github.marcosalcaraz.fersdrive.crypto.concatBytes
import io.github.marcosalcaraz.fersdrive.crypto.constantTimeEqual
import io.github.marcosalcaraz.fersdrive.crypto.contextAad
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.openEnvelope
import io.github.marcosalcaraz.fersdrive.crypto.sealEnvelope
import io.github.marcosalcaraz.fersdrive.crypto.utf8
import java.io.File
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/** Clave AES-256-GCM no exportable por cuenta (Android Keystore; en las pruebas, en memoria). */
interface DeviceKeys {
    /** Crea la clave de [alias], en lugar de la que hubiera. */
    fun create(alias: String)
    fun encrypt(alias: String, plain: ByteArray, aad: ByteArray): ByteArray
    fun decrypt(alias: String, data: ByteArray, aad: ByteArray): ByteArray
    fun delete(alias: String)
}

/** Android Keystore: `iv(12) ‖ ct ‖ tag`. El IV lo elige siempre el Keystore. */
object KeystoreDeviceKeys : DeviceKeys {
    private const val PROVIDER = "AndroidKeyStore"
    private const val IV = 12

    private fun store() = KeyStore.getInstance(PROVIDER).apply { load(null) }

    private fun key(alias: String) =
        store().getKey(alias, null) as? SecretKey ?: throw GeneralSecurityException("sin clave del dispositivo")

    override fun create(alias: String) {
        val purposes = KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
        val spec = KeyGenParameterSpec.Builder(alias, purposes)
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER).apply { init(spec) }.generateKey()
    }

    override fun encrypt(alias: String, plain: ByteArray, aad: ByteArray): ByteArray {
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key(alias))
        c.updateAAD(aad)
        check(c.iv.size == IV)
        return concatBytes(c.iv, c.doFinal(plain))
    }

    override fun decrypt(alias: String, data: ByteArray, aad: ByteArray): ByteArray {
        if (data.size <= IV) throw GeneralSecurityException("datos incompletos")
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key(alias), GCMParameterSpec(128, data, 0, IV))
        c.updateAAD(aad)
        return c.doFinal(data, IV, data.size - IV)
    }

    override fun delete(alias: String) = store().deleteEntry(alias)
}

/**
 * Claves de cada cuenta en el teléfono: `XChaCha(sessionSecret, AES-GCM(clave del dispositivo,
 * MK ‖ sk_enc ‖ semilla))`, ligadas a cuenta, origen y usuario (docs/criptografia.md §2.3). Sin una
 * sesión viva en el servidor, el archivo no se puede abrir. Todo son accesos a disco o al Keystore:
 * fuera del hilo principal.
 */
class KeyVault(private val dir: File, private val device: DeviceKeys = KeystoreDeviceKeys) {
    private fun alias(accountId: String) = "fd-keys-$accountId"

    private fun file(accountId: String): File {
        require(ACCOUNT.matches(accountId))
        return File(dir, accountId)
    }

    private fun aad(accountId: String, origin: String, userId: Id) =
        contextAad("fd/v1/app-keys", blake2b(32, utf8(accountId)), blake2b(32, utf8(origin)), userId.toBytes())

    /** Crea la clave del dispositivo y envuelve; null si el Keystore falla. Aún no escribe nada. */
    @Synchronized
    fun seal(accountId: String, origin: String, user: SignedIn): ByteArray? {
        val plain = concatBytes(user.keys.mk, user.keys.skEnc, user.keys.signSeed)
        var back: ByteArray? = null
        try {
            val aad = aad(accountId, origin, user.userId)
            device.create(alias(accountId))
            val inner = device.encrypt(alias(accountId), plain, aad)
            // Hay teléfonos con un Keystore que cifra y luego no abre: se comprueba ahora.
            back = device.decrypt(alias(accountId), inner, aad)
            if (!constantTimeEqual(plain, back)) return null
            return sealEnvelope(user.sessionSecret, inner, aad)
        } catch (_: Exception) {
            // GeneralSecurityException, o las RuntimeException de algunos fabricantes.
            return null
        } finally {
            memzero(plain, back)
        }
    }

    @Synchronized
    fun store(accountId: String, sealed: ByteArray) {
        val target = file(accountId)
        dir.mkdirs()
        val tmp = File(dir, "$accountId.tmp")
        tmp.writeBytes(sealed)
        if (!tmp.renameTo(target)) {
            tmp.delete()
            throw IOException("rename")
        }
    }

    /** Claves guardadas, o null si no hay, son de otro contexto o la sesión ya no es la misma. */
    @Synchronized
    fun open(accountId: String, origin: String, userId: Id, sessionSecret: ByteArray): AccountKeys? {
        var plain: ByteArray? = null
        try {
            val aad = aad(accountId, origin, userId)
            val inner = openEnvelope(sessionSecret, file(accountId).readBytes(), aad)
            plain = device.decrypt(alias(accountId), inner, aad)
            if (plain.size != 96) return null
            return AccountKeys(plain.copyOfRange(0, 32), plain.copyOfRange(32, 64), plain.copyOfRange(64, 96))
        } catch (_: IOException) {
            return null
        } catch (_: CryptoError) {
            return null
        } catch (_: GeneralSecurityException) {
            return null
        } finally {
            memzero(plain)
        }
    }

    @Synchronized
    fun delete(accountId: String) {
        file(accountId).delete()
        File(dir, "$accountId.tmp").delete()
        try {
            device.delete(alias(accountId))
        } catch (_: Exception) {
            // Sin el archivo, la clave que quede no abre nada.
        }
    }

    /** Borra lo de cuentas que ya no existen (una retirada interrumpida). */
    fun retain(accountIds: Set<String>) {
        dir.list()?.map { it.removeSuffix(".tmp") }?.distinct()
            ?.filter { it !in accountIds && ACCOUNT.matches(it) }?.forEach(::delete)
    }

    private companion object {
        val ACCOUNT = Regex("^[a-f0-9]{16,64}$")
    }
}
