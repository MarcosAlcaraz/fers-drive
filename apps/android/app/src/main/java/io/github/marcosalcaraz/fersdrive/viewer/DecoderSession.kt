package io.github.marcosalcaraz.fersdrive.viewer

import io.github.marcosalcaraz.fersdrive.explorer.DecodeError
import io.github.marcosalcaraz.fersdrive.explorer.FileSink
import io.github.marcosalcaraz.fersdrive.explorer.WriteError
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.job
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/**
 * Un extremo de una tubería con el proceso que decodifica. Solo lo cierra quien lo está usando: cerrarlo
 * desde otro hilo no despierta en todos los Android a quien espera en él.
 */
internal interface PipeEnd : Closeable {
    /** Espera hasta [ms] a que haya algo que leer, sitio para [BLOCK] bytes o nadie al otro lado. */
    @Throws(IOException::class)
    fun ready(ms: Int): Boolean
    fun read(b: ByteArray, off: Int, len: Int): Int
    fun write(b: ByteArray, off: Int, len: Int)

    companion object {
        /** Lo que cabe seguro en una tubería cuando `poll` dice que se puede escribir (`PIPE_BUF`). */
        const val BLOCK = 4096
    }
}

/** Lo que tarda la red mientras el otro proceso lee un PDF bajo demanda: no es culpa suya. */
internal class Network(private val clock: () -> Long) {
    private var going = 0
    private var since = 0L
    private var total = 0L

    fun <T> during(block: () -> T): T {
        synchronized(this) { if (going++ == 0) since = clock() }
        try {
            return block()
        } finally {
            synchronized(this) { if (--going == 0) total += clock() - since }
        }
    }

    @Synchronized
    fun spent() = if (going > 0) total + clock() - since else total
}

/**
 * Lo que se le espera al decodificador en un trabajo, sumando lo que tarda en leer y en contestar. No cuenta lo
 * que se tarda en tener algo que darle.
 */
internal class Budget(private val limit: Long, private val network: Network, private val clock: () -> Long) {
    private var spent = 0L
    private val networkBefore = network.spent()
    @Volatile var expired = false
        private set
    val left get() = maxOf(0, limit - spent)

    /** Hasta que se pueda usar [end]. En otro caso lanza, como mucho [SLICE] después de [cut]. */
    fun await(end: PipeEnd, cut: () -> Boolean) {
        while (true) {
            if (cut()) throw IOException("cut")
            val at = clock()
            val network = this.network.spent()
            val ready = end.ready(SLICE)
            spent += maxOf(0, clock() - at - (this.network.spent() - network))
            if (spent >= limit || this.network.spent() - networkBefore >= MAX_NETWORK) {
                expired = true
                throw IOException("timeout")
            }
            if (ready) return
        }
    }

    companion object {
        const val SLICE = 100

        /** Un proceso malicioso podría pedir partes del PDF sin parar. */
        const val MAX_NETWORK = 300_000L
    }
}

/** La respuesta del otro proceso. */
internal class Answer(private val end: PipeEnd, @Volatile var budget: Budget, @Volatile var cut: () -> Boolean) : InputStream() {
    override fun read(): Int {
        val b = ByteArray(1)
        return if (read(b, 0, 1) < 0) -1 else b[0].toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        budget.await(end, cut)
        return end.read(b, off, len)
    }

    override fun close() = end.close()
}

/** El archivo hacia el otro proceso; sin `commit`, no decodifica nada. */
internal class BodySink(private val end: PipeEnd, private val budget: Budget, private val cut: () -> Boolean) : FileSink {
    private val out = object : OutputStream() {
        override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
        override fun write(b: ByteArray, off: Int, len: Int) = try {
            var at = off
            while (at < off + len) {
                val n = minOf(PipeEnd.BLOCK, off + len - at)
                budget.await(end, cut)
                end.write(b, at, n)
                at += n
            }
        } catch (e: IOException) {
            // Que no se confunda con un fallo de la red al bajarlo.
            throw WriteError(e)
        }
    }

    override fun open() = object : OutputStream() {
        override fun write(b: Int) = out.write(b)
        override fun write(b: ByteArray, off: Int, len: Int) = out.write(b, off, len)
    }

    override fun commit() {
        out.write(DecoderWire.COMMIT)
        end.close()
    }

    override fun abort() = end.close()
}

