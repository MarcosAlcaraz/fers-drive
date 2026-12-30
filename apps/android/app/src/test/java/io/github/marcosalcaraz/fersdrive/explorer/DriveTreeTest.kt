package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.LoginError
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.util.Base64

/** El árbol frente a un servidor que sirve lo que quiere: las reglas de `store.ts`. */
class DriveTreeTest : CryptoTestBase() {
    private val drive = FakeDrive()
    private val api = DriveApi(drive)
    private val marks = FloorMarks(Ids.user.toString())
    private val tree = DriveTree(Ids.user, Ids.root, drive.server.mk, EpochFloors(marks))

    private fun sync() {
        do {
            val page = api.sync(tree.since)
            tree.apply(page)
        } while (page.hasMore)
    }

    private fun names(folder: Id): List<String> {
        tree.assertOpen(folder)
        val nodes = tree.childrenOf(folder)
        tree.decryptNames(nodes)
        return nodes.map { n -> tree.peekName(n).let { (it as? NodeName.Known)?.name ?: it.toString() } }.sorted()
    }

    private fun code(block: () -> Unit) = assertThrows(TreeError::class.java) { block() }.code

    @Test fun `vector compartido con la web`() {
        val v = vectors("tree")
        val mk = v.bytes("mkHex")
        val root = Id.parse(v.getString("rootId"))
        val tree = DriveTree(Id.parse(v.getString("userId")), root, mk, EpochFloors(marks))
        drive.onCall = { if (it.startsWith("/api/sync")) FakeServer.ok(v.getJSONObject("sync").toString()) else null }
        tree.apply(api.sync(0))
        tree.loadKeyring(Base64.getUrlDecoder().decode(v.getJSONObject("prefs").getString("enc")))
        assertEquals(2, tree.floors.floor(Ids.folder))
        val expected = v.getJSONObject("names")
        for ((parent, id) in listOf(root to Ids.folder, Ids.folder to Ids.file)) {
            tree.assertOpen(parent)
            tree.decryptNames(tree.childrenOf(parent))
            assertEquals(expected.getString(id.toString()), (tree.peekName(tree.node(id)!!) as NodeName.Known).name)
        }
        drive.onCall = { if (it.endsWith("/versions")) FakeServer.ok("[${v.getJSONObject("version")}]") else null }
        tree.openVersion(Ids.file, api.currentVersion(Ids.file)) { cvk, meta ->
            assertHex(v.getString("cvkHex"), cvk)
            assertEquals(v.getJSONObject("vmeta").getLong("size"), meta.size)
            assertEquals("application/pdf", meta.fields["mime"])
        }
        assertEquals(v.getJSONObject("vmeta").getLong("size"), DriveApi.estimatePlainSize(tree.node(Ids.file)!!.cipherBytes))
    }

    @Test fun `por paginas, con cambios y borrados`() {
        drive.pageSize = 2
        val a = drive.folder(Ids.root, "A")
        val f = drive.file(a, "uno.txt")
        drive.file(a, "dos.txt")
        sync()
        assertEquals(listOf("dos.txt", "uno.txt"), names(a))
        drive.put(f, Ids.root, "movido.txt", false)
        sync()
        assertEquals(listOf("A", "movido.txt"), names(Ids.root))
        assertEquals(listOf("dos.txt"), names(a))
        drive.purge(f)
        drive.touch(a).put("trashedAt", "2026-01-02T03:04:05Z")
        sync()
        assertEquals(emptyList<String>(), names(Ids.root))
        assertNull(tree.path(a))
    }

    @Test fun `un archivo sin version completa no se ve`() {
        drive.put(Id.random(), Ids.root, "a medias.bin", false)
        sync()
        assertEquals(emptyList<String>(), names(Ids.root))
    }

