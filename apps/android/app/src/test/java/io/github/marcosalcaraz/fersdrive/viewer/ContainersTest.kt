package io.github.marcosalcaraz.fersdrive.viewer

import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.DataReader
import androidx.media3.common.Format
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.DefaultExtractorInput
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.PositionHolder
import androidx.media3.extractor.SeekMap
import androidx.media3.extractor.TrackOutput
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.EOFException
import kotlin.random.Random

/** Contenedores preparados: acaban, en error o no, sin bloquearse y sin quedarse con la memoria. */
@OptIn(UnstableApi::class)
class ContainersTest {
    /** En las pruebas JVM los textos de `Build` son null y Media3 no lo espera. */
    @Suppress("DEPRECATION")
    @Before fun build() {
        val unsafe = Class.forName("sun.misc.Unsafe").getDeclaredField("theUnsafe").apply { isAccessible = true }.get(null) as sun.misc.Unsafe
        for (f in android.os.Build::class.java.fields) {
            if (f.type == String::class.java && f.get(null) == null) unsafe.putObject(unsafe.staticFieldBase(f), unsafe.staticFieldOffset(f), "")
        }
    }

    /** Un archivo de [length] bytes: primero [head] y luego lo que dé [rest]. */
    private class Source(val head: ByteArray, val length: Long = head.size.toLong(), val rest: (Long) -> Byte = { 0 }) {
        var served = 0L
        fun from(position: Long): ExtractorInput {
            var at = position
            return DefaultExtractorInput(DataReader { b, off, len ->
                if (at >= length) return@DataReader C.RESULT_END_OF_INPUT
                val n = minOf(len.toLong(), length - at).toInt()
                for (i in 0 until n) b[off + i] = if (at + i < head.size) head[(at + i).toInt()] else rest(at + i)
                at += n
                served += n
                n
            }, position, length)
        }
    }

