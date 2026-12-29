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
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import io.github.marcosalcaraz.fersdrive.explorer.ContentReader
import io.github.marcosalcaraz.fersdrive.explorer.DecodeError
import io.github.marcosalcaraz.fersdrive.explorer.Decoder
import io.github.marcosalcaraz.fersdrive.explorer.FileSink
import io.github.marcosalcaraz.fersdrive.explorer.PdfPages
import io.github.marcosalcaraz.fersdrive.explorer.Picture
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.IOException
import java.util.concurrent.atomic.AtomicInteger

/** Imagen en memoria de la app; si es animada, [play] la va cambiando. */
class BitmapPicture internal constructor(first: Bitmap, private val frames: Frames?, private val kill: () -> Unit) : Picture {
    override val width = first.width
    override val height = first.height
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
                    if (!withContext(Dispatchers.IO) { frames.next(next.put(width)) }) return
                } catch (_: DecodeError) {
                    // Se queda en el último, y a un proceso que no cumple no se le espera más.
                    return kill()
                }
                spare += bitmap
                bitmap = next
            }
        }
    }
}

private fun Bitmap.put(width: Int) = { y: Int, rows: Int, colors: IntArray -> setPixels(colors, 0, width, 0, y, width, rows) }

private class End(private val pipe: ParcelFileDescriptor, write: Boolean) : PipeEnd {
    private val poll = StructPollfd().apply {
        fd = pipe.fileDescriptor
        events = (if (write) OsConstants.POLLOUT else OsConstants.POLLIN).toShort()
    }

    private fun <T> system(block: () -> T): T = try {
        block()
    } catch (e: ErrnoException) {
        throw IOException(e)
    }

    override fun ready(ms: Int) = system {
        try {
            Os.poll(arrayOf(poll), ms) > 0
        } catch (e: ErrnoException) {
            if (e.errno != OsConstants.EINTR) throw e
            false
        }
    }

    override fun read(b: ByteArray, off: Int, len: Int) = system { Os.read(pipe.fileDescriptor, b, off, len) }.let { if (it == 0) -1 else it }

    override fun write(b: ByteArray, off: Int, len: Int) {
        var at = off
        while (at < off + len) at += system { Os.write(pipe.fileDescriptor, b, at, off + len - at) }
    }

    override fun close() = pipe.close()
}

/**
 * [Decoder] en el proceso de [DecoderService], uno nuevo por archivo. [edge] y [pixels]: lo mayor que se pide
 * de vuelta. Su vida la lleva [DecoderSession]; aquí queda lo que es de Android. Desde el hilo principal; la
 * espera va en otros.
 */
class IsolatedDecoder(private val context: Context, private val edge: Int, private val pixels: Int) : Decoder {
    private val connection = object : ServiceConnection {
        override fun onServiceConnected(name: ComponentName, binder: IBinder) = session.connected(binder)
        override fun onServiceDisconnected(name: ComponentName) = Unit
        override fun onNullBinding(name: ComponentName) = session.gone()
        override fun onBindingDied(name: ComponentName) = session.gone()
    }

    private val host: DecoderHost<IBinder> = object : DecoderHost<IBinder> {
        override fun bind(): Boolean {
            val intent = Intent(context, DecoderService::class.java)
            return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                context.bindIsolatedService(intent, Context.BIND_AUTO_CREATE, "v${counter.incrementAndGet()}", context.mainExecutor, connection)
            } else context.bindService(intent, connection, Context.BIND_AUTO_CREATE)
        }

        override fun unbind() = context.unbindService(connection)

        override fun kill(b: IBinder, dead: () -> Unit) {
            try {
                b.linkToDeath(dead, 0)
                transact(b, DecoderWire.KILL) {}
            } catch (_: RemoteException) {
                // Solo si ya murió.
                if (!b.isBinderAlive) dead()
            }
        }

        override fun send(b: IBinder, request: Request): Pipes {
            val (input, output) = ParcelFileDescriptor.createPipe()
            var body: Array<ParcelFileDescriptor>? = null
            var sent = false
            try {
                if (request is Request.Image) body = ParcelFileDescriptor.createPipe()
                transact(b, request.code) { p ->
                    when (request) {
                        is Request.Image -> {
                            p.writeFileDescriptor(body!![0].fileDescriptor)
                            p.writeFileDescriptor(output.fileDescriptor)
                            p.writeInt(request.size)
                            p.writeInt(if (request.derivative) 1 else 0)
                            p.writeInt(edge)
                            p.writeInt(pixels)
                        }
                        is Request.Pdf -> {
                            p.writeFileDescriptor((request.file as ParcelFileDescriptor).fileDescriptor)
                            p.writeFileDescriptor(output.fileDescriptor)
                        }
                        is Request.Page -> {
                            p.writeFileDescriptor(output.fileDescriptor)
                            p.writeInt(request.index)
                            p.writeInt(request.width)
                            p.writeInt(edge)
                            p.writeInt(minOf(pixels, PAGE_PIXELS))
                        }
                    }
                }
                sent = true
                return Pipes(End(input, write = false), body?.let { End(it[1], write = true) })
            } catch (_: RemoteException) {
                throw DecodeError("gone")
            } finally {
                // Con los extremos del otro abiertos aquí, si muere no nos enteraríamos.
                output.close()
                body?.get(0)?.close()
                if (!sent) {
                    input.close()
                    body?.get(1)?.close()
                }
            }
        }
    }

    private val session: DecoderSession<IBinder> = DecoderSession(host, if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) dying else null, Dispatchers.IO)

    override fun close() = session.close()

    private val Request.code get() = when (this) {
        is Request.Image -> DecoderWire.IMAGE
        is Request.Pdf -> DecoderWire.PDF
        is Request.Page -> DecoderWire.PAGE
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

    private suspend fun picture(request: Request, fill: suspend (FileSink) -> Unit = {}): Picture =
        session.picture(request, edge, pixels, fill) { head, input, frames ->
            val image = Bitmap.createBitmap(head.width, head.height, Bitmap.Config.ARGB_8888)
            input.pixels(head, image.put(head.width))
            BitmapPicture(image, frames, ::close)
        }

    override suspend fun image(size: Int, derivative: Boolean, fill: suspend (FileSink) -> Unit) = picture(Request.Image(size, derivative), fill)

    override suspend fun pdf(reader: ContentReader): PdfPages {
        val file = owned(Dispatchers.IO, ParcelFileDescriptor::close) { proxy(reader) }
        val (count, width, height) = file.use { checked(reader) { session.ask(Request.Pdf(it)) { input, _ -> input.pdf() } } }
        return object : PdfPages {
            override val count = minOf(count, MAX_PAGES)
            override val ratio = width.toFloat() / height

            /** De una en una: mientras se desplaza deprisa, las que ya no se ven ni se piden. */
            private val turn = Mutex()
            override suspend fun page(index: Int, width: Int) = turn.withLock { checked(reader) { picture(Request.Page(index, width)) } }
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
     * Su hilo acaba en `onRelease`, cuando se han cerrado este descriptor y el que recibió el otro proceso.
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
                                val r = session.network.during { reader.read(offset + n, data, n, size - n) }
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

    private companion object {
        const val MAX_PAGES = 10_000
        const val PAGE_PIXELS = 8_000_000

        val counter = AtomicInteger()

        /** Común a todos: en Android 8 y 9 comparten proceso si el anterior no ha muerto. */
        val dying = Dying(DecoderSession.DEATH_MS)
    }
}
