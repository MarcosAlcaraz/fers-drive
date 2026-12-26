package io.github.marcosalcaraz.fersdrive.crypto

import com.goterl.lazysodium.SodiumJava
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import java.io.File
import java.security.MessageDigest

/** Ids de `packages/crypto/test/helpers.ts`. */
object Ids {
    val user = Id.parse("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")
    val user2 = Id.parse("0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c")
    val root = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000001")
    val folder = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000002")
    val file = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000003")
    val version = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000004")
    val request = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000006")
    val link = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000007")
    val grant = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000008")
    val import = Id.parse("0190a1b2-c3d4-7e5f-8a9b-000000000009")
    val blob = Id.parse("0190a1b2-c3d4-4e5f-8a9b-0000000000b1")
    val blob2 = Id.parse("0190a1b2-c3d4-4e5f-8a9b-0000000000b2")
}

/** Base de las pruebas de cifrado: libsodium de escritorio y vectores del paquete TypeScript. */
abstract class CryptoTestBase {
    companion object {
        init {
            SodiumProvider.useForTests { SodiumJava() }
        }
    }

    protected fun vectors(name: String): JSONObject {
        val dir = checkNotNull(System.getProperty("fd.cryptoVectors")) { "falta fd.cryptoVectors" }
        return JSONObject(File(dir, "$name.json").readText())
    }

    protected fun hex(b: ByteArray): String = b.joinToString("") { "%02x".format(it.toInt() and 0xff) }

    protected fun unhex(s: String): ByteArray {
        require(s.length % 2 == 0)
        return ByteArray(s.length / 2) { s.substring(it * 2, it * 2 + 2).toInt(16).toByte() }
    }

    protected fun JSONObject.bytes(key: String): ByteArray = unhex(getString(key))

    protected fun assertHex(expected: String, actual: ByteArray) = assertEquals(expected, hex(actual))

    protected fun assertCode(code: CryptoError.Code, block: () -> Unit) {
        assertEquals(code, assertThrows(CryptoError::class.java) { block() }.code)
    }

    /** Copia con un bit cambiado. */
    protected fun ByteArray.flip(at: Int, bit: Int = 1): ByteArray =
        copyOf().also { it[at] = (it[at].toInt() xor bit).toByte() }

    /** Contenido determinista de `helpers.ts`. */
    protected fun pattern(size: Int, salt: Int = 0): ByteArray {
        var x = 0x9e3779b9.toInt() xor salt
        return ByteArray(size) {
            x = x * 1664525 + 1013904223
            (x ushr 24).toByte()
        }
    }

    protected fun sha256(b: ByteArray): String = hex(MessageDigest.getInstance("SHA-256").digest(b))

    /** Mismo RNG que `testing.ts`: bloque k = randombytes_buf_deterministic(n, BLAKE2b(seed ‖ u64 k)). */
    protected fun <T> deterministic(seed: String, block: () -> T): T {
        var counter = 0L
        return withRandomSourceForTests({ n ->
            val s = blake2b(32, concatBytes(utf8(seed), u64be(counter++)))
            ByteArray(n).also { SodiumProvider.sodium.randombytes_buf_deterministic(it, n, s) }
        }, block)
    }
}
