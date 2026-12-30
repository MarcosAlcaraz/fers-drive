package io.github.marcosalcaraz.fersdrive.crypto

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** `rotation.json`: la app da byte a byte lo mismo que la web a partir de la misma entrada. */
class RotationTest : CryptoTestBase() {
    private val v = vectors("rotation")
    private val input = v.getJSONObject("input").getJSONObject("rotation")
    private val expected = v.getJSONObject("output").getJSONObject("rotation")

    private fun JSONArray.objects() = List(length()) { getJSONObject(it) }
    private fun JSONArray.ids() = List(length()) { Id.parse(getString(it)) }
    private fun JSONObject.id(key: String) = Id.parse(getString(key))

    private fun node(o: JSONObject) = RotationNode(
        o.id("id"), o.id("parentId"), o.getLong("keyEpoch"), o.bytes("wrappedKeyHex"), o.bytes("encMetaHex"),
        if (o.getString("wrapKind") == "parent") WrapKind.PARENT else WrapKind.SEALED_REQUEST,
        if (o.isNull("wrapRef")) null else o.id("wrapRef"),
    )

    private fun version(o: JSONObject) = RotationVersion(o.id("id"), o.id("nodeId"), o.bytes("wrappedCvkHex"))

    private fun load(
        nodes: List<RotationNode> = input.getJSONArray("nodes").objects().map(::node),
        excluded: Set<Id> = input.getJSONArray("excluded").ids().toSet(),
    ) = RotationInput(
        input.id("rootId"), input.id("parentId"), input.bytes("parentNkHex"), nodes,
        input.getJSONArray("versions").objects().map(::version),
        input.getJSONArray("shares").objects().map { o ->
            val role = GrantRole.valueOf(o.getString("role").uppercase())
            val g = Grant(o.id("id"), o.id("nodeId"), o.id("granteeId"), role, o.getLong("keyEpoch"), o.getLong("granteeKeyVersion"), o.bytes("sealedHex"))
            RotationShare(g, o.bytes("recipientEncPkHex"), o.bytes("signatureHex"))
        },
        input.getJSONArray("links").objects().map { RotationLink(it.id("id"), it.id("nodeId"), it.getLong("keyEpoch"), it.bytes("ownerCopyHex")) },
        input.getJSONArray("requests").objects().map {
            RotationRequest(it.id("id"), it.id("folderId"), it.getLong("keyEpoch"), it.bytes("pkReqHex"), it.bytes("ownerKeyHex"))
        },
        excluded, input.bytes("signSeedHex"), input.bytes("masterKeyHex"),
    )

    private fun assertDropped(key: String, actual: List<Dropped>) = assertEquals(
        expected.getJSONArray(key).objects().map { it.getString("id") to it.getString("reason") },
        actual.map { it.id.toString() to it.reason.name.lowercase() },
    )

    @Test fun `la rotación es la de la web byte a byte`() {
        val out = deterministic("fd-vectors/rotation") { rotateSubtree(load()) }
        expected.getJSONArray("nodes").objects().zip(out.nodes).forEach { (e, n) ->
            assertEquals(e.getString("id") to e.getString("parentId"), n.id.toString() to n.parentId.toString())
            assertEquals(e.getLong("keyEpoch"), n.keyEpoch)
            assertHex(e.getString("wrappedKeyHex"), n.wrappedKey)
            assertHex(e.getString("encMetaHex"), n.encMeta)
        }
        assertEquals(expected.getJSONArray("nodes").length(), out.nodes.size)
        assertEquals(expected.getJSONArray("versions").objects().map { it.getString("id") to it.getString("wrappedCvkHex") }, out.versions.map { it.id.toString() to hex(it.wrappedCvk) })
        assertEquals(
            expected.getJSONArray("links").objects().map { listOf(it.getString("id"), it.getString("wrappedNkHex"), it.getString("ownerCopyHex")) },
            out.links.map { listOf(it.id.toString(), hex(it.wrappedNk), hex(it.ownerCopy)) },
        )
        assertEquals(expected.getJSONArray("requests").objects().map { it.getString("id") to it.getString("ownerKeyHex") }, out.requests.map { it.id.toString() to hex(it.ownerKey) })
        assertDropped("dropped", out.dropped)
        assertDropped("droppedLinks", out.droppedLinks)
        assertDropped("droppedRequests", out.droppedRequests)
        val lost = expected.getJSONObject("undecryptable")
        assertEquals(lost.getJSONArray("nodes").ids(), out.lostNodes)
        assertEquals(lost.getJSONArray("versions").ids(), out.lostVersions)
        assertEquals(lost.getJSONArray("names").ids(), out.lostNames)

        // Los permisos van sellados al azar: se abren con la clave nueva del nodo.
        assertEquals(expected.getJSONArray("shares").ids(), out.shares.map { it.id })
        val grantee = BoxKeyPair.fromSecret(input.bytes("granteeSecretKeyHex"))
        val owner = signPublicKeyFromSeed(input.bytes("signSeedHex"))
        val folder = out.nodes[0]
        val folderNk = unwrapNodeKey(input.bytes("parentNkHex"), folder.wrappedKey, folder.id, folder.parentId, folder.keyEpoch + 1)
        val (reader, editor) = out.shares
        val g = Grant(reader.id, folder.id, Id.parse("0190a1b2-c3d4-7e5f-8a9b-0000000002f0"), GrantRole.READER, 3, 3, reader.sealedKey)
        assertArrayEquals(folderNk, openGrant(grantee, g, reader.signature, owner))
        val file = out.nodes.first { it.id.toString().endsWith("02") }
        val fileNk = unwrapNodeKey(folderNk, file.wrappedKey, file.id, folder.id, file.keyEpoch + 1)
        assertArrayEquals(fileNk, openGrant(grantee, Grant(editor.id, file.id, g.granteeId, GrantRole.EDITOR, 2, 3, editor.sealedKey), editor.signature, owner))
    }

