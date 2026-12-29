package io.github.marcosalcaraz.fersdrive.viewer

import android.app.Service
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ColorSpace
import android.graphics.ImageDecoder
import android.graphics.drawable.AnimatedImageDrawable
import android.graphics.drawable.BitmapDrawable
import android.graphics.drawable.Drawable
import android.graphics.pdf.PdfRenderer
import android.os.Binder
import android.os.Build
import android.os.IBinder
import android.os.Parcel
import android.os.ParcelFileDescriptor
import android.os.Process
import android.os.SystemClock
import android.system.ErrnoException
import android.system.Os
import android.system.OsConstants
import android.system.StructPollfd
import androidx.annotation.RequiresApi
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.explorer.DecodeError
import io.github.marcosalcaraz.fersdrive.explorer.Derivatives
import io.github.marcosalcaraz.fersdrive.explorer.Dimensions
import io.github.marcosalcaraz.fersdrive.explorer.PictureRules
import io.github.marcosalcaraz.fersdrive.files.orientationOf
import java.io.ByteArrayInputStream
import java.io.IOException
import java.util.concurrent.Executors

/**
 * Decodifica imágenes y PDF en un proceso aislado (`isolatedProcess`): sin red, sin archivos, sin permisos y
 * sin nada de la app. Atiende a un solo archivo y muere con él. No recibe claves: solo contenido ya
 * comprobado, y devuelve píxeles por una tubería.
 */
class DecoderService : Service() {
    /** Un trabajo cada vez. Nunca se espera en el hilo de Binder: así [DecoderWire.KILL] siempre se atiende. */
    private val worker = Executors.newSingleThreadExecutor()
    private var pdf: PdfRenderer? = null

    private val binder = object : Binder() {
        override fun onTransact(code: Int, data: Parcel, reply: Parcel?, flags: Int): Boolean {
            when (code) {
                DecoderWire.IMAGE -> {
                    val input = data.readFileDescriptor() ?: return false
                    val out = data.readFileDescriptor() ?: return false
                    val size = data.readInt()
                    val derivative = data.readInt() != 0
                    val edge = data.readInt()
                    val pixels = data.readInt()
                    answer(out) { image(input, size, derivative, edge, pixels, it) }
                }
                DecoderWire.PDF -> {
                    val file = data.readFileDescriptor() ?: return false
                    val out = data.readFileDescriptor() ?: return false
                    answer(out) { open(file, it) }
                }
                DecoderWire.PAGE -> {
                    val out = data.readFileDescriptor() ?: return false
                    val index = data.readInt()
                    val width = data.readInt()
                    val edge = data.readInt()
                    val pixels = data.readInt()
                    // Se dejó de ver mientras esperaba su turno: no se pinta para nadie.
                    answer(out) { if (!abandoned(out)) page(index, width, edge, pixels, it) }
                }
                DecoderWire.KILL -> Process.killProcess(Process.myPid())
                else -> return super.onTransact(code, data, reply, flags)
            }
            return true
        }
    }

    override fun onBind(intent: Intent): IBinder = binder

    private fun answer(out: ParcelFileDescriptor, block: (DecoderOutput) -> Unit) = worker.execute {
        try {
            ParcelFileDescriptor.AutoCloseOutputStream(out).use { stream ->
                val o = DecoderOutput(stream)
                try {
                    block(o)
                } catch (e: Exception) {
                    o.fail(DecoderWire.codeOf(e))
                } catch (e: OutOfMemoryError) {
                    o.fail(DecoderWire.codeOf(e))
                }
            }
        } catch (_: IOException) {
            // Ya no hay quien lo lea.
        }
    }

    private fun abandoned(out: ParcelFileDescriptor): Boolean {
        val poll = StructPollfd().apply {
            fd = out.fileDescriptor
            events = OsConstants.POLLOUT.toShort()
        }
        return try {
            Os.poll(arrayOf(poll), 0) > 0 && poll.revents.toInt() and OsConstants.POLLERR != 0
        } catch (_: ErrnoException) {
            false
        }
    }

    // --- Imágenes --------------------------------------------------------------------------

