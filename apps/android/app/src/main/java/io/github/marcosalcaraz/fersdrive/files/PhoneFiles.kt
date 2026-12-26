package io.github.marcosalcaraz.fersdrive.files

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.MediaStore
import android.provider.OpenableColumns
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol
import io.github.marcosalcaraz.fersdrive.explorer.Gathered
import io.github.marcosalcaraz.fersdrive.explorer.Picked
import io.github.marcosalcaraz.fersdrive.explorer.SourceError
import io.github.marcosalcaraz.fersdrive.explorer.SourceInfo
import io.github.marcosalcaraz.fersdrive.explorer.SourceReader
import io.github.marcosalcaraz.fersdrive.explorer.UploadSource
import io.github.marcosalcaraz.fersdrive.login.LoginError
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer

/** Archivos del teléfono que sube el explorador nativo. Todo bloquea: fuera del hilo principal. */
class PhoneFiles(private val context: Context) {
    private val resolver: ContentResolver get() = context.contentResolver

    /** Una URI de otra app; con [lasting], el permiso sobrevive a que se cierre esta. */
    inner class UriSource(private val uri: Uri, private val lasting: Boolean) : UploadSource {
        override val ref get() = if (lasting) uri.toString() else null

        /** Tamaño contado a mano: solo hace falta una vez. */
        private var counted = -1L

        override fun info(): SourceInfo = guarded {
            var name: String? = null
            var size = -1L
            var mtime: Long? = null
            // Sin proyección: un proveedor puede no conocer alguna columna y fallar.
            (resolver.query(uri, null, null, null, null) ?: throw SourceError("source_gone")).use { c ->
                if (!c.moveToFirst()) throw SourceError("source_gone")
                fun column(key: String) = c.getColumnIndex(key).takeIf { it >= 0 && !c.isNull(it) }
                name = column(OpenableColumns.DISPLAY_NAME)?.let(c::getString)
                size = column(OpenableColumns.SIZE)?.let(c::getLong) ?: -1
                mtime = column(Document.COLUMN_LAST_MODIFIED)?.let(c::getLong)
                    ?: column(MediaStore.MediaColumns.DATE_MODIFIED)?.let { c.getLong(it) * 1000 }
            }
            if (size < 0) size = resolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: throw SourceError("source_gone")
            if (size < 0) {
                if (counted < 0) counted = count()
                size = counted
            }
            SourceInfo(cleanName(name ?: uri.lastPathSegment), size, mtime?.takeIf { it > 0 })
        }

        private fun count(): Long = (resolver.openInputStream(uri) ?: throw SourceError("source_gone")).use { input ->
            val buf = ByteArray(64 * 1024)
            val deadline = System.nanoTime() + IncomingShares.MAX_COUNT_MS * 1_000_000
            var total = 0L
            var n = input.read(buf)
            while (n >= 0) {
                total += n
                if (total > IncomingShares.MAX_COUNT_BYTES || System.nanoTime() > deadline) throw SourceError("source_gone")
                n = input.read(buf)
            }
            total
        }

        override fun open(): SourceReader = guarded {
            val file = try {
                resolver.openFileDescriptor(uri, "r")
            } catch (_: IOException) {
                null
            }
            if (file != null && file.statSize >= 0) FileReader(file)
            else {
                file?.close()
                StreamReader { resolver.openInputStream(uri) ?: throw SourceError("source_gone") }
            }
        }
    }

    /** Texto compartido por otra app: solo en memoria. */
    class BytesSource(private val name: String, private val bytes: ByteArray) : UploadSource {
        private val created = System.currentTimeMillis()
        override val ref: String? get() = null
        override fun info() = SourceInfo(name, bytes.size.toLong(), created)
        override fun open() = StreamReader { bytes.inputStream() }
    }

    fun source(ref: String): UploadSource = UriSource(Uri.parse(ref), lasting = true)

    private fun picked(uri: Uri, lasting: Boolean): Picked? = try {
        val source = UriSource(uri, lasting)
        Picked(source, source.info(), mimeOf(guarded { resolver.getType(uri) }))
    } catch (_: SourceError) {
        null
    }

    /** Lo elegido con el selector de archivos. */
    fun documents(uris: List<Uri>): Gathered {
        val all = uris.distinct()
        val out = all.mapNotNull { picked(it, keep(it)) }
        return Gathered(out, all.size - out.size)
    }

    fun shared(batch: IncomingShares.Batch): List<Picked> = batch.files.mapNotNull { f ->
        if (f.uri != null) picked(f.uri, false)
        else f.bytes?.let { BytesSource(f.name, it) }?.let { Picked(it, it.info(), f.mime) }
    }

