package io.github.marcosalcaraz.fersdrive.files

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.CancellationSignal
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
import io.github.marcosalcaraz.fersdrive.explorer.Watch
import io.github.marcosalcaraz.fersdrive.login.LoginError
import java.io.IOException
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.channels.FileChannel

/** Archivos del teléfono que sube el explorador nativo. Todo bloquea: fuera del hilo principal y con [Watch]. */
class PhoneFiles(private val context: Context) {
    private val resolver: ContentResolver get() = context.contentResolver

    val grants = Grants(
        object : GrantStore {
            override fun held() = resolver.persistedUriPermissions.filter { it.isReadPermission }.mapTo(HashSet()) { it.uri.toString() }
            override fun take(uri: String) = change { resolver.takePersistableUriPermission(Uri.parse(uri), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            override fun drop(uri: String) {
                change { resolver.releasePersistableUriPermission(Uri.parse(uri), Intent.FLAG_GRANT_READ_URI_PERMISSION) }
            }
        },
        ::grantOf,
    )

    private fun change(block: () -> Unit): Boolean = try {
        block()
        true
    } catch (_: SecurityException) {
        false
    }

    /** Con lo que cortar una petición a otra app. */
    private fun <T> cancellable(w: Watch, block: (CancellationSignal) -> T): T {
        val signal = CancellationSignal()
        val stop = w.hold(AutoCloseable { signal.cancel() })
        try {
            val result = block(signal)
            try {
                w.tick()
            } catch (e: SourceError) {
                (result as? AutoCloseable)?.close()
                throw e
            }
            return result
        } finally {
            w.drop(stop)
        }
    }

    private fun stream(uri: Uri, w: Watch): InputStream = cancellable(w) { signal ->
        resolver.openAssetFileDescriptor(uri, "r", signal)?.createInputStream() ?: throw SourceError("source_gone")
    }

    /** Una URI de otra app; con [lasting], el permiso sobrevive a que se cierre esta. */
    inner class UriSource(private val uri: Uri, private val lasting: Boolean) : UploadSource {
        override val ref get() = if (lasting) uri.toString() else null

        /** Tamaño contado a mano: solo hace falta una vez. */
        private var counted = -1L

        override fun info(w: Watch): SourceInfo = guarded {
            var name: String? = null
            var size = -1L
            var mtime: Long? = null
            // Sin proyección: un proveedor puede no conocer alguna columna y fallar.
            (cancellable(w) { resolver.query(uri, null, null, null, null, it) } ?: throw SourceError("source_gone")).use { c ->
                if (!c.moveToFirst()) throw SourceError("source_gone")
                fun column(key: String) = c.getColumnIndex(key).takeIf { it >= 0 && !c.isNull(it) }
                name = column(OpenableColumns.DISPLAY_NAME)?.let(c::getString)
                size = column(OpenableColumns.SIZE)?.let(c::getLong) ?: -1
                mtime = column(Document.COLUMN_LAST_MODIFIED)?.let(c::getLong)
                    ?: column(MediaStore.MediaColumns.DATE_MODIFIED)?.let { c.getLong(it) * 1000 }
            }
            if (size < 0) {
                size = cancellable(w) { resolver.openAssetFileDescriptor(uri, "r", it) }?.use { it.length } ?: throw SourceError("source_gone")
            }
            if (size < 0) {
                if (counted < 0) counted = StreamReader(w) { stream(uri, w) }.use { it.count(IncomingShares.MAX_COUNT_BYTES) }
                size = counted
            }
            SourceInfo(cleanName(name ?: uri.lastPathSegment), size, mtime?.takeIf { it > 0 })
        }

        override fun open(w: Watch): SourceReader = guarded {
            val file = try {
                cancellable(w) { resolver.openFileDescriptor(uri, "r", it) }
            } catch (_: IOException) {
                null
            }
            if (file != null && file.statSize >= 0) FileReader(ParcelFileDescriptor.AutoCloseInputStream(file).channel, w)
            else {
                file?.close()
                StreamReader(w) { stream(uri, w) }
            }
        }
    }

    /** Texto compartido por otra app: solo en memoria. */
    class BytesSource(private val name: String, private val bytes: ByteArray) : UploadSource {
        private val created = System.currentTimeMillis()
        override val ref: String? get() = null
        override fun info(w: Watch) = SourceInfo(name, bytes.size.toLong(), created)
        override fun open(w: Watch) = StreamReader(w) { bytes.inputStream() }
    }

    fun source(ref: String): UploadSource = UriSource(Uri.parse(ref), lasting = true)

    private fun picked(uri: Uri, lasting: Boolean, w: Watch): Picked? = try {
        val source = UriSource(uri, lasting)
        Picked(source, source.info(w), mimeOf(guarded { resolver.getType(uri) }))
    } catch (e: SourceError) {
        if (e.code == "source_stalled") throw e
        null
    }

    /** Lo elegido con el selector de archivos. */
    fun documents(uris: List<Uri>, w: Watch): Gathered = gather(uris) {
        w.tick()
        picked(it, grants.keep(it.toString()), w)
    }

    fun shared(batch: IncomingShares.Batch, w: Watch): List<Picked> = batch.files.mapNotNull { f ->
        w.tick()
        if (f.uri != null) picked(f.uri, false, w)
        else f.bytes?.let { BytesSource(f.name, it) }?.let { Picked(it, it.info(w), f.mime) }
    }

    /** Todos los archivos de una carpeta elegida, con su ruta desde ella (incluida). */
    fun folder(tree: Uri, w: Watch): Gathered {
        w.tick()
        val lasting = grants.keep(tree.toString())
        val out = ArrayList<Picked>()
        var skipped = 0
        val seen = HashSet<String>()
        val rootId = DocumentsContract.getTreeDocumentId(tree)
        val rootName = guarded {
            val root = DocumentsContract.buildDocumentUriUsingTree(tree, rootId)
            cancellable(w) { resolver.query(root, arrayOf(Document.COLUMN_DISPLAY_NAME), null, null, null, it) }?.use { if (it.moveToFirst()) it.getString(0) else null }
        }
        val pending = ArrayDeque(listOf(rootId to listOf(cleanName(rootName))))
        while (pending.isNotEmpty()) {
            val (id, dirs) = pending.removeFirst()
            if (!seen.add(id)) continue
            if (dirs.size > MAX_DEPTH) throw LoginError("too_deep")
            guarded {
                val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, id)
                (cancellable(w) { resolver.query(children, COLUMNS, null, null, null, it) } ?: throw SourceError("source_gone")).use { c ->
                    while (c.moveToNext()) {
                        w.tick()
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
                            val info = if (size >= 0) SourceInfo(name, size, mtime) else source.info(w)
                            out += Picked(source, info, mimeOf(c.getString(2)), dirs)
                        }
                        if (out.size > MAX_FILES || pending.size > MAX_FILES) throw LoginError("too_many_files")
                    }
                }
            }
        }
        return Gathered(out, skipped)
    }