    @Test fun `ciclo, padre desconocido y archivo como carpeta`() {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(a, "B")
        val f = drive.file(Ids.root, "f")
        val inside = drive.folder(a, "dentro")
        sync()
        names(b)
        drive.touch(a).put("parentId", b.toString())
        drive.touch(inside).put("parentId", f.toString())
        sync()
        assertNull(tree.path(a))
        assertEquals("no_key_path", code { tree.assertOpen(b) })
        assertNull(tree.path(inside))
        assertEquals("no_key_path", code { tree.assertOpen(inside) })
        drive.touch(a).put("parentId", Id.random().toString())
        sync()
        assertEquals("no_key_path", code { tree.assertOpen(b) })
    }

    @Test fun `otra raiz o la mia con otra forma de envolver`() {
        val other = drive.folder(Ids.root, "otra")
        drive.touch(other).put("parentId", null as Any?).put("wrapKind", "master")
        sync()
        assertEquals("no_key_path", code { tree.assertOpen(other) })
        for (kind in listOf("parent", "sealed_import", "lo que sea")) {
            drive.touch(Ids.root).put("wrapKind", kind)
            sync()
            assertEquals("no_key_path", code { tree.assertOpen(Ids.root) })
        }
    }

    @Test fun `movido sin volver a envolver no reutiliza clave ni nombre`() {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(Ids.root, "B")
        val sub = drive.folder(a, "sub")
        val f = drive.file(sub, "secreto.txt")
        sync()
        assertEquals(listOf("sub"), names(a))
        assertEquals(listOf("secreto.txt"), names(sub))
        drive.touch(sub).put("parentId", b.toString())
        sync()
        assertEquals(NodeName.Pending, tree.peekName(tree.node(sub)!!))
        assertEquals(listOf("Unreadable"), names(b))
        assertThrows(Exception::class.java) { tree.assertOpen(sub) }
        assertThrows(Exception::class.java) { tree.openVersion(f, api.currentVersion(f)) { _, _ -> } }
    }

    @Test fun `una carpeta de arriba con otra clave invalida lo de abajo`() {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(a, "B")
        drive.file(b, "f")
        sync()
        names(b)
        // La NK de A cambia, pero B sigue envuelta con la anterior.
        drive.nk.remove(a)
        drive.put(a, Ids.root, "A", true)
        sync()
        tree.assertOpen(a)
        assertThrows(Exception::class.java) { tree.assertOpen(b) }
        assertEquals(NodeName.Pending, tree.peekName(tree.node(b)!!))
    }

    @Test fun `sobres sellados y formas desconocidas`() {
        val pending = drive.file(Ids.root, "recibido")
        val odd = drive.file(Ids.root, "raro")
        val master = drive.file(Ids.root, "master")
        drive.touch(pending).put("wrapKind", "sealed_request")
        drive.touch(odd).put("wrapKind", "grant")
        drive.touch(master).put("wrapKind", "master")
        sync()
        assertEquals(listOf("Sealed", "Unreadable", "Unreadable"), names(Ids.root))
        assertEquals("no_key_path", code { tree.openVersion(pending, api.currentVersion(pending)) { _, _ -> } })
    }

    @Test fun `reversion de epoch, tambien con la clave en cache y para lo de dentro`() {
        val a = drive.folder(Ids.root, "A", epoch = 1)
        val old = drive.nodes.getValue(a).toString()
        val f = drive.file(a, "f")
        drive.nk.remove(a)
        drive.put(a, Ids.root, "A", true, epoch = 2)
        drive.put(f, a, "f", false)
        sync()
        assertEquals(listOf("f"), names(a))
        assertEquals(2L, marks.epochs[a])
        // El sobre de antes de la rotación.
        drive.nodes[a] = org.json.JSONObject(old)
        drive.touch(a)
        sync()
        assertEquals("key_rollback", code { tree.assertOpen(a) })
        assertEquals("key_rollback", code { tree.openVersion(f, api.currentVersion(f)) { _, _ -> } })
        tree.assertOpen(Ids.root)
        assertEquals(NodeName.Rollback, tree.peekName(tree.node(a)!!))
    }

