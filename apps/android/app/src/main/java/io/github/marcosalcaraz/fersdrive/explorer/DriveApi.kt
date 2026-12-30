package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CHUNK_OVERHEAD
import io.github.marcosalcaraz.fersdrive.crypto.DEFAULT_CHUNK_LOG2
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.HEADER_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.MAX_SAFE_INTEGER
import io.github.marcosalcaraz.fersdrive.login.FixedCookies
import io.github.marcosalcaraz.fersdrive.login.LoginApi
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginHttp
import io.github.marcosalcaraz.fersdrive.login.LoginResponse
import io.github.marcosalcaraz.fersdrive.login.LoginTransport
import io.github.marcosalcaraz.fersdrive.login.b64
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import io.github.marcosalcaraz.fersdrive.login.optStringOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.io.InputStream
import java.net.HttpURLConnection
import java.net.URL
import java.time.DateTimeException
import java.time.Instant
import java.util.Locale

typealias WrapKind = io.github.marcosalcaraz.fersdrive.crypto.WrapKind

/** Recibido por una solicitud o importado, sin aceptar: su NK no la envuelve la carpeta. */
val WrapKind.sealed get() = this == WrapKind.SEALED_REQUEST || this == WrapKind.SEALED_IMPORT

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
    /** De otra persona, compartido conmigo. */
    val foreign: Boolean = false,
    /** Solicitud o importación a la que va sellada su NK. */
    val wrapRef: Id? = null,
    /** Cuándo se tiró, según el servidor; 0 si no está en la papelera o no se sabe. */
    val trashedAt: Long = 0,
    val createdAt: Long = 0,
) {
    /** El mismo nodo dentro de lo recibido, colgado de [parent] (null: una raíz). */
    fun received(parent: Id?) = DriveNode(
        id, parent, folder, encMeta, wrappedKey, wrapKind, epoch, version, cipherBytes, starred,
        shared = false, trashed, updatedAt, changeSeq, foreign = true, wrapRef, trashedAt, createdAt,
    )

    fun starred(on: Boolean) = DriveNode(
        id, parent, folder, encMeta, wrappedKey, wrapKind, epoch, version, cipherBytes, on, shared, trashed, updatedAt, changeSeq, foreign,
        wrapRef, trashedAt, createdAt,
    )

    /** Mismo tramo del camino de claves: lo abierto con uno vale para el otro. */
    fun sameKeyPath(o: DriveNode): Boolean = this === o ||
        id == o.id && parent == o.parent && folder == o.folder && foreign == o.foreign && wrapKind == o.wrapKind && epoch == o.epoch &&
        wrapRef == o.wrapRef && wrappedKey.contentEquals(o.wrappedKey)

    /** El mismo en todo lo que se enseña. */
    fun same(o: DriveNode): Boolean = this === o ||
        sameKeyPath(o) && changeSeq == o.changeSeq && version == o.version && cipherBytes == o.cipherBytes && starred == o.starred &&
        trashed == o.trashed && updatedAt == o.updatedAt && encMeta.contentEquals(o.encMeta)
}

class SyncPage(
    val nodes: List<DriveNode>,
    val tombstones: List<Pair<Id, Long>>,
    val nextSince: Long,
    val hasMore: Boolean,
    val prefsVersion: Long,
)

/** Otra persona y sus claves públicas, tal como las presenta el servidor. [keyVersion]: 0 si no la dice. */
class Owner(val id: Id, val username: String, val pkEnc: ByteArray, val pkSign: ByteArray, val pkSig: ByteArray, val keyVersion: Long = 0) {
    fun same(o: Owner) = id == o.id && username == o.username && pkEnc.contentEquals(o.pkEnc) &&
        pkSign.contentEquals(o.pkSign) && pkSig.contentEquals(o.pkSig)
}

enum class Trust {
    /** Sin aceptar todavía. */
    NEW,
    PINNED,

    /** Otras claves que las fijadas, firma inválida o un nombre que ya era de otro. */
    CHANGED,
}

/** Grant recibido: la NK de [node] sellada para mí y firmada por su dueño. */
class Received(
    val id: Id,
    val node: Id,
    val role: GrantRole,
    val epoch: Long,
    val sealed: ByteArray,
    val signature: ByteArray,
    val owner: Owner,
    /** Dentro de otro que también recibo, según el servidor. No se fía nada de ello. */
    val nested: Boolean = false,
) {
    fun same(o: Received) = id == o.id && node == o.node && role == o.role && epoch == o.epoch &&
        sealed.contentEquals(o.sealed) && signature.contentEquals(o.signature) && owner.same(o.owner)
}

