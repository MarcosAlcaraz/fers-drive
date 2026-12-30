package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.CHUNK_OVERHEAD
import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.DerivativeKind
import io.github.marcosalcaraz.fersdrive.crypto.Grant
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.HEADER_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.Prefs
import io.github.marcosalcaraz.fersdrive.crypto.VersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.decryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.decryptStream
import io.github.marcosalcaraz.fersdrive.crypto.decryptVersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.encryptStream
import io.github.marcosalcaraz.fersdrive.crypto.encryptVersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.identityFingerprint
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForUser
import io.github.marcosalcaraz.fersdrive.crypto.signEncryptionKey
import io.github.marcosalcaraz.fersdrive.crypto.signGrant
import io.github.marcosalcaraz.fersdrive.crypto.unwrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapRootNodeKey
import io.github.marcosalcaraz.fersdrive.files.GrantStore
import io.github.marcosalcaraz.fersdrive.files.Grants
import io.github.marcosalcaraz.fersdrive.login.AccountKeys
import io.github.marcosalcaraz.fersdrive.login.CookieJar
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.FixedCookies
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginResponse
import io.github.marcosalcaraz.fersdrive.login.SignedIn
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.delay
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.text.Collator
import java.util.Base64

private const val CHUNK = (1 shl 20) + CHUNK_OVERHEAD

/** Servidor con un árbol cifrado de verdad; las pruebas cambian [nodes] para portarse mal. */
class FakeDrive : DriveTransport {
    val server = FakeServer()
    override val jar: CookieJar = FixedCookies("${CookieJar.SESSION_COOKIE}=full")
    private val account = server.transport()

    val nodes = LinkedHashMap<Id, JSONObject>()
    val nk = HashMap<Id, ByteArray>()

    /** Nodos de otros: van por sus listas, no por `sync`. */
    val theirs = HashSet<Id>()
    val tombstones = ArrayList<JSONObject>()
    internal val versions = HashMap<Id, JSONObject>()

    /** Rotación, permisos, enlaces, solicitudes y llavero. */
    internal val sharing = FakeSharing(this)

    /** Las que ya no son la vigente, la más reciente primero. */
    val older = HashMap<Id, ArrayList<JSONObject>>()

