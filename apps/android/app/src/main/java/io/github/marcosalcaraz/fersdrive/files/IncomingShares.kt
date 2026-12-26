package io.github.marcosalcaraz.fersdrive.files

import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.OpenableColumns
import androidx.core.content.IntentCompat
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.security.SecureRandom

/**
 * Archivos que otras apps comparten con Fer's Drive (ACTION_SEND / ACTION_SEND_MULTIPLE). Cada
 * lote tiene un id y cada archivo un token aleatorio de un solo lote; la web los lee por trozos
 * (`incoming.read`) y libera el lote con `incoming.done`. El permiso sobre las URI dura lo que la
 * actividad que recibió el intent: se guardan las URI mientras el lote siga vivo.
 */
class IncomingShares(private val context: Context) {
    class SharedFile(
        val token: String,
        val name: String,
        val mime: String,
        val size: Long,
        val uri: Uri?,
        val bytes: ByteArray?,
    ) {
        override fun toString() = "SharedFile(token=$token)"
    }

    class Batch(val id: String, val files: List<SharedFile>, val truncated: Boolean) {
        @Volatile var accountId: String? = null
        @Volatile var delivered = false

        /** Quizá lo suba el explorador nativo: a la web, todavía no. */
        @Volatile var routing = false
        /** La web ya leyó algo de este lote (o lo liberó): no se le vuelve a mandar. */
        @Volatile var acknowledged = false
    }

    private class OpenStream(val token: String, val input: InputStream, var position: Long)

    private val random = SecureRandom()
    private val batches = LinkedHashMap<String, Batch>()
    private var stream: OpenStream? = null

    companion object {
        const val MAX_FILES = 200
        const val MAX_BATCHES = 4
        const val MAX_TEXT = 1 shl 20
        /** Contar bytes a mano (proveedor sin tamaño): como mucho esto y este tiempo. */
        const val MAX_COUNT_BYTES = 4L shl 30
        const val MAX_COUNT_MS = 15_000L

        /**
         * Lee hasta `length` bytes de `input` (que está en `position`) sin pasar del tamaño
         * declarado. Al llegar a `size` comprueba que no queda nada más: un proveedor que declara
         * menos de lo que tiene (o más) da `size_mismatch` en vez de un archivo truncado.
         */
        fun readChunk(input: InputStream, position: Long, size: Long, length: Int): Pair<ByteArray, Boolean> {
            val want = minOf(length.toLong(), size - position).toInt()
            val buf = ByteArray(want)
            var filled = 0
            while (filled < want) {
                val n = input.read(buf, filled, want - filled)
                if (n < 0) throw ReadError("size_mismatch")
                filled += n
            }
            val eof = position + filled >= size
            if (eof && input.read() >= 0) throw ReadError("size_mismatch")
            return buf to eof
        }
    }

    private fun randomId(bytes: Int): String {
        val b = ByteArray(bytes)
        random.nextBytes(b)
        return b.joinToString("") { "%02x".format(it) }
    }