class DriveVersion(
    val id: Id,
    val blobId: Id,
    val wrappedCvk: ByteArray,
    val encVmeta: ByteArray,
    val chunkLog2: Int,
    val cipherSize: Long,
    val derivatives: Set<DerivativeKind> = emptySet(),
    /** Esto y quién la subió lo dice el servidor: no va firmado. */
    val createdAt: Long = 0,
    val createdBy: Id? = null,
)

/** Contenido cifrado de una versión, desde el byte pedido. */
interface BlobResponse {
    /** La primera vez conecta y comprueba la respuesta: bloquea y lanza lo que falle. */
    @get:Throws(IOException::class)
    val input: InputStream

    /** Corta la conexión; se puede llamar desde otro hilo, también mientras conecta. */
    fun close()
}

/** Como [PutCall], para bajar algo pequeño. */
interface GetCall {
    @Throws(IOException::class)
    fun read(): ByteArray
    fun cancel()
}

/** Una petición que se puede cortar desde otro hilo, también antes de empezar. */
interface PutCall {
    @Throws(IOException::class)
    fun send(): LoginResponse
    fun cancel()
}

/** Subida sin terminar, tal como la da el servidor. Los rangos ya están dentro de `[0, chunks)`. */
class UploadState(
    val id: Id,
    val node: Id,
    val version: Id,
    val blob: Id,
    val epoch: Long,
    val wrappedCvk: ByteArray,
    val encVmeta: ByteArray,
    val chunks: Long,
    val received: List<Pair<Long, Long>>,
) {
    /** Rangos `[desde, hasta)` que faltan, en orden. */
    fun missing(): List<Pair<Long, Long>> {
        val out = ArrayList<Pair<Long, Long>>()
        var pos = 0L
        for ((a, b) in received.sortedBy { it.first }) {
            if (a > pos) out += pos to a
            pos = maxOf(pos, b)
        }
        if (pos < chunks) out += pos to chunks
        return out
    }
}

/** Nodo nuevo, ya cifrado para su carpeta. */
class NewNode(val id: Id, val parent: Id, val parentEpoch: Long, val encMeta: ByteArray, val wrappedKey: ByteArray)

/** Versión nueva: su clave envuelta, sus metadatos y la cabecera del blob. */
class NewVersion(
    val id: Id,
    val blob: Id,
    val epoch: Long,
    val cipherSize: Long,
    val wrappedCvk: ByteArray,
    val encVmeta: ByteArray,
    val header: ByteArray,
)

/** NK de un nodo envuelta para otra carpeta. */
class Rewrapped(val from: Id, val to: Id, val wrappedKey: ByteArray, val epoch: Long, val parentEpoch: Long)

/** Peticiones con la sesión que se fijó al abrir el explorador. Bloquean. */
interface DriveTransport : LoginTransport {
    /** `PUT` binario, con su resumen SHA-256 si la ruta lo pide. */
    fun put(path: String, body: ByteArray, sha256: String?): PutCall

    /** `GET` binario; al leerlo lanza `bad_response` si pasa de [max] bytes. */
    fun get(path: String, max: Int): GetCall

    /** `GET /api/blobs/:id` desde [from]; [size] es el tamaño cifrado total. */
    fun blob(version: Id, from: Long, size: Long): BlobResponse

    /** Solo los bytes `[from, to]`, ambos incluidos. */
    fun range(version: Id, from: Long, to: Long, size: Long): BlobResponse
}

/** Una respuesta a un rango que no es ese rango no se lee: con otra posición, todo lo demás fallaría sin decir por qué. */
internal fun checkRange(status: Int, contentRange: String?, length: Long, from: Long, to: Long, size: Long) {
    val error = when (status) {
        206 -> null
        200 -> "bad_response"
        401 -> "unauthorized"
        404 -> "not_found"
        else -> "http_error"
    }
    if (error != null) throw LoginError(error, status = status)
    if (contentRange != "bytes $from-$to/$size" || length != -1L && length != to - from + 1) throw LoginError("bad_response")
}