    /** De un archivo dentro de una carpeta elegida, el permiso es el de la carpeta. */
    private fun grantOf(ref: String): String {
        val uri = Uri.parse(ref)
        return if (DocumentsContract.isTreeUri(uri)) {
            DocumentsContract.buildTreeDocumentUri(uri.authority, DocumentsContract.getTreeDocumentId(uri)).toString()
        } else ref
    }

    companion object {
        const val MAX_FILES = 10_000
        const val MAX_DEPTH = 64

        /** Un lector que devuelve nada tantas veces seguidas no va a dar más. */
        const val MAX_EMPTY = 1000
        private const val SKIP = 256L * 1024

        /** El tope, antes de pedir un permiso o consultar nada. */
        fun <U> gather(uris: List<U>, read: (U) -> Picked?): Gathered {
            val all = uris.distinct()
            if (all.size > MAX_FILES) throw LoginError("too_many_files")
            val out = all.mapNotNull(read)
            return Gathered(out, all.size - out.size)
        }

        /** Repite [read] hasta que dé algo; -1 al acabar el archivo. */
        private fun some(w: Watch, read: () -> Int): Int {
            repeat(MAX_EMPTY) {
                val n = read()
                if (n != 0) return n.also { w.tick() }
            }
            throw SourceError("source_stalled")
        }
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

    class FileReader(private val channel: FileChannel, private val w: Watch) : SourceReader {
        init {
            w.hold(channel)
        }

        override fun read(at: Long, into: ByteArray, length: Int) = guarded {
            val buf = ByteBuffer.wrap(into, 0, length)
            while (buf.hasRemaining()) {
                if (some(w) { channel.read(buf, at + buf.position()) } < 0) throw SourceError("source_changed")
            }
        }

        override fun endsAt(size: Long) = guarded { channel.size() == size }
        override fun close() {
            if (w.drop(channel)) channel.close()
        }
    }

    /** Sin acceso aleatorio: se avanza, y para volver atrás se abre de nuevo. */
    class StreamReader(private val w: Watch, private val open: () -> InputStream) : SourceReader {
        private var input: InputStream? = null
        private var position = 0L

        override fun read(at: Long, into: ByteArray, length: Int) = guarded {
            val s = seek(at)
            var done = 0
            while (done < length) {
                val n = some(w) { s.read(into, done, length - done) }
                if (n < 0) throw SourceError("source_changed")
                done += n
            }
            position += done
        }

        override fun endsAt(size: Long) = guarded { seek(size).read() < 0 }

        /** Bytes hasta el final. */
        fun count(max: Long): Long {
            val s = seek(0)
            val buf = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val n = some(w) { s.read(buf) }
                if (n < 0) return total
                total += n
                if (total > max) throw SourceError("source_gone")
            }
        }

        private fun seek(at: Long): InputStream {
            var s = input
            if (s == null || at < position) {
                close()
                s = w.hold(open())
                input = s
                position = 0
            }
            while (position < at) {
                // A tramos: saltar en una app en la nube puede ser bajarlo.
                val n = s.skip(minOf(at - position, SKIP))
                if (n > 0) position += n
                else if (s.read() >= 0) position++
                else throw SourceError("source_changed")
                w.tick()
            }
            return s
        }

        override fun close() {
            val s = input ?: return
            input = null
            if (!w.drop(s)) return
            try {
                s.close()
            } catch (_: IOException) {
            }
        }
    }
}