    /** Lee un intent de compartir (en un hilo de E/S). null si no trae nada utilizable. */
    fun fromIntent(intent: Intent): Batch? {
        val uris = when (intent.action) {
            Intent.ACTION_SEND -> listOfNotNull(
                IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java),
            )
            Intent.ACTION_SEND_MULTIPLE ->
                IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)
                    ?.filterNotNull().orEmpty()
            else -> return null
        }.filter {
            // Nunca nuestros propios archivos de «Compartir» de vuelta hacia la app.
            it.scheme == ContentResolver.SCHEME_CONTENT && it.authority != "${context.packageName}.files"
        }.distinct()
        val files = ArrayList<SharedFile>()
        for (uri in uris.take(MAX_FILES)) describe(uri)?.let(files::add)
        if (files.isEmpty()) {
            val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()
            if (!text.isNullOrEmpty()) {
                val bytes = text.toByteArray(Charsets.UTF_8).let { if (it.size > MAX_TEXT) it.copyOf(MAX_TEXT) else it }
                val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)?.take(80)?.ifBlank { null }
                files += SharedFile(randomId(16), "${subject ?: "texto"}.txt", "text/plain", bytes.size.toLong(), null, bytes)
            }
        }
        if (files.isEmpty()) return null
        return Batch(randomId(16), files, uris.size > MAX_FILES)
    }

    private fun describe(uri: Uri): SharedFile? {
        val resolver = context.contentResolver
        var name: String? = null
        var size = -1L
        try {
            resolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { c ->
                if (c.moveToFirst()) {
                    val ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    val si = c.getColumnIndex(OpenableColumns.SIZE)
                    if (ni >= 0 && !c.isNull(ni)) name = c.getString(ni)
                    if (si >= 0 && !c.isNull(si)) size = c.getLong(si)
                }
            }
        } catch (_: Exception) {
            // Sin metadatos: se intenta igualmente.
        }
        // La longitud del descriptor, si se conoce, manda; si contradice a SIZE, no se acepta.
        val fdLength = try {
            resolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: -1L
        } catch (_: Exception) {
            -1L
        }
        if (fdLength >= 0) {
            if (size >= 0 && size != fdLength) return null
            size = fdLength
        }
        if (size < 0) size = countBytes(uri) ?: return null
        val mime = resolver.getType(uri)?.takeIf { it.length <= BridgeProtocol.MAX_MIME && '/' in it }
            ?: "application/octet-stream"
        val cleanName = (name ?: uri.lastPathSegment ?: "archivo")
            .replace(Regex("[\\u0000-\\u001f\\u007f]"), "").take(BridgeProtocol.MAX_NAME).ifBlank { "archivo" }
        return SharedFile(randomId(16), cleanName, mime, size, uri, null)
    }

    private fun countBytes(uri: Uri): Long? = try {
        context.contentResolver.openInputStream(uri)?.use { input ->
            val buf = ByteArray(64 * 1024)
            var total = 0L
            val deadline = System.currentTimeMillis() + MAX_COUNT_MS
            while (true) {
                val n = input.read(buf)
                if (n < 0) break
                total += n
                if (total > MAX_COUNT_BYTES || System.currentTimeMillis() > deadline) return null
            }
            total
        }
    } catch (_: Exception) {
        null
    }

    @Synchronized
    fun add(batch: Batch) {
        while (batches.size >= MAX_BATCHES) release(batches.keys.first())
        batches[batch.id] = batch
    }

    @Synchronized
    fun pendingFor(accountId: String): List<Batch> = batches.values.filter { it.accountId == accountId }

    /** Lotes de la cuenta que la web aún no ha empezado a leer. */
    @Synchronized
    fun unacknowledgedFor(accountId: String): List<Batch> =
        batches.values.filter { it.accountId == accountId && !it.acknowledged && !it.routing }

    @Synchronized
    fun unassigned(): List<Batch> = batches.values.filter { it.accountId == null }

    @Synchronized
    fun release(batchId: String) {
        val b = batches.remove(batchId) ?: return
        if (stream != null && b.files.any { it.token == stream?.token }) closeStream()
    }

    /** Libera un lote solo si es de esa cuenta. */
    @Synchronized
    fun releaseFor(accountId: String, batchId: String) {
        if (batches[batchId]?.accountId == accountId) release(batchId)
    }

    @Synchronized
    fun releaseAccount(accountId: String) {
        batches.values.filter { it.accountId == accountId }.map { it.id }.forEach(::release)
    }

    fun eventPayload(batch: Batch): JSONObject = JSONObject()
        .put("batch", batch.id)
        .put(
            "files",
            JSONArray(
                batch.files.map {
                    JSONObject().put("token", it.token).put("name", it.name).put("mime", it.mime).put("size", it.size)
                },
            ),
        )

    class ReadError(val code: String) : Exception(code)

    /** Lee hasta `length` bytes desde `offset` del archivo del token (de una cuenta concreta). */
    @Synchronized
    fun read(accountId: String, token: String, offset: Long, length: Int): Pair<ByteArray, Boolean> {
        val batch = batches.values.filter { it.accountId == accountId }
            .firstOrNull { b -> b.files.any { it.token == token } }
            ?: throw ReadError("unknown_token")
        val file = batch.files.first { it.token == token }
        batch.acknowledged = true
        if (offset > file.size) throw ReadError("invalid_offset")
        val current = stream
        val input: OpenStream = if (current != null && current.token == token && current.position == offset) {
            current
        } else {
            closeStream()
            val opened = open(file) ?: throw ReadError("read_failed")
            var skipped = 0L
            while (skipped < offset) {
                val n = opened.skip(offset - skipped)
                if (n <= 0) {
                    if (opened.read() < 0) break
                    skipped++
                } else {
                    skipped += n
                }
            }
            if (skipped != offset) {
                opened.close()
                throw ReadError("size_mismatch")
            }
            OpenStream(token, opened, offset).also { stream = it }
        }
        val result = try {
            readChunk(input.input, input.position, file.size, length)
        } catch (e: ReadError) {
            closeStream()
            throw e
        } catch (_: IOException) {
            closeStream()
            throw ReadError("read_failed")
        }
        input.position += result.first.size
        if (result.second) closeStream()
        return result
    }

    private fun open(file: SharedFile): InputStream? = when {
        file.bytes != null -> ByteArrayInputStream(file.bytes)
        file.uri != null -> try {
            context.contentResolver.openInputStream(file.uri)
        } catch (_: Exception) {
            null
        }
        else -> null
    }

    private fun closeStream() {
        try {
            stream?.input?.close()
        } catch (_: IOException) {
        }
        stream = null
    }
}
