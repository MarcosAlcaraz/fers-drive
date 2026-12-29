package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.ui.PageZoom
import io.github.marcosalcaraz.fersdrive.ui.Zoom
import io.github.marcosalcaraz.fersdrive.ui.clock
import io.github.marcosalcaraz.fersdrive.viewer.ContentError
import io.github.marcosalcaraz.fersdrive.viewer.DecoderInput
import io.github.marcosalcaraz.fersdrive.viewer.DecoderOutput
import io.github.marcosalcaraz.fersdrive.viewer.DecoderWire
import io.github.marcosalcaraz.fersdrive.viewer.contentError
import io.github.marcosalcaraz.fersdrive.viewer.pageSize
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.IOException

/** Piezas del visor que no necesitan Android. */
class ViewerPiecesTest {
    private fun le(v: Int, n: Int) = ByteArray(n) { (v ushr 8 * it).toByte() }
    private fun be(v: Int, n: Int = 4) = le(v, n).reversedArray()
    private fun size(b: ByteArray) = PictureRules.dimensions(b)?.let { it.width to it.height }

    private fun png(w: Int, h: Int) = byteArrayOf(0x89.toByte()) + "PNG".toByteArray() + ByteArray(8) + "IHDR".toByteArray() + be(w) + be(h) + ByteArray(8)
    private fun box(type: String, body: ByteArray) = be(body.size + 8) + type.toByteArray() + body
    private fun ispe(w: Int, h: Int) = box("ispe", ByteArray(4) + be(w) + be(h))
    private fun heif(vararg parts: ByteArray) = box("ftyp", "heic".toByteArray() + ByteArray(8)) + box("meta", parts.fold(ByteArray(4)) { a, b -> a + b } + ByteArray(8))
    private fun ico(offset: Int, w: Int, h: Int) = le(0, 2) + le(1, 2) + le(1, 2) + byteArrayOf(w.toByte(), h.toByte()) + ByteArray(10) + le(offset, 4)

    @Test fun `las medidas salen de la cabecera de cada formato`() {
        assertEquals(300 to 200, size(png(300, 200)))
        assertEquals(300 to 200, size("GIF89a".toByteArray() + le(300, 2) + le(200, 2) + ByteArray(10)))
        val riff = "RIFF".toByteArray() + ByteArray(4) + "WEBP".toByteArray()
        assertEquals(300 to 200, size(riff + "VP8X".toByteArray() + ByteArray(4) + le(2, 4) + le(299, 3) + le(199, 3)))
        assertEquals(300 to 200, size(riff + "VP8 ".toByteArray() + ByteArray(10) + le(300, 2) + le(200, 2)))
        assertEquals(300 to 200, size(riff + "VP8L".toByteArray() + ByteArray(4) + byteArrayOf(0x2f) + le(299 or (199 shl 14), 4)))
        assertEquals(300 to 200, size("BM".toByteArray() + ByteArray(16) + le(300, 4) + le(-200, 4)))
        assertEquals(256 to 256, size(ico(22, 0, 0) + ByteArray(40)))
        assertEquals("dentro de un icono puede haber cualquier cosa", 60_000 to 60_000, size(ico(22, 16, 16) + png(60_000, 60_000)))
        assertEquals("teselas y miniatura: la mayor", 8000 to 6000, size(heif(ispe(512, 512), ispe(8000, 6000), ispe(160, 120))))
        for (bad in listOf(ByteArray(0), ByteArray(100), png(1, 1).copyOf(18), ico(4000, 1, 1) + ByteArray(20), "<svg xmlns='http://www.w3.org/2000/svg'/>".toByteArray(), heif(ispe(5, 5)).copyOf(40))) {
            assertNull(size(bad))
        }
    }

    @Test fun `una imagen desmedida no se decodifica`() {
        fun admits(w: Int, h: Int) = PictureRules.admits(PictureRules.dimensions(png(w, h)))
        assertTrue(admits(8000, 6000))
        assertFalse(admits(10_000, 5001))
        assertFalse(admits(30_001, 1))
        assertFalse(admits(0, 10))
        assertFalse("sin signo", admits(-1, 1))
        assertFalse(PictureRules.admits(null))
        assertFalse(PictureRules.admits(PictureRules.dimensions(heif(ispe(100, 100), ispe(50_000, 50_000)))))
        val fit = PictureRules.fit(8000, 6000, 4096, 12_000_000)
        assertTrue(fit.width <= 4096 && fit.width.toLong() * fit.height <= 12_000_000 && fit.width > 3900)
        assertEquals(100, PictureRules.fit(100, 50, 4096, 12_000_000).width)
        assertEquals(1, PictureRules.fit(30_000, 1, 1024, 1_000_000).height)
    }

    @Test fun `una pagina de pdf cabe en su tope sea cual sea su forma`() {
        for ((w, h) in listOf(595 to 842, 14_400 to 14_400, 1 to 14_400, 14_400 to 1)) {
            val s = pageSize(w, h, 8640, 4096, 8_000_000)
            assertTrue("$w×$h", s.width in 1..4096 && s.height in 1..4096 && s.width.toLong() * s.height <= 8_000_000)
        }
        assertEquals(1080, pageSize(595, 842, 1080, 4096, 8_000_000).width)
    }

