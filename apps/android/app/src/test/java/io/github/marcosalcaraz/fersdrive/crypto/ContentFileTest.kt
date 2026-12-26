package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream

/** Formato de archivo: rangos, límites y todo lo que debe rechazarse. */
class ContentFileTest : CryptoTestBase() {
    private val c = 4096
    private val segment = c + CHUNK_OVERHEAD
    private val cvk = pattern(32, 9)
    private val keys = ContentKeys(cvk, Ids.blob, 12)

    /** Entrega los datos en piezas pequeñas e irregulares, como una red. */
    private class Trickle(data: ByteArray) : InputStream() {
        private val inner = ByteArrayInputStream(data)
        private var n = 0
        override fun read(): Int = inner.read()
        override fun read(b: ByteArray, off: Int, len: Int): Int = inner.read(b, off, minOf(len, 1 + (n++ * 397) % 1500))
    }

    private fun encrypt(plain: ByteArray, padding: Boolean = false, k: ContentKeys = keys): ByteArray =
        ByteArrayOutputStream().also { encryptStream(k, Trickle(plain), it, padding) }.toByteArray()

    private fun decrypt(blob: ByteArray, expected: Long? = null, real: Long? = null, k: ContentKeys = keys): ByteArray =
        ByteArrayOutputStream().also { decryptStream(k, Trickle(blob), it, expected, real) }.toByteArray()

    @Test fun roundTripSizes() {
        for (n in listOf(0, 1, c - 1, c, c + 1, 2 * c, 3 * c + 17)) for (padding in listOf(false, true)) {
            val plain = pattern(n, n)
            val blob = encrypt(plain, padding)
            val p = if (padding) padme(n.toLong()) else n.toLong()
            assertEquals(cipherSize(p, 12), blob.size.toLong())
            assertEquals(p, plainSizeFromCipherSize(blob.size.toLong(), 12))
            assertArrayEquals(plain, decrypt(blob, expected = p, real = n.toLong()))
        }
    }

    @Test fun everyTruncationIsDetected() {
        val blob = encrypt(pattern(2 * c + 50))
        for (n in 0 until blob.size step 7) {
            assertThrows("$n", CryptoError::class.java) { decrypt(blob.copyOf(n)) }
        }
        assertCode(Code.TRUNCATED) { decrypt(blob.copyOf(63)) }
        assertCode(Code.TRUNCATED) { decrypt(blob.copyOf(64)) }
        // Cortado justo entre trozos: el último no lleva la marca de final.
        assertCode(Code.CHUNK_FAILED) { decrypt(blob.copyOf(64 + segment)) }
        assertCode(Code.CHUNK_FAILED) { decrypt(blob.copyOf(64 + 2 * segment)) }
    }

    @Test fun tamperingReorderingAndExtraDataAreDetected() {
        val blob = encrypt(pattern(3 * c))
        for (at in listOf(64, 64 + 12, 64 + segment - 1, blob.size - 1)) {
            assertCode(Code.CHUNK_FAILED) { decrypt(blob.flip(at)) }
        }
        val head = blob.copyOf(64)
        val chunks = List(3) { blob.copyOfRange(64 + it * segment, 64 + (it + 1) * segment) }
        assertCode(Code.CHUNK_FAILED) { decrypt(concatBytes(head, chunks[1], chunks[0], chunks[2])) }
        assertCode(Code.CHUNK_FAILED) { decrypt(concatBytes(head, chunks[0], chunks[2])) }
        assertCode(Code.CHUNK_FAILED) { decrypt(concatBytes(head, chunks[0], chunks[1], chunks[2], chunks[2])) }
        assertThrows(CryptoError::class.java) { decrypt(blob + byteArrayOf(0)) }
        // Un trozo final vacío añadido por quien sí tiene la clave tampoco vale.
        assertThrows(IllegalArgumentException::class.java) { encryptChunk(keys, 3, true, ByteArray(0)) }
        assertCode(Code.CHUNK_FAILED) { decryptChunk(keys, 3, true, ByteArray(CHUNK_OVERHEAD)) }
    }

    @Test fun headerRejects() {
        val blob = encrypt(pattern(10))
        for (at in 0..23) assertCode(Code.INVALID_HEADER.takeIf { at != 7 } ?: Code.HEADER_COMMIT) { decrypt(blob.flip(at)) }
        assertCode(Code.INVALID_HEADER) { decrypt(blob.flip(7, 2)) }
        for (at in 24..55) assertCode(Code.HEADER_COMMIT) { decrypt(blob.flip(at)) }
        for (at in 56..63) assertCode(Code.INVALID_HEADER) { decrypt(blob.flip(at)) }
        assertCode(Code.HEADER_COMMIT) { decrypt(blob, k = ContentKeys(pattern(32, 8), Ids.blob, 12)) }
        assertCode(Code.INVALID_HEADER) { decrypt(blob, k = ContentKeys(cvk, Ids.blob2, 12)) }
        assertCode(Code.INVALID_HEADER) { decrypt(blob, k = ContentKeys(cvk, Ids.blob, 13)) }
        assertCode(Code.INVALID_HEADER) { ContentKeys(cvk, Ids.blob, 11) }
        assertCode(Code.INVALID_HEADER) { ContentKeys(cvk, Ids.blob, 25) }
    }

    @Test fun sizesMustMatch() {
        val blob = encrypt(pattern(100))
        assertCode(Code.SIZE_MISMATCH) { decrypt(blob, expected = 99) }
        assertCode(Code.SIZE_MISMATCH) { decrypt(blob, real = 99) }
        assertCode(Code.SIZE_MISMATCH) { decrypt(blob, real = 101) }
        val padded = encrypt(pattern(5000), padding = true)
        assertCode(Code.SIZE_MISMATCH) { decrypt(padded) }
        assertCode(Code.SIZE_MISMATCH) { decrypt(padded, real = 4000) }
        assertCode(Code.SIZE_MISMATCH) { decrypt(padded, real = 6000) }
        for (bad in listOf(0L, 91L, 64L + segment + 28, MAX_SAFE_INTEGER + 1)) {
            assertCode(Code.SIZE_MISMATCH) { plainSizeFromCipherSize(bad, 12) }
        }
    }

