package io.github.marcosalcaraz.fersdrive.viewer

import android.content.Context
import android.net.Uri
import android.view.SurfaceView
import androidx.annotation.OptIn
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Tracks
import androidx.media3.common.VideoSize
import androidx.media3.common.util.Log
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.ProgressiveMediaSource
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import io.github.marcosalcaraz.fersdrive.explorer.ContentReader
import io.github.marcosalcaraz.fersdrive.explorer.Playback
import io.github.marcosalcaraz.fersdrive.explorer.interrupted
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import java.io.IOException

/** No llegan los datos, por lo que diga [cause]. Cualquier otro fallo del reproductor es del formato. */
class ContentError(override val cause: Exception) : IOException(cause)

/** [ContentReader.read], distinguiendo para ExoPlayer lo que no llega de lo que ya no hace falta. */
internal fun ContentReader.play(at: Long, into: ByteArray, offset: Int, length: Int): Int = try {
    read(at, into, offset, length)
} catch (e: Exception) {
    // Interrumpido porque salta a otro punto: no es un fallo.
    throw if (e.interrupted) e else ContentError(e)
}

/** El primer [ContentError] de la cadena, sin fiarse de que acabe. */
internal fun contentError(e: Throwable?): ContentError? = generateSequence(e) { it.cause }.take(16).filterIsInstance<ContentError>().firstOrNull()

/** El archivo en claro para ExoPlayer, trozo a trozo y ya comprobado. Nada pasa por disco. */
@OptIn(UnstableApi::class)
class ContentDataSource(private val reader: ContentReader) : BaseDataSource(false) {
    private var at = 0L
    private var left = 0L
    private var uri: Uri? = null

    override fun open(spec: DataSpec): Long {
        transferInitializing(spec)
        if (spec.position > reader.size) throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
        uri = spec.uri
        at = spec.position
        left = reader.size - at
        if (spec.length != C.LENGTH_UNSET.toLong()) left = minOf(left, spec.length)
        transferStarted(spec)
        return left
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (left == 0L) return C.RESULT_END_OF_INPUT
        val n = reader.play(at, buffer, offset, minOf(length.toLong(), left).toInt())
        if (n < 0) return C.RESULT_END_OF_INPUT
        at += n
        left -= n
        bytesTransferred(n)
        return n
    }

    override fun getUri() = uri

    override fun close() {
        if (uri == null) return
        uri = null
        transferEnded()
    }
}

data class MediaUi(
    /** Ya hay algo que ver u oír. */
    val ready: Boolean = false,
    val playing: Boolean = false,
    val waiting: Boolean = true,
    val ended: Boolean = false,
    /** Milisegundos; 0 si no se sabe. */
    val duration: Long = 0,
    /** Ancho entre alto, o 0. */
    val ratio: Float = 0f,
    /** El vídeo tiene una imagen que este teléfono no puede mostrar. */
    val soundOnly: Boolean = false,
)

/**
 * ExoPlayer sobre un [ContentReader]. Sin caché, sin red propia y sin informar a nadie de lo que se
 * reproduce. Desde el hilo principal.
 */
@OptIn(UnstableApi::class)
class MediaPlayback(context: Context, reader: ContentReader, private val video: Boolean, start: Long, private val listener: Playback.Listener) : Playback {
    private val _ui = MutableStateFlow(MediaUi())
    val ui = _ui.asStateFlow()
    private var last = start
    private var released = false
    private var started = false
    private val player: ExoPlayer

    private val events = object : Player.Listener {
        override fun onEvents(p: Player, events: Player.Events) = _ui.update {
            val state = p.playbackState
            it.copy(
                ready = it.ready || state == Player.STATE_READY,
                playing = p.isPlaying || p.playWhenReady && state == Player.STATE_BUFFERING,
                waiting = state == Player.STATE_BUFFERING,
                ended = state == Player.STATE_ENDED,
                duration = p.duration.let { d -> if (d == C.TIME_UNSET) 0 else d },
            )
        }

        override fun onVideoSizeChanged(size: VideoSize) {
            if (size.width > 0 && size.height > 0) _ui.update { it.copy(ratio = size.width * size.pixelWidthHeightRatio / size.height) }
        }

        override fun onTracksChanged(tracks: Tracks) {
            if (tracks.isEmpty) return
            val image = tracks.isTypeSupported(C.TRACK_TYPE_VIDEO)
            if (!tracks.isTypeSupported(C.TRACK_TYPE_AUDIO) && !(video && image)) return listener.unsupported()
            _ui.update { it.copy(soundOnly = video && !image) }
        }

        override fun onPlayerError(error: PlaybackException) {
            val e = contentError(error)
            if (e != null) listener.interrupted(e.cause) else listener.unsupported()
        }
    }

    init {
        // Ni siquiera los errores: podrían llevar datos del archivo.
        Log.setLogLevel(Log.LOG_LEVEL_OFF)
        val source = ProgressiveMediaSource.Factory(DataSource.Factory { ContentDataSource(reader) }, Containers)
            // De los cortes se ocupa ContentReader.
            .setLoadErrorHandlingPolicy(object : DefaultLoadErrorHandlingPolicy(0) {
                override fun getRetryDelayMsFor(info: LoadErrorHandlingPolicy.LoadErrorInfo) = C.TIME_UNSET
            })
        player = ExoPlayer.Builder(context, DefaultRenderersFactory(context).setEnableDecoderFallback(true), source)
            // Todo en memoria de la app: acotado aunque el vídeo tenga mucho caudal.
            // Una muestra suelta puede pasarse del tope, y de eso se ocupa [Containers].
            .setLoadControl(DefaultLoadControl.Builder().setTargetBufferBytes(BUFFER).setPrioritizeTimeOverSizeThresholds(false).build())
            .setAudioAttributes(
                AudioAttributes.Builder().setUsage(C.USAGE_MEDIA)
                    .setContentType(if (video) C.AUDIO_CONTENT_TYPE_MOVIE else C.AUDIO_CONTENT_TYPE_MUSIC).build(),
                true,
            )
            .setHandleAudioBecomingNoisy(true)
            // Sin métricas al sistema.
            .setUsePlatformDiagnostics(false)
            .build()
        // Ni subtítulos ni metadatos: no se enseñan, y son más que interpretar.
        player.trackSelectionParameters = player.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true).setTrackTypeDisabled(C.TRACK_TYPE_METADATA, true).build()
        player.addListener(events)
        player.setMediaItem(MediaItem.fromUri(Uri.parse("fd:content")), start)
        player.prepare()
    }

    override val position get() = if (released) last else player.currentPosition

    /** La primera vez que se ve, empieza solo. */
    fun shown() {
        if (started) return
        started = true
        play()
    }

    fun play() {
        if (released) return
        if (player.playbackState == Player.STATE_ENDED) player.seekTo(0)
        player.play()
    }

    fun pause() {
        if (!released) player.pause()
    }

    fun seek(to: Long) {
        if (!released) player.seekTo(to.coerceIn(0, maxOf(0, _ui.value.duration)))
    }

    fun attach(view: SurfaceView) {
        if (!released) player.setVideoSurfaceView(view)
    }

    fun detach(view: SurfaceView) {
        if (!released) player.clearVideoSurfaceView(view)
    }

    override fun resume() {
        if (!released) player.prepare()
    }

    override fun release() {
        if (released) return
        last = player.currentPosition
        released = true
        player.release()
    }

    private companion object {
        const val BUFFER = 32 shl 20
    }
}
