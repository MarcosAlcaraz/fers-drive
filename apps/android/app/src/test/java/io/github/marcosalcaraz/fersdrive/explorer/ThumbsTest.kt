package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.deriveDerivativeKey
import io.github.marcosalcaraz.fersdrive.crypto.encryptStream
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.ByteArrayOutputStream
import java.io.File

/** Miniaturas: qué llega al decodificador, qué se guarda y qué se genera al subir. */
@OptIn(ExperimentalCoroutinesApi::class)
class ThumbsTest : WriteTestBase() {
    @get:Rule val tmp = TemporaryFolder()
    private val cvk = randomBytes(32)
    private val blob = Id.random()

    private fun webp(w: Int, h: Int, extra: Int = 50) = ByteArray(30 + extra).also {
        "RIFF".toByteArray().copyInto(it)
        "WEBPVP8X".toByteArray().copyInto(it, 8)
        for ((at, v) in listOf(24 to w - 1, 27 to h - 1)) for (k in 0..2) it[at + k] = (v shr 8 * k).toByte()
    }

    private fun sealRaw(plain: ByteArray, kind: DerivativeKind = DerivativeKind.THUMB): ByteArray {
        val out = ByteArrayOutputStream()
        ContentKeys(deriveDerivativeKey(cvk, kind), blob).use { encryptStream(it, plain.inputStream(), out) }
        return out.toByteArray()
    }

    @Test fun `ida y vuelta, y cada tipo con su clave`() {
        val image = webp(200, 256)
        val sealed = Derivatives.seal(cvk, blob, DerivativeKind.THUMB, image)
        assertArrayEquals(image, Derivatives.open(cvk, blob, DerivativeKind.THUMB, sealed))
        assertThrows(CryptoError::class.java) { Derivatives.open(cvk, blob, DerivativeKind.PREVIEW, sealed) }
        assertThrows(CryptoError::class.java) { Derivatives.open(randomBytes(32), blob, DerivativeKind.THUMB, sealed) }
        assertThrows(CryptoError::class.java) { Derivatives.open(cvk, Id.random(), DerivativeKind.THUMB, sealed) }
    }

    @Test fun `lo que no es una imagen pequena no llega al decodificador`() {
        fun open(plain: ByteArray) = Derivatives.open(cvk, blob, DerivativeKind.THUMB, sealRaw(plain))
        fun framed(image: ByteArray, declared: Int = image.size, size: Int = 0): ByteArray {
            val padded = io.github.marcosalcaraz.fersdrive.crypto.padme(4L + image.size).toInt()
            return (byteArrayOf((declared shr 24).toByte(), (declared shr 16).toByte(), (declared shr 8).toByte(), declared.toByte()) + image)
                .copyOf(if (size > 0) size else padded)
        }
        assertNotNull(open(framed(webp(256, 256))))
        assertNull("demasiado grande", open(framed(webp(257, 10))))
        assertNull("bomba", open(framed(webp(1 shl 24, 1 shl 24))))
        assertNull("SVG", open(framed("<svg xmlns='http://www.w3.org/2000/svg' width='10'/>".toByteArray().copyOf(80))))
        assertNull("PNG", open(framed(byteArrayOf(-119, 80, 78, 71, 13, 10, 26, 10).copyOf(80))))
        assertNull("animado", open(framed(webp(10, 10).also { it[20] = 2 })))
        assertNull("longitud falsa", open(framed(webp(10, 10), declared = 1 shl 20)))
        assertNull("longitud negativa", open(framed(webp(10, 10), declared = -1)))
        assertNull("sin su relleno", open(framed(webp(10, 10), size = 5000)))
        assertNull("con algo en el relleno", open(framed(webp(10, 10, 53)).also { it[it.size - 1] = 1 }))
        assertNull(open(ByteArray(2)))
        assertNull(Derivatives.open(cvk, blob, DerivativeKind.THUMB, ByteArray(Derivatives.maxCipher(DerivativeKind.THUMB) + 1)))
        assertThrows(IllegalArgumentException::class.java) { Derivatives.seal(cvk, blob, DerivativeKind.THUMB, webp(300, 10)) }
    }