/**
 * Los fotogramas que siguen al primero. Cada uno con su plazo; [close] no espera a la lectura en curso: la
 * corta, y quien lee cierra.
 */
internal class Frames(private val head: Head, private val input: DecoderInput, private val answer: Answer, private val fresh: () -> Budget) {
    private var reading = false
    private var over = false

    /** Entero o nada. false: no hay más. Lanza `timeout` o `gone`. */
    fun next(put: (y: Int, rows: Int, colors: IntArray) -> Unit): Boolean {
        val budget = fresh()
        synchronized(this) {
            if (over) throw DecodeError("gone")
            reading = true
        }
        try {
            answer.budget = budget
            return input.next(head, put)
        } catch (e: DecodeError) {
            throw if (budget.expired) DecodeError("timeout") else e
        } finally {
            synchronized(this) {
                reading = false
                if (over) answer.close()
            }
        }
    }

    @Synchronized
    fun close() {
        over = true
        if (!reading) answer.close()
    }
}

/**
 * Procesos a los que se pidió que murieran y no consta que lo hicieran. Antes de Android 10 no se puede pedir
 * otro aparte: sin saber que el anterior murió, podría ser él quien recibiera el archivo siguiente.
 */
internal class Dying(private val limit: Long) {
    private class One(val again: () -> Unit, val dead: CompletableDeferred<Unit>)

    private val all = ArrayList<One>()

    /** [kill] lo mata y avisa cuando muere, aunque ya estuviera muerto. */
    fun add(kill: (dead: () -> Unit) -> Unit) {
        val dead = CompletableDeferred<Unit>()
        val one = One({ kill { dead.complete(Unit) } }, dead)
        all += one
        one.again()
    }

    /** Espera a que no quede ninguno; si no, lanza, y la próxima vez se insiste: un aviso perdido no lo deja así para siempre. */
    suspend fun none() {
        all.removeAll { it.dead.isCompleted }
        if (all.isEmpty()) return
        val now = all.toList()
        now.forEach { it.again() }
        withTimeoutOrNull(limit) { now.forEach { it.dead.await() } } ?: throw DecodeError("gone")
        all.removeAll { it.dead.isCompleted }
    }
}

/** Lo que se pide al otro proceso. */
internal sealed interface Request {
    class Image(val size: Int, val derivative: Boolean) : Request
    class Pdf(val file: Any) : Request
    class Page(val index: Int, val width: Int) : Request
}

internal class Pipes(val answer: PipeEnd, val body: PipeEnd? = null)

/** Lo que [DecoderSession] necesita de Android. [B] es la conexión con el servicio. */
internal interface DecoderHost<B : Any> {
    /** Pide el proceso; false si no lo habrá. Contesta con [DecoderSession.connected] o [DecoderSession.gone]. */
    fun bind(): Boolean

    /** Solo tras [bind]: sin él, Android lanza. */
    fun unbind()

    /** Lo mata, y avisa cuando muera; puede ser ya. */
    fun kill(b: B, dead: () -> Unit)

    /** No espera la respuesta. Lanza `gone` si ya no está, sin dejar nada abierto. */
    fun send(b: B, request: Request): Pipes
}

/**
 * Vida de un proceso que decodifica un archivo: se pide, atiende y muere. Sin nada de Android. Desde el hilo
 * principal, salvo lo que lee y escribe, que va en [io] y nunca espera más de [Budget.SLICE] tras un cierre.
 */
