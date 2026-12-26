package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.Prefs
import io.github.marcosalcaraz.fersdrive.crypto.VersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.encryptStream
import io.github.marcosalcaraz.fersdrive.crypto.encryptVersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.unwrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapRootNodeKey
import io.github.marcosalcaraz.fersdrive.login.AccountKeys
import io.github.marcosalcaraz.fersdrive.login.CookieJar
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.FixedCookies
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginResponse
import io.github.marcosalcaraz.fersdrive.login.SignedIn
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.text.Collator
import java.util.Base64

/** Servidor con un árbol cifrado de verdad; las pruebas cambian [nodes] para portarse mal. */
class FakeDrive : DriveTransport {
    val server = FakeServer()
    override val jar: CookieJar = FixedCookies("${CookieJar.SESSION_COOKIE}=full")
    private val account = server.transport()

    val nodes = LinkedHashMap<Id, JSONObject>()
    val nk = HashMap<Id, ByteArray>()
    val tombstones = ArrayList<JSONObject>()
    private val versions = HashMap<Id, JSONObject>()
    val blobs = HashMap<Id, ByteArray>()
    private var seq = 0L
    var encPrefs: ByteArray? = null
    var prefsVersion = 0L
    var pageSize = 1000
    val calls = ArrayList<String>()

    /** Sesión revocada: todo responde 401. */
    var revoked = false
    var offline = false
    var onCall: (String) -> LoginResponse? = { null }

    /** Bytes que se sirven de un blob antes de cortar, por petición. */
    val cuts = ArrayDeque<Int>()
    val ranges = ArrayList<Long>()

    init {
        nk[Ids.root] = randomBytes(32)
        put(Ids.root, null, "root", true, epoch = 0)
        server.root = JSONObject().put("id", Ids.root.toString())
    }

    fun put(id: Id, parent: Id?, name: String, folder: Boolean, epoch: Long = 0): JSONObject {
        val key = nk.getOrPut(id) { randomBytes(32) }
        val wrapped = if (parent == null) wrapRootNodeKey(server.mk, key, Ids.user, id)
        else wrapNodeKey(nk.getValue(parent), key, id, parent, epoch)
        val o = JSONObject()
            .put("id", id.toString()).put("parentId", parent?.toString() ?: JSONObject.NULL)
            .put("type", if (folder) "folder" else "file")
            .put("encMeta", encodeB64Url(encryptNodeMeta(key, id, NodeMeta(mapOf("name" to name)))))
            .put("wrappedKey", encodeB64Url(wrapped)).put("wrapKind", if (parent == null) "master" else "parent")
            .put("keyEpoch", epoch).put("currentVersionId", JSONObject.NULL).put("cipherBytes", 0)
            .put("starred", false).put("shared", false).put("trashedAt", JSONObject.NULL)
            .put("updatedAt", "2026-01-02T03:04:05.678Z")
        nodes[id]?.opt("currentVersionId")?.let { o.put("currentVersionId", it) }
        nodes[id] = o
        return touch(id)
    }

    fun touch(id: Id): JSONObject = nodes.getValue(id).put("changeSeq", ++seq)

    fun purge(id: Id) {
        nodes.remove(id)
        tombstones += JSONObject().put("id", id.toString()).put("changeSeq", ++seq)
    }

    fun folder(parent: Id, name: String, epoch: Long = 0): Id = Id.random().also { put(it, parent, name, true, epoch) }

    fun file(parent: Id, name: String, content: ByteArray = ByteArray(10), mime: String = "text/plain", chunkLog2: Int = 12): Id {
        val id = Id.random()
        val version = Id.random()
        val blob = Id.random()
        val cvk = randomBytes(32)
        val out = ByteArrayOutputStream()
        ContentKeys(cvk, blob, chunkLog2).use { encryptStream(it, ByteArrayInputStream(content), out) }
        blobs[version] = out.toByteArray()
        put(id, parent, name, false).put("currentVersionId", version.toString()).put("cipherBytes", out.size())
        versions[id] = JSONObject().put("id", version.toString()).put("blobId", blob.toString())
            .put("wrappedCvk", encodeB64Url(wrapContentKey(nk.getValue(id), cvk, version, id, 0)))
            .put("encVmeta", encodeB64Url(encryptVersionMeta(cvk, blob, VersionMeta(mapOf("size" to content.size.toLong(), "mime" to mime)))))
            .put("formatVersion", 1).put("chunkLog2", chunkLog2).put("cipherSize", out.size()).put("current", true)
        return id
    }

    /** Otra versión del mismo archivo; devuelve la respuesta de la anterior. */
    fun edit(file: Id, content: ByteArray): JSONObject {
        val before = versions.getValue(file)
        val temp = file(Ids.root, "tmp", content)
        val now = JSONObject(versions.getValue(temp).toString())
        val version = Id.parse(now.getString("id"))
        val cvk = unwrapContentKey(nk.getValue(temp), Base64.getUrlDecoder().decode(now.getString("wrappedCvk")), version, temp, 0)
        versions[file] = now.put("wrappedCvk", encodeB64Url(wrapContentKey(nk.getValue(file), cvk, version, file, 0)))
        nodes.remove(temp)
        touch(file).put("currentVersionId", version.toString())
        return before
    }

