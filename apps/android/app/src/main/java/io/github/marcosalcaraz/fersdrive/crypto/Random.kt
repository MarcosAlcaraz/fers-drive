package io.github.marcosalcaraz.fersdrive.crypto

import java.security.SecureRandom

private val system: (Int) -> ByteArray = SecureRandom().let { r -> { n -> ByteArray(n).also(r::nextBytes) } }

@Volatile private var source: (Int) -> ByteArray = system

/** Bytes aleatorios del generador del sistema (`SecureRandom`). */
internal fun randomBytes(length: Int): ByteArray {
    require(length >= 0) { "longitud inválida" }
    return source(length).also { check(it.size == length) { "fuente aleatoria inválida" } }
}

/** Solo hay JUnit en el classpath de las pruebas; en la APK, nunca. */
internal fun isTestEnvironment(): Boolean = try {
    Class.forName("org.junit.Test")
    true
} catch (_: ClassNotFoundException) {
    false
}

/**
 * SOLO PRUEBAS: sustituye la fuente aleatoria para reproducir los vectores byte a byte. Lanza fuera
 * de un entorno de pruebas (igual que `packages/crypto/src/rng.ts`).
 */
internal fun <T> withRandomSourceForTests(next: (Int) -> ByteArray, block: () -> T): T {
    check(isTestEnvironment()) { "el RNG solo se puede sustituir en un entorno de pruebas" }
    source = next
    try {
        return block()
    } finally {
        source = system
    }
}
