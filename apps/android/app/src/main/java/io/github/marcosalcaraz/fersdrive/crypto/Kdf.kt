package io.github.marcosalcaraz.fersdrive.crypto

import com.goterl.lazysodium.interfaces.PwHash
import com.sun.jna.NativeLong
import java.text.Normalizer

/** Parámetros de Argon2id guardados por usuario. */
class KdfParams(
    val memKiB: Long,
    val iterations: Long,
    val salt: ByteArray,
    val alg: String = ALG,
    val parallelism: Int = 1,
) {
    companion object {
        const val ALG = "argon2id13"
        const val SALT_BYTES = 16

        /** Parámetros v1: 64 MiB, t = 3, p = 1. */
        const val MEM_KIB = 64L * 1024
        const val ITERATIONS = 3L

        /** Suelo codificado: rechaza rebajas servidas por un servidor malicioso. */
        const val FLOOR_MEM_KIB = 64L * 1024
        const val FLOOR_ITERATIONS = 3L

        /** Techo: un servidor malicioso no puede bloquear el teléfono con parámetros absurdos. */
        const val LIMIT_MEM_KIB = 1024L * 1024
        const val LIMIT_ITERATIONS = 16L

        fun new() = KdfParams(MEM_KIB, ITERATIONS, randomBytes(SALT_BYTES))
    }

    /** Lanza `kdf_below_floor`, `kdf_above_limit` o `kdf_unsupported` si no son aceptables. */
    fun assertAcceptable() {
        if (alg != ALG || parallelism != 1) throw CryptoError(CryptoError.Code.KDF_UNSUPPORTED, "KDF no soportado")
        if (salt.size != SALT_BYTES) throw CryptoError(CryptoError.Code.KDF_BELOW_FLOOR, "salt de longitud inválida")
        if (memKiB < FLOOR_MEM_KIB || iterations < FLOOR_ITERATIONS) {
            throw CryptoError(CryptoError.Code.KDF_BELOW_FLOOR, "parámetros por debajo del suelo")
        }
        if (memKiB > LIMIT_MEM_KIB || iterations > LIMIT_ITERATIONS) {
            throw CryptoError(CryptoError.Code.KDF_ABOVE_LIMIT, "parámetros por encima del límite")
        }
    }

    /** Conviene re-derivar: los guardados son inferiores a los actuales. */
    fun needsUpgrade(): Boolean = memKiB < MEM_KIB || iterations < ITERATIONS
}

/** Contraseña normalizada (Unicode NFC, UTF-8): la misma en cualquier sistema. */
internal fun passwordBytes(password: String): ByteArray = utf8(Normalizer.normalize(password, Normalizer.Form.NFC))

private val kdfLock = Any()

/**
 * Argon2id → 32 bytes, con suelo y techo. Lento a propósito: nunca en el hilo principal. De una en
 * una: varias a la vez multiplicarían la memoria reservada.
 */
internal fun argon2id(password: String, params: KdfParams): ByteArray {
    params.assertAcceptable()
    val pw = passwordBytes(password)
    val out = ByteArray(32)
    try {
        val rc = synchronized(kdfLock) {
            SodiumProvider.sodium.crypto_pwhash(
                out,
                out.size.toLong(),
                pw,
                pw.size.toLong(),
                params.salt,
                params.iterations,
                NativeLong(params.memKiB * 1024),
                PwHash.Alg.PWHASH_ALG_ARGON2ID13.value,
            )
        }
        // libsodium solo falla aquí si no puede reservar la memoria: demasiado para este teléfono.
        if (rc != 0) throw CryptoError(CryptoError.Code.KDF_ABOVE_LIMIT, "memoria insuficiente para Argon2id")
        return out
    } finally {
        memzero(pw)
    }
}

class PasswordKeys(
    /** Se envía al servidor en el login (guarda argon2id(authKey)). */
    val authKey: ByteArray,
    /** Nunca sale del teléfono; envuelve la MK. */
    val kekPw: ByteArray,
)

/** contraseña → Argon2id → HKDF `fd/v1/auth` y `fd/v1/pw-kek`. */
fun derivePasswordKeys(password: String, params: KdfParams): PasswordKeys {
    val prk = argon2id(password, params)
    try {
        return PasswordKeys(deriveSubkey(prk, Labels.AUTH), deriveSubkey(prk, Labels.PW_KEK))
    } finally {
        memzero(prk)
    }
}