internal class DecoderSession<B : Any>(
    private val host: DecoderHost<B>,
    /** null si cada archivo tiene su propio proceso. */
    private val dying: Dying?,
    private val io: CoroutineDispatcher,
    private val clock: () -> Long = { System.nanoTime() / 1_000_000 },
) {
    enum class State {
        IDLE,

        /** A que muera el anterior: aún no se ha pedido nada a Android. */
        WAITING,

        /** Pedido, haya contestado o no. */
        BOUND,
        CLOSED,
    }

    @Volatile var state = State.IDLE
        private set
    private val service = CompletableDeferred<B>()
    val network = Network(clock)
    private var frames: Frames? = null

    /** Lo que le quedaba por tardar a un trabajo abandonado: el siguiente espera detrás. */
    private var carried = 0L

    fun connected(b: B) {
        if (state == State.CLOSED) kill(b) else service.complete(b)
    }

    fun gone() {
        service.completeExceptionally(DecodeError("gone"))
    }

    private fun kill(b: B) = if (dying != null) dying.add { host.kill(b, it) } else host.kill(b) {}

    private suspend fun connect(): B {
        if (state == State.CLOSED) throw DecodeError("gone")
        if (state != State.BOUND) {
            state = State.WAITING
            dying?.none()
            // Mientras esperaba se pudo cerrar, o pedirlo otro.
            if (state == State.WAITING) {
                state = State.BOUND
                if (!host.bind()) gone()
            }
        }
        return withTimeoutOrNull(BIND_MS) { service.await() } ?: throw DecodeError("gone")
    }

    /** Mata el proceso, esté como esté. No espera. */
    @OptIn(ExperimentalCoroutinesApi::class)
    fun close() {
        if (state == State.CLOSED) return
        val bound = state == State.BOUND
        // Con esto acaba también lo que esté leyendo o escribiendo.
        state = State.CLOSED
        frames?.close()
        // Sin nadie conectado Android también acaba con un proceso aislado, aunque este no atienda.
        if (bound) host.unbind()
        if (service.isCompleted && service.getCompletionExceptionOrNull() == null) kill(service.getCompleted()) else gone()
    }

    /**
     * Pide algo y lee la respuesta con [read]; con [fill] le manda antes el archivo. Si se acaba el plazo, el
     * proceso muere. Si se cancela, se deja enseguida: lo que siga haciendo ya no lo lee nadie. [keep], ya con
     * todo leído, dice si la respuesta continúa: entonces la cierra otro.
     */
    suspend fun <T> ask(
        request: Request, fill: suspend (FileSink) -> Unit = {}, keep: (Answer) -> Boolean = { false }, read: (DecoderInput, Answer) -> T,
    ): T {
        val b = connect()
        val job = currentCoroutineContext().job
        val budget = Budget(LIMIT_MS + carried, network, clock)
        val cut = { state == State.CLOSED || !job.isActive }
        val pipes = host.send(b, request)
        val answer = Answer(pipes.answer, budget, cut)
        var kept = false
        try {
            pipes.body?.let { fill(BodySink(it, budget, cut)) }
            val result = withContext(io) { read(DecoderInput(answer), answer) }
            carried = 0
            kept = keep(answer)
            return result
        } catch (e: Exception) {
            if (budget.expired) close()
            // Cancelado, la lectura falla por eso.
            else if (!job.isActive) carried = minOf(LIMIT_MS, budget.left)
            job.ensureActive()
            throw when {
                budget.expired -> DecodeError("timeout")
                e is WriteError -> DecodeError("gone")
                else -> e
            }
        } catch (_: OutOfMemoryError) {
            throw DecodeError("too_large")
        } finally {
            pipes.body?.close()
            if (!kept) answer.close()
        }
    }

    /** Una imagen: de [make], con sus medidas y, si es animada, los fotogramas que siguen. */
    suspend fun <T> picture(request: Request, edge: Int, pixels: Int, fill: suspend (FileSink) -> Unit = {}, make: (Head, DecoderInput, Frames?) -> T): T {
        var more: Frames? = null
        val keep = { answer: Answer ->
            // Ya no depende de quien pidió la imagen, sino de que siga abierta.
            answer.cut = { state == State.CLOSED }
            // En el hilo de [close]: o la ve, o aquí ya está cerrado.
            if (state == State.CLOSED || more == null) false
            else {
                frames?.close()
                frames = more
                true
            }
        }
        return ask(request, fill, keep) { input, answer ->
            val head = input.head(edge, pixels)
            if (head.animated && request is Request.Image) more = Frames(head, input, answer) { Budget(FRAME_MS, network, clock) }
            make(head, input, more)
        }
    }

    companion object {
        /** Tope de la web para decodificar o pintar. */
        const val LIMIT_MS = 20_000L

        /** El otro lado espera a que le toque a cada fotograma antes de mandarlo. */
        const val FRAME_MS = DecoderWire.MAX_FRAME_MS + LIMIT_MS
        const val BIND_MS = 10_000L
        const val DEATH_MS = 2_000L
    }
}

/** Crea en [io] algo que hay que soltar con [free], sin perderlo si se cancela justo al tenerlo. */
internal suspend fun <T : Any> owned(io: CoroutineDispatcher, free: (T) -> Unit, create: () -> T): T {
    var made: T? = null
    try {
        return withContext(io) { create().also { made = it } }
    } catch (e: Throwable) {
        made?.let(free)
        throw e
    }
}
