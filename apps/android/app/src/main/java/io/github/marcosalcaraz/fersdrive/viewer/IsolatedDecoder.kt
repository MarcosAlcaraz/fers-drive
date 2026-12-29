package io.github.marcosalcaraz.fersdrive.viewer

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.ServiceConnection
import android.graphics.Bitmap
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.ProxyFileDescriptorCallback
import android.os.RemoteException
import android.os.storage.StorageManager
import android.system.ErrnoException
import android.system.OsConstants
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.github.marcosalcaraz.fersdrive.explorer.ContentReader
import io.github.marcosalcaraz.fersdrive.explorer.DecodeError
import io.github.marcosalcaraz.fersdrive.explorer.Decoder
import io.github.marcosalcaraz.fersdrive.explorer.FileSink
import io.github.marcosalcaraz.fersdrive.explorer.PdfPages
import io.github.marcosalcaraz.fersdrive.explorer.Picture
import io.github.marcosalcaraz.fersdrive.explorer.WriteError
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.util.concurrent.atomic.AtomicInteger
import kotlin.coroutines.EmptyCoroutineContext

/** Imagen en memoria de la app; si es animada, [play] la va cambiando. */
class BitmapPicture internal constructor(first: Bitmap, private val head: Head, private val frames: DecoderInput?) : Picture {
    override val width get() = head.width
    override val height get() = head.height
    override val animated get() = frames != null
    var bitmap by mutableStateOf(first)
        private set
    private val playing = Mutex()

    /** Mientras se ve. Si se deja de llamar, la tubería se llena y el otro lado espera. */
    suspend fun play() {
        val frames = frames ?: return
        playing.withLock {
            // El que se está enseñando no se toca, ni el anterior, que quizá aún se dibuja.
            val spare = ArrayDeque<Bitmap>()
            while (true) {
                val next = if (spare.size < 2) Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888) else spare.removeFirst()
                try {
                    // Entero o nada: cancelar a mitad de un fotograma descolocaría los siguientes.
                    if (!withContext(Dispatchers.IO) { frames.next(head, next.put(head)) }) return
                } catch (_: DecodeError) {
                    // Se queda en el último.
                    return
                }
                spare += bitmap
                bitmap = next
            }
        }
    }
}

private fun Bitmap.put(h: Head) = { y: Int, rows: Int, colors: IntArray -> setPixels(colors, 0, h.width, 0, y, h.width, rows) }

/**
 * [Decoder] en el proceso de [DecoderService], uno nuevo por archivo. [edge] y [pixels]: lo mayor que se pide
 * de vuelta. Desde el hilo principal; la espera va en otros.
 */
class IsolatedDecoder(private val context: Context, private val edge: Int, private val pixels: Int) : Decoder {
    private var service: CompletableDeferred<IBinder>? = null
    @Volatile private var closed = false
    @Volatile private var expired = false