    fun versionOf(file: Id): Id = Id.parse(versions.getValue(file).getString("id"))

    fun keyring(counter: Long, epochs: Map<Id, Long>) {
        encPrefs = encryptPrefs(server.mk, Ids.user, Prefs(counter, mapOf("v" to 3L, "epochs" to epochs.mapKeys { it.key.toString() })))
        prefsVersion++
    }

    override fun send(method: String, path: String, json: String?): LoginResponse {
        calls += path
        if (offline) throw IOException("offline")
        if (revoked) return FakeServer.error(401, "unauthorized")
        onCall(path)?.let { return it }
        return when {
            path.startsWith("/api/sync") -> FakeServer.ok(sync(Regex("since=(\\d+)").find(path)!!.groupValues[1].toLong()))
            path == "/api/me/prefs" -> FakeServer.ok(
                JSONObject().put("encPrefs", encPrefs?.let(::encodeB64Url) ?: JSONObject.NULL).put("version", prefsVersion).toString(),
            )
            path.endsWith("/versions") -> FakeServer.ok(JSONArray().put(versions.getValue(Id.parse(path.split('/')[3]))).toString())
            else -> account.send(method, path, json)
        }
    }

    private fun sync(since: Long): String {
        val all = (nodes.values.map { it to true } + tombstones.map { it to false })
            .filter { it.first.getLong("changeSeq") > since }.sortedBy { it.first.getLong("changeSeq") }
        val page = all.take(pageSize)
        return JSONObject()
            .put("nodes", JSONArray(page.filter { it.second }.map { it.first }))
            .put("tombstones", JSONArray(page.filter { !it.second }.map { it.first }))
            .put("nextSince", page.lastOrNull()?.first?.getLong("changeSeq") ?: since)
            .put("hasMore", all.size > page.size).put("prefsVersion", prefsVersion).toString()
    }

    var onBlob: () -> Unit = {}

    override fun blob(version: Id, from: Long, size: Long): BlobResponse {
        ranges += from
        onBlob()
        if (offline) throw IOException("offline")
        if (revoked) throw LoginError("unauthorized", status = 401)
        val data = blobs.getValue(version)
        val end = cuts.removeFirstOrNull()?.let { minOf(data.size, from.toInt() + it) } ?: data.size
        val body = ByteArrayInputStream(data, from.toInt(), end - from.toInt())
        return object : BlobResponse {
            override val input: InputStream = body
            override fun close() = Unit
        }
    }
}

class FakeSink(val mode: SaveMode, val name: String, val mime: String) : FileSink {
    var out: ByteArrayOutputStream? = null
    var committed = false
    var aborted = false
    var broken = false
    override fun open(): OutputStream {
        if (broken) throw IOException("ENOSPC")
        val o = object : ByteArrayOutputStream() {
            override fun close() = onClose()
        }
        out = o
        return o
    }
    var onClose: () -> Unit = {}
    var onCommit: () -> Unit = {}
    override fun commit() {
        onCommit()
        committed = true
    }
    override fun abort() {
        aborted = true
        out = null
    }
}

class FakeExplorerHost(private val drive: FakeDrive) : ExplorerHost {
    override var locked = false
    var stored: AccountKeys? = null
    var sealed: Triple<ByteArray, ByteArray, ByteArray>? = null
    var storedBytes: ByteArray? = null
    var floors: String? = null
    val sinks = ArrayList<FakeSink>()
    val saved = ArrayList<FakeSink>()
    var lost = 0
    var allowed = true
    var broken = false
    var onClose: () -> Unit = {}
    var onCommit: () -> Unit = {}

    fun remember() {
        stored = AccountKeys(drive.server.mk.copyOf(), drive.server.identity.enc.secretKey.copyOf(), drive.server.identity.signSeed.copyOf())
    }

    override fun openKeys(userId: Id, sessionSecret: ByteArray) =
        stored?.let { AccountKeys(it.mk.copyOf(), it.skEnc.copyOf(), it.signSeed.copyOf()) }
    override fun sealKeys(user: SignedIn): ByteArray {
        sealed = Triple(user.keys.mk.copyOf(), user.keys.skEnc.copyOf(), user.sessionSecret.copyOf())
        return byteArrayOf(1)
    }
    override fun storeKeys(sealed: ByteArray) {
        storedBytes = sealed
    }
    override fun loadFloors(userId: String) = floors?.let { FloorMarks.parse(userId, it) } ?: FloorMarks(userId)
    var diskFull = false
    override suspend fun saveFloors(text: String): Boolean {
        if (!diskFull) floors = text
        return !diskFull
    }

    @Suppress("UNCHECKED_CAST")
    override fun sortKey(name: String) = Collator.getInstance().getCollationKey(name) as Comparable<Any>
    override fun canSave(mode: SaveMode) = allowed
    override fun sink(mode: SaveMode, name: String, mime: String, size: Long) =
        FakeSink(mode, name, mime).also {
            it.broken = broken
            it.onClose = onClose
            it.onCommit = onCommit
            sinks += it
        }
    override fun saved(sink: FileSink) {
        saved += sink as FakeSink
    }
    override fun sessionLost() {
        lost++
    }
}
