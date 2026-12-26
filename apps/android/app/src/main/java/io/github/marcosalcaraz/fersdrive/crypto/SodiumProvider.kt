package io.github.marcosalcaraz.fersdrive.crypto

import com.goterl.lazysodium.Sodium
import com.goterl.lazysodium.SodiumAndroid

/**
 * Carga única de libsodium (Argon2id, XChaCha20-Poly1305, sealed box, Ed25519, BLAKE2b). La
 * primera llamada carga la biblioteca nativa: nunca en el hilo principal.
 */
internal object SodiumProvider {
    /** SOLO PRUEBAS: las pruebas JVM usan la compilación de escritorio de la misma biblioteca. */
    @Volatile private var factory: () -> Sodium = { SodiumAndroid() }

    val sodium: Sodium by lazy {
        // 0 = iniciada; 1 = ya lo estaba.
        factory().also { check(it.sodium_init() >= 0) { "libsodium no se pudo iniciar" } }
    }

    fun useForTests(next: () -> Sodium) {
        check(isTestEnvironment()) { "libsodium solo se puede sustituir en un entorno de pruebas" }
        factory = next
    }
}

/** BLAKE2b sin clave. */
internal fun blake2b(length: Int, data: ByteArray): ByteArray {
    val out = ByteArray(length)
    check(SodiumProvider.sodium.crypto_generichash(out, length, data, data.size.toLong(), null, 0) == 0)
    return out
}