    private fun image(input: ParcelFileDescriptor, size: Int, derivative: Boolean, edge: Int, pixels: Int, out: DecoderOutput) {
        val bytes = ParcelFileDescriptor.AutoCloseInputStream(input).use { DecoderWire.readBody(it, size) } ?: throw DecodeError("damaged")
        val d = PictureRules.dimensions(bytes) ?: throw DecodeError("damaged")
        if (!PictureRules.admits(d)) throw DecodeError("too_large")
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) modern(bytes, derivative, edge, pixels, out)
        else send(old(bytes, derivative, edge, pixels), out)
    }

    /** Lo que dice el decodificador, antes de que reserve nada. */
    private fun admit(width: Int, height: Int, derivative: Boolean) {
        val ok = if (derivative) Derivatives.admits(width, height, DerivativeKind.PREVIEW) else PictureRules.admits(Dimensions(width, height))
        if (!ok) throw DecodeError("too_large")
    }

    @RequiresApi(Build.VERSION_CODES.P)
    private fun modern(bytes: ByteArray, derivative: Boolean, edge: Int, pixels: Int, out: DecoderOutput) {
        // La orientación EXIF la aplica ImageDecoder.
        val image = ImageDecoder.decodeDrawable(ImageDecoder.createSource(java.nio.ByteBuffer.wrap(bytes))) { decoder, info, _ ->
            val w = info.size.width
            val h = info.size.height
            admit(w, h, derivative)
            if (derivative && info.isAnimated) throw DecodeError("damaged")
            val fit = PictureRules.fit(w, h, if (info.isAnimated) minOf(edge, FRAME_EDGE) else edge, pixels)
            if (fit.width < w || fit.height < h) decoder.setTargetSize(fit.width, fit.height)
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            decoder.setTargetColorSpace(ColorSpace.get(ColorSpace.Named.SRGB))
            // Lo que se pueda ver de un archivo a medias, como un navegador: que no se cortó por el camino ya consta.
            decoder.setOnPartialImageListener { true }
        }
        when (image) {
            is AnimatedImageDrawable -> play(image, out)
            is BitmapDrawable -> send(image.bitmap, out)
            else -> throw DecodeError("damaged")
        }
    }

    private fun old(bytes: ByteArray, derivative: Boolean, edge: Int, pixels: Int): Bitmap {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
        admit(bounds.outWidth, bounds.outHeight, derivative)
        val fit = PictureRules.fit(bounds.outWidth, bounds.outHeight, edge, pixels)
        val options = BitmapFactory.Options().apply {
            inSampleSize = 1
            while (bounds.outWidth / inSampleSize > fit.width || bounds.outHeight / inSampleSize > fit.height) inSampleSize *= 2
            inPreferredColorSpace = ColorSpace.get(ColorSpace.Named.SRGB)
        }
        val image = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: throw DecodeError("damaged")
        val turn = if (bounds.outMimeType == "image/jpeg") orientationOf(ByteArrayInputStream(bytes)) else null
        return if (turn == null) image else Bitmap.createBitmap(image, 0, 0, image.width, image.height, turn, true)
    }

    private fun send(image: Bitmap, out: DecoderOutput) {
        out.head(image.width, image.height, false)
        write(image, out)
    }

    private fun write(image: Bitmap, out: DecoderOutput) =
        out.pixels(image.width, image.height) { y, rows, colors -> image.getPixels(colors, 0, image.width, 0, y, image.width, rows) }

    /** Fotograma a fotograma, cada uno a su hora, hasta que se acaba o nadie lee. */
    @RequiresApi(Build.VERSION_CODES.P)
    private fun play(image: AnimatedImageDrawable, out: DecoderOutput) {
        val w = image.intrinsicWidth
        val h = image.intrinsicHeight
        var next = 0L
        // En un lienzo de software, cada dibujo avanza la animación y pide el siguiente por aquí.
        val clock = object : Drawable.Callback {
            override fun invalidateDrawable(who: Drawable) = Unit
            override fun scheduleDrawable(who: Drawable, what: Runnable, at: Long) {
                next = at
            }
            override fun unscheduleDrawable(who: Drawable, what: Runnable) = Unit
        }
        val frame = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
        val canvas = Canvas(frame)
        image.setBounds(0, 0, w, h)
        image.callback = clock
        image.start()
        out.head(w, h, true)
        while (true) {
            next = 0
            frame.eraseColor(Color.TRANSPARENT)
            image.draw(canvas)
            write(frame, out)
            if (next == 0L) return out.more(false)
            SystemClock.sleep((next - SystemClock.uptimeMillis()).coerceIn(MIN_FRAME_MS, DecoderWire.MAX_FRAME_MS))
            out.more(true)
        }
    }

    // --- PDF -------------------------------------------------------------------------------

    private fun open(file: ParcelFileDescriptor, out: DecoderOutput) {
        val p = try {
            PdfRenderer(file)
        } catch (_: SecurityException) {
            throw DecodeError("password")
        }
        pdf = p
        if (p.pageCount < 1) throw DecodeError("damaged")
        p.openPage(0).use { out.pdf(p.pageCount, it.width, it.height) }
    }

    private fun page(index: Int, width: Int, edge: Int, pixels: Int, out: DecoderOutput) {
        val p = pdf ?: throw DecodeError("damaged")
        p.openPage(index).use { page ->
            if (page.width < 1 || page.height < 1) throw DecodeError("damaged")
            val size = pageSize(page.width, page.height, width, edge, pixels)
            val image = Bitmap.createBitmap(size.width, size.height, Bitmap.Config.ARGB_8888)
            image.eraseColor(Color.WHITE)
            page.render(image, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
            send(image, out)
        }
    }

    private companion object {
        const val FRAME_EDGE = 1024
        const val MIN_FRAME_MS = 16L
    }
}

/** Una página de [w] × [h] puntos con [width] píxeles de ancho, o los que quepan. */
internal fun pageSize(w: Int, h: Int, width: Int, edge: Int, pixels: Int): Dimensions {
    val scale = minOf(width.toDouble() / w, edge.toDouble() / maxOf(w, h), Math.sqrt(pixels.toDouble() / (w.toDouble() * h)))
    return Dimensions(maxOf(1, (w * scale).toInt()), maxOf(1, (h * scale).toInt()))
}
