package io.github.marcosalcaraz.fersdrive.files

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.os.Build
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.explorer.Derivatives
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.IOException
import java.nio.ByteBuffer

/** Decodifica miniaturas ya comprobadas; el decodificador tiene que estar de acuerdo en lo que miden. */
object ThumbDecoder {
    private val slots = Semaphore(2)

    private class Refused : RuntimeException()

    /** null si no es lo que se esperaba: se queda el icono. */
    suspend fun decode(image: ByteArray): Bitmap? = slots.withPermit {
        withContext(Dispatchers.Default) {
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) modern(image) else old(image)
            } catch (_: IOException) {
                null
            } catch (_: RuntimeException) {
                null
            } catch (_: OutOfMemoryError) {
                null
            }
        }
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.P)
    private fun modern(image: ByteArray): Bitmap =
        ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(image))) { _, info, _ ->
            // Se llama con la cabecera leída y antes de reservar la imagen.
            if (info.isAnimated || !Derivatives.admits(info.size.width, info.size.height, DerivativeKind.THUMB)) throw Refused()
        }

    private fun old(image: ByteArray): Bitmap? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(image, 0, image.size, bounds)
        if (!Derivatives.admits(bounds.outWidth, bounds.outHeight, DerivativeKind.THUMB)) return null
        return BitmapFactory.decodeByteArray(image, 0, image.size)
    }
}