    @Test fun ranges() {
        val n = 3 * c + 100
        val plain = pattern(n, 4)
        for (padding in listOf(false, true)) {
            val blob = encrypt(plain, padding)
            val p = if (padding) padme(n.toLong()) else n.toLong()
            val header = VerifiedHeader.verify(keys, blob.copyOf(64))
            for ((a, b) in listOf(0 to 0, 0 to n - 1, c - 1 to c, c to 2 * c - 1, 5000 to 5001, n - 1 to n - 1, 100 to 3 * c)) {
                val plan = planRange(p, a.toLong(), b.toLong(), 12)
                val bytes = blob.copyOfRange(plan.cipherStart.toInt(), plan.cipherEnd.toInt() + 1)
                assertArrayEquals(plain.copyOfRange(a, b + 1), decryptRange(keys, header, p, plan, bytes, n.toLong()))
                assertCode(Code.SIZE_MISMATCH) { decryptRange(keys, header, p, plan, bytes.copyOf(bytes.size - 1), n.toLong()) }
                assertCode(Code.CHUNK_FAILED) { decryptRange(keys, header, p, plan, bytes.flip(20), n.toLong()) }
            }
        }
    }

    @Test fun rangeRejects() {
        val plain = pattern(2 * c)
        val blob = encrypt(plain)
        val p = plain.size.toLong()
        val header = VerifiedHeader.verify(keys, blob.copyOf(64))
        val plan = planRange(p, 0, 9, 12)
        val bytes = blob.copyOfRange(plan.cipherStart.toInt(), plan.cipherEnd.toInt() + 1)
        for ((a, b) in listOf(-1L to 0L, 5L to 4L, 0L to p, p to p)) assertCode(Code.INVALID_RANGE) { planRange(p, a, b, 12) }
        assertCode(Code.INVALID_RANGE) { planRange(0, 0, 0, 12) }
        // Cabecera comprobada con otras claves (aunque sean iguales): no sirve.
        assertCode(Code.INVALID_HEADER) { decryptRange(ContentKeys(cvk, Ids.blob, 12), header, p, plan, bytes) }
        assertCode(Code.SIZE_MISMATCH) { decryptRange(keys, header, p + 1, plan, bytes) }
        assertCode(Code.SIZE_MISMATCH) { decryptRange(keys, header, p, plan.copy(totalChunks = 1), bytes) }
        assertCode(Code.SIZE_MISMATCH) { decryptRange(keys, header, p, plan.copy(firstChunk = 1, lastChunk = 1), bytes) }
        // Con relleno, el tamaño real es obligatorio y limita el rango.
        val padded = encrypt(pattern(5000), padding = true)
        val ph = VerifiedHeader.verify(keys, padded.copyOf(64))
        val tail = planRange(5120, 5000, 5100, 12)
        val tb = padded.copyOfRange(tail.cipherStart.toInt(), tail.cipherEnd.toInt() + 1)
        assertCode(Code.SIZE_MISMATCH) { decryptRange(keys, ph, 5120, tail, tb) }
        assertCode(Code.INVALID_RANGE) { decryptRange(keys, ph, 5120, tail, tb, 5000) }
    }

    @Test fun closedKeysNeverEncryptOrDecrypt() {
        val k = ContentKeys(cvk, Ids.blob, 12)
        val blob = encrypt(pattern(100), k = k)
        val header = VerifiedHeader.verify(k, blob.copyOf(64))
        val plan = planRange(100, 0, 9, 12)
        k.close()
        k.close()
        assertThrows(IllegalStateException::class.java) { createHeader(k) }
        assertThrows(IllegalStateException::class.java) { encrypt(pattern(100), k = k) }
        assertThrows(IllegalStateException::class.java) { decrypt(blob, k = k) }
        assertThrows(Exception::class.java) { encryptChunk(k, 0, true, ByteArray(1)) }
        assertThrows(Exception::class.java) { decryptRange(k, header, 100, plan, blob.copyOfRange(64, blob.size)) }
        // Cerrar unas claves no afecta a otras del mismo blob.
        assertArrayEquals(pattern(100), decrypt(blob))
    }

    @Test fun plaintextBuffersAreWipedAfterWriting() {
        val seen = mutableListOf<ByteArray>()
        val sink = object : java.io.OutputStream() {
            override fun write(b: Int) = Unit
            override fun write(b: ByteArray, off: Int, len: Int) {
                seen += b
                if (seen.size == 2) throw java.io.IOException("disco lleno")
            }
        }
        val blob = encrypt(pattern(3 * c, 1))
        assertThrows(java.io.IOException::class.java) { decryptStream(keys, ByteArrayInputStream(blob), sink) }
        assertEquals(2, seen.size)
        for (b in seen) assertArrayEquals(ByteArray(c), b)
    }

    @Test fun hugeSizesDoNotOverflow() {
        val tib = 1L shl 40
        assertEquals(64 + tib + 28 * (1L shl 20), cipherSize(tib))
        assertEquals(tib, plainSizeFromCipherSize(cipherSize(tib)))
        val plan = planRange(tib, tib - 1, tib - 1)
        assertEquals((1L shl 20) - 1, plan.firstChunk)
        assertEquals(cipherSize(tib) - 1, plan.cipherEnd)
        assertEquals((1 shl 20) - 1, plan.skip)
    }
}
