package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.BoxKeyPair
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Grant
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.VersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.decryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.decryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.encryptVersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.openGrant
import io.github.marcosalcaraz.fersdrive.crypto.Prefs
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForRequest
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForUser
import io.github.marcosalcaraz.fersdrive.crypto.signEncryptionKey
import io.github.marcosalcaraz.fersdrive.crypto.signGrant
import io.github.marcosalcaraz.fersdrive.crypto.unwrapContentKey
import io.github.marcosalcaraz.fersdrive.crypto.unwrapNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapContentKey
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginResponse
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue

/** La parte de `apps/api/src/sharing.ts` y `links.ts` que usa el dueño, con sus comprobaciones. */
internal class FakeSharing(private val drive: FakeDrive) {
    /** Permiso que di yo. */
    class Out(val id: Id, val node: Id, val to: FakeDrive.Person, var role: String, var epoch: Long, var sealed: String, var signature: String)

    val people = ArrayList<FakeDrive.Person>()
    val out = LinkedHashMap<Id, Out>()
    val links = LinkedHashMap<Id, JSONObject>()
    val requests = LinkedHashMap<Id, JSONObject>()

    /** Rotaciones guardadas de verdad. */
    var rotations = 0

    /** Todo lo que se ha recibido, para buscar secretos. */
    val bodies = ArrayList<String>()

    /** Lo que un servidor deshonesto cambia del plan. */
    var tamper: (JSONObject) -> Unit = {}

    /** Claves que cada persona abrió alguna vez, con lo que le llegó. */
    private val known = HashMap<Id, ArrayList<ByteArray>>()

    /** Todos los sobres que ha llegado a servir: quien los guardara los sigue teniendo. */
    private val history = HashMap<String, JSONObject>()

    private fun remember() = drive.nodes.values.forEach { history["${it.getString("id")} ${it.getString("wrappedKey")}"] = JSONObject(it.toString()) }

    /** Los mismos, sin confundirse con los de [drive]. */
    private val ownLinks get() = links
    private val ownTamper get() = tamper

    private fun fail(code: String, status: Int = 409): Nothing = throw LoginError(code, status = status)
    private fun str(id: Id) = id.toString()

    fun person(name: String) = drive.Person(Id.random(), name).also { people += it }

    fun identity(p: FakeDrive.Person) = JSONObject().put("id", str(p.id)).put("username", p.username).put("keyVersion", 1)
        .put("pkEnc", encodeB64Url(p.identity.enc.publicKey)).put("pkSign", encodeB64Url(p.identity.signPublicKey))
        .put("pkSig", encodeB64Url(signEncryptionKey(p.identity.signSeed, p.id, p.identity.enc.publicKey)))

    private val me get() = drive.server.identity

    /** Permiso que ya existía, firmado por mí; con otra [seed], uno falso. */
    fun grant(to: FakeDrive.Person, node: Id, role: GrantRole = GrantRole.READER, seed: ByteArray = me.signSeed): Out {
        val id = Id.random()
        val epoch = drive.epochOf(node)
        val sealed = sealNodeKeyForUser(to.identity.enc.publicKey, node, epoch, drive.nk.getValue(node))
        val signature = signGrant(seed, Grant(id, node, to.id, role, epoch, 1, sealed), to.identity.enc.publicKey)
        return Out(id, node, to, role.name.lowercase(), epoch, encodeB64Url(sealed), encodeB64Url(signature)).also {
            out[id] = it
            open(it)
        }
    }

    /** El destinatario abre lo suyo, con la firma: así se ve también que la app firma y sella bien. */
    private fun open(s: Out) = with(drive) {
        val o = JSONObject().put("a", s.sealed).put("b", s.signature)
        val grant = Grant(s.id, s.node, s.to.id, GrantRole.valueOf(s.role.uppercase()), s.epoch, 1, o.bytes("a"))
        try {
            val key = openGrant(s.to.identity.enc, grant, o.bytes("b"), me.signPublicKey)
            known.getOrPut(s.to.id) { ArrayList() } += key
            key
        } catch (_: CryptoError) {
            null
        }
    }

