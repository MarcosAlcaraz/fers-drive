package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class DetailsTest : WriteTestBase() {
    private fun TestScope.details(e: Explorer, vararg ids: Id): Details {
        e.openDetails(ids.toList())
        pass(1)
        return e.details.value!!
    }
    private val Details.now get() = ui.value
    private fun text(v: Viewer?) = ((v!!.ui.value.shown as? Shown.Text) ?: error((v.ui.value.shown as Shown.None).code)).doc.all()

    /** Un archivo con tres versiones: `uno`, `dos` y la vigente, `tres`. */
    private fun versioned(parent: Id = Ids.root): Id = drive.file(parent, "a.txt", "uno".toByteArray()).also {
        drive.edit(it, "dos".toByteArray())
        drive.edit(it, "tres".toByteArray())
    }

    @Test fun `todo lo que se sabe de un archivo`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val f = versioned(a)
        drive.touch(f).put("createdAt", "2025-12-01T00:00:00Z").put("shared", true).put(
            "encMeta", encodeB64Url(encryptNodeMeta(drive.nk.getValue(f), f, NodeMeta(mapOf("name" to "a.txt", "sender" to "  Ana  ")))),
        )
        drive.listed = { l -> l.onEach { it.put("createdAt", "2026-01-01T00:00:00Z").put("createdBy", Ids.user.toString()) } }
        val e = opened()
        val d = details(e, f)
        val item = d.now.item!!
        assertEquals(listOf("A"), item.location.map { (it as NodeName.Known).name })
        assertTrue(item.inMyDrive && item.row.shared && !item.inTrash)
        assertEquals("Ana", item.sender)
        assertTrue(item.createdAt > 0)
        assertEquals(4L, d.now.meta!!.size)
        assertEquals("text/plain", d.now.meta!!.mime)
        val v = d.now.versions!!
        assertEquals(listOf(3, 2, 1), v.map { it.number })
        assertEquals(listOf(true, false, false), v.map { it.current })
        assertTrue(v.all { it.mine && it.at > 0 })
        // Sobrevive a que cambie el árbol y se cierra con lo suyo.
        e.changes.rename(f, "b.txt")
        pass(1)
        assertEquals("b.txt", (d.now.item!!.row.name as NodeName.Known).name)
        drive.purge(f)
        e.refresh()
        pass(1)
        assertNull(e.details.value)
    }

    @Test fun `varios a la vez, y una carpeta sin versiones`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val f = drive.file(Ids.root, "f")
        val g = drive.file(Ids.root, "g")
        val e = opened()
        val many = details(e, f, g).now
        assertEquals(2, many.count)
        assertEquals(listOf(f, g).sumOf { drive.nodes.getValue(it).getLong("cipherBytes") }, many.bytes)
        assertNull(many.item)
        assertNull(details(e, a).now.versions)
        assertTrue(drive.calls.none { it == "/api/nodes/$a/versions" })
        assertTrue(details(e, Ids.root).now.item!!.location.isEmpty())
    }

    @Test fun `atras cierra primero la version, luego los detalles y luego el visor`() = runTest {
        val f = versioned()
        val e = opened()
        e.view(e.ui.value.rows.single())
        pass(1)
        assertEquals("tres", text(e.viewer.value))
        val d = details(e, f)
        d.view(d.now.versions!!.last())
        pass(1)
        assertEquals("uno", text(d.viewer.value))
        assertTrue(e.back())
        assertNull(d.viewer.value)
        assertTrue(e.details.value === d)
        assertTrue(e.back())
        assertNull(e.details.value)
        assertTrue(e.viewer.value != null)
        assertTrue(e.back())
        assertNull(e.viewer.value)
    }

    @Test fun `al bloquear no queda ninguna version descifrada`() = runTest {
        val f = versioned()
        val e = opened()
        val d = details(e, f)
        d.view(d.now.versions!!.last())
        pass(1)
        val v = d.viewer.value!!
        e.closeViewers()
        assertNull(d.viewer.value)
        assertTrue(v.ui.value.shown is Shown.Loading)
        host.locked = true
        d.view(d.now.versions!!.last())
        assertNull(d.viewer.value)
    }

    @Test fun `el servidor no puede dar otra version por la elegida`() = runTest {
        val f = versioned()
        val e = opened()
        val d = details(e, f)
        val chosen = d.now.versions!!.last()
        val (middle) = drive.olderOf(f)
        // La intermedia, con el nombre de la elegida.
        drive.listed = { l -> l.filter { it.getString("id") != chosen.id.toString() }.map { if (it.getString("id") == middle.toString()) it.put("id", chosen.id.toString()) else it } }
        d.view(chosen)
        pass(5)
        assertTrue(d.viewer.value!!.ui.value.shown is Shown.None)
        drive.listed = { l -> l.filter { it.getString("id") != chosen.id.toString() } }
        d.view(chosen)
        pass(5)
        assertEquals("version_gone", (d.viewer.value!!.ui.value.shown as Shown.None).code)
        val tree = "version_mismatch"
        drive.listed = { it }
        e.closeDetails()
        // Tampoco esconder la vigente, ni repetir una.
        drive.listed = { it.drop(1) }
        assertEquals(tree, details(e, f).now.error)
        drive.listed = { it + it.last() }
        assertEquals("bad_response", details(e, f).now.error)
    }

    @Test fun `descarga justo la version elegida`() = runTest {
        val f = versioned()
        val e = opened()
        val d = details(e, f)
        val old = d.now.versions!!.last()
        e.save(f, "a.txt", SaveMode.DOWNLOAD, old.id)
        pass(5)
        assertArrayEquals("uno".toByteArray(), host.sinks.last().out!!.toByteArray())
        assertTrue(host.sinks.last().committed)
        e.save(f, "a.txt", SaveMode.DOWNLOAD)
        pass(5)
        assertArrayEquals("tres".toByteArray(), host.sinks.last().out!!.toByteArray())
    }

    @Test fun `restaura una version y la lista cambia`() = runTest {
        val f = versioned()
        val e = opened()
        val d = details(e, f)
        val old = d.now.versions!!.last().id
        var lost = false
        drive.lose = { it.endsWith("/restore") && !lost.also { lost = true } }
        e.changes.restoreVersion(f, old)
        pass(30)
        assertNull(e.changeError())
        assertEquals(1, writes("POST /api/nodes/$f/versions"))
        assertEquals("uno", String(drive.contentOf(f)))
        assertEquals(old, d.now.versions!!.single { it.current }.id)
        assertEquals(3, d.now.versions!!.size)
    }

    @Test fun `una version que no se abre no pasa a ser la vigente`() = runTest {
        val f = versioned()
        val e = opened()
        val old = drive.olderOf(f).last()
        drive.older.getValue(f).last().put("wrappedCvk", encodeB64Url(randomBytes(73)))
        e.changes.restoreVersion(f, old)
        pass(30)
        assertTrue(e.changeError() != null)
        assertEquals(0, writes("POST /api/nodes/$f/versions"))
        assertEquals("tres", String(drive.contentOf(f)))
    }

    @Test fun `el servidor dice que restauro otra`() = runTest {
        val f = versioned()
        val e = opened()
        val (middle, old) = drive.olderOf(f)
        drive.before = { if (it.endsWith("/restore")) FakeServer.ok(JSONObject(drive.nodes.getValue(f).toString()).put("currentVersionId", middle.toString()).toString()) else null }
        e.changes.restoreVersion(f, old)
        pass(60)
        assertEquals("bad_response", e.changeError())
    }

    @Test fun `elimina una version antigua, nunca la vigente`() = runTest {
        val f = versioned()
        val e = opened()
        val d = details(e, f)
        val current = drive.versionOf(f)
        e.changes.deleteVersion(f, current)
        pass(1)
        assertEquals("version_current", e.changeError())
        assertEquals(0, drive.writes.size)
        val old = drive.olderOf(f).last()
        val before = drive.calls.count { it == "/api/me/usage" }
        // La respuesta se pierde: repetirla da «no existe», que es que ya se hizo.
        var lost = false
        drive.lose = { it.startsWith("DELETE") && !lost.also { lost = true } }
        e.changes.deleteVersion(f, old)
        pass(60)
        assertNull(e.changeError())
        assertEquals(1, drive.olderOf(f).size)
        assertEquals(2, d.now.versions!!.size)
        assertTrue(drive.calls.count { it == "/api/me/usage" } > before)
        // Entretanto pasó a ser la vigente en otro sitio.
        drive.before = { if (it.startsWith("DELETE")) FakeServer.error(409, "version_current") else null }
        e.changes.deleteVersion(f, drive.olderOf(f).single())
        pass(60)
        assertEquals("version_current", e.changeError())
    }

    @Test fun `lo de la papelera no se restaura ni se ve, pero se descarga`() = runTest {
        val f = versioned()
        drive.touch(f).put("trashedAt", drive.trashedAt)
        val e = opened()
        e.openSection(Section.TRASH)
        pass(1)
        val d = details(e, f)
        assertTrue(d.now.item!!.inTrash)
        d.view(d.now.versions!!.last())
        assertNull(d.viewer.value)
        e.changes.restoreVersion(f, d.now.versions!!.last().id)
        pass(1)
        assertEquals("trashed", e.changeError())
        assertEquals(0, drive.writes.size)
        e.save(f, "a.txt", SaveMode.DOWNLOAD, d.now.versions!!.last().id)
        pass(5)
        assertArrayEquals("uno".toByteArray(), host.sinks.last().out!!.toByteArray())
    }

    @Test fun `en lo compartido, segun el rol`() = runTest {
        for (role in listOf(GrantRole.READER, GrantRole.EDITOR)) {
            drive.shares.clear()
            val ana = drive.Person(Id.random(), "ana")
            val team = drive.folder(ana.root, "Equipo")
            val f = versioned(team)
            drive.accept(ana, counter = if (role == GrantRole.READER) 1 else 2)
            drive.share(ana, team, role)
            val e = opened()
            pass(1)
            e.openSection(Section.SHARED)
            pass(1)
            e.openFolder(team)
            pass(1)
            val d = details(e, f)
            val item = d.now.item!!
            assertTrue(item.row.foreign && !item.inMyDrive)
            assertEquals("ana", item.row.owner)
            assertEquals(role == GrantRole.EDITOR, item.row.canWrite)
            assertNull(item.sender)
            assertFalse(d.now.versions!!.any { it.mine })
            val old = d.now.versions!!.last().id
            e.changes.deleteVersion(f, old)
            pass(1)
            assertEquals("forbidden", e.changeError())
            assertEquals(0, writes("DELETE"))
            e.changes.restoreVersion(f, old)
            pass(5)
            if (role == GrantRole.READER) {
                assertEquals("forbidden", e.changeError())
                assertEquals(0, drive.writes.size)
            } else {
                assertNull(e.changeError())
                assertEquals("uno", String(drive.contentOf(f)))
            }
            e.close()
            settle()
        }
    }

    @Test fun `sin conexion se ve lo que hay en el telefono`() = runTest {
        val f = versioned()
        opened().close()
        settle()
        drive.offline = true
        val e = opened()
        val d = details(e, f)
        assertEquals("a.txt", (d.now.item!!.row.name as NodeName.Known).name)
        assertEquals("network", d.now.error)
        // Al volver, se piden solas.
        drive.offline = false
        e.refresh()
        pass(5)
        assertEquals(3, d.now.versions!!.size)
        assertNull(d.now.error)
    }
}
