package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/*
 * Formato de archivo cifrado v1 (docs/criptografia.md §3.2).
 *
 * Cabecera (64 B): "FDRV" ‖ versión = 1 ‖ alg = 1 ‖ chunk_log2 ‖ flags ‖ blobId(16) ‖
 * HMAC-SHA256(K_commit, bytes[0..24)) ‖ 0×8. Trozo i: nonce(12) ‖ AES-256-GCM(K_content, pt_i) con
 * AAD "FDC1" ‖ blobId ‖ u64be(i) ‖ u8(final). Todos los trozos miden C salvo el último (1..C; un
 * archivo vacío es un trozo vacío).
 */
const val HEADER_BYTES = 64
const val CHUNK_OVERHEAD = 28
const val DEFAULT_CHUNK_LOG2 = 20
const val FLAG_PADDED = 0x01
private const val MIN_CHUNK_LOG2 = 12
private const val MAX_CHUNK_LOG2 = 24
private const val NONCE_BYTES = 12
private const val TAG_BITS = 128
private const val FORMAT_VERSION: Byte = 1
private const val ALG_AES_GCM: Byte = 1
private val MAGIC = utf8("FDRV")
private val CHUNK_AAD = utf8("FDC1")

private fun assertChunkLog2(log2: Int) {
    if (log2 !in MIN_CHUNK_LOG2..MAX_CHUNK_LOG2) throw CryptoError(Code.INVALID_HEADER, "tamaño de trozo no soportado")
}

/**
 * K_content y K_commit de un blob. `blobId` identifica el contenido cifrado, no la versión: es
 * único por cada cifrado con una CVK (D-018).
 *
 * Quien las crea las cierra (`use { … }`) al terminar la transferencia: `close` borra las claves y
 * cualquier uso posterior falla, nunca cifra con ceros.
 */
class ContentKeys(cvk: ByteArray, blobId: Id, val chunkLog2: Int = DEFAULT_CHUNK_LOG2) : AutoCloseable {
    internal val blob = blobId.toBytes()
    internal val content: WipeableKey
    private val commit: WipeableKey

    init {
        require(cvk.size == KEY_BYTES) { "CVK de 32 bytes requerida" }
        assertChunkLog2(chunkLog2)
        content = WipeableKey(deriveSubkey(cvk, Labels.CONTENT))
        commit = WipeableKey(deriveSubkey(cvk, Labels.COMMIT))
    }

    internal val chunkBytes: Int get() = 1 shl chunkLog2

    /** Compromiso de la cabecera: HMAC-SHA256(K_commit, bytes[0..24)). */
    internal fun commitment(header: ByteArray): ByteArray {
        val key = commit.encoded
        try {
            return hmacSha256(key, header.copyOf(24))
        } finally {
            memzero(key)
        }
    }

    override fun close() {
        content.wipe()
        commit.wipe()
    }
}

/**
 * Clave que se puede borrar (`SecretKeySpec` no lo permite). El proveedor de cifrado pide una copia
 * en cada operación; esas copias, efímeras, no están a nuestro alcance.
 */
internal class WipeableKey(private val raw: ByteArray) : SecretKey {
    private var wiped = false

    override fun getAlgorithm() = "AES"
    override fun getFormat() = "RAW"

    @Synchronized
    override fun getEncoded(): ByteArray {
        check(!wiped) { "claves de contenido ya cerradas" }
        return raw.copyOf()
    }

    @Synchronized
    fun wipe() {
        wiped = true
        memzero(raw)
    }

    private fun writeObject(@Suppress("UNUSED_PARAMETER") out: java.io.ObjectOutputStream): Unit =
        throw java.io.NotSerializableException("clave")
}

// --- Tamaños y rangos ----------------------------------------------------------------------------

fun chunkCount(plainSize: Long, chunkLog2: Int = DEFAULT_CHUNK_LOG2): Long {
    require(plainSize in 0..MAX_SAFE_INTEGER) { "tamaño inválido" }
    assertChunkLog2(chunkLog2)
    return maxOf(1, (plainSize + (1L shl chunkLog2) - 1) shr chunkLog2)
}

/** S = 64 + P + 28·n. */
fun cipherSize(plainSize: Long, chunkLog2: Int = DEFAULT_CHUNK_LOG2): Long =
    HEADER_BYTES + plainSize + CHUNK_OVERHEAD * chunkCount(plainSize, chunkLog2)