    @Test fun `el suelo del llavero vale aunque la clave ya este abierta`() {
        val a = drive.folder(Ids.root, "A", epoch = 1)
        sync()
        tree.assertOpen(a)
        drive.keyring(1, mapOf(a to 5))
        tree.loadKeyring(api.prefs())
        assertEquals("key_rollback", code { tree.assertOpen(a) })
    }

    @Test fun `llavero que retrocede, desaparece o se bifurca`() {
        fun load() = tree.loadKeyring(api.prefs())
        fun fails() = assertThrows(KeyringError::class.java) { load() }.code
        load()
        drive.keyring(3, emptyMap())
        load()
        load()
        drive.keyring(3, mapOf(Ids.folder to 1))
        assertEquals("keyring_fork", fails())
        drive.keyring(2, emptyMap())
        assertEquals("keyring_rollback", fails())
        drive.encPrefs = null
        assertEquals("keyring_rollback", fails())
        // Y tras reabrir la app.
        val again = FloorMarks.parse(marks.userId, marks.serialize())
        assertEquals("keyring_rollback", assertThrows(KeyringError::class.java) { EpochFloors(again).load(drive.server.mk, Ids.user, null) }.code)
    }

    @Test fun `cursor que no avanza o retrocede y paginas imposibles`() {
        fun page(next: Long, more: Boolean) = SyncPage(emptyList(), listOf(Id.random() to next), next, more, 0)
        tree.apply(page(5, true))
        assertThrows(LoginError::class.java) { tree.apply(page(5, true)) }
        assertThrows(LoginError::class.java) { tree.apply(page(4, false)) }
        val ok = drive.nodes.getValue(Ids.root).toString()
        for (bad in listOf("\"id\":\"x\"", "\"type\":\"link\"", "\"keyEpoch\":-1", "\"keyEpoch\":4294967296", "\"cipherBytes\":-5",
            "\"encMeta\":\"${"A".repeat(20_000)}\"", "\"wrappedKey\":\"***\"")) {
            val key = bad.substringBefore(':')
            val node = org.json.JSONObject(ok).also { it.remove(key.trim('"')) }.toString().dropLast(1) + ",$bad}"
            drive.onCall = { FakeServer.ok("""{"nodes":[$node],"tombstones":[],"nextSince":9,"hasMore":false}""") }
            assertEquals(bad.take(30), "bad_response", assertThrows(LoginError::class.java) { api.sync(0) }.code)
        }
    }

    @Test fun `profundidad enorme sin desbordar la pila`() {
        // Nodos baratos (sobres basura): basta con recorrer la cadena.
        var parent = Ids.root
        val nodes = ArrayList<DriveNode>()
        repeat(DriveTree.MAX_DEPTH + 10) {
            val id = Id.random()
            nodes += DriveNode(id, parent, true, ByteArray(42), ByteArray(74), WrapKind.PARENT, 0, null, 0, false, false, false, 0, 1)
            parent = id
        }
        sync()
        tree.apply(SyncPage(nodes, emptyList(), tree.since + 1, false, 0))
        assertNotNull(tree.path(nodes[100].id))
        assertNull(tree.path(parent))
        assertEquals("no_key_path", code { tree.assertOpen(parent) })
    }

    @Test fun `demasiados nodos`() {
        val e = assertThrows(LoginError::class.java) {
            repeat(DriveTree.MAX_NODES / 1000 + 1) { p ->
                tree.apply(
                    SyncPage(
                        List(1000) {
                            DriveNode(Id.random(), Ids.root, false, ByteArray(0), ByteArray(0), WrapKind.OTHER, 0, null, 0, false, false, false, 0, 1)
                        },
                        emptyList(), p + 1L, true, 0,
                    ),
                )
            }
        }
        assertEquals("too_many_nodes", e.code)
    }