    @Test fun `aceptar un archivo recibido es como en la web byte a byte`() {
        val a = v.getJSONObject("input").getJSONObject("adopt")
        val e = v.getJSONObject("output").getJSONObject("adopt")
        val req = BoxKeyPair(a.bytes("reqPublicKeyHex"), a.bytes("reqSecretKeyHex"))
        val run = { versions: List<RotationVersion> ->
            rekeySealedFile(req, a.id("requestId"), node(a.getJSONArray("nodes").getJSONObject(0)), a.bytes("parentNkHex"), versions)
        }
        val versions = a.getJSONArray("versions").objects().map(::version)
        val out = deterministic("fd-vectors/adopt") { run(versions) }
        assertEquals(e.getLong("keyEpoch"), out.keyEpoch)
        assertHex(e.getString("wrappedKeyHex"), out.wrappedKey)
        assertHex(e.getString("encMetaHex"), out.encMeta)
        assertHex(e.getJSONArray("versions").getJSONObject(0).getString("wrappedCvkHex"), out.versions.single().wrappedCvk)
        // Una versión que no abre: no se acepta nada.
        assertCode(CryptoError.Code.DECRYPT_FAILED) { run(listOf(RotationVersion(versions[0].id, versions[0].nodeId, versions[0].wrappedCvk.flip(60)))) }
    }

    @Test fun `lo revocado no recibe la clave aunque sea válido`() {
        val all = rotateSubtree(load(excluded = emptySet()))
        val out = rotateSubtree(load(excluded = (all.shares.map { it.id } + all.links.map { it.id } + all.requests.map { it.id }).toSet()))
        assertTrue(out.shares.isEmpty() && out.links.isEmpty() && out.requests.isEmpty())
    }

    @Test fun `un plan que no cuadra se rechaza`() {
        val nodes = load().nodes
        fun copy(n: RotationNode, parent: Id = n.parentId, epoch: Long = n.keyEpoch, kind: WrapKind = n.wrapKind) =
            RotationNode(n.id, parent, epoch, n.wrappedKey, n.encMeta, kind, n.wrapRef)
        assertCode(CryptoError.Code.INVALID_ARGUMENT) { rotateSubtree(load(nodes + nodes[1])) }
        assertCode(CryptoError.Code.INVALID_ARGUMENT) { rotateSubtree(load(nodes.map { if (it === nodes[2]) copy(it, Ids.root) else it })) }
        // Un ciclo aparte de la raíz.
        assertCode(CryptoError.Code.INVALID_ARGUMENT) { rotateSubtree(load(nodes.map { if (it === nodes[3]) copy(it, nodes[4].id) else it })) }
        assertCode(CryptoError.Code.INVALID_ARGUMENT) { rotateSubtree(load(nodes.map { if (it === nodes[1]) copy(it, epoch = MAX_EPOCH) else it })) }
        assertCode(CryptoError.Code.IMPORT_PENDING) { rotateSubtree(load(nodes.map { if (it === nodes[1]) copy(it, kind = WrapKind.SEALED_IMPORT) else it })) }
        // La raíz tiene que abrir.
        assertCode(CryptoError.Code.DECRYPT_FAILED) { rotateSubtree(load(nodes.map { if (it === nodes[0]) copy(it, epoch = 1) else it })) }
    }
}