class DriveHttp(private val origin: String, private val userAgent: String, private val cookies: String) :
    DriveTransport {
    override val jar = FixedCookies(cookies)

    /** Una rotación lleva un subárbol entero, y el servidor tarda en guardarlo. */
    private val rotations = LoginHttp(origin, userAgent, jar, MAX_ROTATION, 120_000)
    private val plain = LoginHttp(origin, userAgent, jar, MAX_BODY)

    override fun send(method: String, path: String, json: String?): LoginResponse =
        (if (path.endsWith("/rotation")) rotations else plain).send(method, path, json)

    override fun blob(version: Id, from: Long, size: Long): BlobResponse = open(version, if (from > 0) "bytes=$from-" else null) { conn ->
        val status = conn.responseCode
        if (status != if (from > 0) 206 else 200) throw LoginError(if (status == 401) "unauthorized" else "http_error", status = status)
        if (from > 0 && conn.getHeaderField("Content-Range") != "bytes $from-${size - 1}/$size") throw LoginError("bad_response")
    }

    override fun range(version: Id, from: Long, to: Long, size: Long): BlobResponse = open(version, "bytes=$from-$to") { conn ->
        checkRange(conn.responseCode, conn.getHeaderField("Content-Range"), conn.contentLengthLong, from, to, size)
    }

    /** No conecta hasta que se pide `input`: así se puede cortar desde el primer momento. */
    private fun open(version: Id, range: String?, check: (HttpURLConnection) -> Unit): BlobResponse {
        val exchange = exchange("/api/blobs/$version")
        return object : BlobResponse {
            private var body: InputStream? = null
            override val input get() = body ?: exchange.run { conn ->
                prepare(conn, 60_000)
                // Sin compresión: los bytes cifrados se cuentan tal cual.
                conn.setRequestProperty("Accept-Encoding", "identity")
                range?.let { conn.setRequestProperty("Range", it) }
                check(conn)
                conn.inputStream
            }.also { body = it }

            override fun close() = exchange.cut()
        }
    }

    private fun exchange(path: String): Exchange {
        require(origin.startsWith("https://"))
        return Exchange(URL(origin + path))
    }

    private fun prepare(conn: HttpURLConnection, readMs: Int) {
        conn.instanceFollowRedirects = false
        conn.connectTimeout = 15_000
        conn.readTimeout = readMs
        conn.useCaches = false
        conn.setRequestProperty("User-Agent", userAgent)
        conn.setRequestProperty("Cookie", cookies)
    }

    override fun get(path: String, max: Int): GetCall = object : GetCall {
        private val exchange = exchange(path)

        override fun read(): ByteArray = try {
            exchange.run { conn ->
                prepare(conn, 60_000)
                conn.setRequestProperty("Accept-Encoding", "identity")
                val status = conn.responseCode
                if (status != 200) throw LoginError(if (status == 401) "unauthorized" else "http_error", status = status)
                conn.inputStream.use { readAtMost(it, max) }
            }
        } finally {
            exchange.end()
        }

        override fun cancel() = exchange.cut()
    }

    override fun put(path: String, body: ByteArray, sha256: String?): PutCall = object : PutCall {
        private val exchange = exchange(path)

        override fun send(): LoginResponse = try {
            exchange.run { c ->
                c.requestMethod = "PUT"
                prepare(c, 120_000)
                c.setRequestProperty("Content-Type", "application/octet-stream")
                c.setRequestProperty("x-fd-csrf", "1")
                sha256?.let { c.setRequestProperty("x-fd-sha256", it) }
                c.doOutput = true
                c.setFixedLengthStreamingMode(body.size)
                c.outputStream.use { it.write(body) }
                val status = c.responseCode
                val stream = if (status >= 400) c.errorStream else c.inputStream
                LoginResponse(status, stream?.use { LoginHttp.readBounded(it, MAX_BODY) } ?: "")
            }
        } finally {
            exchange.end()
        }

        override fun cancel() = exchange.cut()
    }

    private companion object {
        /** Una página de 1000 nodos con los metadatos más largos que admite el servidor. */
        const val MAX_BODY = 16 * 1024 * 1024

        /** Lo que admite el servidor en la otra dirección (`bodyLimit`). */
        const val MAX_ROTATION = 32 * 1024 * 1024
    }
}

