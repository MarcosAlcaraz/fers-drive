// Con la clase del sistema basta para leer la orientación.
@file:SuppressLint("ExifInterface")

package io.github.marcosalcaraz.fersdrive.files

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ColorSpace
import android.graphics.Matrix
import android.media.ExifInterface
import android.os.Build
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.explorer.Derivatives
import java.io.ByteArrayOutputStream
import java.io.InputStream

/** Miniatura y vista previa de una foto del teléfono, dibujadas de nuevo: sin EXIF ni ubicación. */
object PhotoRenderer {
    /** null si no se puede decodificar dentro de los topes. Bloquea. */
    fun render(open: () -> InputStream): Map<DerivativeKind, ByteArray>? = try {
        draw(open)
    } catch (_: OutOfMemoryError) {
        // Lo hará la web.
        null
    }

    private fun draw(open: () -> InputStream): Map<DerivativeKind, ByteArray>? {
        val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        open().use { BitmapFactory.decodeStream(it, null, bounds) }
        val sample = Derivatives.sampleFor(bounds.outWidth, bounds.outHeight) ?: return null
        // En los demás formatos la orientación ya la aplica el decodificador.
        val turn = if (bounds.outMimeType == "image/jpeg") open().use(::orientation) else null
        val options = BitmapFactory.Options().apply {
            inSampleSize = sample
            inPreferredColorSpace = ColorSpace.get(ColorSpace.Named.SRGB)
        }
        var image = open().use { BitmapFactory.decodeStream(it, null, options) } ?: return null
        try {
            if (turn != null) image = image.replacedBy(Bitmap.createBitmap(image, 0, 0, image.width, image.height, turn, true))
            val out = LinkedHashMap<DerivativeKind, ByteArray>()
            for (kind in listOf(DerivativeKind.PREVIEW, DerivativeKind.THUMB)) {
                val size = Derivatives.fit(image.width, image.height, kind)
                // A mitades: reducir de golpe deja dientes.
                while (image.width / 2 >= size.width && image.height / 2 >= size.height && image.width > 1 && image.height > 1) {
                    image = image.replacedBy(Bitmap.createScaledBitmap(image, image.width / 2, image.height / 2, true))
                }
                image = image.replacedBy(Bitmap.createScaledBitmap(image, size.width, size.height, true))
                out[kind] = encode(image, kind) ?: return null
            }
            return out
        } finally {
            image.recycle()
        }
    }

    private fun Bitmap.replacedBy(next: Bitmap): Bitmap {
        if (next !== this) recycle()
        return next
    }

    private fun encode(image: Bitmap, kind: DerivativeKind): ByteArray? {
        @Suppress("DEPRECATION")
        val format = if (Build.VERSION.SDK_INT >= 30) Bitmap.CompressFormat.WEBP_LOSSY else Bitmap.CompressFormat.WEBP
        for (quality in Derivatives.QUALITIES) {
            val out = ByteArrayOutputStream()
            if (!image.compress(format, quality, out)) return null
            if (out.size() <= Derivatives.maxBytes(kind)) return out.toByteArray()
        }
        return null
    }

    /** Con la clase del sistema basta: solo se lee una etiqueta, de un archivo del propio teléfono. */
    private fun orientation(input: InputStream): Matrix? {
        val m = Matrix()
        when (ExifInterface(input).getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL)) {
            ExifInterface.ORIENTATION_FLIP_HORIZONTAL -> m.setScale(-1f, 1f)
            ExifInterface.ORIENTATION_ROTATE_180 -> m.setRotate(180f)
            ExifInterface.ORIENTATION_FLIP_VERTICAL -> m.setScale(1f, -1f)
            ExifInterface.ORIENTATION_TRANSPOSE -> {
                m.setRotate(90f)
                m.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_90 -> m.setRotate(90f)
            ExifInterface.ORIENTATION_TRANSVERSE -> {
                m.setRotate(-90f)
                m.postScale(-1f, 1f)
            }
            ExifInterface.ORIENTATION_ROTATE_270 -> m.setRotate(-90f)
            else -> return null
        }
        return m
    }
}