    private class Output : ExtractorOutput {
        var samples = 0
        var bytes = 0L
        override fun track(id: Int, type: Int) = object : TrackOutput {
            private val scratch = ByteArray(64 * 1024)
            override fun format(format: Format) = Unit
            override fun sampleData(input: DataReader, length: Int, allowEnd: Boolean, part: Int): Int {
                val n = input.read(scratch, 0, minOf(length, scratch.size))
                if (n < 0) {
                    if (allowEnd) return n
                    throw EOFException()
                }
                bytes += n
                return n
            }
            override fun sampleData(data: ParsableByteArray, length: Int, part: Int) {
                bytes += length
                data.skipBytes(length)
            }
            override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, crypto: TrackOutput.CryptoData?) {
                samples++
            }
        }
        override fun endTracks() = Unit
        override fun seekMap(map: SeekMap) = Unit
    }

    /** Como el hilo de carga de Media3. null: llegó al final. */
    private fun play(s: Source, out: Output = Output(), extractors: Array<Extractor> = Containers.createExtractors(), sniff: Boolean = true): Throwable? {
        var error: Throwable? = null
        val t = Thread {
            try {
                var input = s.from(0)
                val x = extractors.firstOrNull { x ->
                    try {
                        !sniff || x.sniff(input)
                    } catch (_: EOFException) {
                        false
                    } finally {
                        input.resetPeekPosition()
                    }
                } ?: throw IllegalArgumentException("ninguno lo reconoce")
                x.init(out)
                val seek = PositionHolder()
                while (true) when (x.read(input, seek)) {
                    Extractor.RESULT_END_OF_INPUT -> break
                    Extractor.RESULT_SEEK -> input = s.from(seek.position)
                }
            } catch (e: Throwable) {
                error = e
            }
        }
        t.isDaemon = true
        t.start()
        t.join(30_000)
        assertTrue("sigue dando vueltas", !t.isAlive)
        // Lo que recoge el hilo de carga de Media3; con cualquier otro caería la app.
        error?.let { if (it !is Exception && it !is OutOfMemoryError) throw AssertionError(it) }
        return error
    }

    private fun be(v: Long, n: Int = 4) = ByteArray(n) { (v ushr 8 * (n - 1 - it)).toByte() }
    private fun le(v: Long, n: Int) = be(v, n).reversedArray()
    private fun join(vararg parts: ByteArray) = ByteArrayOutputStream().also { o -> parts.forEach(o::write) }.toByteArray()
    private fun box(type: String, vararg body: ByteArray, size: Long? = null): ByteArray {
        val b = join(*body)
        return join(be(size ?: (b.size + 8L)), type.toByteArray(), b)
    }
    private val ftyp = box("ftyp", "isom".toByteArray(), ByteArray(4), "isom".toByteArray())

    /** Una pista de sonido con una muestra de [size] bytes en [offset], o las que diga [count]. */
    private fun moov(size: Long, offset: Long, count: Long = 1): ByteArray {
        val entry = join(be(0, 6), be(1, 2), ByteArray(8), be(1, 2), be(16, 2), ByteArray(4), be(8000L shl 16))
        val stbl = box(
            "stbl",
            box("stsd", be(0), be(1), box("sowt", entry)),
            box("stts", be(0), be(1), be(count), be(1000)),
            box("stsc", be(0), be(1), be(1), be(count), be(1)),
            box("stsz", be(0), be(size), be(count)),
            box("stco", be(0), be(1), be(offset)),
        )
        val mdia = box(
            "mdia", box("mdhd", ByteArray(12), be(1000), be(1000), be(0x55c4, 2), ByteArray(2)),
            box("hdlr", ByteArray(8), "soun".toByteArray(), ByteArray(13)), box("minf", stbl),
        )
        return box("moov", box("mvhd", ByteArray(12), be(1000), be(1000), ByteArray(80)), box("trak", box("tkhd", ByteArray(12), be(1), ByteArray(68)), mdia))
    }

    private fun wav(seconds: Int): ByteArray {
        val data = ByteArray(16_000 * seconds)
        return join("RIFF".toByteArray(), le(36L + data.size, 4), "WAVEfmt ".toByteArray(), le(16, 4), le(1, 2), le(1, 2), le(8000, 4), le(16_000, 4), le(2, 2), le(16, 2), "data".toByteArray(), le(data.size.toLong(), 4), data)
    }

    @Test fun `lo normal se lee`() {
        val out = Output()
        val at = ftyp.size + moov(4000, 0).size + 8L
        assertNull(play(Source(join(ftyp, moov(4000, at), box("mdat", ByteArray(4000)))), out))
        assertEquals(4000L, out.bytes)
        assertTrue(out.samples > 0)
        val w = Output()
        assertNull(play(Source(wav(3)), w))
        assertEquals(48_000L, w.bytes)
    }

    @Test fun `solo los contenedores que hacen falta`() {
        val names = Containers.createExtractors().map { it.underlyingImplementation.javaClass.simpleName }.toSet()
        assertEquals(
            setOf("Mp4Extractor", "FragmentedMp4Extractor", "MatroskaExtractor", "OggExtractor", "FlacExtractor", "WavExtractor", "AviExtractor", "AdtsExtractor", "Mp3Extractor"),
            names,
        )
    }

    @Test fun `una caja enorme acaba en error y no se llega a leer`() {
        // Al reconocerlo ya se miran las cajas; reconocido, se leen enteras.
        for (size in listOf(100L shl 20, 0x7fffffffL, 0xfffffff0L)) for (sniff in listOf(true, false)) {
            val s = Source(join(ftyp, box("moov", box("mvhd", ByteArray(100), size = size), size = size + 8)), 4L shl 30)
            assertNotNull("$size", play(s, sniff = sniff))
            assertTrue("$size/$sniff: ${s.served}", s.served < 1 shl 20)
        }
    }

    @Test fun `una muestra enorme no se acumula`() {
        val out = Output()
        val head = join(ftyp, moov(1L shl 30, 4096))
        val e = play(Source(head, 2L shl 30), out)
        assertTrue("$e", e is Excessive)
        assertTrue(out.bytes <= Guarded.MAX_SAMPLE + 65_536)
    }

    @Test fun `un indice gigante de matroska se corta`() {
        fun el(id: Long, n: Int, body: ByteArray) = join(be(id, n), be(0x01L shl 56 or body.size.toLong(), 8), body)
        val ebml = el(0x1A45DFA3, 4, el(0x4282, 2, "webm".toByteArray()))
        val point = el(0xBB, 1, join(el(0xB3, 1, be(1)), el(0xB7, 1, el(0xF1, 1, be(1)))))
        val size = 4L shl 30
        // Segmento y, dentro, un índice que ocupa todo lo demás.
        val head = join(ebml, be(0x18538067, 4), be(0x01L shl 56 or size, 8), el(0x1549A966, 4, el(0x2AD7B1, 3, be(1_000_000))), be(0x1C53BB6B, 4), be(0x01L shl 56 or size, 8))
        val s = Source(head, size) { point[((it - head.size) % point.size).toInt()] }
        val e = play(s)
        assertTrue("$e", e is Excessive)
        assertTrue(s.served <= Guarded.MAX_INDEX + (1 shl 20))
    }

    /** Media3 no cuenta los saltos: aquí uno que salta siempre al mismo sitio, y otro que no se mueve. */
    @Test fun `un bucle se corta`() {
        class Loop(val result: Int) : Extractor {
            var times = 0
            override fun sniff(input: ExtractorInput) = true
            override fun init(output: ExtractorOutput) = Unit
            override fun read(input: ExtractorInput, seek: PositionHolder): Int {
                times++
                seek.position = 0
                return result
            }
            override fun seek(position: Long, timeUs: Long) = Unit
            override fun release() = Unit
        }
        for ((result, max) in listOf(Extractor.RESULT_SEEK to Guarded.MAX_JUMPS, Extractor.RESULT_CONTINUE to Guarded.MAX_STILL)) {
            val x = Loop(result)
            assertTrue(play(Source(ByteArray(10)), extractors = arrayOf(Guarded(x))) is Excessive)
            assertTrue(x.times <= max + 2)
        }
    }

    @Test fun `cajas anidadas sin fin o vacias`() {
        var nest = ByteArray(0)
        repeat(3000) { nest = box("moov", nest) }
        play(Source(join(ftyp, nest)))
        // De tamaño cero («hasta el final») y de menos que su propia cabecera.
        for (size in listOf(0L, 1L, 7L)) play(Source(join(ftyp, box("moov", size = size), box("trak", size = size), ByteArray(1000))))
        // Más muestras de las que caben en memoria, dichas en veinte bytes.
        assertNotNull(play(Source(join(ftyp, moov(1, 100, count = 0x7fffffff)), 1L shl 30)))
    }

    @Test fun `estropeado al azar siempre acaba`() {
        val random = Random(7)
        val at = ftyp.size + moov(4000, 0).size + 8L
        for (base in listOf(join(ftyp, moov(4000, at), box("mdat", ByteArray(4000))), wav(1))) repeat(400) {
            val bad = base.copyOf()
            repeat(1 + random.nextInt(6)) { bad[random.nextInt(minOf(bad.size, 700))] = random.nextInt().toByte() }
            val s = Source(bad)
            play(s)
        }
    }
}