/** Inversa de `cipherSize`; `size_mismatch` si S no corresponde a ningún P. */
fun plainSizeFromCipherSize(size: Long, chunkLog2: Int = DEFAULT_CHUNK_LOG2): Long {
    assertChunkLog2(chunkLog2)
    val segment = (1L shl chunkLog2) + CHUNK_OVERHEAD
    if (size !in (HEADER_BYTES + CHUNK_OVERHEAD).toLong()..MAX_SAFE_INTEGER) {
        throw CryptoError(Code.SIZE_MISMATCH, "tamaño cifrado inválido")
    }
    val body = size - HEADER_BYTES
    val n = (body + segment - 1) / segment
    val plain = body - CHUNK_OVERHEAD * n
    if (plain < 0 || chunkCount(plain, chunkLog2) != n) {
        throw CryptoError(Code.SIZE_MISMATCH, "tamaño cifrado inválido")
    }
    return plain
}

fun chunkOffset(index: Long, chunkLog2: Int = DEFAULT_CHUNK_LOG2): Long =
    HEADER_BYTES + index * ((1L shl chunkLog2) + CHUNK_OVERHEAD)

/** Rango en claro `[start, end]` (inclusivo) traducido a trozos y bytes cifrados. */
data class RangePlan(
    val start: Long,
    val end: Long,
    val firstChunk: Long,
    val lastChunk: Long,
    val totalChunks: Long,
    /** Bytes cifrados a pedir, inclusivos (cabecera HTTP `Range`). */
    val cipherStart: Long,
    val cipherEnd: Long,
    /** Bytes a descartar al principio del primer trozo descifrado. */
    val skip: Int,
    val length: Long,
)

fun planRange(plainSize: Long, start: Long, end: Long, chunkLog2: Int = DEFAULT_CHUNK_LOG2): RangePlan {
    val total = chunkCount(plainSize, chunkLog2)
    if (start < 0 || end < start || end >= plainSize) {
        throw CryptoError(Code.INVALID_RANGE, "rango fuera del archivo")
    }
    val first = start shr chunkLog2
    val last = end shr chunkLog2
    return RangePlan(
        start = start,
        end = end,
        firstChunk = first,
        lastChunk = last,
        totalChunks = total,
        cipherStart = chunkOffset(first, chunkLog2),
        cipherEnd = minOf(chunkOffset(last + 1, chunkLog2), cipherSize(plainSize, chunkLog2)) - 1,
        skip = (start - (first shl chunkLog2)).toInt(),
        length = end - start + 1,
    )
}

// --- Cabecera ------------------------------------------------------------------------------------

fun createHeader(keys: ContentKeys, padded: Boolean = false): ByteArray {
    val header = ByteArray(HEADER_BYTES)
    MAGIC.copyInto(header)
    header[4] = FORMAT_VERSION
    header[5] = ALG_AES_GCM
    header[6] = keys.chunkLog2.toByte()
    header[7] = if (padded) FLAG_PADDED.toByte() else 0
    keys.blob.copyInto(header, 8)
    keys.commitment(header).copyInto(header, 24)
    return header
}

/**
 * Cabecera comprobada. Solo `verify` la crea y queda ligada a sus claves: `decryptRange` la exige,
 * así que nunca se descifra un rango sin haber comprobado blobId y compromiso.
 */
class VerifiedHeader private constructor(val padded: Boolean, private val keys: ContentKeys) {
    internal fun belongsTo(other: ContentKeys): Boolean = keys === other

    companion object {
        fun verify(keys: ContentKeys, header: ByteArray): VerifiedHeader {
            fun check(ok: Boolean, msg: String) {
                if (!ok) throw CryptoError(Code.INVALID_HEADER, msg)
            }
            check(header.size == HEADER_BYTES, "cabecera incompleta")
            check(header.copyOf(4).contentEquals(MAGIC), "magic incorrecto")
            check(header[4] == FORMAT_VERSION, "versión de formato no soportada")
            check(header[5] == ALG_AES_GCM, "algoritmo no soportado")
            check(header[6].toInt() == keys.chunkLog2, "tamaño de trozo inesperado")
            val flags = header[7].toInt()
            check(flags and FLAG_PADDED.inv() == 0, "flags desconocidos")
            check(header.copyOfRange(8, 24).contentEquals(keys.blob), "el blob es otro contenido (blobId distinto)")
            check((56 until HEADER_BYTES).all { header[it] == 0.toByte() }, "reservado no nulo")
            if (!constantTimeEqual(keys.commitment(header), header.copyOfRange(24, 56))) {
                throw CryptoError(Code.HEADER_COMMIT, "compromiso de cabecera inválido")
            }
            return VerifiedHeader(flags and FLAG_PADDED != 0, keys)
        }
    }
}

// --- Trozos --------------------------------------------------------------------------------------

private fun chunkAad(keys: ContentKeys, index: Long, final: Boolean): ByteArray =
    concatBytes(CHUNK_AAD, keys.blob, u64be(index), u8(if (final) 1 else 0))

