package io.github.marcosalcaraz.fersdrive.viewer

import androidx.annotation.OptIn
import androidx.media3.common.DataReader
import androidx.media3.common.util.ParsableByteArray
import androidx.media3.common.util.UnstableApi
import androidx.media3.extractor.Extractor
import androidx.media3.extractor.ExtractorInput
import androidx.media3.extractor.ExtractorOutput
import androidx.media3.extractor.ExtractorsFactory
import androidx.media3.extractor.ForwardingExtractorInput
import androidx.media3.extractor.PositionHolder
import androidx.media3.extractor.TrackOutput
import androidx.media3.extractor.avi.AviExtractor
import androidx.media3.extractor.flac.FlacExtractor
import androidx.media3.extractor.mkv.MatroskaExtractor
import androidx.media3.extractor.mp3.Mp3Extractor
import androidx.media3.extractor.mp4.FragmentedMp4Extractor
import androidx.media3.extractor.mp4.Mp4Extractor
import androidx.media3.extractor.ogg.OggExtractor
import androidx.media3.extractor.text.SubtitleParser
import androidx.media3.extractor.ts.AdtsExtractor
import androidx.media3.extractor.wav.WavExtractor
import java.io.IOException

/**
 * Los contenedores que abre el visor ([io.github.marcosalcaraz.fersdrive.explorer.ViewKind]) y ninguno más.
 * Se leen en la app, no en el proceso aislado, así que cada uno va dentro de [Guarded]. Sin subtítulos ni
 * carátulas: no se enseñan.
 */
@OptIn(UnstableApi::class)
internal object Containers : ExtractorsFactory {
    override fun createExtractors(): Array<Extractor> {
        val text = SubtitleParser.Factory.UNSUPPORTED
        return arrayOf(
            Mp4Extractor(text, Mp4Extractor.FLAG_DISABLE_ARTWORK_METADATA),
            FragmentedMp4Extractor(text, FragmentedMp4Extractor.FLAG_DISABLE_ARTWORK_METADATA),
            MatroskaExtractor(text),
            OggExtractor(),
            FlacExtractor(FlacExtractor.FLAG_DISABLE_ARTWORK_METADATA),
            WavExtractor(),
            AviExtractor(0, text),
            AdtsExtractor(AdtsExtractor.FLAG_ENABLE_CONSTANT_BITRATE_SEEKING),
            // El último, como en Media3: es el que se conforma con menos.
            Mp3Extractor(Mp3Extractor.FLAG_ENABLE_CONSTANT_BITRATE_SEEKING or Mp3Extractor.FLAG_DISABLE_ARTWORK_METADATA),
        ).map<Extractor, Extractor>(::Guarded).toTypedArray()
    }
}

/** Un contenedor que pide más de lo que necesita uno normal. */
internal class Excessive(what: String) : IOException(what)

/**
 * Acota lo que un contenedor preparado puede hacer gastar antes de dar una muestra: memoria para índices,
 * una muestra enorme, o vueltas sin fin. Media3 no pone esos topes. Lo que se pase es un formato que no se
 * admite. Una reserva imposible (hasta 2 GiB) la hace el extractor antes de leer: falla con
 * `OutOfMemoryError`, que Media3 recoge en su hilo de carga y da por error de la reproducción.
 */
@OptIn(UnstableApi::class)
internal class Guarded(private val inner: Extractor) : Extractor by inner {
    /** Desde la última muestra: leído que no es de muestras, contenido de la que se está leyendo, saltos y vueltas sin moverse. */
    private var index = 0L
    private var sample = 0L
    private var jumps = 0
    private var still = 0
    private var at = -1L

    private fun progress() {
        index = 0
        sample = 0
        jumps = 0
        still = 0
    }

    // La delegación de Kotlin no reenvía los métodos con cuerpo de una interfaz de Java.
    override fun getSniffFailureDetails() = inner.sniffFailureDetails
    override fun getUnderlyingImplementation(): Extractor = inner.underlyingImplementation

    override fun sniff(input: ExtractorInput) = inner.sniff(Metered(input))