    /** La animación en marcha. */
    private var frames: InputStream? = null

    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) {
            if (closed) kill(binder) else service?.complete(binder)
        }
        override fun onServiceDisconnected(name: ComponentName) = Unit
        override fun onNullBinding(name: ComponentName) = gone()
        override fun onBindingDied(name: ComponentName) = gone()
        private fun gone() {
            service?.completeExceptionally(DecodeError("gone"))
        }
    }

    private suspend fun service(): IBinder {
        if (closed) throw DecodeError("gone")
        val s = service ?: CompletableDeferred<IBinder>().also {
            service = it
            // Antes de Android 10 no se puede pedir otro proceso: hay que esperar a que muera el del archivo anterior.
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) withTimeoutOrNull(DEATH_MS) { dying?.await() }
            if (closed) throw DecodeError("gone")
            bind()
        }
        return withTimeoutOrNull(BIND_MS) { s.await() } ?: throw DecodeError("gone")
    }

    private fun bind() {
        val intent = Intent(context, DecoderService::class.java)
        val ok = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            context.bindIsolatedService(intent, Context.BIND_AUTO_CREATE, "v${counter.incrementAndGet()}", context.mainExecutor, connection)
        } else context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
        if (!ok) service?.completeExceptionally(DecodeError("gone"))
    }

    override fun close() {
        if (closed) return
        closed = true
        // Puede estar leyéndose: acaba enseguida, porque el otro lado muere ahora.
        frames?.let { Dispatchers.IO.dispatch(EmptyCoroutineContext) { synchronized(it) { it.close() } } }
        val s = service ?: return
        // Sin nadie conectado Android también acaba con un proceso aislado, aunque este no atienda.
        context.unbindService(connection)
        @OptIn(kotlinx.coroutines.ExperimentalCoroutinesApi::class)
        if (s.isCompleted && s.getCompletionExceptionOrNull() == null) kill(s.getCompleted())
        else s.completeExceptionally(DecodeError("gone"))
    }

    private fun kill(binder: IBinder) {
        val dead = CompletableDeferred<Unit>()
        dying = dead
        try {
            binder.linkToDeath({ dead.complete(Unit) }, 0)
            transact(binder, DecoderWire.KILL) {}
        } catch (_: RemoteException) {
            dead.complete(Unit)
        }
    }

    private fun transact(binder: IBinder, code: Int, args: (Parcel) -> Unit) {
        val data = Parcel.obtain()
        try {
            args(data)
            // Sin esperar respuesta: llega por la tubería.
            if (!binder.transact(code, data, null, IBinder.FLAG_ONEWAY)) throw RemoteException()
        } finally {
            data.recycle()
        }
    }

    /** Pide algo y lee la respuesta con [read]. Lo que se pase de [ms] se mata. */
    private suspend fun <T> ask(code: Int, args: (Parcel, ParcelFileDescriptor) -> Unit, before: suspend () -> Unit = {}, read: (DecoderInput) -> T): T {
        val binder = service()
        val (input, output) = ParcelFileDescriptor.createPipe()
        val stream = ParcelFileDescriptor.AutoCloseInputStream(input)
        var keep = false
        try {
            try {
                transact(binder, code) { args(it, output) }
            } catch (_: RemoteException) {
                throw DecodeError("gone")
            } finally {
                output.close()
            }
            before()
            // La lectura no se puede cancelar: acaba porque llega o porque el otro lado muere. Aunque ya nadie
            // la espere, el plazo sigue contando.
            return withContext(NonCancellable) {
                val watch = launch {
                    delay(TIMEOUT_MS)
                    expired = true
                    close()
                }
                try {
                    val answer = withContext(Dispatchers.IO) { read(DecoderInput(stream)) }
                    if ((answer as? Picture)?.animated == true && !closed) {
                        keep = true
                        frames = stream
                    }
                    answer
                } finally {
                    watch.cancel()
                }
            }
        } catch (e: DecodeError) {
            throw if (expired) DecodeError("timeout") else e
        } catch (_: OutOfMemoryError) {
            throw DecodeError("too_large")
        } finally {
            if (!keep) stream.close()
        }
    }

    private fun picture(input: DecoderInput): Picture {
        val head = input.head(edge, pixels)
        val image = Bitmap.createBitmap(head.width, head.height, Bitmap.Config.ARGB_8888)
        input.pixels(head, image.put(head))
        return BitmapPicture(image, head, input.takeIf { head.animated })
    }

    override suspend fun image(size: Int, derivative: Boolean, fill: suspend (FileSink) -> Unit): Picture {
        val (input, output) = ParcelFileDescriptor.createPipe()
        val sink = PipeSink(ParcelFileDescriptor.AutoCloseOutputStream(output))
        try {
            return ask(
                DecoderWire.IMAGE,
                { p, out ->
                    p.writeFileDescriptor(input.fileDescriptor)
                    p.writeFileDescriptor(out.fileDescriptor)
                    p.writeInt(size)
                    p.writeInt(if (derivative) 1 else 0)
                    p.writeInt(edge)
                    p.writeInt(pixels)
                },
                before = {
                    // Con este extremo abierto, si el otro proceso muere no nos enteraríamos al escribir.
                    input.close()
                    fill(sink)
                },
                read = ::picture,
            )
        } finally {
            input.close()
            sink.abort()
        }
    }

    override suspend fun pdf(reader: ContentReader): PdfPages {
        val file = withContext(Dispatchers.IO) { proxy(reader) }
        val (count, width, height) = file.use {
            checked(reader) {
                ask(
                    DecoderWire.PDF,
                    { p, out ->
                        p.writeFileDescriptor(it.fileDescriptor)
                        p.writeFileDescriptor(out.fileDescriptor)
                    },
                    read = DecoderInput::pdf,
                )
            }
        }
        return object : PdfPages {
            override val count = minOf(count, MAX_PAGES)
            override val ratio = width.toFloat() / height

            /** De una en una: mientras se desplaza deprisa, las que ya no se ven ni se piden. */
            private val turn = Mutex()
            override suspend fun page(index: Int, width: Int) = turn.withLock {
                checked(reader) {
                    ask(
                        DecoderWire.PAGE,
                        { p, out ->
                            p.writeFileDescriptor(out.fileDescriptor)
                            p.writeInt(index)
                            p.writeInt(width)
                            p.writeInt(edge)
                            p.writeInt(minOf(pixels, PAGE_PIXELS))
                        },
                        read = ::picture,
                    )
                }
            }
        }
    }

    /** Si falló una lectura, lo decodificado está incompleto aunque no lo parezca: manda ese fallo. */
    private suspend fun <T> checked(reader: ContentReader, block: suspend () -> T): T {
        val result = try {
            block()
        } catch (e: DecodeError) {
            throw reader.failure ?: e
        }
        reader.failure?.let { throw it }
        return result
    }

    /**
     * Descriptor que lee de [reader] bajo demanda: nada en claro en disco. La política SELinux de AOSP deja a
     * todo dominio de app, también al aislado, leer un `app_fuse_file` que recibe ya abierto (`app.te`).
     */
    private fun proxy(reader: ContentReader): ParcelFileDescriptor {
        val thread = HandlerThread("fd-pdf").apply { start() }
        try {
            return context.getSystemService(StorageManager::class.java).openProxyFileDescriptor(
                ParcelFileDescriptor.MODE_READ_ONLY,
                object : ProxyFileDescriptorCallback() {
                    override fun onGetSize() = reader.size

                    override fun onRead(offset: Long, size: Int, data: ByteArray): Int {
                        var n = 0
                        try {
                            while (n < size) {
                                val r = reader.read(offset + n, data, n, size - n)
                                if (r < 0) break
                                n += r
                            }
                        } catch (_: Exception) {
                            throw ErrnoException("read", OsConstants.EIO)
                        } catch (_: OutOfMemoryError) {
                            throw ErrnoException("read", OsConstants.ENOMEM)
                        }
                        return n
                    }

                    override fun onRelease() {
                        thread.quitSafely()
                    }
                },
                Handler(thread.looper),
            )
        } catch (e: Exception) {
            thread.quitSafely()
            throw DecodeError("gone").apply { initCause(e) }
        }
    }

    /** Hacia el otro proceso; sin `commit`, no decodifica nada. */
    private class PipeSink(private val pipe: OutputStream) : FileSink {
        override fun open() = object : OutputStream() {
            override fun write(b: Int) = pipe.write(b)
            override fun write(b: ByteArray, off: Int, len: Int) = pipe.write(b, off, len)
        }

        override fun commit() = try {
            pipe.write(DecoderWire.COMMIT)
            pipe.close()
        } catch (e: IOException) {
            throw WriteError(e)
        }

        override fun abort() {
            try {
                pipe.close()
            } catch (_: IOException) {
            }
        }
    }

    private companion object {
        /** Tope de la web para decodificar o pintar. */
        const val TIMEOUT_MS = 20_000L
        const val BIND_MS = 10_000L
        const val DEATH_MS = 2_000L
        const val MAX_PAGES = 10_000
        const val PAGE_PIXELS = 8_000_000

        val counter = AtomicInteger()

        /** El último proceso al que se pidió que muriera. */
        @Volatile var dying: CompletableDeferred<Unit>? = null
    }
}
