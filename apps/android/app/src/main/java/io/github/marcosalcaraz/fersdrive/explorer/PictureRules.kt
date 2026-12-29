package io.github.marcosalcaraz.fersdrive.explorer

/** Topes de las imágenes del visor (`previews/limits.ts` de la web), comprobados antes de decodificar. */
object PictureRules {
    const val MAX_PIXELS = 50_000_000L
    const val MAX_EDGE = 30_000

    fun admits(d: Dimensions?) =
        d != null && d.width in 1..MAX_EDGE && d.height in 1..MAX_EDGE && d.width.toLong() * d.height <= MAX_PIXELS

    /** El mayor tamaño que cabe en [edge] y [pixels], sin ampliar ni deformar. */
    fun fit(width: Int, height: Int, edge: Int, pixels: Int): Dimensions {
        val scale = minOf(1.0, edge.toDouble() / maxOf(width, height), Math.sqrt(pixels.toDouble() / (width.toDouble() * height)))
        return Dimensions(maxOf(1, (width * scale).toInt()), maxOf(1, (height * scale).toInt()))
    }

    /**
     * Las que declara la cabecera de un PNG, JPEG, GIF, WebP, BMP, ICO o HEIF/AVIF; null si no se reconoce. En
     * un HEIF con varias (teselas, miniatura) cuenta la mayor de cada lado: la web los rechaza porque no sabe cuál
     * decodificará el navegador, pero aquí el decodificador dice la suya antes de reservarla.
     */
    fun dimensions(b: ByteArray): Dimensions? = try {
        when {
            b.size < 16 -> null
            u8(b, 0) == 0x89 && ascii(b, 1, "PNG") && ascii(b, 12, "IHDR") -> Dimensions(int(u32be(b, 16)), int(u32be(b, 20)))
            u8(b, 0) == 0xff && u8(b, 1) == 0xd8 -> Derivatives.dimensions(b)
            ascii(b, 0, "GIF") -> Dimensions(u16le(b, 6), u16le(b, 8))
            ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP") -> webp(b)
            u8(b, 0) == 0x42 && u8(b, 1) == 0x4d -> bmp(b)
            u8(b, 0) == 0 && u8(b, 1) == 0 && u8(b, 2) == 1 && u8(b, 3) == 0 -> ico(b)
            ascii(b, 4, "ftyp") -> heif(b)
            else -> null
        }
    } catch (_: IndexOutOfBoundsException) {
        // Cortado a mitad de una cabecera.
        null
    }

    /** Aquí puede ser animado: manda el lienzo. */
    private fun webp(b: ByteArray): Dimensions? = when {
        ascii(b, 12, "VP8 ") -> Dimensions(u16le(b, 26) and 0x3fff, u16le(b, 28) and 0x3fff)
        ascii(b, 12, "VP8L") && u8(b, 20) == 0x2f -> {
            val bits = u16le(b, 21) or (u16le(b, 23) shl 16)
            Dimensions((bits and 0x3fff) + 1, (bits ushr 14 and 0x3fff) + 1)
        }
        ascii(b, 12, "VP8X") -> Dimensions((u16le(b, 24) or (u8(b, 26) shl 16)) + 1, (u16le(b, 27) or (u8(b, 29) shl 16)) + 1)
        else -> null
    }

    private fun bmp(b: ByteArray): Dimensions {
        fun side(o: Int): Int {
            val v = u16le(b, o) or (u16le(b, o + 2) shl 16)
            // Negativo: de arriba abajo. El menor posible no tiene opuesto y se rechaza por negativo.
            return if (v < 0) -v else v
        }
        return Dimensions(side(18), side(22))
    }

    /** Cada entrada dice hasta 256, pero dentro puede haber un PNG de cualquier tamaño. */
    private fun ico(b: ByteArray): Dimensions? {
        val count = u16le(b, 4)
        if (count !in 1..64) return null
        var width = 0
        var height = 0
        for (i in 0 until count) {
            val e = 6 + i * 16
            var w = u8(b, e).let { if (it == 0) 256 else it }
            var h = u8(b, e + 1).let { if (it == 0) 256 else it }
            val offset = int(u16le(b, e + 12).toLong() or (u16le(b, e + 14).toLong() shl 16))
            if (offset > b.size - 8) return null
            if (u8(b, offset) == 0x89 && ascii(b, offset + 1, "PNG")) {
                if (!ascii(b, offset + 12, "IHDR")) return null
                w = int(u32be(b, offset + 16))
                h = int(u32be(b, offset + 20))
            }
            width = maxOf(width, w)
            height = maxOf(height, h)
        }
        return Dimensions(width, height)
    }

    /** La mayor `ispe` de una `meta` de primer nivel que esté entera. */
    private fun heif(b: ByteArray): Dimensions? {
        var o = 0L
        while (o + 8 <= b.size) {
            val at = o.toInt()
            var length = u32be(b, at)
            var header = 8
            if (length == 1L) {
                if (u32be(b, at + 8) != 0L) return null
                length = u32be(b, at + 12)
                header = 16
            }
            if (length < header) return null
            if (ascii(b, at + 4, "meta")) {
                if (o + length > b.size) return null
                var width = 0
                var height = 0
                for (i in at + header..(o + length - 16).toInt()) {
                    if (b[i] != 'i'.code.toByte() || !ascii(b, i, "ispe")) continue
                    width = maxOf(width, int(u32be(b, i + 8)))
                    height = maxOf(height, int(u32be(b, i + 12)))
                }
                return Dimensions(width, height)
            }
            o += length
        }
        return null
    }

    /** Lo que no cabe en un entero, demasiado grande de todos modos. */
    private fun int(v: Long) = minOf(v, Int.MAX_VALUE.toLong()).toInt()
    private fun u8(b: ByteArray, o: Int) = b[o].toInt() and 0xff
    private fun u16le(b: ByteArray, o: Int) = u8(b, o) or (u8(b, o + 1) shl 8)
    private fun u32be(b: ByteArray, o: Int) = (0..3).fold(0L) { v, i -> v shl 8 or u8(b, o + i).toLong() }
    private fun ascii(b: ByteArray, o: Int, text: String) = b.size >= o + text.length && text.indices.all { u8(b, o + it) == text[it].code }
}