    /** ¿Puede [p] abrir ahora [node] con todo lo que ha visto, aunque el servidor le ayude? */
    fun canRead(p: FakeDrive.Person, node: Id): Boolean {
        remember()
        val keys = known[p.id].orEmpty().toMutableList()
        do {
            val before = keys.size
            for (n in history.values) with(drive) {
                val parent = n.optString("parentId").takeIf { it.length == 36 }?.let(Id::parse) ?: return@with
                for (k in keys.toList()) {
                    val nk = try {
                        unwrapNodeKey(k, n.bytes("wrappedKey"), n.id("id"), parent, n.getLong("keyEpoch"))
                    } catch (_: CryptoError) {
                        continue
                    }
                    if (keys.none { it.contentEquals(nk) }) keys += nk
                }
            }
        } while (keys.size > before)
        return keys.any { it.contentEquals(drive.nk.getValue(node)) }
    }

    /** Llavero con esos permisos y esas personas. */
    fun keyring(grants: List<Out>, vararg contacts: FakeDrive.Person, change: KeyringPrefs.() -> Unit = {}) = editKeyring {
        for (p in contacts) this.contacts[p.id.toString()] = p.contact().second.let {
            KeyringPrefs.Contact(p.username, it["pkSign"] as String, it["pkEnc"] as String, it["fingerprint"] as String, false, "")
        }
        for (g in grants) this.grants[g.id] = KeyringPrefs.GrantRecord(g.node, g.to.id.toString())
        change()
    }

    val prefs get() = KeyringPrefs.parse(drive.encPrefs?.let { decryptPrefs(drive.server.mk, Ids.user, it).value })

    /** Otro dispositivo cambia el llavero. */
    fun editKeyring(change: KeyringPrefs.() -> Unit) {
        val counter = drive.encPrefs?.let { decryptPrefs(drive.server.mk, Ids.user, it).counter } ?: 0
        drive.encPrefs = encryptPrefs(drive.server.mk, Ids.user, Prefs(counter + 1, prefs.apply(change).toJson()))
        drive.prefsVersion++
    }

    fun subtree(root: Id): List<Id> {
        val out = arrayListOf(root)
        var i = 0
        while (i < out.size) {
            val at = out[i++].toString()
            drive.nodes.values.filter { it.optString("parentId") == at }.mapTo(out) { Id.parse(it.getString("id")) }
        }
        return out
    }

    private fun json(s: Out, signature: Boolean) = JSONObject().put("id", str(s.id)).put("nodeId", str(s.node)).put("role", s.role).put("keyEpoch", s.epoch)
        .put("granteeKeyVersion", 1).put("sealedKey", s.sealed).put("grantee", identity(s.to)).put("createdAt", "2026-01-02T03:04:05.678Z")
        .also { if (signature) it.put("signature", s.signature) }

    /** La vigente y las anteriores. */
    private fun versionsOf(id: Id): List<JSONObject> = listOfNotNull(drive.versions[id]) + drive.older[id].orEmpty()

    private fun plan(root: Id): JSONObject = with(drive) {
        val all = subtree(root)
        fun <T> list(items: Iterable<T>, block: (T) -> JSONObject) = JSONArray(items.map(block))
        JSONObject().put("rootId", str(root)).put("parentId", nodes.getValue(root).getString("parentId"))
            .put("nodes", list(all) { id ->
                val n = nodes.getValue(id)
                JSONObject().put("id", str(id)).put("parentId", n.getString("parentId")).put("keyEpoch", n.getLong("keyEpoch"))
                    .put("wrappedKey", n.getString("wrappedKey")).put("encMeta", n.getString("encMeta")).put("wrapKind", n.getString("wrapKind"))
                    .put("wrapRef", n.opt("wrapRef") ?: JSONObject.NULL)
            })
            .put("versions", list(all.flatMap { id -> versionsOf(id).map { id to it } }) { (id, v) ->
                JSONObject().put("id", v.getString("id")).put("nodeId", str(id)).put("wrappedCvk", v.getString("wrappedCvk"))
            })
            .put("shares", list(out.values.filter { it.node in all }) { json(it, true) })
            .put("links", list(ownLinks.values.filter { it.id("nodeId") in all }) {
                JSONObject().put("id", it.getString("id")).put("nodeId", it.getString("nodeId")).put("keyEpoch", it.getLong("keyEpoch")).put("ownerCopy", it.getString("ownerCopy"))
            })
            .put("requests", list(requests.values.filter { it.id("folderId") in all }) {
                JSONObject().put("id", it.getString("id")).put("folderId", it.getString("folderId")).put("keyEpoch", it.getLong("keyEpoch"))
                    .put("pkReq", it.getString("pkReq")).put("ownerKey", it.getString("ownerKey"))
            })
    }