/** Todo el cuerpo, si no pasa de [max]. */
internal fun readAtMost(input: InputStream, max: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val buf = ByteArray(16 * 1024)
    while (true) {
        val n = input.read(buf)
        if (n < 0) return out.toByteArray()
        if (out.size() + n > max) throw LoginError("bad_response")
        out.write(buf, 0, n)
    }
}

/** Peticiones del explorador. Valida forma y tamaños; la confianza la da el cifrado. */
/** Espacio de la cuenta. [quota] null: sin cuota. [left] null: no se sabe. */
data class Storage(
    val used: Long,
    val quota: Long?,
    val left: Long?,
    /** Lo que se puede liberar. */
    val trash: Long = 0,
    val oldVersions: Long = 0,
    /** Días en la papelera antes de la purga; null si no se sabe. */
    val trashDays: Int? = null,
    /** Versiones que se conservan siempre, y días que se conserva cualquiera. */
    val keep: Pair<Int, Int>? = null,
) {
    enum class Level { OK, LOW, FULL }

    val fraction get() = if (quota == null) null else if (used >= quota) 1f else (used.toDouble() / quota).toFloat()
    val level get() = when {
        quota == null -> Level.OK
        used >= quota -> Level.FULL
        used >= quota * 0.9 -> Level.LOW
        else -> Level.OK
    }
}

class DriveApi(internal val transport: DriveTransport) {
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

    /** Grants recibidos (el servidor da como mucho [PAGE]). */
    fun received(): List<Received> {
        val all = list("/api/shares/received")
        if (all.size > PAGE) throw LoginError("bad_response")
        return all.map { o ->
            read {
                val owner = o.getJSONObject("owner")
                Received(
                    id = Id.parse(o.getString("id")),
                    node = Id.parse(o.getJSONObject("node").getString("id")),
                    role = role(o),
                    epoch = o.count("keyEpoch").also { require(it <= 0xffffffffL) },
                    sealed = o.bounded("sealedKey", MAX_KEY),
                    signature = o.bounded("signature", MAX_KEY),
                    owner = person(owner),
                    nested = o.optBoolean("nested", false),
                )
            }
        }
    }

    /** Nodos de un grant posteriores a [after], en orden de id, y si quedan más. */
    fun receivedNodes(grant: Id, after: Id?): Pair<List<DriveNode>, Boolean> =
        account.call("GET", "/api/shares/received/$grant/nodes?limit=$PAGE${after?.let { "&after=$it" } ?: ""}") { o ->
            val nodes = o.getJSONArray("nodes")
            if (nodes.length() > PAGE) throw LoginError("bad_response")
            nodes.objects().map(::node) to o.getBoolean("hasMore")
        }

    /**
     * Un solo elemento de un grant, o null si ya no está en él. La lista va por id: el primero tras el
     * anterior a [node].
     */
    fun receivedNode(grant: Id, node: Id): DriveNode? {
        val before = node.toBytes()
        var i = before.lastIndex
        while (i > 0 && before[i] == 0.toByte()) before[i--] = -1
        before[i]--
        return account.call("GET", "/api/shares/received/$grant/nodes?limit=1&after=${Id.of(before)}") { o ->
            o.getJSONArray("nodes").objects().firstOrNull()?.let(::node)
        }?.takeIf { it.id == node }
    }

    fun derivative(version: Id, kind: DerivativeKind): GetCall =
        transport.get("/api/versions/$version/derivatives/${kind.path}", Derivatives.maxCipher(kind))

    /** El servidor solo admite uno de cada tipo: si ya lo hay (`409`), se queda el que está. */
    fun putDerivative(version: Id, kind: DerivativeKind, sealed: ByteArray): PutCall =
        transport.put("/api/versions/$version/derivatives/${kind.path}", sealed, null)

    /** `enc_prefs` o null si la cuenta aún no tiene. */
    fun prefs(): ByteArray? = account.call("GET", "/api/me/prefs") { o ->
        if (o.optStringOrNull("encPrefs") == null) null else o.b64("encPrefs")
    }

    fun keyring(): ServerPrefs = account.call("GET", "/api/me/prefs") { o ->
        ServerPrefs(if (o.optStringOrNull("encPrefs") == null) null else o.b64("encPrefs"), o.count("version"))
    }

