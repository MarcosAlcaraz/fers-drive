package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.login.MemoryKeys
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** La copia del árbol en el teléfono: qué se ve sin red y qué no puede conseguir. */
@OptIn(ExperimentalCoroutinesApi::class)
class CopyTest : WriteTestBase() {
    @get:Rule val tmp = TemporaryFolder()

    private fun TestScope.reopened(offline: Boolean = true): Explorer {
        drive.offline = offline
        return opened()
    }

    @Test fun `sin red se consulta y se busca, pero no se cambia ni se baja nada`() = runTest {
        val a = drive.folder(Ids.root, "Fotos")
        val f = drive.file(a, "playa.jpg")
        opened().close()
        val e = reopened()
        assertEquals(Step.READY, e.ui.value.step)
        assertEquals("network", e.ui.value.error?.code)
        assertFalse(e.ui.value.open || e.ui.value.synced)
        assertEquals(listOf("Fotos"), e.names())
        e.openFolder(a)
        settle()
        assertEquals(listOf("playa.jpg"), e.names())
        e.openSection(Section.SEARCH)
        e.search(SearchQuery("PLAYA"))
        pass(1)
        assertEquals(listOf("playa.jpg"), e.names())
        e.save(f, "playa.jpg", SaveMode.DOWNLOAD)
        e.changes.star(listOf(f), true)
        e.changes.trash(listOf(f), null)
        e.changes.createFolder(a, "x")
        pass(60)
        assertTrue(e.transfers.value.isEmpty())
        assertEquals(0, drive.writes.size)
        // Con red, sigue donde estaba.
        drive.offline = false
        e.refresh()
        settle()
        assertTrue(e.ui.value.open && e.ui.value.synced)
        assertNull(e.ui.value.error)
        assertEquals(Section.SEARCH, e.ui.value.place)
    }