    /** Atómico, y solo si cubre exactamente lo que hay ahora. */
    private fun commit(root: Id, o: JSONObject): String = with(drive) {
        val all = subtree(root)
        fun rows(key: String) = o.getJSONArray(key).let { a -> List(a.length()) { a.getJSONObject(it) } }
        fun ids(key: String) = o.getJSONArray(key).let { a -> List(a.length()) { Id.parse(a.getString(it)) } }
        val apart = rows("quarantine").flatMap { subtree(it.id("id")) }.toSet()
        val left = all.filter { it !in apart }
        val sent = rows("nodes")
        if (sent.map { it.id("id") }.toSet() != left.toSet() || sent.size != left.size) fail("rotation_stale")
        for (n in sent) {
            val now = nodes.getValue(n.id("id"))
            if (now.getLong("keyEpoch") != n.getLong("keyEpoch") || now.getString("parentId") != n.getString("parentId")) fail("rotation_stale")
            if (now.getString("wrapKind") == "sealed_import") fail("import_pending")
        }
        fun cover(kept: List<Id>, dropped: List<Id>, now: Set<Id>) {
            if ((kept + dropped).toSet() != now || kept.size + dropped.size != now.size) fail("rotation_stale")
        }
        cover(rows("versions").map { it.id("id") }, emptyList(), left.flatMap(::versionsOf).map { it.id("id") }.toSet())
        cover(rows("shares").map { it.id("id") }, ids("dropShares"), out.values.filter { it.node in left }.map { it.id }.toSet())
        cover(rows("links").map { it.id("id") }, ids("dropLinks"), ownLinks.values.filter { it.id("nodeId") in left }.map { it.id("id") }.toSet())
        cover(rows("requests").map { it.id("id") }, ids("dropRequests"), requests.values.filter { it.id("folderId") in left }.map { it.id("id") }.toSet())

        // Lo que vería otro dispositivo: cada clave se abre por su camino nuevo y todo sigue legible.
        val cvks = left.filter { it in versions }.associateWith(::cvkOf)
        for (n in sent.sortedBy { left.indexOf(it.id("id")) }) {
            val id = n.id("id")
            val parent = n.id("parentId")
            val epoch = n.getLong("keyEpoch") + 1
            val name = try {
                nameOf(id)
            } catch (_: CryptoError) {
                null
            }
            nk[id] = unwrapNodeKey(nk.getValue(parent), n.bytes("wrappedKey"), id, parent, epoch)
            nodes.getValue(id).put("keyEpoch", epoch).put("wrappedKey", n.getString("wrappedKey")).put("encMeta", n.getString("encMeta"))
                .put("wrapKind", "parent").put("wrapRef", JSONObject.NULL)
            if (name != null) assertEquals(name, nameOf(id))
            touch(id)
        }
        val byVersion = left.flatMap(::versionsOf).associateBy { it.getString("id") }
        for (v in rows("versions")) byVersion.getValue(v.getString("id")).put("wrappedCvk", v.getString("wrappedCvk"))
        for ((id, cvk) in cvks) assertArrayEquals(cvk, cvkOf(id))
        for (s in rows("shares")) out.getValue(s.id("id")).run {
            epoch++
            sealed = s.getString("sealedKey")
            signature = s.getString("signature")
            assertArrayEquals(nk.getValue(node), open(this))
        }
        for (l in rows("links")) ownLinks.getValue(l.id("id")).run {
            put("keyEpoch", getLong("keyEpoch") + 1).put("wrappedNk", l.getString("wrappedNk")).put("ownerCopy", l.getString("ownerCopy"))
        }
        for (r in rows("requests")) requests.getValue(r.id("id")).run { put("keyEpoch", getLong("keyEpoch") + 1).put("ownerKey", r.getString("ownerKey")) }
        ids("dropShares").forEach(out::remove)
        ids("dropLinks").forEach(ownLinks::remove)
        ids("dropRequests").forEach(requests::remove)
        out.values.removeAll { it.node in apart }
        ownLinks.values.removeAll { it.id("nodeId") in apart }
        for (q in rows("quarantine")) {
            val n = nodes.getValue(q.id("id")).put("parentId", str(Ids.root)).put("trashedAt", "2026-01-02T03:04:05.678Z")
            if (q.has("wrappedKey")) n.put("wrappedKey", q.getString("wrappedKey"))
            touch(q.id("id"))
        }
        pending = pending - all.toSet()
        rotations++
        "{}"
    }