    @Test fun `dimensiones de jpeg`() {
        fun jpeg(vararg b: Int) = ByteArray(b.size) { b[it].toByte() }
        val sof = intArrayOf(0xff, 0xc0, 0, 17, 8, 0, 100, 0, 200, 3, 0, 0, 0)
        assertEquals(200 to 100, Derivatives.dimensions(jpeg(0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 1, *sof))!!.let { it.width to it.height })
        assertNull(Derivatives.dimensions(jpeg(0xff, 0xd8, 0xff, 0xda, 0, 4, 1, 1, *sof)))
        assertNull("longitud imposible", Derivatives.dimensions(jpeg(0xff, 0xd8, 0xff, 0xe0, 0, 0, 1, 1, *sof)))
        assertNull(Derivatives.dimensions(jpeg(0xff, 0xd8, 0xff)))
    }

    @Test fun `topes para decodificar una foto`() {
        assertEquals(1, Derivatives.sampleFor(2048, 100))
        assertEquals(2, Derivatives.sampleFor(4000, 3000))
        assertEquals(4, Derivatives.sampleFor(8000, 6000))
        assertNull(Derivatives.sampleFor(10_000, 10_000))
        assertNull(Derivatives.sampleFor(40_000, 1))
        assertNull(Derivatives.sampleFor(0, 10))
        assertNull(Derivatives.sampleFor(-1, -1))
        assertEquals(256 to 192, Derivatives.fit(4000, 3000, DerivativeKind.THUMB).let { it.width to it.height })
        assertEquals("sin ampliar", 10 to 5, Derivatives.fit(10, 5, DerivativeKind.THUMB).let { it.width to it.height })
        assertEquals(256 to 1, Derivatives.fit(30_000, 1, DerivativeKind.THUMB).let { it.width to it.height })
        assertTrue(Derivatives.wanted("a.JPG", null, 10) && Derivatives.wanted("foto", "image/heic", 10))
        assertFalse(Derivatives.wanted("a.svg", "image/svg+xml", 10) || Derivatives.wanted("a.mp4", "video/mp4", 10))
        assertFalse(Derivatives.wanted("a.jpg", null, Derivatives.MAX_SOURCE + 1) || Derivatives.wanted("a.jpg", null, 0))
    }

    // --- En el explorador -----------------------------------------------------------------------

    private fun TestScope.show(e: Explorer) {
        e.visible(e.ui.value.rows, thumbs = true)
        pass(1)
    }
    private fun asked() = drive.calls.count { "/derivatives/" in it }

    @Test fun `la de la version vigente, del servidor una vez y luego del disco`() = runTest {
        val f = drive.file(Ids.root, "foto.jpg")
        val image = webp(100, 100)
        drive.illustrate(f, image)
        var e = opened()
        e.visible(e.ui.value.rows)
        pass(1)
        assertEquals("sin cuadrícula no hace falta", 0, asked())
        show(e)
        assertArrayEquals(image, e.thumbs.value.values.single().image)
        assertEquals(1, asked())
        // En disco, cifrada.
        assertFalse(host.thumbs.values.single().contentEquals(image))
        e.close()
        e = opened()
        show(e)
        assertArrayEquals(image, e.thumbs.value.values.single().image)
        assertEquals(1, asked())
        // Guardada pero alterada: se pide otra vez.
        e.close()
        host.thumbs.replaceAll { _, b -> b.copyOf().also { it[70] = (it[70].toInt() xor 1).toByte() } }
        e = opened()
        show(e)
        assertArrayEquals(image, e.thumbs.value.values.single().image)
        assertEquals(2, asked())
        assertEquals("con la otra versión, otra miniatura", 1, e.thumbs.value.size)
        drive.edit(f, ByteArray(20))
        e.refresh()
        settle()
        assertNull(e.thumbs.value[e.ui.value.rows.single().metaKey])
    }