    override fun init(output: ExtractorOutput) = inner.init(object : ExtractorOutput by output {
        private val tracks = HashMap<Int, TrackOutput>()
        override fun track(id: Int, type: Int): TrackOutput = tracks.getOrPut(id) {
            if (tracks.size >= MAX_TRACKS) throw IllegalStateException("tracks")
            Track(output.track(id, type))
        }
    })

    override fun read(input: ExtractorInput, seek: PositionHolder): Int {
        // Con la posición que toque: tras un salto, otra.
        if (input.position == at) {
            if (++still > MAX_STILL) throw Excessive("still")
        } else still = 0
        at = input.position
        val result = inner.read(Metered(input), seek)
        if (result == Extractor.RESULT_SEEK && ++jumps > MAX_JUMPS) throw Excessive("jumps")
        return result
    }

    override fun seek(position: Long, timeUs: Long) {
        progress()
        inner.seek(position, timeUs)
    }

    private inner class Metered(input: ExtractorInput) : ForwardingExtractorInput(input) {
        private fun count(n: Int) {
            if (n > 0) index += n
            if (index > MAX_INDEX) throw Excessive("index")
        }

        override fun read(target: ByteArray, offset: Int, length: Int) = super.read(target, offset, length).also(::count)

        // Antes de leer: lo reservado se suelta en vez de esperar a que se llene.

        override fun readFully(target: ByteArray, offset: Int, length: Int, allowEnd: Boolean): Boolean {
            count(length)
            return super.readFully(target, offset, length, allowEnd)
        }

        override fun readFully(target: ByteArray, offset: Int, length: Int) {
            count(length)
            super.readFully(target, offset, length)
        }

        /** Lo que se mira por adelantado se guarda entero: al reconocer un MP4, hasta la caja más grande. */
        private fun ahead(n: Int) {
            if (peekPosition - position + n > MAX_INDEX) throw Excessive("peek")
        }

        override fun peekFully(target: ByteArray, offset: Int, length: Int, allowEnd: Boolean): Boolean {
            ahead(length)
            return super.peekFully(target, offset, length, allowEnd)
        }

        override fun peekFully(target: ByteArray, offset: Int, length: Int) {
            ahead(length)
            super.peekFully(target, offset, length)
        }

        override fun advancePeekPosition(length: Int, allowEnd: Boolean): Boolean {
            ahead(length)
            return super.advancePeekPosition(length, allowEnd)
        }

        override fun advancePeekPosition(length: Int) {
            ahead(length)
            super.advancePeekPosition(length)
        }
    }

    private inner class Track(private val output: TrackOutput) : TrackOutput by output {
        override fun durationUs(durationUs: Long) = output.durationUs(durationUs)

        private fun more(n: Int) {
            if (n > 0) sample += n
            if (sample > MAX_SAMPLE) throw Excessive("sample")
        }

        override fun sampleData(input: DataReader, length: Int, allowEnd: Boolean, part: Int): Int {
            val before = index
            val n = output.sampleData(input, length, allowEnd, part)
            // Va al búfer del reproductor, no a un índice.
            index = before
            more(n)
            return n
        }

        override fun sampleData(data: ParsableByteArray, length: Int, part: Int) {
            more(length)
            output.sampleData(data, length, part)
        }

        override fun sampleMetadata(timeUs: Long, flags: Int, size: Int, offset: Int, crypto: TrackOutput.CryptoData?) {
            progress()
            output.sampleMetadata(timeUs, flags, size, offset, crypto)
        }
    }

    internal companion object {
        /** El índice de un vídeo de diez horas a 60 imágenes por segundo ronda los 20 MB. */
        const val MAX_INDEX = 32 shl 20

        /** Una imagen suelta en 4K sin apenas compresión no llega. */
        const val MAX_SAMPLE = 32 shl 20
        const val MAX_TRACKS = 64

        /** Un archivo normal salta una o dos veces a su índice antes de empezar. */
        const val MAX_JUMPS = 64
        const val MAX_STILL = 10_000
    }
}