private fun gcm(mode: Int, keys: ContentKeys, nonce: ByteArray, index: Long, final: Boolean): Cipher =
    Cipher.getInstance("AES/GCM/NoPadding").apply {
        init(mode, keys.content, GCMParameterSpec(TAG_BITS, nonce))
        updateAAD(chunkAad(keys, index, final))
    }

/** Cifra el trozo `index` → `nonce ‖ ct ‖ tag`. Los no finales deben medir exactamente C. */
fun encryptChunk(keys: ContentKeys, index: Long, final: Boolean, data: ByteArray, length: Int = data.size): ByteArray {
    require(index in 0..MAX_SAFE_INTEGER) { "índice inválido" }
    require(length in 0..data.size) { "longitud inválida" }
    require(if (final) length <= keys.chunkBytes && (length > 0 || index == 0L) else length == keys.chunkBytes) {
        "tamaño de trozo inválido"
    }
    val nonce = randomBytes(NONCE_BYTES)
    val out = ByteArray(CHUNK_OVERHEAD + length)
    nonce.copyInto(out)
    val written = gcm(Cipher.ENCRYPT_MODE, keys, nonce, index, final).doFinal(data, 0, length, out, NONCE_BYTES)
    check(written == length + CHUNK_OVERHEAD - NONCE_BYTES) { "cifrado incompleto" }
    return out
}

fun decryptChunk(
    keys: ContentKeys,
    index: Long,
    final: Boolean,
    data: ByteArray,
    offset: Int = 0,
    length: Int = data.size - offset,
): ByteArray {
    val full = keys.chunkBytes + CHUNK_OVERHEAD
    if (length !in CHUNK_OVERHEAD..full) throw CryptoError(Code.CHUNK_FAILED, "trozo de tamaño inválido")
    if (!final && length != full) throw CryptoError(Code.CHUNK_FAILED, "trozo intermedio incompleto")
    if (final && index > 0 && length == CHUNK_OVERHEAD) {
        // Solo un archivo vacío tiene un trozo final vacío (índice 0).
        throw CryptoError(Code.CHUNK_FAILED, "trozo final vacío fuera del índice 0")
    }
    val nonce = data.copyOfRange(offset, offset + NONCE_BYTES)
    try {
        return gcm(Cipher.DECRYPT_MODE, keys, nonce, index, final)
            .doFinal(data, offset + NONCE_BYTES, length - NONCE_BYTES)
    } catch (_: GeneralSecurityException) {
        throw CryptoError(Code.CHUNK_FAILED, "no se pudo autenticar el trozo $index")
    }
}

/**
 * Descifra los bytes cifrados `[plan.cipherStart, plan.cipherEnd]` y recorta al rango pedido.
 * `plainSize` es el P del blob (con relleno); `realSize`, el tamaño real, obligatorio si la cabecera
 * indica relleno.
 */
fun decryptRange(
    keys: ContentKeys,
    header: VerifiedHeader,
    plainSize: Long,
    plan: RangePlan,
    cipherBytes: ByteArray,
    realSize: Long? = null,
): ByteArray {
    if (!header.belongsTo(keys)) {
        throw CryptoError(Code.INVALID_HEADER, "cabecera no verificada con estas claves")
    }
    val visible = realSize ?: if (header.padded) -1 else plainSize
    if (visible !in 0..MAX_SAFE_INTEGER) {
        throw CryptoError(Code.SIZE_MISMATCH, "falta el tamaño real de un blob con relleno")
    }
    if ((if (header.padded) padme(visible) else visible) != plainSize) {
        throw CryptoError(Code.SIZE_MISMATCH, "el tamaño real no corresponde al blob")
    }
    if (plan.end >= visible) throw CryptoError(Code.INVALID_RANGE, "rango fuera del archivo")
    if (plan != planRange(plainSize, plan.start, plan.end, keys.chunkLog2)) {
        throw CryptoError(Code.SIZE_MISMATCH, "el plan no corresponde al tamaño")
    }
    if (cipherBytes.size.toLong() != plan.cipherEnd - plan.cipherStart + 1) {
        throw CryptoError(Code.SIZE_MISMATCH, "los bytes recibidos no cubren el rango")
    }
    val segment = keys.chunkBytes + CHUNK_OVERHEAD
    val out = ByteArray(Math.toIntExact(plan.length))
    var read = 0
    var written = 0
    var skip = plan.skip
    var done = false
    try {
        for (i in plan.firstChunk..plan.lastChunk) {
            val final = i == plan.totalChunks - 1
            val len = if (final) cipherBytes.size - read else segment
            val pt = decryptChunk(keys, i, final, cipherBytes, read, len)
            val take = minOf(pt.size - skip, out.size - written)
            pt.copyInto(out, written, skip, skip + take)
            memzero(pt)
            written += take
            skip = 0
            read += len
        }
        done = true
        return out
    } finally {
        if (!done) memzero(out)
    }
}