    fun storage(): Storage = account.call("GET", "/api/me/usage") { o ->
        val used = o.count("usedBytes")
        val quota = if (o.isNull("quotaBytes")) null else o.count("quotaBytes")
        val parts = o.optJSONObject("breakdown")
        fun days(key: String) = o.optInt(key).takeIf { it in 1..MAX_POLICY }
        Storage(
            used,
            quota,
            quota?.let { maxOf(0, it - used) },
            trash = parts?.count("trash") ?: 0,
            oldVersions = parts?.count("oldVersions") ?: 0,
            trashDays = days("trashRetentionDays"),
            keep = days("versionKeepCount")?.let { n -> days("versionKeepDays")?.let { n to it } },
        )
    }

    /** Lo que aún cabe en el servidor: hasta su tope y lo útil de sus discos, que calcula él. Solo administradores. */
    fun serverLeft(): Long = account.call("GET", "/api/admin/storage") { o ->
        val cap = o.getJSONObject("limits").count("maxBytes") - o.count("usedBytes")
        maxOf(0, minOf(cap, o.getJSONObject("pool").count("usableBytes")))
    }

    /** `call` espera un objeto; esto, una lista. */
    internal fun list(path: String): List<JSONObject> =
        account.read(transport.send("GET", path, null)) { JSONArray(it).objects() }

    /** Versión vigente de un archivo. */
    fun currentVersion(node: Id): DriveVersion {
        val current = list("/api/nodes/$node/versions").firstOrNull { it.optBoolean("current") }
            ?: throw LoginError("not_found", status = 404)
        return read { version(current) }
    }

    /** De la más reciente a la más antigua. */
    fun versions(node: Id): List<DriveVersion> = list("/api/nodes/$node/versions").map { read { version(it) } }.also { all ->
        if (all.distinctBy { it.id }.size != all.size) throw LoginError("bad_response")
    }

    /** Versiones completas de un archivo. */
    fun versionIds(node: Id): List<Id> = list("/api/nodes/$node/versions").map { read { Id.parse(it.getString("id")) } }

    internal fun <T> read(block: () -> T): T = try {
        block()
    } catch (e: LoginError) {
        throw e
    } catch (_: Exception) {
        throw LoginError("bad_response")
    }

    // --- Cambios ---------------------------------------------------------------------------

    /** Nodos con una rotación de claves pendiente, según el servidor. */
    fun pendingRotations(): Set<Id> = account.call("GET", "/api/rotations/pending") { o ->
        val ids = o.getJSONArray("nodeIds")
        List(ids.length()) { Id.parse(ids.getString(it)) }.toSet()
    }

    private fun change(method: String, path: String, body: JSONObject = JSONObject()): DriveNode =
        account.call(method, path, body, ::node)

    private fun JSONObject.put(n: NewNode) = put("id", n.id.toString()).put("parentId", n.parent.toString())
        .put("encMeta", encodeB64Url(n.encMeta)).put("wrappedKey", encodeB64Url(n.wrappedKey)).put("parentKeyEpoch", n.parentEpoch)

    private fun JSONObject.put(r: Rewrapped) = put("parentId", r.to.toString())
        .put("wrappedKey", encodeB64Url(r.wrappedKey)).put("keyEpoch", r.epoch).put("parentKeyEpoch", r.parentEpoch)

    fun createFolder(n: NewNode): DriveNode = change("POST", "/api/nodes", JSONObject().put(n))

    fun rename(id: Id, encMeta: ByteArray, epoch: Long): DriveNode =
        change("PATCH", "/api/nodes/$id", JSONObject().put("encMeta", encodeB64Url(encMeta)).put("keyEpoch", epoch))

    fun move(id: Id, r: Rewrapped): DriveNode =
        change("PATCH", "/api/nodes/$id", JSONObject().put(r).put("expectedParentId", r.from.toString()))

    /**
     * [from] es la versión cuya clave va envuelta: si ya no es la vigente, `version_changed`. Un servidor
     * que no conoce ese campo lo rechaza, y sin él podría copiar otra: entonces no se copia.
     */
    fun copy(source: Id, n: NewNode, version: Id, wrappedCvk: ByteArray, from: Id): DriveNode = try {
        copyFrom(source, n, version, wrappedCvk, from)
    } catch (e: LoginError) {
        throw if (e.status == 400 && e.code == "invalid_request") LoginError("server_outdated", status = 400) else e
    }

