package io.github.marcosalcaraz.fersdrive.explorer

import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineStart
import kotlinx.coroutines.awaitCancellation
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.InterruptedIOException
import java.net.HttpURLConnection
import java.net.SocketTimeoutException
import java.net.URL

/**
 * Quien leía ya no lo quiere: ni es un fallo ni se repite. Un plazo agotado hereda de la misma clase, pero
 * es un corte de red como otro cualquiera.
 */
internal val Exception.interrupted get() = this is InterruptedIOException && this !is SocketTimeoutException

/**
 * Una conexión que se puede cortar desde otro hilo en cualquier momento: antes de empezar, mientras conecta,
 * mientras espera la respuesta o mientras la lee.
 */
internal class Exchange(url: URL) {
    // Todavía no toca la red.
    private val conn = url.openConnection() as HttpURLConnection
    @Volatile private var cut = false
    @Volatile private var waiting = false

    /** Lo que espera a la red hasta tener la respuesta. */
    fun <T> run(block: (HttpURLConnection) -> T): T {
        waiting = true
        try {
            if (cut) throw Cancelled()
            return block(conn).also { if (cut) throw Cancelled() }
        } catch (e: Exception) {
            // Cortado a medias, el cliente HTTP puede lanzar cualquier cosa.
            throw if (cut) Cancelled() else e
        } finally {
            waiting = false
        }
    }

    fun end() = conn.disconnect()

    /**
     * Toca la red. `disconnect` no hace nada si el cliente HTTP aún no ha preparado su conexión, y puede estar
     * a punto: se repite hasta que quien espera lo note.
     */
    fun cut() {
        cut = true
        conn.disconnect()
        var tries = 0
        while (waiting && tries++ < TRIES) {
            Thread.sleep(PAUSE_MS)
            conn.disconnect()
        }
    }

    private companion object {
        const val TRIES = 100
        const val PAUSE_MS = 20L
    }
}

/** [block] bloquea en [io]; si se cancela la espera, [cut] lo corta en vez de esperar a que acabe solo. */
internal suspend fun <T> cuttable(io: CoroutineDispatcher, cut: () -> Unit, block: () -> T): T = coroutineScope {
    var done = false
    val watch = launch(io, CoroutineStart.UNDISPATCHED) {
        try {
            awaitCancellation()
        } finally {
            if (!done) cut()
        }
    }
    try {
        withContext(io) { block() }
    } finally {
        // Al volver cancelado también acabó: cortar algo acabado no hace nada.
        done = true
        watch.cancel()
    }
}