// --- Streaming -----------------------------------------------------------------------------------

/** Lee hasta llenar `buf` o llegar al final; devuelve los bytes leídos. */
@Throws(IOException::class)
private fun InputStream.readFully(buf: ByteArray): Int {
    var n = 0
    while (n < buf.size) {
        val r = read(buf, n, buf.size - n)
        if (r < 0) break
        n += r
    }
    return n
}

/**
 * Cifra `input` completo en `output` (cabecera + trozos) con memoria O(C) y sin conocer el tamaño de
 * antemano. Con `padding` añade ceros hasta Padmé(P) y marca la cabecera. Devuelve el tamaño real
 * leído (el que va en `enc_vmeta`). No cierra los streams.
 */
@Throws(IOException::class)
fun encryptStream(keys: ContentKeys, input: InputStream, output: OutputStream, padding: Boolean = false): Long {
    val c = keys.chunkBytes
    var total = 0L
    var missing = -1L // Ceros de relleno por añadir; -1 mientras queda entrada.

    fun fill(buf: ByteArray): Int {
        var n = 0
        if (missing < 0) {
            n = input.readFully(buf)
            total += n
            if (n == c) return n
            missing = if (padding) padme(total) - total else 0
        }
        val zeros = minOf(missing, (c - n).toLong()).toInt()
        buf.fill(0, n, n + zeros)
        missing -= zeros
        return n + zeros
    }

    output.write(createHeader(keys, padding))
    var current = ByteArray(c)
    var next = ByteArray(c)
    try {
        var size = fill(current)
        var index = 0L
        while (true) {
            // Un trozo completo solo es el final si detrás no queda nada.
            val following = if (size == c) fill(next) else 0
            output.write(encryptChunk(keys, index++, following == 0, current, size))
            if (following == 0) return total
            current = next.also { next = current }
            size = following
        }
    } finally {
        memzero(current, next)
    }
}

/**
 * Descifra un blob completo de `input` en `output` y devuelve los bytes escritos. Comprueba la
 * cabecera, el orden de los trozos y la marca de final. **Lo escrito solo es válido si termina sin
 * error**: un blob truncado o con añadidos se detecta, como muy tarde, al final; quien llama debe
 * descartar la salida parcial.
 *
 * `expectedPlainSize` es el P esperado del blob; `realSize`, el tamaño real, que recorta el relleno.
 */
@Throws(IOException::class)
fun decryptStream(
    keys: ContentKeys,
    input: InputStream,
    output: OutputStream,
    expectedPlainSize: Long? = null,
    realSize: Long? = null,
): Long {
    val head = ByteArray(HEADER_BYTES)
    if (input.readFully(head) != HEADER_BYTES) throw CryptoError(Code.TRUNCATED, "falta la cabecera")
    val header = VerifiedHeader.verify(keys, head)
    if (header.padded && realSize == null) {
        throw CryptoError(Code.SIZE_MISMATCH, "blob con relleno: falta el tamaño real")
    }
    // Sin relleno, el tamaño real es el del blob.
    val expected = expectedPlainSize ?: realSize.takeIf { !header.padded }

    val segment = keys.chunkBytes + CHUNK_OVERHEAD
    var current = ByteArray(segment)
    var next = ByteArray(segment)
    var size = input.readFully(current)
    var index = 0L
    var produced = 0L
    var emitted = 0L
    while (true) {
        val following = if (size == segment) input.readFully(next) else 0
        val final = following == 0
        if (final && size < CHUNK_OVERHEAD) throw CryptoError(Code.TRUNCATED, "falta el trozo final")
        val pt = decryptChunk(keys, index++, final, current, 0, size)
        produced += pt.size
        val take = if (realSize == null) pt.size else minOf(pt.size.toLong(), realSize - emitted).toInt()
        try {
            if (take > 0) output.write(pt, 0, take)
        } finally {
            memzero(pt)
        }
        if (take > 0) emitted += take
        if (final) break
        current = next.also { next = current }
        size = following
    }
    if (expected != null && produced != expected) {
        throw CryptoError(Code.SIZE_MISMATCH, "el tamaño descifrado no coincide")
    }
    if (realSize != null && (emitted != realSize || (header.padded && padme(realSize) != produced))) {
        throw CryptoError(Code.SIZE_MISMATCH, "el tamaño real no coincide")
    }
    return emitted
}