    /** Lo que responde `/versions`, para que las pruebas mientan. */
    var listed: (List<JSONObject>) -> List<JSONObject> = { it }
    var trashedAt = "2026-01-02T03:04:05.678Z"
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
        if (parent in theirs) theirs += id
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
        purgeNote(id)
    }

    fun purgeNote(id: Id) {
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
        older.getOrPut(file) { ArrayList() }.add(0, JSONObject(before.toString()).put("current", false))
        val version = Id.parse(now.getString("id"))
        val cvk = unwrapContentKey(nk.getValue(temp), Base64.getUrlDecoder().decode(now.getString("wrappedCvk")), version, temp, 0)
        versions[file] = now.put("wrappedCvk", encodeB64Url(wrapContentKey(nk.getValue(file), cvk, version, file, 0)))
        nodes.remove(temp)
        touch(file).put("currentVersionId", version.toString())
        return before
    }

    fun olderOf(file: Id): List<Id> = older[file].orEmpty().map { it.id("id") }

    fun versionOf(file: Id): Id = Id.parse(versions.getValue(file).getString("id"))

    // --- Lo que otros comparten conmigo ---------------------------------------------------------

    /** Otra persona, con su propia raíz (que a mí no me llega). */
    inner class Person(val id: Id, val username: String) {
        var identity = Identity.generate()
        val root = Id.random()

        init {
            nk[root] = randomBytes(32)
            theirs += root
        }
        fun contact() = id.toString() to mapOf(
            "username" to username, "fingerprint" to identityFingerprint(identity.signPublicKey, identity.enc.publicKey), "pkSign" to encodeB64Url(identity.signPublicKey), "pkEnc" to encodeB64Url(identity.enc.publicKey), "epoch" to 1L,
        )
    }

    class Share(val id: Id, var node: Id, var role: GrantRole, val from: Person, var epoch: Long, var sealed: ByteArray, var signature: ByteArray) {
        var nested = false
    }
    val shares = LinkedHashMap<Id, Share>()

    fun share(from: Person, node: Id, role: GrantRole = GrantRole.READER, id: Id = Id.random()): Share {
        val epoch = if (node in nodes) epochOf(node) else 0
        val sealed = sealNodeKeyForUser(server.identity.enc.publicKey, node, epoch, nk.getValue(node))
        val signature = signGrant(from.identity.signSeed, Grant(id, node, Ids.user, role, epoch, 1, sealed), server.identity.enc.publicKey)
        return Share(id, node, role, from, epoch, sealed, signature).also { shares[id] = it }
    }

    /** Llavero con esas personas aceptadas. */
    fun accept(vararg people: Person, counter: Long = 1, grantEpochs: Map<Id, Long> = emptyMap()) =
        keyring(counter, emptyMap(), contacts = people.associate { it.contact() }, grantEpochs = grantEpochs)

    /** Nodos de cada lista recibida, para que las pruebas añadan los suyos. */
    var tamper: (Share, List<JSONObject>) -> List<JSONObject> = { _, l -> l }

    /** Entre que se prepara una lista y llega. */
    var after: (String) -> Unit = {}

    private fun received() = JSONArray(
        shares.values.map { s ->
            val i = s.from.identity
            JSONObject().put("id", s.id.toString()).put("role", s.role.name.lowercase()).put("keyEpoch", s.epoch)
                .put("sealedKey", encodeB64Url(s.sealed)).put("signature", encodeB64Url(s.signature)).put("nested", s.nested)
                .put("node", JSONObject().put("id", s.node.toString()))
                .put(
                    "owner",
                    JSONObject().put("id", s.from.id.toString()).put("username", s.from.username).put("keyVersion", 1)
                        .put("pkEnc", encodeB64Url(i.enc.publicKey)).put("pkSign", encodeB64Url(i.signPublicKey))
                        .put("pkSig", encodeB64Url(signEncryptionKey(i.signSeed, s.from.id, i.enc.publicKey))),
                )
        },
    ).toString()

    private fun receivedTree(path: String): LoginResponse {
        val (id, limit, after) = Regex("/api/shares/received/([^/]+)/nodes\\?limit=(\\d+)(?:&after=(.+))?").matchEntire(path)!!.destructured
        val s = shares[Id.parse(id)] ?: return FakeServer.error(404, "not_found")
        val out = LinkedHashMap<Id, JSONObject>()
        fun add(at: Id) {
            val n = nodes[at] ?: return
            if (!n.isNull("trashedAt")) return
            out[at] = JSONObject(n.toString()).also { if (at == s.node) it.put("parentId", JSONObject.NULL) }
            nodes.values.filter { it.optString("parentId") == at.toString() }.map { it.id("id") }.forEach(::add)
        }
        add(s.node)
        val all = (if (limit == "1") out.values.toList() else tamper(s, out.values.toList())).sortedBy { it.getString("id") }.filter { it.getString("id") > after }
        val page = all.take(minOf(pageSize, limit.toInt()))
        return FakeServer.ok(JSONObject().put("nodes", JSONArray(page)).put("hasMore", all.size > page.size).toString())
    }

    var usage = """{"usedBytes":95,"quotaBytes":100,"breakdown":{"files":20,"oldVersions":30,"trash":45},"trashRetentionDays":30,"versionKeepCount":10,"versionKeepDays":30}"""

    /** Derivados cifrados, por versión. */
    val derivatives = HashMap<Pair<Id, String>, ByteArray>()
    var revokedDerivatives = false

    private fun wire(v: JSONObject): JSONObject {
        val id = v.id("id")
        return JSONObject(v.toString()).put("derivatives", JSONArray(derivatives.keys.filter { it.first == id }.map { it.second }))
    }

    /** Quien tiene la clave del archivo le pone una miniatura. */
    fun illustrate(file: Id, image: ByteArray, kind: DerivativeKind = DerivativeKind.THUMB) {
        val v = versions.getValue(file)
        derivatives[v.id("id") to kind.name.lowercase()] = Derivatives.seal(cvkOf(file), v.id("blobId"), kind, image)
    }

    fun derivativeOf(file: Id, kind: DerivativeKind): ByteArray? =
        derivatives[versionOf(file) to kind.name.lowercase()]?.let { Derivatives.open(cvkOf(file), versions.getValue(file).id("blobId"), kind, it) }

    override fun get(path: String, max: Int) = object : GetCall {
        override fun read() = derivative(path, max)
        override fun cancel() = Unit
    }

    private fun derivative(path: String, max: Int): ByteArray {
        calls += path
        if (offline) throw IOException("offline")
        if (revoked) throw LoginError("unauthorized", status = 401)
        val (version, kind) = Regex("/api/versions/(.+)/derivatives/(.+)").matchEntire(path)!!.destructured
        return readAtMost((derivatives[Id.parse(version) to kind] ?: throw LoginError("not_found", status = 404)).inputStream(), max)
    }

    fun keyring(
        counter: Long,
        epochs: Map<Id, Long>,
        rotations: Set<Id> = emptySet(),
        grants: Map<Id, String> = emptyMap(),
        contacts: Map<String, Any?> = emptyMap(),
        grantEpochs: Map<Id, Long> = emptyMap(),
    ) {
        val value = mapOf(
            "v" to 3L,
            "epochs" to epochs.mapKeys { it.key.toString() },
            "contacts" to contacts,
            "grantEpochs" to grantEpochs.mapKeys { it.key.toString() },
            "rotations" to rotations.associate { it.toString() to mapOf("revoked" to emptyList<String>(), "reason" to "revoke", "at" to "") },
            "grants" to grants.entries.associate { (node, who) -> Id.random().toString() to mapOf("nodeId" to node.toString(), "granteeId" to who) },
        )
        encPrefs = encryptPrefs(server.mk, Ids.user, Prefs(counter, value))
        prefsVersion++
    }

    /** `MÉTODO ruta` de lo que cambia algo. */
    val writes = ArrayList<String>()

    /** Respuesta en vez de la del servidor, o un efecto justo antes. */
    var before: (String) -> LoginResponse? = { null }

    /** true: el servidor lo hizo, pero la respuesta se pierde. */
    var lose: (String) -> Boolean = { false }
    var pending: Set<Id> = emptySet()

    /** Servidor anterior: no conoce `sourceVersionId`. */
    var strictCopy = false

    /** Servidor que copia la vigente aunque se le pida otra. */
    var blindCopy = false

    override fun send(method: String, path: String, json: String?): LoginResponse {
        val call = "$method $path"
        if (!offline && !revoked) before(call)?.let { return it }
        val res = handle(method, path, json)
        if (method != "GET" && listOf("nodes", "files", "uploads", "shares", "links", "requests").any { path.startsWith("/api/$it") }) writes += call
        if (lose(call)) throw IOException("lost")
        return res
    }

    private fun handle(method: String, path: String, json: String?): LoginResponse {
        calls += path
        if (offline) throw IOException("offline")
        if (revoked) return FakeServer.error(401, "unauthorized")
        onCall(path)?.let { return it }
        try {
            sharing.handle(method, path, JSONObject(json ?: "{}"))?.let { return it }
        } catch (e: LoginError) {
            return FakeServer.error(e.status, e.code)
        }
        return when {
            path.startsWith("/api/sync") -> FakeServer.ok(sync(Regex("since=(\\d+)").find(path)!!.groupValues[1].toLong()))
            path == "/api/me/prefs" -> FakeServer.ok(
                JSONObject().put("encPrefs", encPrefs?.let(::encodeB64Url) ?: JSONObject.NULL).put("version", prefsVersion).toString(),
            )
            path == "/api/rotations/pending" -> FakeServer.ok(JSONObject().put("nodeIds", JSONArray(pending.map { it.toString() })).toString())
            path.startsWith("/api/uploads") || path == "/api/files" || path.startsWith("/api/nodes") && method != "GET" ->
                try {
                    FakeServer.ok(write(method, path.substringBefore('?').split('/').drop(2), JSONObject(json ?: "{}")))
                } catch (e: LoginError) {
                    FakeServer.error(e.status, e.code)
                }
            path == "/api/shares/received" -> FakeServer.ok(received())
            path.startsWith("/api/shares/received/") -> receivedTree(path).also { if ("limit=1000" in path) after(path) }
            path == "/api/me/usage" -> FakeServer.ok(usage)
            path.endsWith("/versions") -> {
                val id = Id.parse(path.split('/')[3])
                if (id !in nodes) return FakeServer.error(404, "not_found")
                FakeServer.ok(JSONArray(listed((listOf(versions.getValue(id)) + older[id].orEmpty()).map(::wire))).toString())
            }
            else -> account.send(method, path, json)
        }
    }

    // --- Escrituras, con las comprobaciones del servidor de verdad ------------------------------

    class Pushed(val id: Id, val node: Id, val body: JSONObject, val chunks: Long) {
        val data = java.util.TreeMap<Long, ByteArray>()
        val version get() = Id.parse(body.getString("id"))
    }

    val uploads = LinkedHashMap<Id, Pushed>()

    /** Trozos recibidos, también repetidos. */
    var received = 0
    var completed = 0

    private fun fail(code: String, status: Int = 409): Nothing = throw LoginError(code, status = status)
    internal fun JSONObject.id(key: String) = Id.parse(getString(key))
    internal fun JSONObject.bytes(key: String) = Base64.getUrlDecoder().decode(getString(key))
    internal fun epochOf(id: Id) = nodes.getValue(id).getLong("keyEpoch")

    private fun parentFor(o: JSONObject): Id {
        val parent = o.id("parentId")
        val p = nodes[parent] ?: fail("not_found", 404)
        if (!p.isNull("trashedAt")) fail("trashed")
        if (epochOf(parent) != o.getLong("parentKeyEpoch")) fail("stale_key")
        return parent
    }

    private fun insert(o: JSONObject, folder: Boolean): JSONObject {
        val parent = parentFor(o)
        val id = o.id("id")
        if (id in nodes) fail("conflict")
        if (parent in theirs) theirs += id
        // Con su AAD: otro id, otra carpeta u otra epoch no se abriría.
        nk[id] = unwrapNodeKey(nk.getValue(parent), o.bytes("wrappedKey"), id, parent, 0)
        nodes[id] = JSONObject()
            .put("id", id.toString()).put("parentId", parent.toString()).put("type", if (folder) "folder" else "file")
            .put("encMeta", o.getString("encMeta")).put("wrappedKey", o.getString("wrappedKey")).put("wrapKind", "parent")
            .put("keyEpoch", 0).put("currentVersionId", JSONObject.NULL).put("cipherBytes", 0)
            .put("starred", false).put("shared", false).put("trashedAt", JSONObject.NULL).put("updatedAt", "2026-01-02T03:04:05.678Z")
        return touch(id)
    }

    private fun rehang(id: Id, o: JSONObject): JSONObject {
        val to = parentFor(o)
        if (epochOf(id) != o.getLong("keyEpoch")) fail("stale_key")
        assertArrayEquals(nk.getValue(id), unwrapNodeKey(nk.getValue(to), o.bytes("wrappedKey"), id, to, epochOf(id)))
        nodes.getValue(id).put("parentId", to.toString()).put("wrappedKey", o.getString("wrappedKey"))
        return touch(id)
    }

    private fun begin(node: Id, body: JSONObject): JSONObject {
        if (epochOf(node) != body.getLong("keyEpoch")) fail("stale_key")
        val chunks = maxOf(1, (body.getLong("cipherSize") - HEADER_BYTES + CHUNK - 1) / CHUNK)
        val u = Pushed(Id.random(), node, body, chunks)
        uploads[u.id] = u
        return json(u)
    }

    fun json(u: Pushed): JSONObject {
        val ranges = JSONArray()
        for (i in u.data.keys) ranges.put(JSONArray(listOf(i, i + 1)))
        return JSONObject().put("id", u.id.toString()).put("nodeId", u.node.toString()).put("versionId", u.version.toString())
            .put("blobId", u.body.getString("blobId")).put("keyEpoch", u.body.getLong("keyEpoch"))
            .put("wrappedCvk", u.body.getString("wrappedCvk")).put("encVmeta", u.body.getString("encVmeta"))
            .put("chunkLog2", 20).put("totalChunks", u.chunks).put("received", ranges)
    }

    private fun write(method: String, path: List<String>, o: JSONObject): String {
        if (path == listOf("files")) {
            val node = insert(o, folder = false)
            return JSONObject().put("node", node).put("upload", begin(o.id("id"), o.getJSONObject("version"))).toString()
        }
        if (path[0] == "uploads") {
            if (path.size == 1) return JSONArray(uploads.values.map(::json)).toString()
            val u = uploads[Id.parse(path[1])] ?: fail("not_found", 404)
            return when {
                path.size == 3 -> {
                    if (epochOf(u.node) != u.body.getLong("keyEpoch")) fail("stale_key")
                    if (u.data.size.toLong() != u.chunks) fail("upload_incomplete")
                    val blob = u.body.bytes("header") + u.data.values.fold(ByteArray(0)) { a, b -> a + b }
                    assertEquals(u.body.getLong("cipherSize"), blob.size.toLong())
                    blobs[u.version] = blob
                    versions[u.node] = JSONObject(u.body.toString()).put("formatVersion", 1).put("chunkLog2", 20).put("current", true)
                    nodes.getValue(u.node).put("currentVersionId", u.version.toString()).put("cipherBytes", blob.size)
                    uploads.remove(u.id)
                    completed++
                    JSONObject().put("node", touch(u.node)).toString()
                }
                method == "DELETE" -> {
                    uploads.remove(u.id)
                    if (nodes[u.node]?.isNull("currentVersionId") == true) purge(u.node)
                    "{}"
                }
                else -> json(u).toString()
            }
        }
        if (path.size == 1) return insert(o, folder = true).toString()
        val id = Id.parse(path[1])
        val n = nodes[id] ?: fail("not_found", 404)
        if (id in theirs && (method == "DELETE" && path.size != 3 || path.getOrNull(2) == "restore")) fail("forbidden", 403)
        when (path.getOrNull(2)) {
            null -> if (method == "DELETE") {
                if (n.isNull("trashedAt")) fail("not_trashed")
                fun drop(at: Id) {
                    nodes.values.filter { it.optString("parentId") == at.toString() }.map { it.id("id") }.forEach(::drop)
                    purge(at)
                }
                drop(id)
                return ""
            } else {
                if (o.has("parentId")) {
                    if (n.getString("parentId") != o.getString("expectedParentId")) fail("conflict")
                    return rehang(id, o).toString()
                }
                if (epochOf(id) != o.getLong("keyEpoch")) fail("stale_key")
                n.put("encMeta", o.getString("encMeta"))
            }
            "star" -> n.put("starred", method == "PUT")
            "trash" -> n.put("trashedAt", trashedAt)
            "restore" -> {
                if (n.isNull("trashedAt")) fail("not_trashed")
                if (o.has("parentId")) rehang(id, o)
                else if (nodes[n.id("parentId")]?.isNull("trashedAt") != true) fail("parent_unavailable")
                n.put("trashedAt", JSONObject.NULL)
            }
            "versions" -> if (path.size > 3) {
                val v = Id.parse(path[3])
                val now = versions.getValue(id)
                val list = older[id] ?: ArrayList()
                if (method == "DELETE") {
                    if (now.id("id") == v) fail("version_current")
                    if (!list.removeIf { it.id("id") == v }) fail("not_found", 404)
                } else {
                    if (!n.isNull("trashedAt")) fail("trashed")
                    if (now.id("id") != v) {
                        val chosen = list.firstOrNull { it.id("id") == v } ?: fail("not_found", 404)
                        list.remove(chosen)
                        list.add(0, now.put("current", false))
                        versions[id] = chosen.put("current", true)
                        n.put("currentVersionId", v.toString())
                    }
                }
            } else return JSONObject().put("upload", begin(id, o)).toString()
            "copy" -> {
                if (strictCopy) fail("invalid_request", 400)
                val from = o.getString("sourceVersionId")
                if (!blindCopy && versions.getValue(id).getString("id") != from) fail("version_changed")
                val copy = insert(o, folder = false)
                val source = versions.getValue(id)
                val version = o.id("versionId")
                blobs[version] = blobs.getValue(Id.parse(source.getString("id")))
                versions[o.id("id")] = JSONObject(source.toString()).put("id", version.toString()).put("wrappedCvk", o.getString("wrappedCvk"))
                copy.put("currentVersionId", version.toString()).put("cipherBytes", n.getLong("cipherBytes"))
                return copy.toString()
            }
            else -> fail("not_found", 404)
        }
        return touch(id).toString()
    }

    var onPut: () -> LoginResponse? = { null }

    override fun put(path: String, body: ByteArray, sha256: String?) = object : PutCall {
        @Volatile var cancelled = false
        override fun cancel() {
            cancelled = true
        }
        override fun send(): LoginResponse {
            onPut()?.let { return it }
            if (offline || cancelled) throw IOException("offline")
            if (revoked) return FakeServer.error(401, "unauthorized")
            Regex("/api/versions/(.+)/derivatives/(.+)").matchEntire(path)?.let {
                calls += path
                if (revokedDerivatives) return FakeServer.error(403, "forbidden")
                val key = Id.parse(it.groupValues[1]) to it.groupValues[2]
                if (derivatives.putIfAbsent(key, body) != null) return FakeServer.error(409, "derivative_exists")
                return FakeServer.ok("{}")
            }
            val (id, from, count) = Regex("/api/uploads/(.+)/chunks\\?from=(\\d+)&count=(\\d+)").matchEntire(path)!!.destructured
            val u = uploads[Id.parse(id)] ?: return FakeServer.error(404, "not_found")
            assertEquals(java.security.MessageDigest.getInstance("SHA-256").digest(body).joinToString("") { "%02x".format(it) }, sha256)
            for (i in 0 until count.toInt()) {
                u.data[from.toLong() + i] = body.copyOfRange(i * CHUNK, minOf(body.size, (i + 1) * CHUNK))
                received++
            }
            if (lose("PUT $path")) throw IOException("lost")
            return FakeServer.ok("{}")
        }
    }

    /** Otro dispositivo rota las claves de un nodo. */
    fun rotate(id: Id): Long {
        val o = nodes.getValue(id)
        val epoch = o.getLong("keyEpoch") + 1
        val parent = Id.parse(o.getString("parentId"))
        val old = nk.getValue(id)
        nk[id] = randomBytes(32)
        o.put("keyEpoch", epoch).put("wrappedKey", encodeB64Url(wrapNodeKey(nk.getValue(parent), nk.getValue(id), id, parent, epoch)))
            .put("encMeta", encodeB64Url(encryptNodeMeta(nk.getValue(id), id, NodeMeta(mapOf("name" to decryptNodeMeta(old, id, o.bytes("encMeta")).name)))))
        for (c in nodes.values.filter { it.optString("parentId") == id.toString() }) {
            val child = c.id("id")
            c.put("wrappedKey", encodeB64Url(wrapNodeKey(nk.getValue(id), nk.getValue(child), child, id, c.getLong("keyEpoch"))))
            touch(child)
        }
        touch(id)
        return epoch
    }

    // --- Lo que vería otro dispositivo ----------------------------------------------------------

    fun nameOf(id: Id): String = decryptNodeMeta(nk.getValue(id), id, nodes.getValue(id).bytes("encMeta")).name

    fun childNames(parent: Id): List<String> = childrenOf(parent).map(::nameOf).sorted()

    fun childrenOf(parent: Id): List<Id> =
        nodes.values.filter { it.optString("parentId") == parent.toString() && it.isNull("trashedAt") }.map { it.id("id") }

    fun cvkOf(file: Id): ByteArray = versions.getValue(file).let {
        unwrapContentKey(nk.getValue(file), it.bytes("wrappedCvk"), it.id("id"), file, epochOf(file))
    }

    fun metaOf(file: Id): VersionMeta = versions.getValue(file).let { decryptVersionMeta(cvkOf(file), it.id("blobId"), it.bytes("encVmeta")) }

    fun contentOf(file: Id): ByteArray {
        val v = versions.getValue(file)
        val out = ByteArrayOutputStream()
        ContentKeys(cvkOf(file), v.id("blobId"), v.getInt("chunkLog2")).use {
            decryptStream(it, ByteArrayInputStream(blobs.getValue(versionOf(file))), out)
        }
        return out.toByteArray()
    }

    private fun sync(since: Long): String {
        val all = (nodes.values.filter { it.id("id") !in theirs }.map { it to true } + tombstones.map { it to false })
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

    /** Rangos pedidos y qué se responde en su lugar. */
    val asked = ArrayList<LongRange>()
    var onRange: (ByteArray, Long, Long) -> ByteArray = { data, from, to -> data.copyOfRange(from.toInt(), to.toInt() + 1) }

    /** Las respuestas no llegan hasta que las cortan. */
    @Volatile var stuck: java.util.concurrent.CountDownLatch? = null
    val stuckStarted = java.util.concurrent.CountDownLatch(1)

    override fun range(version: Id, from: Long, to: Long, size: Long): BlobResponse {
        asked += from..to
        if (offline) throw IOException("offline")
        if (revoked) throw LoginError("unauthorized", status = 401)
        stuck?.let { cut ->
            return object : BlobResponse {
                override val input: InputStream get() {
                    stuckStarted.countDown()
                    cut.await(20, java.util.concurrent.TimeUnit.SECONDS)
                    throw IOException("cut")
                }
                override fun close() = cut.countDown()
            }
        }
        val body = onRange(blobs.getValue(version), from, to)
        return object : BlobResponse {
            override val input: InputStream = body.inputStream()
            override fun close() = Unit
        }
    }
}