    private fun copyFrom(source: Id, n: NewNode, version: Id, wrappedCvk: ByteArray, from: Id): DriveNode = change(
        "POST",
        "/api/nodes/$source/copy",
        JSONObject().put(n).put("versionId", version.toString()).put("wrappedCvk", encodeB64Url(wrappedCvk))
            .put("sourceVersionId", from.toString()),
    )

    fun star(id: Id, on: Boolean) =
        account.read(transport.send(if (on) "PUT" else "DELETE", "/api/nodes/$id/star", null)) { }

    fun trash(id: Id): DriveNode = change("POST", "/api/nodes/$id/trash")

    fun restore(id: Id, epoch: Long): DriveNode = change("POST", "/api/nodes/$id/restore", JSONObject().put("keyEpoch", epoch))

    fun restore(id: Id, r: Rewrapped): DriveNode = change("POST", "/api/nodes/$id/restore", JSONObject().put(r))

    /** Borra para siempre algo de la papelera, con todo lo que contiene. */
    fun purge(id: Id) = account.read(transport.send("DELETE", "/api/nodes/$id", null)) { }

    fun restoreVersion(id: Id, version: Id): DriveNode = change("POST", "/api/nodes/$id/versions/$version/restore")

    fun deleteVersion(id: Id, version: Id): DriveNode =
        account.read(transport.send("DELETE", "/api/nodes/$id/versions/$version", null)) { node(JSONObject(it)) }

    // --- Subidas ---------------------------------------------------------------------------

    private fun body(v: NewVersion) = JSONObject().put("id", v.id.toString()).put("blobId", v.blob.toString())
        .put("cipherSize", v.cipherSize).put("keyEpoch", v.epoch).put("wrappedCvk", encodeB64Url(v.wrappedCvk))
        .put("encVmeta", encodeB64Url(v.encVmeta)).put("header", encodeB64Url(v.header))

    fun createFile(n: NewNode, v: NewVersion): Pair<DriveNode, UploadState> =
        account.call("POST", "/api/files", JSONObject().put(n).put("version", body(v))) {
            node(it.getJSONObject("node")) to upload(it.getJSONObject("upload"))
        }

    fun createVersion(node: Id, v: NewVersion): UploadState =
        account.call("POST", "/api/nodes/$node/versions", body(v)) { upload(it.getJSONObject("upload")) }

    /** Subidas sin terminar de la cuenta que cumplen [wanted]; el resto ni se interpreta. */
    fun uploads(wanted: Set<Id>): List<UploadState> = list("/api/uploads").mapNotNull { o ->
        read { if (Id.parse(o.getString("versionId")) in wanted) upload(o) else null }
    }

    fun upload(id: Id): UploadState = account.call("GET", "/api/uploads/$id", read = ::upload)

    fun chunks(upload: Id, from: Long, count: Int, body: ByteArray, sha256: String): PutCall =
        transport.put("/api/uploads/$upload/chunks?from=$from&count=$count", body, sha256)

    /** Lanza el error de la respuesta, si lo es. */
    fun check(res: LoginResponse) = account.read(res) { }

    fun complete(upload: Id): DriveNode =
        account.call("POST", "/api/uploads/$upload/complete", JSONObject()) { node(it.getJSONObject("node")) }

    fun cancelUpload(id: Id) = account.read(transport.send("DELETE", "/api/uploads/$id", null)) { }

    private fun upload(o: JSONObject): UploadState {
        require(o.getInt("chunkLog2") == DEFAULT_CHUNK_LOG2)
        val chunks = o.count("totalChunks")
        val received = o.getJSONArray("received")
        return UploadState(
            id = Id.parse(o.getString("id")),
            node = Id.parse(o.getString("nodeId")),
            version = Id.parse(o.getString("versionId")),
            blob = Id.parse(o.getString("blobId")),
            epoch = o.count("keyEpoch").also { require(it <= 0xffffffffL) },
            wrappedCvk = o.bounded("wrappedCvk", MAX_KEY),
            encVmeta = o.bounded("encVmeta", MAX_META),
            chunks = chunks,
            received = List(received.length()) { i ->
                val r = received.getJSONArray(i)
                (r.getLong(0) to r.getLong(1)).also { (a, b) -> require(a in 0..b && b <= chunks) }
            },
        )
    }

    fun blob(version: Id, from: Long, size: Long): BlobResponse = transport.blob(version, from, size)

    fun range(version: Id, from: Long, to: Long, size: Long): BlobResponse = transport.range(version, from, to, size)

