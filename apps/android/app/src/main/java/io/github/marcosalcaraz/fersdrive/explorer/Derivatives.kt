package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.cipherSize
import io.github.marcosalcaraz.fersdrive.crypto.concatBytes
import io.github.marcosalcaraz.fersdrive.crypto.decryptStream
import io.github.marcosalcaraz.fersdrive.crypto.deriveDerivativeKey
import io.github.marcosalcaraz.fersdrive.crypto.encryptStream
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.padme
import io.github.marcosalcaraz.fersdrive.crypto.plainSizeFromCipherSize
import io.github.marcosalcaraz.fersdrive.crypto.u32be
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream

class Dimensions(val width: Int, val height: Int)

/** Miniatura ya descifrada y comprobada; sin decodificar. */
class Thumb(val image: ByteArray)

/**
 * Miniaturas y vistas previas de `packages/crypto/src/derivative.ts`: `u32be(longitud) ‖ imagen ‖ ceros`
 * hasta Padmé, con el formato de los archivos y una clave derivada de la CVK. Las puede haber puesto
 * cualquiera con permiso de escritura: aquí se decide qué llega al decodificador.
 */
object Derivatives {
    /** Lo que mide la imagen como mucho, y su lado. */
    fun maxBytes(kind: DerivativeKind) = if (kind == DerivativeKind.THUMB) 256 * 1024 else 2 * 1024 * 1024
    fun edge(kind: DerivativeKind) = if (kind == DerivativeKind.THUMB) 256 else 1024

    fun maxCipher(kind: DerivativeKind): Int = cipherSize(padme(PREFIX + maxBytes(kind).toLong())).toInt()

    /** Lanza [CryptoError] si no se abre con esa clave; null si no es una imagen admitida. */
    fun open(cvk: ByteArray, blob: Id, kind: DerivativeKind, sealed: ByteArray): ByteArray? {
        if (sealed.size > maxCipher(kind)) return null
        val size = plainSizeFromCipherSize(sealed.size.toLong())
        val out = ByteArrayOutputStream(size.toInt())
        withKeys(cvk, blob, kind) { decryptStream(it, ByteArrayInputStream(sealed), out, size, size) }
        val plain = out.toByteArray()
        if (plain.size < PREFIX) return null
        var length = 0L
        for (i in 0 until PREFIX) length = length shl 8 or (plain[i].toLong() and 0xff)
        if (length == 0L || length > maxBytes(kind) || padme(PREFIX + length) != plain.size.toLong()) return null
        val end = PREFIX + length.toInt()
        if ((end until plain.size).any { plain[it] != 0.toByte() }) return null
        return plain.copyOfRange(PREFIX, end).takeIf { fits(it, kind) }
    }

    fun seal(cvk: ByteArray, blob: Id, kind: DerivativeKind, image: ByteArray): ByteArray {
        require(image.size <= maxBytes(kind) && fits(image, kind)) { "derivado inválido" }
        val plain = concatBytes(u32be(image.size.toLong()), image).copyOf(padme(PREFIX + image.size.toLong()).toInt())
        val out = ByteArrayOutputStream(plain.size + 1024)
        withKeys(cvk, blob, kind) { encryptStream(it, ByteArrayInputStream(plain), out) }
        return out.toByteArray()
    }

    private fun withKeys(cvk: ByteArray, blob: Id, kind: DerivativeKind, block: (ContentKeys) -> Unit) {
        val key = deriveDerivativeKey(cvk, kind)
        try {
            ContentKeys(key, blob).use(block)
        } finally {
            memzero(key)
        }
    }

    private fun fits(image: ByteArray, kind: DerivativeKind) =
        dimensions(image)?.let { it.width in 1..edge(kind) && it.height in 1..edge(kind) } == true

    /** Las que declara un WebP sin animación o un JPEG; null con cualquier otra cosa. */
    fun dimensions(b: ByteArray): Dimensions? = when {
        ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP") -> webp(b)
        b.size >= 3 && u8(b, 0) == 0xff && u8(b, 1) == 0xd8 && u8(b, 2) == 0xff -> jpeg(b)
        else -> null
    }