    @Test fun `marcas en disco por cuenta y usuario`() {
        val dir = File.createTempFile("floors", "").also { it.delete() }
        val store = FloorStore(dir)
        val id = "0123456789abcdef"
        marks.raise(Ids.folder, 4)
        marks.raise(Ids.folder, 3)
        marks.raise(Ids.file, 0)
        assertTrue(marks.dirty)
        assertTrue(store.save(id, marks.serialize()))
        assertEquals(mapOf(Ids.folder to 4L), store.load(id, marks.userId).epochs)
        assertTrue(store.load(id, Ids.user2.toString()).epochs.isEmpty())
        store.save(id, "{roto")
        assertTrue(store.load(id, marks.userId).epochs.isEmpty())
        store.retain(emptySet())
        assertEquals(0, dir.list()!!.size)
        dir.delete()
    }

    @Test fun `la epoch de la raiz no va autenticada y no deja marca`() {
        drive.touch(Ids.root).put("keyEpoch", 9)
        sync()
        tree.assertOpen(Ids.root)
        assertNull(marks.epochs[Ids.root])
        drive.touch(Ids.root).put("keyEpoch", 0)
        sync()
        tree.assertOpen(Ids.root)
        assertTrue(tree.peekName(tree.node(Ids.root)!!) != NodeName.Rollback)
    }

    @Test fun `una marca de la raiz ya guardada no bloquea, y su suelo del llavero si`() {
        val a = drive.folder(Ids.root, "A")
        marks.raise(Ids.root, 9)
        sync()
        tree.assertOpen(Ids.root)
        assertEquals(listOf("A"), names(Ids.root))
        tree.assertOpen(a)
        drive.keyring(1, mapOf(Ids.root to 2))
        tree.loadKeyring(api.prefs())
        assertEquals("key_rollback", code { tree.assertOpen(Ids.root) })
    }

    @Test fun `declarar raiz una carpeta no borra su marca`() {
        val a = drive.folder(Ids.root, "A")
        marks.raise(a, 5)
        val other = DriveTree(Ids.user, a, drive.server.mk, tree.floors)
        drive.touch(a).put("parentId", null as Any?).put("wrapKind", "master")
        other.apply(api.sync(0))
        assertThrows(Exception::class.java) { other.assertOpen(a) }
        assertEquals(5L, marks.epochs[a])
    }

    @Test fun `paginas vacias que dicen tener mas`() {
        assertThrows(LoginError::class.java) { tree.apply(SyncPage(emptyList(), emptyList(), 5, true, 0)) }
        assertEquals(0L, tree.since)
        tree.apply(SyncPage(emptyList(), listOf(Id.random() to 5L), 5, true, 0))
    }

    @Test fun `poda claves y nombres sin camino vigente`() {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(a, "B")
        val c = drive.folder(b, "C")
        drive.file(c, "f")
        val z = drive.folder(Ids.root, "Z")
        drive.file(z, "g")
        sync()
        for (id in listOf(Ids.root, a, b, c, z)) names(id)
        // Claves: raíz, A, B, C y Z. Nombres: A, Z, B, C, f y g.
        assertEquals(11, tree.cached)
        drive.touch(z).put("starred", true)
        sync()
        tree.prune()
        assertEquals(11, tree.cached)
        // A cambia de sobre: cae todo lo de debajo, no lo de al lado.
        drive.nk.remove(a)
        drive.put(a, Ids.root, "A", true)
        sync()
        tree.prune()
        assertEquals(4, tree.cached)
        assertEquals(listOf("g"), names(z))
    }

    @Test fun `arboles sucesivos no acumulan claves`() {
        repeat(5) {
            val top = drive.folder(Ids.root, "top$it")
            val inside = List(20) { n -> drive.folder(top, "d$n") }
            sync()
            names(Ids.root)
            names(top)
            inside.forEach(::names)
            drive.purge(top)
            // El servidor solo borra la de arriba: lo de dentro sigue contando como nodo suelto.
            inside.forEach { id -> drive.nodes.remove(id) }
            sync()
            tree.prune()
            assertEquals(1, tree.cached)
        }
    }