    internal fun version(o: JSONObject): DriveVersion {
        require(o.getInt("formatVersion") == 1)
        return DriveVersion(
            id = Id.parse(o.getString("id")),
            blobId = Id.parse(o.getString("blobId")),
            wrappedCvk = o.bounded("wrappedCvk", MAX_KEY),
            encVmeta = o.bounded("encVmeta", MAX_META),
            chunkLog2 = o.getInt("chunkLog2"),
            cipherSize = o.count("cipherSize"),
            derivatives = o.optJSONArray("derivatives")?.let { a ->
                DerivativeKind.entries.filterTo(HashSet()) { k -> (0 until a.length()).any { a.opt(it) == k.path } }
            } ?: emptySet(),
            createdAt = o.instant("createdAt"),
            createdBy = o.optStringOrNull("createdBy")?.let(Id::parse),
        )
    }

    internal fun node(o: JSONObject) = DriveNode(
        id = Id.parse(o.getString("id")),
        parent = o.optStringOrNull("parentId")?.let(Id::parse),
        folder = when (o.getString("type")) {
            "folder" -> true
            "file" -> false
            else -> throw LoginError("bad_response")
        },
        encMeta = o.bounded("encMeta", MAX_META),
        wrappedKey = o.bounded("wrappedKey", MAX_KEY),
        wrapKind = wrapKind(o),
        epoch = o.count("keyEpoch").also { require(it <= 0xffffffffL) },
        version = o.optStringOrNull("currentVersionId")?.let(Id::parse),
        cipherBytes = o.count("cipherBytes"),
        starred = o.optBoolean("starred"),
        shared = o.optBoolean("shared"),
        trashed = o.optStringOrNull("trashedAt") != null,
        updatedAt = o.instant("updatedAt"),
        changeSeq = o.count("changeSeq"),
        wrapRef = o.optStringOrNull("wrapRef")?.let(Id::parse),
        trashedAt = o.instant("trashedAt"),
        createdAt = o.instant("createdAt"),
    )

    companion object {
        const val PAGE = 1000
        internal const val MAX_META = 8192
        internal const val MAX_KEY = 256
        internal const val MAX_USERNAME = 64

        /** De sobra para cualquier política: el servidor admite 3650 días. */
        private const val MAX_POLICY = 100_000

        /** El mayor instante de JavaScript. */
        internal const val MAX_INSTANT = 8_640_000_000_000_000L

        /** Tamaño aproximado mientras no se ha descifrado `enc_vmeta` (`estimatePlainSize` de la web). */
        fun estimatePlainSize(cipherBytes: Long): Long {
            if (cipherBytes <= HEADER_BYTES) return 0
            val body = cipherBytes - HEADER_BYTES
            val segment = (1L shl 20) + CHUNK_OVERHEAD
            return maxOf(0, body - (body + segment - 1) / segment * CHUNK_OVERHEAD)
        }
    }
}

private val DerivativeKind.path get() = name.lowercase(Locale.ROOT)

internal fun JSONArray.objects(): List<JSONObject> = List(length()) { getJSONObject(it) }

internal fun JSONObject.count(key: String): Long = getLong(key).also { require(it in 0..MAX_SAFE_INTEGER) }

internal fun JSONObject.bounded(key: String, max: Int): ByteArray = b64(key).also { require(it.size <= max) }

internal fun wrapKind(o: JSONObject): WrapKind = when (o.getString("wrapKind")) {
    "master" -> WrapKind.MASTER
    "parent" -> WrapKind.PARENT
    "sealed_request" -> WrapKind.SEALED_REQUEST
    "sealed_import" -> WrapKind.SEALED_IMPORT
    else -> WrapKind.OTHER
}

internal fun role(o: JSONObject): GrantRole = when (o.getString("role")) {
    "reader" -> GrantRole.READER
    "editor" -> GrantRole.EDITOR
    else -> throw LoginError("bad_response")
}

/** Milisegundos, o 0 si no hay o no es una fecha que se pueda enseñar. */
private fun JSONObject.instant(key: String): Long = try {
    optStringOrNull(key)?.let { Instant.parse(it).toEpochMilli() }?.takeIf { it in 0..DriveApi.MAX_INSTANT } ?: 0
} catch (_: DateTimeException) {
    0
} catch (_: ArithmeticException) {
    0
}