/** Decodificador que solo apunta lo que le llega. */
class FakeDecoder(private val host: FakeExplorerHost) : Decoder {
    /** Lo que recibió entero, con su `commit`. */
    val images = ArrayList<Pair<ByteArray, Boolean>>()
    var closed = false
    override suspend fun image(size: Int, derivative: Boolean, fill: suspend (FileSink) -> Unit): Picture {
        val sink = FakeSink(SaveMode.OPEN, "", "")
        fill(sink)
        if (!sink.committed) throw DecodeError("gone")
        val bytes = sink.out?.toByteArray() ?: ByteArray(0)
        assertEquals(size, bytes.size)
        images += bytes to derivative
        return host.decoded(bytes, derivative)
    }
    override suspend fun pdf(reader: ContentReader): PdfPages = host.pdf(reader)
    override fun close() {
        closed = true
    }
}

class FakePicture(override val width: Int = 4, override val height: Int = 3, override val animated: Boolean = false) : Picture

class FakePlayback(val reader: ContentReader, val video: Boolean, val start: Long, val listener: Playback.Listener) : Playback {
    override var position = start
    var resumed = 0
    var released = false
    var onRelease: () -> Unit = {}
    override fun resume() {
        resumed++
    }
    override fun release() {
        if (!released) onRelease()
        released = true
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
    override val origin = "https://drive.test"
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
    override fun copyName(name: String) = "Copia de $name"

    /** Cola guardada en el teléfono. */
    var queue: ByteArray? = null
    val sources = HashMap<String, FakeSource>()

    /** Permisos de Android que se conservan. */
    val held = HashSet<String>()
    val grants = Grants(
        object : GrantStore {
            override fun held() = held.toSet()
            override fun take(uri: String) = held.add(uri)
            override fun drop(uri: String) {
                held -= uri
            }
        },
    ) { it }
    var refs: () -> Set<String>? = { null }
    var loadMs = 0L
    var unreadable = false
    var queueFull = false
    override suspend fun loadUploads(): ByteArray? {
        delay(loadMs)
        if (unreadable) throw IOException("EIO")
        return queue
    }
    override suspend fun saveUploads(sealed: ByteArray?): Boolean {
        if (!queueFull) queue = sealed
        return !queueFull
    }

    // --- Copias en el teléfono ---

    /** Pasa por su formato en disco, como la de verdad. */
    var tree: ByteArray? = null
    var treeSaves = 0
    override fun loadTree() = tree?.let(Snapshot::decode)
    override fun saveTree(s: Snapshot) {
        treeSaves++
        tree = s.encode()
    }
    var recents: ByteArray? = null
    override suspend fun loadRecents() = recents
    override suspend fun saveRecents(sealed: ByteArray) {
        recents = sealed
    }
    val thumbs = HashMap<Id, ByteArray>()
    override fun loadThumb(version: Id) = thumbs[version]
    override fun saveThumb(version: Id, sealed: ByteArray) {
        thumbs[version] = sealed
    }
    var rendered: (InputStream) -> Map<DerivativeKind, ByteArray>? = { null }
    override fun render(open: () -> InputStream) = open().use { rendered(it) }

    // --- Visor ---
    val decoders = ArrayList<FakeDecoder>()
    val playbacks = ArrayList<FakePlayback>()
    var decoded: suspend (ByteArray, Boolean) -> Picture = { _, _ -> FakePicture() }
    var pdf: suspend (ContentReader) -> PdfPages = { throw DecodeError("damaged") }
    override fun decoder() = FakeDecoder(this).also { decoders += it }
    override fun playback(reader: ContentReader, video: Boolean, position: Long, listener: Playback.Listener) =
        FakePlayback(reader, video, position, listener).also { playbacks += it }

    override fun source(ref: String): UploadSource = sources[ref] ?: FakeSource(ByteArray(0), ref = ref).apply { gone = true }
    override fun sweep() = grants.sweep(grants.epoch, listOf(refs()))
}

/** Archivo del teléfono que puede cambiar o desaparecer. */
class FakeSource(var bytes: ByteArray, val name: String = "foto.jpg", override val ref: String? = null, var mtime: Long? = 1000) : UploadSource {
    var gone = false
    var open = 0
    override fun info(w: Watch): SourceInfo = info()
    private fun info(): SourceInfo {
        if (gone) throw SourceError("source_gone")
        return SourceInfo(name, bytes.size.toLong(), mtime)
    }
    override fun open(w: Watch): SourceReader {
        info()
        open++
        return object : SourceReader {
            override fun read(at: Long, into: ByteArray, length: Int) {
                if (gone) throw SourceError("source_gone")
                if (at + length > bytes.size) throw SourceError("source_changed")
                bytes.copyInto(into, 0, at.toInt(), at.toInt() + length)
            }
            override fun endsAt(size: Long) = size == bytes.size.toLong()
            override fun close() {
                open--
            }
        }
    }
    fun picked(vararg dirs: String) = Picked(this, info(), "image/jpeg", dirs.toList())
}