    @Test fun `podar decenas de miles es lineal`() {
        val top = drive.folder(Ids.root, "top")
        var at = top
        repeat(300) { at = drive.folder(at, "x") }
        repeat(2000) { drive.file(at, "f$it", ByteArray(0)) }
        sync()
        var id = at
        while (true) {
            names(id)
            id = tree.node(id)!!.parent ?: break
        }
        assertEquals(302 + 301 + 2000, tree.cached)
        drive.touch(top).put("parentId", Id.random().toString())
        sync()
        val start = System.nanoTime()
        tree.prune()
        assertTrue(System.nanoTime() - start < 1_000_000_000)
        assertEquals(1, tree.cached)
    }

    @Test fun `una version anterior autentica no pasa por la actual`() {
        val f = drive.file(Ids.root, "f", pattern(100))
        val old = drive.edit(f, pattern(200))
        sync()
        tree.openVersion(f, api.currentVersion(f)) { _, m -> assertEquals(200L, m.size) }
        drive.onCall = { if (it.endsWith("/versions")) FakeServer.ok("[$old]") else null }
        assertEquals("version_mismatch", code { tree.openVersion(f, api.currentVersion(f)) { _, _ -> } })
        // Si se eligió esa, sí; si se eligió otra, tampoco.
        val v = api.currentVersion(f)
        tree.openVersion(f, v, v.id) { _, m -> assertEquals(100L, m.size) }
        assertEquals("version_mismatch", code { tree.openVersion(f, v, Id.random()) { _, _ -> } })
    }

    @Test fun `una marca sigue pendiente hasta confirmar su escritura`() {
        val floors = EpochFloors(marks)
        assertNull(floors.pendingSave())
        floors.opened(Ids.folder, 3)
        val first = floors.pendingSave()!!
        assertNotNull(floors.pendingSave())
        // Llega otra mientras se escribe la primera.
        floors.opened(Ids.file, 4)
        floors.saved(first)
        val second = floors.pendingSave()!!
        assertEquals(mapOf(Ids.folder to 3L, Ids.file to 4L), FloorMarks.parse(marks.userId, second.text).epochs)
        floors.saved(second)
        assertNull(floors.pendingSave())
        // Donde no se puede escribir, lo dice.
        val file = File.createTempFile("floors", "")
        assertFalse(FloorStore(file).save("0123456789abcdef", "{}"))
        file.delete()
    }

    @Test fun `sin llavero al dia no se escribe`() {
        val a = drive.folder(Ids.root, "A")
        sync()
        assertEquals("keyring_stale", code { tree.newFolder(a, Id.random(), "x") })
        tree.loadKeyring(null)
        tree.newFolder(a, Id.random(), "x")
        tree.floors.outdated()
        assertEquals("keyring_stale", code { tree.newFolder(a, Id.random(), "x") })
    }

    @Test fun `recorrer un arbol con un ciclo acaba`() {
        val a = drive.folder(Ids.root, "a")
        val b = drive.folder(a, "b")
        fun node(id: Id, parent: Id) = DriveNode(id, parent, true, ByteArray(9), ByteArray(9), WrapKind.PARENT, 0, null, 0, false, false, false, 0, 9)
        tree.upsert(node(a, b))
        tree.upsert(node(b, a))
        assertEquals("cycle", code { tree.contents(a) })
    }

    @Test fun `un suelo nuevo oculta lo de dentro, y la carpeta al dia lo devuelve`() {
        val a = drive.folder(Ids.root, "a")
        val b = drive.folder(a, "b")
        val f = drive.file(b, "f.txt")
        sync()
        tree.loadKeyring(null)
        fun seen(): Pair<String?, String?> {
            val n = tree.node(f)!!
            tree.decryptNames(listOf(n))
            return (tree.peekName(n) as? NodeName.Known)?.name to tree.searchName(n)
        }
        assertEquals("f.txt" to "f.txt", seen())
        drive.keyring(1, mapOf(a to 1))
        tree.loadKeyring(api.prefs())
        assertEquals(null to null, seen())
        drive.rotate(a)
        sync()
        assertEquals("f.txt" to "f.txt", seen())
    }
}
