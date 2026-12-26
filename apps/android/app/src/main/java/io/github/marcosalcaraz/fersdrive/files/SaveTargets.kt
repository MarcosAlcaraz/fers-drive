package io.github.marcosalcaraz.fersdrive.files

import android.content.ContentValues
import android.content.Context
import android.media.MediaScannerConnection
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.provider.MediaStore
import androidx.annotation.RequiresApi
import androidx.core.content.FileProvider
import io.github.marcosalcaraz.fersdrive.core.FileNames
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.io.OutputStream

/** Destino de un archivo descifrado que manda la web (`save.*`). */
interface SaveTarget {
    val displayName: String
    fun open(): OutputStream

    /** Deja el archivo visible y devuelve su URI (content://) para abrirlo o compartirlo. */
    fun commit(): Uri

    /** Borra lo escrito. */
    fun abort()
}

object SaveTargets {
    /** Carpetas de guardados de la caché en curso: la purga no las toca. */
    private val active = java.util.concurrent.ConcurrentHashMap.newKeySet<String>()

    /** Margen de espacio libre que se respeta además del tamaño del archivo. */
    private const val SPACE_MARGIN = 64L * 1024 * 1024

    /** Carpeta de la caché con los archivos para «Abrir con» y «Compartir» (ver file_paths.xml). */
    fun sharedDir(context: Context) = File(context.cacheDir, "shared")

    fun hasSpace(dir: File, size: Long): Boolean = dir.usableSpace >= size + SPACE_MARGIN

    fun cache(context: Context, handle: String, name: String): SaveTarget = CacheTarget(context, handle, name)

    fun download(context: Context, name: String, mime: String): SaveTarget =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) MediaStoreDownload(context, name, mime)
        else LegacyDownload(context, name, mime)

    /**
     * Crea un archivo nuevo en [dir] con ese nombre o, si ya existe, con «(1)» a «(999)». La creación
     * es exclusiva: dos guardados a la vez no acaban en el mismo archivo ni pisan uno que ya estaba.
     */
    @Throws(IOException::class)
    internal fun createNew(dir: File, name: String): File {
        val dot = name.lastIndexOf('.')
        val base = if (dot > 0) name.substring(0, dot) else name
        val ext = if (dot > 0) name.substring(dot) else ""
        for (n in 0..999) {
            val candidate = File(dir, if (n == 0) name else "$base ($n)$ext")
            if (candidate.createNewFile()) return candidate
        }
        throw IOException("names")
    }

    /** Borra los archivos temporales (todos, o los más antiguos que `olderThanMs`). */
    fun purgeShared(context: Context, olderThanMs: Long = 0) {
        val dir = sharedDir(context)
        val limit = System.currentTimeMillis() - olderThanMs
        dir.listFiles()?.forEach { sub ->
            if (sub.name in active) return@forEach
            if (olderThanMs == 0L || sub.lastModified() < limit) sub.deleteRecursively()
        }
    }

    private class CacheTarget(private val context: Context, private val handle: String, name: String) : SaveTarget {
        override val displayName = FileNames.sanitize(name)
        private val dir = File(sharedDir(context), handle)
        private val file = File(dir, displayName)

        override fun open(): OutputStream {
            active += handle
            if (!dir.mkdirs() && !dir.isDirectory) throw IOException("mkdir")
            // El nombre ya está saneado: no puede salir de la carpeta del handle.
            if (file.canonicalFile.parentFile != dir.canonicalFile) throw IOException("path")
            return FileOutputStream(file)
        }

        override fun commit(): Uri {
            // Los 10 minutos de vida cuentan desde que está completo.
            dir.setLastModified(System.currentTimeMillis())
            active -= handle
            return FileProvider.getUriForFile(context, "${context.packageName}.files", file)
        }

        override fun abort() {
            active -= handle
            dir.deleteRecursively()
        }
    }

    @RequiresApi(Build.VERSION_CODES.Q)
    private class MediaStoreDownload(private val context: Context, name: String, private val mime: String) :
        SaveTarget {
        override val displayName = FileNames.sanitize(name)
        private var uri: Uri? = null

        override fun open(): OutputStream {
            val values = ContentValues().apply {
                put(MediaStore.Downloads.DISPLAY_NAME, displayName)
                put(MediaStore.Downloads.MIME_TYPE, mime)
                put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS)
                put(MediaStore.Downloads.IS_PENDING, 1)
            }
            val resolver = context.contentResolver
            val created = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values)
                ?: throw IOException("insert")
            uri = created
            return resolver.openOutputStream(created, "w") ?: throw IOException("open")
        }

        override fun commit(): Uri {
            val u = uri ?: throw IOException("not_open")
            val values = ContentValues().apply { put(MediaStore.Downloads.IS_PENDING, 0) }
            context.contentResolver.update(u, values, null, null)
            return u
        }

        override fun abort() {
            uri?.let {
                try {
                    context.contentResolver.delete(it, null, null)
                } catch (_: Exception) {
                }
            }
        }
    }

    /** Android 8-9: archivo en la carpeta pública de Descargas (con WRITE_EXTERNAL_STORAGE). */
    private class LegacyDownload(private val context: Context, name: String, private val mime: String) :
        SaveTarget {
        override var displayName = FileNames.sanitize(name)
            private set
        private var file: File? = null

        @Suppress("DEPRECATION")
        override fun open(): OutputStream {
            val dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)
            if (!dir.mkdirs() && !dir.isDirectory) throw IOException("mkdir")
            val created = createNew(dir, displayName)
            displayName = created.name
            file = created
            return FileOutputStream(created)
        }

        override fun commit(): Uri {
            val f = file ?: throw IOException("not_open")
            MediaScannerConnection.scanFile(context, arrayOf(f.absolutePath), arrayOf(mime), null)
            return Uri.fromFile(f)
        }

        override fun abort() {
            file?.delete()
        }
    }
}