    /** Todos los archivos de una carpeta elegida, con su ruta desde ella (incluida). */
    fun folder(tree: Uri): Gathered {
        val lasting = keep(tree)
        val out = ArrayList<Picked>()
        var skipped = 0
        val seen = HashSet<String>()
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val rootName = guarded {
            resolver.query(
                DocumentsContract.buildDocumentUriUsingTree(tree, rootId), arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null,
            )?.use { if (it.moveToFirst()) it.getString(0) else null }
        }
        val pending = ArrayDeque(listOf(rootId to listOf(cleanName(rootName))))
        while (pending.isNotEmpty()) {
            val (id, dirs) = pending.removeFirst()
            if (!seen.add(id)) continue
            if (dirs.size > MAX_DEPTH) throw LoginError("too_deep")
            guarded {
                val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
                (resolver.query(children, COLUMNS, null, null, null) ?: throw SourceError("source_gone")).use { c ->
                    while (c.moveToNext()) {
                        val child = c.getString(0)
                        val name = cleanName(c.getString(1))
                        if (c.getString(2) == Document.MIME_TYPE_DIR) pending += child to dirs + name
                        else {
                            if (c.getInt(5) and Document.FLAG_VIRTUAL_DOCUMENT != 0) {
                                skipped++
                                continue
                            }
                            val source = UriSource(DocumentsContract.buildDocumentUriUsingTree(tree, child), lasting)
                            val size = if (c.isNull(3)) -1 else c.getLong(3)
                            val mtime = if (c.isNull(4)) null else c.getLong(4).takeIf { it > 0 }
                            val info = if (size >= 0) SourceInfo(name, size, mtime) else source.info()
                            out += Picked(source, info, mimeOf(c.getString(2)), dirs)
                        }
                        if (out.size > MAX_FILES || pending.size > MAX_FILES) throw LoginError("too_many_files")
                    }
                }
            }
        }
        return Gathered(out, skipped)
    }

    // --- Permisos que sobreviven a la app --------------------------------------------------

    /** Guarda el permiso de lectura. Android retira los más antiguos si hay demasiados: se deja margen. */
    private fun keep(uri: Uri): Boolean {
        val held = resolver.persistedUriPermissions
        if (held.any { it.uri == uri && it.isReadPermission }) return true
        if (held.size >= MAX_PERMISSIONS) return false
        return try {
            resolver.takePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
            true
        } catch (_: SecurityException) {
            false
        }
    }

    /** Suelta el permiso de [ref] si ninguna de [inUse] lo necesita. */
    fun release(ref: String, inUse: Set<String>) {
        val grant = grantOf(ref)
        if (inUse.any { grantOf(it) == grant }) return
        drop(grant)
    }

    fun releaseAll() = resolver.persistedUriPermissions.forEach { drop(it.uri) }

    private fun drop(uri: Uri) = try {
        resolver.releasePersistableUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION)
    } catch (_: SecurityException) {
        // Ya no estaba.
    }

    /** De un archivo dentro de una carpeta elegida, el permiso es el de la carpeta. */
    private fun grantOf(ref: String): Uri {
        val uri = Uri.parse(ref)
        return if (DocumentsContract.isTreeUri(uri)) {
            DocumentsContract.buildTreeDocumentUri(uri.authority, DocumentsContract.getTreeDocumentId(uri))
        } else uri
    }

    companion object {
        const val MAX_FILES = 10_000
        const val MAX_DEPTH = 64

        /** Android 8-10 guarda 128 por app. */
        const val MAX_PERMISSIONS = 100
        private val COLUMNS = arrayOf(
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE,
            Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_FLAGS,
        )

        private fun mimeOf(type: String?) = type?.takeIf { it.length <= BridgeProtocol.MAX_MIME && '/' in it }

        fun cleanName(name: String?): String = (name ?: "")
            .replace(Regex("[\\u0000-\\u001f\\u007f]"), "").take(BridgeProtocol.MAX_NAME).ifBlank { "archivo" }

        /** Un proveedor de otra app puede lanzar cualquier cosa. */
        private fun <T> guarded(block: () -> T): T = try {
            block()
        } catch (e: SourceError) {
            throw e
        } catch (e: LoginError) {
            throw e
        } catch (_: Exception) {
            throw SourceError("source_gone")
        }
    }

    private class FileReader(private val file: ParcelFileDescriptor) : SourceReader {
        private val channel = ParcelFileDescriptor.AutoCloseInputStream(file).channel

        override fun read(at: Long, into: ByteArray, length: Int) = guarded {
            val buf = ByteBuffer.wrap(into, 0, length)
            while (buf.hasRemaining()) {
                if (channel.read(buf, at + buf.position()) < 0) throw SourceError("source_changed")
            }
        }

        override fun endsAt(size: Long) = guarded { channel.size() == size }
        override fun close() = channel.close()
    }

    /** Sin acceso aleatorio: se avanza, y para volver atrás se abre de nuevo. */
    class StreamReader(private val open: () -> InputStream) : SourceReader {
        private var input: InputStream? = null
        private var position = 0L

        override fun read(at: Long, into: ByteArray, length: Int) = guarded {
            val s = seek(at)
            var done = 0
            while (done < length) {
                val n = s.read(into, done, length - done)
                if (n < 0) throw SourceError("source_changed")
                done += n
            }
            position += done
        }

        override fun endsAt(size: Long) = guarded { seek(size).read() < 0 }

        private fun seek(at: Long): InputStream {
            var s = input
            if (s == null || at < position) {
                close()
                s = open().also { input = it }
                position = 0
            }
            while (position < at) {
                val n = s.skip(at - position)
                if (n > 0) position += n
                else if (s.read() >= 0) position++
                else throw SourceError("source_changed")
            }
            return s
        }

        override fun close() {
            try {
                input?.close()
            } catch (_: IOException) {
            }
            input = null
        }
    }
}