    @Test fun `una que no vale deja el icono y no se repite`() = runTest {
        val f = drive.file(Ids.root, "foto.jpg")
        drive.illustrate(f, webp(10, 10))
        drive.derivatives.replaceAll { _, _ -> randomBytes(5000) }
        val e = opened()
        repeat(3) { show(e) }
        assertTrue(e.thumbs.value.isEmpty())
        assertEquals(1, asked())
        assertTrue(host.thumbs.isEmpty())
        assertEquals("sus metadatos siguen valiendo", 1, e.metas.value.size)
    }

    @Test fun `la memoria tiene tope`() = runTest {
        repeat(70) { drive.illustrate(drive.file(Ids.root, "f$it.jpg"), webp(100, 100, 250_000)) }
        val e = opened()
        show(e)
        val size = e.thumbs.value.values.sumOf { it.image.size }
        assertTrue("$size", size in (15 shl 20)..(16 shl 20))
        e.close()
        assertTrue(e.thumbs.value.isEmpty())
    }

    // --- Al subir -------------------------------------------------------------------------------

    @Test fun `una foto subida lleva su miniatura y su vista previa`() = runTest {
        val images = mapOf(DerivativeKind.THUMB to webp(200, 100), DerivativeKind.PREVIEW to webp(1000, 500, 5000))
        val f = FakeSource(randomBytes(200_000), "foto.jpg")
        var read: ByteArray? = null
        host.rendered = {
            read = it.readBytes()
            images
        }
        val e = opened()
        e.uploads.add(Ids.root) { Gathered(listOf(f.picked())) }
        pass(1)
        assertArrayEquals("el archivo entero", f.bytes, read)
        val id = only(Ids.root)
        for ((k, v) in images) assertArrayEquals(v, drive.derivativeOf(id, k))
        assertEquals(0, f.open)
        assertEquals(0, e.uploadsUi.value.count)
    }

    @Test fun `si la miniatura falla la subida ya esta hecha`() = runTest {
        val e = opened()
        val fails = listOf<(FakeSource) -> Unit>(
            { throw IllegalStateException() },
            { throw java.io.IOException() },
            { it.bytes = randomBytes(1001) },
            { drive.revokedDerivatives = true },
        )
        val sources = fails.mapIndexed { i, fail ->
            val f = FakeSource(randomBytes(1000), "foto$i.jpg")
            host.rendered = {
                fail(f)
                mapOf(DerivativeKind.THUMB to webp(10, 10))
            }
            e.uploads.add(Ids.root) { Gathered(listOf(f.picked())) }
            pass(1)
            f
        }
        assertEquals(0, e.uploadsUi.value.items.count { it.error != null })
        assertEquals(4, drive.childrenOf(Ids.root).size)
        assertTrue(drive.derivatives.isEmpty())
        assertTrue(sources.all { it.open == 0 })
    }

    // --- En disco -------------------------------------------------------------------------------

    @Test fun `el disco tiene tope y se vacia al cerrar sesion`() {
        val a = "ab".repeat(16)
        val t = ThumbFiles(tmp.root, maxBytes = 1000)
        val g = t.open(a)
        val ids = List(12) { Id.random() }
        ids.forEachIndexed { i, id ->
            t.put(a, g, id, ByteArray(100))
            File(File(tmp.root, a), id.toString()).setLastModified(1_000_000L + i * 1000)
        }
        val used = File(tmp.root, a).listFiles()!!.sumOf { it.length() }
        assertTrue("$used", used in 700..1000)
        assertNull(t.get(a, g, ids[0]))
        assertNotNull(t.get(a, g, ids[11]))
        t.forget(a)
        assertNull(t.get(a, g, ids[11]))
        t.purge(a)
        t.put(a, g, ids[0], ByteArray(10))
        assertEquals("un guardado tardío no la recrea", 0, tmp.root.list()!!.size)
        t.put(a, t.open(a), ids[0], ByteArray(10))
        t.retain(emptySet())
        assertEquals(0, tmp.root.list()!!.size)
    }
}