    private fun webp(b: ByteArray): Dimensions? {
        if (b.size < 30) return null
        return when {
            ascii(b, 12, "VP8 ") ->
                if (u8(b, 23) != 0x9d || u8(b, 24) != 0x01 || u8(b, 25) != 0x2a) null
                else Dimensions(u16le(b, 26) and 0x3fff, u16le(b, 28) and 0x3fff)
            ascii(b, 12, "VP8L") -> {
                if (u8(b, 20) != 0x2f) return null
                val bits = u16le(b, 21) or (u16le(b, 23) shl 16)
                Dimensions((bits and 0x3fff) + 1, (bits ushr 14 and 0x3fff) + 1)
            }
            ascii(b, 12, "VP8X") ->
                // Un derivado es una imagen fija.
                if (u8(b, 20) and 0x02 != 0) null
                else Dimensions((u16le(b, 24) or (u8(b, 26) shl 16)) + 1, (u16le(b, 27) or (u8(b, 29) shl 16)) + 1)
            else -> null
        }
    }

    private fun jpeg(b: ByteArray): Dimensions? {
        var o = 2
        while (o + 9 < b.size) {
            if (u8(b, o) != 0xff) return null
            val marker = u8(b, o + 1)
            when {
                marker == 0xff -> o++
                marker == 0x01 || marker in 0xd0..0xd8 -> o += 2
                marker == 0xd9 || marker == 0xda -> return null
                else -> {
                    val length = u16be(b, o + 2)
                    if (length < 2) return null
                    if (marker in 0xc0..0xcf && marker != 0xc4 && marker != 0xc8 && marker != 0xcc) {
                        return Dimensions(u16be(b, o + 7), u16be(b, o + 5))
                    }
                    o += 2 + length
                }
            }
        }
        return null
    }

    // --- Fotos que se suben ------------------------------------------------------------------

    /** Topes de la web para generar: bytes del archivo, píxeles y lado declarados. */
    const val MAX_SOURCE = 64L * 1024 * 1024
    private const val MAX_PIXELS = 50_000_000L
    private const val MAX_EDGE = 30_000

    /** Lado con el que se decodifica como mucho. */
    private const val DECODE_EDGE = 2048

    private val RASTER = setOf("png", "jpg", "jpeg", "jfif", "gif", "webp", "avif", "bmp", "ico", "heic", "heif")

    /** ¿Se intenta una miniatura al subirlo? Lo demás (vídeo, PDF, SVG, texto) lo hace la web. */
    fun wanted(name: String, mime: String?, size: Long): Boolean {
        val ext = FileKind.extensionOf(name)
        val raster = ext in RASTER || ext.isEmpty() && mime != null && mime.startsWith("image/") && mime != "image/svg+xml"
        return raster && size in 1..MAX_SOURCE
    }

    /** Reducción (potencia de dos) con la que decodificar una foto de ese tamaño, o null si no se debe. */
    fun sampleFor(width: Int, height: Int): Int? {
        if (width !in 1..MAX_EDGE || height !in 1..MAX_EDGE || width.toLong() * height > MAX_PIXELS) return null
        var sample = 1
        while (maxOf(width, height) / sample > DECODE_EDGE) sample *= 2
        return sample
    }

    /** Tamaño que cabe en el derivado, sin ampliar. */
    fun fit(width: Int, height: Int, kind: DerivativeKind): Dimensions {
        val scale = minOf(1.0, edge(kind).toDouble() / maxOf(width, height))
        return Dimensions(maxOf(1, Math.round(width * scale).toInt()), maxOf(1, Math.round(height * scale).toInt()))
    }

    /** Calidades que se prueban hasta que cabe. */
    val QUALITIES = listOf(82, 70, 55, 40, 30)

    private const val PREFIX = 4

    private fun u8(b: ByteArray, o: Int) = b[o].toInt() and 0xff
    private fun u16be(b: ByteArray, o: Int) = u8(b, o) shl 8 or u8(b, o + 1)
    private fun u16le(b: ByteArray, o: Int) = u8(b, o) or (u8(b, o + 1) shl 8)
    private fun ascii(b: ByteArray, o: Int, text: String) = b.size >= o + text.length && text.indices.all { u8(b, o + it) == text[it].code }
}