    // --- Solicitudes: quien envía ---------------------------------------------------------------

    /** Alguien sube un archivo por la solicitud, con las claves del fragmento. */
    fun receive(request: Id, name: String, from: String? = null, content: ByteArray = ByteArray(10)): Id = with(drive) {
        val r = requests.getValue(request)
        val folder = r.id("folderId")
        val id = file(folder, name, content)
        val key = nk.getValue(id)
        val meta = linkedMapOf<String, Any?>("name" to name).apply { from?.let { put("from", it) } }
        nodes.getValue(id).put("wrapKind", "sealed_request").put("wrapRef", str(request))
            .put("wrappedKey", encodeB64Url(sealNodeKeyForRequest(r.bytes("pkReq"), id, request, key)))
            .put("encMeta", encodeB64Url(encryptNodeMeta(key, id, NodeMeta(meta))))
        r.put("usedFiles", r.getInt("usedFiles") + 1)
        touch(id)
        id
    }

    private fun wire(r: JSONObject) = JSONObject(r.toString()).put(
        "pending",
        drive.nodes.values.count { it.optString("wrapRef") == r.getString("id") && it.getString("wrapKind") == "sealed_request" },
    )

    // --- Peticiones -----------------------------------------------------------------------------

    fun handle(method: String, path: String, o: JSONObject): LoginResponse? = with(drive) {
        if (method != "GET") {
            bodies += "$path $o"
            remember()
        }
        val p = path.substringBefore('?').split('/').drop(2)
        fun mine(id: Id): JSONObject = nodes[id]?.takeIf { id !in theirs } ?: fail("not_found", 404)
        fun sharable(id: Id) = mine(id).also {
            if (it.isNull("parentId")) fail("forbidden", 403)
            if (!it.isNull("trashedAt")) fail("trashed")
            if (it.getString("wrapKind") != "parent") fail("request_pending")
        }
        val ok = { body: Any -> FakeServer.ok(body.toString()) }
        when {
            path == "/api/me/prefs" && method == "PUT" -> {
                if (o.getLong("expectedVersion") != prefsVersion) fail("conflict")
                encPrefs = o.bytes("encPrefs")
                ok(JSONObject().put("version", ++prefsVersion))
            }
            path.startsWith("/api/users/lookup") -> {
                val name = path.substringAfter("username=")
                ok(identity(people.firstOrNull { it.username == name } ?: fail("not_found", 404)))
            }
            p.size == 3 && p[0] == "nodes" && p[2] == "rotation" -> {
                val id = Id.parse(p[1])
                mine(id)
                if (method == "GET") ok(plan(id).also(ownTamper)) else ok(commit(id, o))
            }
            p.size == 3 && p[0] == "nodes" && p[2] == "shares" -> {
                val id = Id.parse(p[1])
                if (method == "GET") {
                    mine(id)
                    val above = generateSequence(nodes.getValue(id).opt("parentId") as? String) { nodes.getValue(Id.parse(it)).opt("parentId") as? String }.toSet()
                    fun list(keep: (Out) -> Boolean) = JSONArray(out.values.filter(keep).map { json(it, false) })
                    ok(JSONObject().put("direct", list { it.node == id }).put("inherited", list { str(it.node) in above }).put("rotationPending", id in pending))
                } else {
                    if (sharable(id).getLong("keyEpoch") != o.getLong("keyEpoch")) fail("stale_key")
                    val to = people.firstOrNull { str(it.id) == o.getString("granteeId") } ?: fail("not_found", 404)
                    if (out.values.any { it.node == id && it.to.id == to.id }) fail("conflict")
                    val s = Out(o.id("id"), id, to, o.getString("role"), o.getLong("keyEpoch"), o.getString("sealedKey"), o.getString("signature"))
                    out[s.id] = s
                    assertArrayEquals(nk.getValue(id), open(s))
                    ok(json(s, false))
                }
            }
            p.size == 2 && p[0] == "shares" && p[1] != "received" -> {
                val id = Id.parse(p[1])
                if (method == "DELETE" && id in shares) {
                    shares.remove(id)
                    return ok("{}")
                }
                val s = out[id] ?: fail("not_found", 404)
                if (method == "DELETE") {
                    out.remove(id)
                    pending = pending + s.node
                } else {
                    if (s.epoch != o.getLong("keyEpoch")) fail("stale_key")
                    s.role = o.getString("role")
                    s.signature = o.getString("signature")
                    assertTrue(open(s) != null)
                }
                ok("{}")
            }
            p.size == 3 && p[0] == "nodes" && p[2] == "links" -> {
                val id = Id.parse(p[1])
                if (method == "GET") return ok(JSONArray(ownLinks.values.filter { it.id("nodeId") == id }))
                if (sharable(id).getLong("keyEpoch") != o.getLong("keyEpoch")) fail("stale_key")
                val l = JSONObject(o.toString()).put("nodeId", str(id)).put("hasPassword", !o.isNull("password")).put("downloadCount", 0).put("createdAt", "2026-01-02T03:04:05.678Z")
                ownLinks[o.id("id")] = l
                ok(l)
            }
            p.size == 2 && p[0] == "links" -> {
                val l = ownLinks[Id.parse(p[1])] ?: fail("not_found", 404)
                if (method == "DELETE") {
                    ownLinks.remove(l.id("id"))
                    pending = pending + l.id("nodeId")
                    return ok("{}")
                }
                for (k in listOf("expiresAt", "maxDownloads")) if (o.has(k)) l.put(k, o.get(k))
                o.optJSONObject("credentials")?.let { c ->
                    if (c.getLong("keyEpoch") != epochOf(l.id("nodeId"))) fail("stale_key")
                    c.keys().forEach { l.put(it, c.get(it)) }
                    l.put("hasPassword", !c.isNull("password"))
                }
                ok(l)
            }
            path == "/api/requests" -> ok(JSONArray(requests.values.map(::wire)))
            p.size == 3 && p[0] == "nodes" && p[2] == "requests" -> {
                val id = Id.parse(p[1])
                if (sharable(id).getLong("keyEpoch") != o.getLong("keyEpoch")) fail("stale_key")
                val r = JSONObject(o.toString()).put("folderId", str(id)).put("usedFiles", 0).put("usedBytes", 0).put("closedAt", JSONObject.NULL).put("createdAt", "2026-01-02T03:04:05.678Z")
                requests[o.id("id")] = r
                ok(wire(r))
            }
            p[0] == "requests" -> {
                val r = requests[Id.parse(p[1])] ?: fail("not_found", 404)
                if (r.isNull("closedAt")) r.put("closedAt", "2026-02-02T03:04:05.678Z")
                if (method == "DELETE") {
                    if (wire(r).getInt("pending") > 0) fail("request_pending")
                    requests.remove(r.id("id"))
                    return FakeServer.ok("")
                }
                ok(wire(r))
            }
            p.size == 3 && p[0] == "nodes" && p[2] == "adopt" -> {
                val id = Id.parse(p[1])
                val n = mine(id)
                val parent = n.id("parentId")
                if (n.getString("wrapKind") != "sealed_request") fail("conflict")
                if (n.getLong("keyEpoch") != o.getLong("keyEpoch") || epochOf(parent) != o.getLong("parentKeyEpoch")) fail("stale_key")
                val v = o.getJSONArray("versions").getJSONObject(0)
                if (v.getString("id") != versions.getValue(id).getString("id")) fail("rotation_stale")
                val cvk = cvkOf(id)
                nk[id] = unwrapNodeKey(nk.getValue(parent), o.bytes("wrappedKey"), id, parent, o.getLong("keyEpoch") + 1)
                n.put("keyEpoch", o.getLong("keyEpoch") + 1).put("wrappedKey", o.getString("wrappedKey")).put("encMeta", o.getString("encMeta"))
                    .put("wrapKind", "parent").put("wrapRef", JSONObject.NULL)
                versions.getValue(id).put("wrappedCvk", v.getString("wrappedCvk"))
                assertArrayEquals(cvk, cvkOf(id))
                ok(touch(id))
            }
            else -> null
        }
    }
}