    // --- El proceso aislado no es de fiar ---------------------------------------------------

    private fun wire(block: DataOutputStream.() -> Unit) = DecoderInput(ByteArrayOutputStream().also { DataOutputStream(it).block() }.toByteArray().inputStream())
    private fun code(block: () -> Unit) = assertThrows(DecodeError::class.java, block).code

    @Test fun `los pixeles llegan enteros y en su sitio`() {
        val out = ByteArrayOutputStream()
        val w = 700
        val h = 300
        DecoderOutput(out).run {
            head(w, h, true)
            repeat(2) { f ->
                if (f > 0) more(true)
                pixels(w, h) { y, rows, colors -> for (i in 0 until rows * w) colors[i] = f * 1_000_000 + y * w + i }
            }
            more(false)
        }
        val input = DecoderInput(out.toByteArray().inputStream())
        val head = input.head(1000, 1_000_000)
        assertTrue(head.animated)
        fun put(f: Int) = { y: Int, rows: Int, colors: IntArray -> for (i in 0 until rows * w) assertEquals(f * 1_000_000 + y * w + i, colors[i]) }
        input.pixels(head, put(0))
        assertTrue(input.next(head, put(1)))
        assertFalse(input.next(head, put(2)))
    }

    @Test fun `unas medidas que no se pidieron se rechazan antes de reservar`() {
        for ((w, h) in listOf(5000 to 10, 10 to 5000, 4000 to 4000, 0 to 5, -5 to 5, Int.MAX_VALUE to Int.MAX_VALUE)) {
            assertEquals("$w×$h", "gone", code { wire { writeByte(1); writeInt(w); writeInt(h); writeBoolean(false) }.head(4096, 12_000_000) })
        }
        assertEquals("damaged", code { wire { writeByte(1); writeInt(-1); writeInt(100); writeInt(100) }.pdf() })
        assertEquals("damaged", code { wire { writeByte(1); writeInt(1); writeInt(100); writeInt(0) }.pdf() })
    }

    @Test fun `si muere a medias se nota y sus errores tienen nombre`() {
        assertEquals("gone", code { wire { }.head(10, 100) })
        assertEquals("gone", code { wire { writeByte(99) }.head(10, 100) })
        assertEquals("damaged", code { wire { writeByte(2) }.head(10, 100) })
        assertEquals("too_large", code { wire { writeByte(3) }.head(10, 100) })
        assertEquals("password", code { wire { writeByte(4) }.pdf() })
        val cut = wire { writeByte(1); writeInt(10); writeInt(10); writeBoolean(false); write(ByteArray(399)) }
        val head = cut.head(10, 100)
        assertEquals("gone", code { cut.pixels(head) { _, _, _ -> } })
        for (e in listOf(DecodeError("damaged"), DecodeError("too_large"), DecodeError("password"))) {
            assertEquals(e.code, code { wire { writeByte(DecoderWire.codeOf(e)) }.head(1, 1) })
        }
        assertEquals("too_large", code { wire { writeByte(DecoderWire.codeOf(OutOfMemoryError())) }.head(1, 1) })
    }

    @Test fun `sin confirmar que esta entero no se decodifica`() {
        val body = ByteArray(1000) { it.toByte() }
        val commit = byteArrayOf(DecoderWire.COMMIT.toByte())
        assertArrayEquals(body, DecoderWire.readBody((body + commit).inputStream(), 1000))
        assertNull("sin confirmar", DecoderWire.readBody(body.inputStream(), 1000))
        assertNull("cortado", DecoderWire.readBody(body.copyOf(999).inputStream(), 1000))
        assertNull("sigue", DecoderWire.readBody((body + byteArrayOf(0) + commit).inputStream(), 1000))
    }

    // --- Tipos -----------------------------------------------------------------------------

    @Test fun `cada archivo con su visor`() {
        for ((name, kind) in mapOf(
            "a.JPG" to ViewKind.IMAGE, "a.heic" to ViewKind.IMAGE, "a.svg" to ViewKind.REDUCED, "a.pdf" to ViewKind.PDF, "a.mkv" to ViewKind.VIDEO,
            "a.opus" to ViewKind.AUDIO, "a.md" to ViewKind.TEXT, "a.html" to ViewKind.TEXT, "a.csv" to ViewKind.TEXT, "a.docx" to ViewKind.REDUCED, "a.zip" to ViewKind.REDUCED,
        )) assertEquals(name, kind, ViewKind.of(name, "image/png"))
        assertEquals(ViewKind.IMAGE, ViewKind.of("foto", "image/png"))
        assertEquals(ViewKind.REDUCED, ViewKind.of("dibujo", "image/svg+xml"))
        assertEquals(ViewKind.TEXT, ViewKind.of("notas", "text/html"))
        assertEquals(ViewKind.REDUCED, ViewKind.of("algo", null))
    }

    // --- Texto -----------------------------------------------------------------------------

