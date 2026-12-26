package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.ContentKeys
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.Json
import io.github.marcosalcaraz.fersdrive.crypto.VersionMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptChunk
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File
import java.util.Base64

/**
 * Lo que escribe la app, sobre el árbol de `tree.json`. `android-write.json` lo reproduce byte a byte esta
 * prueba y lo abre `packages/crypto/test/vectors.test.ts`. Con FD_WRITE_VECTORS=1 se regenera.
 */
class WriteVectorsTest : CryptoTestBase() {
    private val v = vectors("tree")
    private val drive = FakeDrive()
    private val api = DriveApi(drive)
    private val tree = DriveTree(Ids.user, Ids.root, v.bytes("mkHex"), EpochFloors(FloorMarks(Ids.user.toString()))).also {
        drive.onCall = { path -> if (path.startsWith("/api/sync")) FakeServer.ok(v.getJSONObject("sync").toString()) else null }
        it.apply(api.sync(0))
        it.loadKeyring(Base64.getUrlDecoder().decode(v.getJSONObject("prefs").getString("enc")))
    }

    private fun id(n: Int) = Id.parse("0190a1b2-c3d4-7e5f-8a9b-0000000001%02x".format(n))

    private fun node(n: NewNode, name: String) = linkedMapOf<String, Any?>(
        "id" to n.id.toString(), "parentId" to n.parent.toString(), "parentKeyEpoch" to n.parentEpoch,
        "encMeta" to encodeB64Url(n.encMeta), "wrappedKey" to encodeB64Url(n.wrappedKey), "name" to name,
    )

    private fun version(node: Id, x: NewVersion, keys: ContentKeys, meta: VersionMeta, plain: ByteArray) = keys.use {
        linkedMapOf<String, Any?>(
            "nodeId" to node.toString(), "id" to x.id.toString(), "blobId" to x.blob.toString(), "keyEpoch" to x.epoch,
            "cipherSize" to x.cipherSize, "wrappedCvk" to encodeB64Url(x.wrappedCvk), "encVmeta" to encodeB64Url(x.encVmeta),
            "vmeta" to meta.fields,
            "blobHex" to hex(x.header + encryptChunk(it, 0, true, plain)),
            "plainHex" to hex(plain),
        )
    }

    private fun build(): Map<String, Any?> = deterministic("fd-vectors/android-write") {
        val meta = VersionMeta(mapOf("size" to 100L, "mtime" to 1766534400000L, "mime" to "text/plain", "srcName" to "ñandú.txt"))
        val (file, first, keys) = tree.newFile(Ids.folder, id(2), "ñandú.txt", id(3), id(4), meta)
        val empty = VersionMeta(mapOf("size" to 0L, "srcName" to "vacío"))
        val (second, keys2) = tree.newVersion(Ids.file, id(5), id(6), empty)
        val (renamed, epoch) = tree.rename(Ids.file, "nuevo 😀.pdf")
        val moved = tree.rewrap(Ids.file, Ids.root)
        val source = drive.let {
            it.onCall = { path -> if (path.endsWith("/versions")) FakeServer.ok("[${v.getJSONObject("version")}]") else null }
            api.currentVersion(Ids.file)
        }
        val (copy, cvk) = tree.copyOf(Ids.file, source, Ids.root, id(7), id(8), "Copia de x")
        linkedMapOf(
            "note" to "Escrito por la app Android sobre tree.json; lo reproduce WriteVectorsTest y lo abre vectors.test.ts.",
            "folder" to node(tree.newFolder(Ids.root, id(1), "Carpeta 1"), "Carpeta 1"),
            "file" to node(file, "ñandú.txt"),
            "versions" to listOf(version(id(2), first, keys, meta, pattern(100, 5)), version(Ids.file, second, keys2, empty, ByteArray(0))),
            "rename" to linkedMapOf("keyEpoch" to epoch, "encMeta" to encodeB64Url(renamed), "name" to "nuevo 😀.pdf"),
            "move" to linkedMapOf(
                "expectedParentId" to moved.from.toString(), "parentId" to moved.to.toString(), "wrappedKey" to encodeB64Url(moved.wrappedKey),
                "keyEpoch" to moved.epoch, "parentKeyEpoch" to moved.parentEpoch,
            ),
            "copy" to node(copy, "Copia de x") + mapOf("versionId" to id(8).toString(), "wrappedCvk" to encodeB64Url(cvk)),
        )
    }

    @Test fun `lo que escribe la app se reproduce byte a byte`() {
        val built = Json.stringify(build())
        if (System.getenv("FD_WRITE_VECTORS") == "1") {
            File(System.getProperty("fd.cryptoVectors")!!, "android-write.json").writeText(built + "\n")
        }
        assertEquals(File(System.getProperty("fd.cryptoVectors")!!, "android-write.json").readText().trim(), built)
    }

    @Test fun `una subida empezada por la web se reanuda`() {
        val o = v.getJSONObject("version")
        val b = { key: String -> Base64.getUrlDecoder().decode(o.getString(key)) }
        val state = UploadState(id(9), Ids.file, Ids.version, Ids.blob, 1, b("wrappedCvk"), b("encVmeta"), 1, emptyList())
        val (keys, meta) = tree.openUpload(state)
        keys.close()
        assertEquals(1234, meta.size)
    }
}