    @Test fun `la copia se ve antes que la red y solo se pide lo nuevo`() = runTest {
        drive.file(Ids.root, "a.txt")
        opened().close()
        val since = drive.nodes.values.maxOf { it.getLong("changeSeq") }
        drive.file(Ids.root, "b.txt")
        drive.calls.clear()
        var seen: List<String>? = null
        lateinit var e: Explorer
        drive.onCall = {
            if (seen == null && it.startsWith("/api/sync")) seen = e.names()
            null
        }
        host.remember()
        val d = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler)
        e = Explorer(host, "full", drive, backgroundScope, d, d)
        e.open()
        settle()
        assertEquals(listOf("a.txt"), seen)
        assertEquals(listOf("a.txt", "b.txt"), e.names())
        assertTrue(drive.calls.any { it.startsWith("/api/sync?since=$since&") })
        assertTrue(drive.calls.none { it.startsWith("/api/sync?since=0&") })
    }

    @Test fun `un nombre de la copia no pasa por bueno con las claves abiertas`() = runTest {
        val f = drive.file(Ids.root, "verdad.txt")
        opened().close()
        val s = Snapshot.decode(host.tree!!)!!
        host.tree = Snapshot(s.userId, s.rootId, s.since, s.nodes.map { (n, name) -> n to if (n.id == f) "mentira.txt" else name }, s.grants).encode()
        // Sin claves es lo único que hay; no sale del teléfono ni se escribe con ello.
        reopened().let {
            assertEquals(listOf("mentira.txt"), it.names())
            it.close()
        }
        val e = reopened(offline = false)
        assertEquals(listOf("verdad.txt"), e.names())
        e.openSection(Section.SEARCH)
        e.search(SearchQuery("mentira"))
        pass(1)
        assertEquals(emptyList<String>(), e.names())
    }

    @Test fun `una copia antigua no baja marcas ni ensena lo revertido`() = runTest {
        val a = drive.folder(Ids.root, "Dentro")
        opened().close()
        val old = host.tree
        drive.rotate(a)
        opened().close()
        assertEquals(1L, FloorMarks.parse(Ids.user.toString(), host.floors!!).epochs[a])
        host.tree = old
        val e = reopened()
        assertEquals(NodeName.Rollback, e.ui.value.rows.single().name)
        e.openFolder(a)
        settle()
        assertEquals(FolderState.ROLLBACK, e.ui.value.state)
        assertEquals(1L, FloorMarks.parse(Ids.user.toString(), host.floors!!).epochs[a])
        // Y el servidor tampoco puede aprovecharla.
        e.openRoot()
        drive.offline = false
        e.refresh()
        settle()
        assertEquals(listOf("Dentro"), e.names())
    }

    @Test fun `no se escribe con la copia aunque haya claves hasta sincronizar`() = runTest {
        val a = drive.folder(Ids.root, "A")
        opened().close()
        drive.onCall = { if (it.startsWith("/api/sync")) throw java.io.IOException("cut") else null }
        val e = opened()
        assertTrue(e.ui.value.open)
        assertFalse(e.ui.value.synced)
        assertEquals(listOf("A"), e.names())
        for (change in listOf<() -> Unit>({ e.changes.createFolder(a, "x") }, { e.changes.trash(listOf(a), null) }, { e.changes.star(listOf(a), true) })) {
            change()
            pass(60)
            assertEquals("network", e.changeError())
            e.changes.dismiss(e.change.value!!.id)
        }
        assertEquals(0, drive.writes.size)
    }

    @Test fun `con la sesion cerrada por el servidor se quita lo que se veia`() = runTest {
        drive.file(Ids.root, "a.txt")
        opened().close()
        drive.revoked = true
        val e = opened()
        assertEquals(1, host.lost)
        assertEquals(Step.ENDED, e.ui.value.step)
        assertEquals(emptyList<Row>(), e.ui.value.rows)
    }

    @Test fun `sin claves guardadas se pide la contrasena y no queda la copia a la vista`() = runTest {
        drive.file(Ids.root, "a.txt")
        opened().close()
        val d = kotlinx.coroutines.test.StandardTestDispatcher(testScheduler)
        host.stored = null
        val e = Explorer(host, "full", drive, backgroundScope, d, d)
        e.open()
        settle()
        assertEquals(Step.UNLOCK, e.ui.value.step)
        assertEquals(emptyList<Row>(), e.ui.value.rows)
    }

    @Test fun `lo de otros en la copia se ve, y al volver se comprueba de nuevo`() = runTest {
        val ana = drive.Person(Ids.user2, "ana")
        val team = drive.folder(ana.root, "Equipo")
        drive.accept(ana)
        drive.share(ana, team)
        opened().close()
        val e = reopened()
        e.openSection(Section.SHARED)
        settle()
        assertEquals(listOf("Equipo"), e.names())
        // Mientras tanto dejó de ser de fiar.
        ana.identity = io.github.marcosalcaraz.fersdrive.crypto.Identity.generate()
        drive.offline = false
        e.refresh()
        settle()
        assertEquals(emptyList<String>(), e.names())
        assertEquals(1, e.ui.value.sharesBlocked)
    }

    // --- El archivo -----------------------------------------------------------------------------

    private val account = "ab".repeat(16)
    private val device = MemoryKeys()
    private fun cache() = TreeCache(AccountFiles(tmp.root), device)
    private fun snapshot(name: String = "a.txt", since: Long = 7): Snapshot {
        val id = Ids.file
        val key = ByteArray(32)
        val n = DriveNode(id, Ids.root, false, encryptNodeMeta(key, id, NodeMeta(mapOf("name" to name))), ByteArray(60), WrapKind.PARENT, 3, Ids.version, 99, true, false, false, 5, 6)
        return Snapshot(Ids.user, Ids.root, since, listOf(n to name), emptyList())
    }

    @Test fun `el archivo va cifrado y atado a cuenta, servidor y sesion`() {
        val c = cache()
        val g = c.open(account)
        assertTrue(c.save(account, g, "https://a.example", "s1", snapshot("nombre-secreto.txt")))
        val file = File(tmp.root, account)
        assertFalse("nombre-secreto" in String(file.readBytes(), Charsets.ISO_8859_1))
        val back = c.load(account, g, "https://a.example", "s1")!!
        assertEquals(7, back.since)
        val (n, name) = back.nodes.single()
        assertEquals("nombre-secreto.txt", name)
        assertTrue(n.starred && !n.folder && n.epoch == 3L && n.version == Ids.version && n.parent == Ids.root)
        for ((origin, session) in listOf("https://a.example" to "s2", "https://b.example" to "s1")) {
            assertTrue(c.save(account, g, "https://a.example", "s1", snapshot()))
            assertNull(c.load(account, g, origin, session))
            assertFalse("lo que no se abre se borra", file.exists())
        }
        // Otra cuenta, con la misma clave del dispositivo.
        val other = "cd".repeat(16)
        c.save(account, g, "https://a.example", "s1", snapshot())
        file.copyTo(File(tmp.root, other))
        device.keys["fd-tree-$other"] = device.keys["fd-tree-$account"]!!
        assertNull(c.load(other, c.open(other), "https://a.example", "s1"))
    }

    @Test fun `danado, cortado o con un byte de mas no se lee`() {
        val c = cache()
        val g = c.open(account)
        val file = File(tmp.root, account)
        c.save(account, g, "o", "s", snapshot())
        val good = file.readBytes()
        for (i in good.indices step 7) {
            file.writeBytes(good.copyOf().also { it[i] = (it[i].toInt() xor 1).toByte() })
            assertNull("byte $i", c.load(account, g, "o", "s"))
        }
        for (bad in listOf(ByteArray(0), byteArrayOf(127, -1), good.copyOf(good.size - 1), good + 0, good.copyOf(40))) {
            file.writeBytes(bad)
            assertNull(c.load(account, g, "o", "s"))
        }
        file.writeBytes(good)
        assertNotNull(c.load(account, g, "o", "s"))
        assertNull(Snapshot.decode(snapshot().encode() + 0))
        assertNull(Snapshot.decode(ByteArray(200) { -1 }))
    }

    @Test fun `al cerrar sesion se borra, y un guardado tardio no la recrea`() {
        val c = cache()
        val g = c.open(account)
        c.save(account, g, "o", "s", snapshot())
        c.forget(account)
        assertNull(c.load(account, g, "o", "s"))
        assertFalse(c.save(account, g, "o", "s", snapshot()))
        c.purge(account)
        assertEquals(0, tmp.root.list()!!.size)
        assertTrue(device.keys.isEmpty())
        assertFalse(c.save(account, g, "o", "s", snapshot()))
        assertEquals(0, tmp.root.list()!!.size)
        // Una sesión nueva empieza limpia.
        assertTrue(c.save(account, c.open(account), "o", "s2", snapshot()))
        c.retain(emptySet())
        assertEquals(0, tmp.root.list()!!.size)
        assertTrue(device.keys.isEmpty())
    }

    @Test fun `con un almacen de claves roto no hay copia, y nada mas falla`() {
        val c = TreeCache(AccountFiles(tmp.root), MemoryKeys(broken = true))
        assertFalse(c.save(account, c.open(account), "o", "s", snapshot()))
        assertEquals(0, tmp.root.list()!!.size)
    }

    @Test fun `apagado, al arrancar no queda ninguna copia`() {
        val files = File(tmp.root, "files")
        val cache = File(tmp.root, "cache")
        val other = "cd".repeat(16)
        fun filled() = LocalCopies(files, cache, device).also { c ->
            for (id in listOf(account, other)) {
                assertTrue(c.trees.save(id, c.trees.open(id), "o", "s", snapshot()))
                c.recents.save(id, c.recents.open(id), ByteArray(3))
                c.thumbs.put(id, c.thumbs.open(id), Id.random(), ByteArray(3))
            }
        }
        fun left() = tmp.root.walk().filter { it.isFile }.count()
        filled()
        // Otro proceso: el anterior murió al borrarlas.
        LocalCopies(files, cache, device).retain(setOf(account))
        assertEquals(3, left())
        filled()
        LocalCopies(files, cache, device).retain(emptySet())
        assertEquals(0, left())
    }

    @Test fun `bajo una carpeta revertida tampoco se ven los nombres de dentro`() = runTest {
        val ana = drive.Person(Ids.user2, "ana")
        val team = drive.folder(ana.root, "Equipo")
        val theirs = drive.file(team, "secreto de ana.txt")
        val a = drive.folder(Ids.root, "Dentro")
        val sub = drive.folder(a, "Más dentro")
        val mine = drive.file(sub, "secreto mio.txt")
        for (id in listOf(mine, theirs)) drive.nodes.getValue(id).put("starred", true)
        drive.accept(ana)
        val s = drive.share(ana, team)
        opened().close()
        val old = host.tree
        drive.rotate(a)
        drive.rotate(team)
        drive.share(ana, team, id = s.id)
        opened().close()
        fun find(e: Explorer) = e.run {
            openSection(Section.SEARCH)
            search(SearchQuery("secreto"))
            pass(1)
            names()
        }
        // La copia de ahora sí los enseña.
        reopened().let {
            assertEquals(setOf("secreto mio.txt", "secreto de ana.txt"), find(it).toSet())
            it.close()
        }
        host.tree = old
        val e = reopened()
        assertEquals(emptyList<String>(), find(e))
        for (section in listOf(Section.STARRED, Section.RECENT)) {
            e.openSection(section)
            settle()
            assertTrue("$section", e.ui.value.rows.isNotEmpty() && e.ui.value.rows.all { it.name == NodeName.Rollback })
        }
        e.openFolder(sub)
        settle()
        assertEquals(FolderState.ROLLBACK, e.ui.value.state)
        assertTrue(e.ui.value.crumbs.none { it.name is NodeName.Known })
        // Con la versión de ahora vuelven.
        drive.offline = false
        e.refresh()
        settle()
        assertEquals(setOf("secreto mio.txt", "secreto de ana.txt"), find(e).toSet())
    }

    /** La misma copia como la guardaba la versión anterior de la app: sin fechas ni solicitudes. */
    private fun v1(now: ByteArray): ByteArray {
        val b = java.nio.ByteBuffer.wrap(now)
        val out = java.io.ByteArrayOutputStream()
        fun keep(n: Int) = ByteArray(n).also {
            b.get(it)
            out.write(it)
        }
        fun optional() = if (keep(1)[0].toInt() != 0) keep(16) else null
        fun short() = keep(2).let { keep((it[0].toInt() and 0xff shl 8) or (it[1].toInt() and 0xff)) }
        assertEquals(3, b.get().toInt())
        out.write(1)
        keep(16 + 16 + 8)
        repeat(java.nio.ByteBuffer.wrap(keep(4)).int) {
            keep(16)
            optional()
            val flags = keep(1)[0].toInt()
            short()
            short()
            keep(1)
            if (b.get().toInt() != 0) b.position(b.position() + 16)
            keep(8)
            optional()
            keep(8 * 3)
            b.position(b.position() + 16)
            if (flags and 32 != 0) short()
        }
        keep(b.remaining())
        return out.toByteArray()
    }

    @Test fun `la copia de la version anterior se consulta sin red y al volver trae las fechas`() = runTest {
        val f = drive.file(Ids.root, "a.txt")
        val x = drive.file(Ids.root, "tirado.txt")
        drive.touch(f).put("createdAt", "2025-12-01T00:00:00Z")
        drive.touch(x).put("trashedAt", drive.trashedAt)
        opened().close()
        settle()
        val old = v1(host.tree!!)
        host.tree = old
        val e = reopened()
        assertEquals(listOf("a.txt"), e.names())
        e.openSection(Section.TRASH)
        settle()
        assertEquals(listOf("tirado.txt"), e.names())
        assertNull(e.ui.value.rows.single().trashedAt)
        assertTrue("no se pierde hasta tener otra", host.tree!!.contentEquals(old))
        drive.offline = false
        e.refresh()
        settle()
        assertTrue(e.ui.value.rows.single().trashedAt != null)
        e.close()
        settle()
        val s = Snapshot.decode(host.tree!!)!!
        assertEquals(3, host.tree!![0].toInt())
        assertTrue(s.since > 0 && s.nodes.single { it.first.id == f }.first.createdAt > 0)
        for (v in listOf(2, 4)) assertNull(Snapshot.decode(host.tree!!.copyOf().also { it[0] = v.toByte() }))
    }
}
