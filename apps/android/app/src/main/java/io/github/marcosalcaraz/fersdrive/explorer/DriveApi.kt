package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CHUNK_OVERHEAD
import io.github.marcosalcaraz.fersdrive.crypto.HEADER_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.MAX_SAFE_INTEGER
import io.github.marcosalcaraz.fersdrive.login.FixedCookies
import io.github.marcosalcaraz.fersdrive.login.LoginApi
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginHttp
import io.github.marcosalcaraz.fersdrive.login.LoginTransport
import io.github.marcosalcaraz.fersdrive.login.b64
import io.github.marcosalcaraz.fersdrive.login.optStringOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.time.DateTimeException
import java.time.Instant

/** Cómo está envuelta la NK de un nodo; [OTHER] nunca se abre. */
enum class WrapKind { MASTER, PARENT, SEALED, OTHER }

/** Un nodo tal como lo sirve `/api/sync`, con tamaños ya acotados. Nada de esto es de fiar. */
class DriveNode(
    val id: Id,
    val parent: Id?,
    val folder: Boolean,
    val encMeta: ByteArray,
    val wrappedKey: ByteArray,
    val wrapKind: WrapKind,
    val epoch: Long,
    val version: Id?,
    val cipherBytes: Long,
    val starred: Boolean,
    val shared: Boolean,
    val trashed: Boolean,
    val updatedAt: Long,
    val changeSeq: Long,
) {
    /** Mismo tramo del camino de claves: lo abierto con uno vale para el otro. */
    fun sameKeyPath(o: DriveNode): Boolean = this === o ||
        id == o.id && parent == o.parent && folder == o.folder && wrapKind == o.wrapKind && epoch == o.epoch &&
        wrappedKey.contentEquals(o.wrappedKey)
}

class SyncPage(
    val nodes: List<DriveNode>,
    val tombstones: List<Pair<Id, Long>>,
    val nextSince: Long,
    val hasMore: Boolean,
    val prefsVersion: Long,
)

class DriveVersion(
    val id: Id,
    val blobId: Id,
    val wrappedCvk: ByteArray,
    val encVmeta: ByteArray,
    val chunkLog2: Int,
    val cipherSize: Long,
)

/** Contenido cifrado de una versión, desde el byte pedido. */
interface BlobResponse {
    val input: InputStream

    /** Corta la conexión; se puede llamar desde otro hilo. */
    fun close()
}

/** Peticiones con la sesión que se fijó al abrir el explorador. Bloquean. */
interface DriveTransport : LoginTransport {
    /** `GET /api/blobs/:id` desde [from]; [size] es el tamaño cifrado total. */
    @Throws(IOException::class)
    fun blob(version: Id, from: Long, size: Long): BlobResponse
}

class DriveHttp(private val origin: String, private val userAgent: String, private val cookies: String) :
    DriveTransport, LoginTransport by LoginHttp(origin, userAgent, FixedCookies(cookies), MAX_BODY) {

    override fun blob(version: Id, from: Long, size: Long): BlobResponse {
        require(origin.startsWith("https://"))
        val conn = URL("$origin/api/blobs/$version").openConnection() as HttpURLConnection
        try {
            conn.instanceFollowRedirects = false
            conn.connectTimeout = 15_000
            conn.readTimeout = 60_000
            conn.useCaches = false
            conn.setRequestProperty("User-Agent", userAgent)
            conn.setRequestProperty("Cookie", cookies)
            // Sin compresión: los bytes cifrados se cuentan tal cual.
            conn.setRequestProperty("Accept-Encoding", "identity")
            if (from > 0) conn.setRequestProperty("Range", "bytes=$from-")
            val status = conn.responseCode
            if (status != if (from > 0) 206 else 200) throw LoginError(if (status == 401) "unauthorized" else "http_error", status = status)
            if (from > 0 && conn.getHeaderField("Content-Range") != "bytes $from-${size - 1}/$size") throw LoginError("bad_response")
            val body = conn.inputStream
            return object : BlobResponse {
                override val input = body
                override fun close() = conn.disconnect()
            }
        } catch (e: Exception) {
            conn.disconnect()
            throw e
        }
    }

    private companion object {
        /** Una página de 1000 nodos con los metadatos más largos que admite el servidor. */
        const val MAX_BODY = 16 * 1024 * 1024
    }
}

/** Lecturas del explorador. Valida forma y tamaños; la confianza la da el cifrado. */
class DriveApi(private val transport: DriveTransport) {
    val account = LoginApi(transport)