    @Test fun `se reconoce la codificacion`() {
        val text = "Año: «ñandú» — 1"
        assertEquals(text, TextDoc.decode(text.toByteArray()))
        assertEquals(text, TextDoc.decode(byteArrayOf(-17, -69, -65) + text.toByteArray()))
        for (c in listOf(Charsets.UTF_16LE, Charsets.UTF_16BE)) {
            assertEquals(text, TextDoc.decode("\uFEFF$text".toByteArray(c)))
            assertEquals("$c sin marca", "hola que tal", TextDoc.decode("hola que tal".toByteArray(c)))
        }
        assertEquals("año “x”", TextDoc.decode("año “x”".toByteArray(charset("windows-1252"))))
        assertEquals("", TextDoc.decode(ByteArray(0)))
        assertEquals(1, TextDoc.decode(byteArrayOf(-1)).length)
    }

    @Test fun `en bloques no se pierde ni se parte nada`() {
        val texts = listOf("", "a", "x".repeat(10_000), "línea\r\n".repeat(3000), "😀".repeat(5000), "a\n".repeat(5) + "b".repeat(3000) + "\nfin")
        for (t in texts) {
            val doc = TextDoc.of(t.toByteArray(), "txt")
            assertEquals(t.replace("\r\n", "\n"), doc.all())
            assertTrue(doc.blocks.all { it.text.length in 1..TextDoc.BLOCK && !it.text.last().isHighSurrogate() })
        }
    }

    @Test fun `el resaltado marca y no interpreta`() {
        fun kinds(text: String, ext: String) = Highlight.tokens(text, ext).map { it.kind to text.substring(it.from, it.to) }
        assertEquals(
            listOf(TokenKind.KEYWORD to "val", TokenKind.NUMBER to "10", TokenKind.COMMENT to "// if").filter { it.second != "val" },
            kinds("val x1 = 10 // if", "kt"),
        )
        assertEquals(listOf(TokenKind.KEYWORD to "return", TokenKind.STRING to "\"a\\\"b\""), kinds("return \"a\\\"b\"", "js"))
        assertEquals(listOf(TokenKind.COMMENT to "# nada"), kinds("# nada", "py"))
        assertEquals(listOf(TokenKind.COMMENT to "<!-- a"), kinds("<!-- a", "html"))
        assertEquals(emptyList<Any>(), kinds("return 1", "txt"))
        assertEquals(emptyList<Any>(), kinds("1 ".repeat(150_000), "js"))
        val doc = TextDoc.of(("/*" + "x\n".repeat(3000) + "*/").toByteArray(), "js")
        assertTrue(doc.blocks.size > 1)
        for (b in doc.blocks) assertEquals(0 to b.text.length, b.tokens.single().let { it.from to it.to })
        assertTrue(TextDoc.of("<script>alert(1)</script>".toByteArray(), "html").all().startsWith("<script>"))
    }

    // --- Reproducción y gestos -------------------------------------------------------------

    @Test fun `se insiste dos veces por atasco, y avanzar lo perdona`() {
        val r = Recovery()
        assertTrue(r.again(0))
        assertTrue(r.again(200))
        assertFalse(r.again(400))
        val s = Recovery()
        repeat(10) { assertTrue(s.again(it * 5000L)) }
    }

    @Test fun `un corte no se confunde con un formato que no se admite`() {
        val cut = ContentError(IOException("sin red"))
        assertEquals("sin red", contentError(RuntimeException(IOException(cut)))!!.cause.message)
        assertNull(contentError(RuntimeException(IOException("moov"))))
        assertNull(contentError(null))
    }

    @Test fun `la ampliacion no deja huecos ni pasa del tope`() {
        val z = Zoom()
        z.measure(1000, 2000, 1f)
        z.move(50f, 50f)
        assertEquals(0f, z.x, 0f)
        z.by(2f, 750f, 1000f)
        // El punto tocado se queda donde estaba.
        assertEquals(-250f, z.x, 0.5f)
        z.move(-9999f, 0f)
        assertEquals(-500f, z.x, 0.5f)
        z.by(100f, 500f, 1000f)
        assertEquals(Zoom.MAX, z.scale, 0f)
        z.toggle(0f, 0f)
        assertFalse(z.zoomed)
        assertEquals(0f, z.x, 0f)
        z.toggle(1000f, 1000f)
        z.measure(2000, 1000, 1f)
        assertTrue(kotlin.math.abs(z.x) <= (1000 * z.scale - 2000) / 2)
        val p = PageZoom()
        assertEquals(2f, p.by(2f, 500f, 1000f), 0f)
        assertEquals(500f, p.x, 0.5f)
        p.move(-9999f, 1000f)
        assertEquals(1000f, p.x, 0f)
        assertEquals(0.5f, p.by(0.01f, 0f, 1000f), 0f)
        assertEquals(0f, p.x, 0f)
    }

    @Test fun `la hora se lee bien`() {
        assertEquals(listOf("0:00", "0:59", "1:00", "1:02:03", "0:00"), listOf(0L, 59_999, 60_000, 3_723_000, -5).map(::clock))
        assertNotNull(clock(Long.MAX_VALUE))
    }
}