    fun sync(since: Long): SyncPage = account.call("GET", "/api/sync?since=$since&limit=$PAGE") { o ->
        val nodes = o.getJSONArray("nodes")
        val tombstones = o.getJSONArray("tombstones")
        if (nodes.length() + tombstones.length() > PAGE) throw LoginError("bad_response")
        SyncPage(
            nodes = nodes.objects().map(::node),
            tombstones = tombstones.objects().map { Id.parse(it.getString("id")) to it.count("changeSeq") },
            nextSince = o.count("nextSince"),
            hasMore = o.getBoolean("hasMore"),
            prefsVersion = if (o.has("prefsVersion")) o.count("prefsVersion") else 0,
        )
    }

    /** `enc_prefs` o null si la cuenta aún no tiene. */
    fun prefs(): ByteArray? = account.call("GET", "/api/me/prefs") { o ->
        if (o.optStringOrNull("encPrefs") == null) null else o.b64("encPrefs")
    }

    /** Versión vigente de un archivo. */
    fun currentVersion(node: Id): DriveVersion {
        val res = transport.send("GET", "/api/nodes/$node/versions", null)
        // La respuesta es una lista: `call` espera un objeto.
        if (res.status == 401) throw LoginError("unauthorized", status = 401)
        if (res.status == 404) throw LoginError("not_found", status = 404)
        if (res.status !in 200..299) throw LoginError("http_error", status = res.status)
        val current = try {
            JSONArray(res.body).objects().firstOrNull { it.getBoolean("current") }?.let(::version)
        } catch (_: Exception) {
            throw LoginError("bad_response")
        }
        return current ?: throw LoginError("not_found", status = 404)
    }

    fun blob(version: Id, from: Long, size: Long): BlobResponse = transport.blob(version, from, size)

    private fun version(o: JSONObject): DriveVersion {
        require(o.getInt("formatVersion") == 1)
        return DriveVersion(
            id = Id.parse(o.getString("id")),
            blobId = Id.parse(o.getString("blobId")),
            wrappedCvk = o.bounded("wrappedCvk", MAX_KEY),
            encVmeta = o.bounded("encVmeta", MAX_META),
            chunkLog2 = o.getInt("chunkLog2"),
            cipherSize = o.count("cipherSize"),
        )
    }

    private fun node(o: JSONObject) = DriveNode(
        id = Id.parse(o.getString("id")),
        parent = o.optStringOrNull("parentId")?.let(Id::parse),
        folder = when (o.getString("type")) {
            "folder" -> true
            "file" -> false
            else -> throw LoginError("bad_response")
        },
        encMeta = o.bounded("encMeta", MAX_META),
        wrappedKey = o.bounded("wrappedKey", MAX_KEY),
        wrapKind = when (o.getString("wrapKind")) {
            "master" -> WrapKind.MASTER
            "parent" -> WrapKind.PARENT
            "sealed_request", "sealed_import" -> WrapKind.SEALED
            else -> WrapKind.OTHER
        },
        epoch = o.count("keyEpoch").also { require(it <= 0xffffffffL) },
        version = o.optStringOrNull("currentVersionId")?.let(Id::parse),
        cipherBytes = o.count("cipherBytes"),
        starred = o.optBoolean("starred"),
        shared = o.optBoolean("shared"),
        trashed = o.optStringOrNull("trashedAt") != null,
        updatedAt = try {
            Instant.parse(o.getString("updatedAt")).toEpochMilli()
        } catch (_: DateTimeException) {
            0
        } catch (_: ArithmeticException) {
            0
        },
        changeSeq = o.count("changeSeq"),
    )

    companion object {
        const val PAGE = 1000
        private const val MAX_META = 8192
        private const val MAX_KEY = 256

        /** Tamaño aproximado mientras no se ha descifrado `enc_vmeta` (`estimatePlainSize` de la web). */
        fun estimatePlainSize(cipherBytes: Long): Long {
            if (cipherBytes <= HEADER_BYTES) return 0
            val body = cipherBytes - HEADER_BYTES
            val segment = (1L shl 20) + CHUNK_OVERHEAD
            return maxOf(0, body - (body + segment - 1) / segment * CHUNK_OVERHEAD)
        }
    }
}

private fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }

private fun JSONObject.count(key: String): Long = getLong(key).also { require(it in 0..MAX_SAFE_INTEGER) }

private fun JSONObject.bounded(key: String, max: Int): ByteArray = b64(key).also { require(it.size <= max) }
