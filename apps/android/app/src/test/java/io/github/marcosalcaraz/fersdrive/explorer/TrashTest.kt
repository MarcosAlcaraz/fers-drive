package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

@OptIn(ExperimentalCoroutinesApi::class)
class TrashTest : WriteTestBase() {
    private fun toss(id: Id, at: String = drive.trashedAt) = drive.touch(id).put("trashedAt", at)
    private fun TestScope.trash(): Explorer = opened().also {
        it.openSection(Section.TRASH)
        pass(1)
    }
    private val Explorer.done get() = change.value!!

    @Test fun `lo que se tiro, por fecha de borrado y con los dias que quedan`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val inside = drive.file(a, "dentro.txt")
        val nested = drive.file(a, "antes.txt")
        val f = drive.file(Ids.root, "b.txt")
        drive.file(Ids.root, "sigue.txt")
        toss(nested, "2026-01-01T00:00:00Z")
        toss(a, "2026-01-03T00:00:00Z")
        toss(f, "2026-01-02T00:00:00Z")
        val e = trash()
        // Como la web: también lo que se tiró antes que su carpeta, pero no lo que solo está dentro.
        assertEquals(setOf("A", "antes.txt", "b.txt"), e.names().toSet())
        assertFalse(e.ui.value.rows.any { it.id == inside })
        e.setSort(Sort(SortKey.MODIFIED, true))
        settle()
        assertEquals(listOf("A", "antes.txt", "b.txt"), e.names())
        assertFalse(e.ui.value.canAdd)
        assertEquals(30, e.storage.value!!.trashDays)
        val at = e.ui.value.rows.first { it.id == f }.trashedAt!!
        val day = 86_400_000L
        assertEquals(30, trashDaysLeft(at, 30, at))
        assertEquals(1, trashDaysLeft(at, 30, at + 30 * day - 1))
        assertEquals(0, trashDaysLeft(at, 30, at + 90 * day))
        // Un reloj atrasado no promete más días de los que hay.
        assertEquals(30, trashDaysLeft(at, 30, 0))
    }

    @Test fun `la copia del telefono conserva la fecha de borrado`() = runTest {
        toss(drive.file(Ids.root, "a.txt"))
        val e = trash()
        val at = e.ui.value.rows.single().trashedAt
        e.close()
        settle()
        drive.offline = true
        val again = trash()
        assertFalse(again.ui.value.synced)
        assertEquals(at, again.ui.value.rows.single().trashedAt)
    }

    @Test fun `restaura en su sitio o en Mi unidad`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val x = drive.file(a, "x.txt")
        val b = drive.folder(Ids.root, "B")
        val y = drive.file(b, "y.txt")
        listOf(x, y, a).forEach { toss(it) }
        val e = trash()
        e.changes.restore(listOf(x, y))
        pass(1)
        assertNull(e.changeError())
        assertTrue(e.done.toRoot)
        assertEquals(listOf("y.txt"), drive.childNames(b))
        assertEquals(listOf("B", "x.txt"), drive.childNames(Ids.root))
        assertEquals(listOf("A"), e.names())
    }

    @Test fun `restaurar en Mi unidad lo que era de una carpeta compartida se deja a la web`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val x = drive.file(a, "x.txt")
        listOf(x, a).forEach { toss(it) }
        drive.keyring(1, emptyMap(), grants = mapOf(a to "alguien"))
        val e = trash()
        e.changes.restore(listOf(x))
        pass(5)
        assertEquals("access_lost", e.changeError())
        assertTrue(e.done.inTrash)
        assertFalse(drive.nodes.getValue(x).isNull("trashedAt"))
        assertEquals("solo se intentó en su sitio", a, Id.parse(drive.nodes.getValue(x).getString("parentId")))
    }

    @Test fun `restaurar lo que otro dispositivo ya restauro o elimino`() = runTest {
        val x = drive.file(Ids.root, "x.txt")
        val y = drive.file(Ids.root, "y.txt")
        listOf(x, y).forEach { toss(it) }
        val e = trash()
        drive.touch(x).put("trashedAt", org.json.JSONObject.NULL)
        drive.purge(y)
        e.changes.restore(listOf(x, y))
        pass(5)
        assertNull(e.changeError())
        assertEquals(1, e.done.gone)
        assertEquals(listOf("x.txt"), drive.childNames(Ids.root))
    }

    @Test fun `un servidor que dice que restauro y no lo hizo`() = runTest {
        val x = drive.file(Ids.root, "x.txt")
        toss(x)
        val e = trash()
        drive.before = { if (it.endsWith("/restore")) FakeServer.ok(drive.nodes.getValue(x).toString()) else null }
        e.changes.restore(listOf(x))
        pass(60)
        assertEquals("bad_response", e.changeError())
    }

    @Test fun `vaciar elimina justo lo que se confirmo`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val inside = drive.file(a, "dentro.txt")
        val nested = drive.file(a, "antes.txt")
        val x = drive.file(Ids.root, "x.txt")
        val later = drive.file(Ids.root, "despues.txt")
        listOf(nested, a, x).forEach { toss(it) }
        val e = trash()
        val confirmed = e.ui.value.rows.map { it.id }
        toss(later)
        drive.touch(x).put("trashedAt", org.json.JSONObject.NULL)
        e.refresh()
        pass(1)
        val before = drive.calls.count { it == "/api/me/usage" }
        e.changes.purge(confirmed)
        pass(1)
        assertNull(e.changeError())
        assertEquals(1, e.done.kept)
        assertFalse(e.done.canUndo)
        assertTrue(listOf(a, inside, nested).none { it in drive.nodes })
        assertTrue("lo restaurado y lo que llegó después siguen", x in drive.nodes && later in drive.nodes)
        assertEquals(0, writes("DELETE /api/nodes/$x"))
        assertEquals(listOf("despues.txt"), e.names())
        // El menú enseña lo que queda ahora.
        assertTrue(drive.calls.count { it == "/api/me/usage" } > before)
    }

    @Test fun `lo restaurado en otro sitio en el ultimo momento no se elimina`() = runTest {
        val x = drive.file(Ids.root, "x.txt")
        toss(x)
        val e = trash()
        drive.touch(x).put("trashedAt", org.json.JSONObject.NULL)
        e.changes.purge(listOf(x))
        pass(5)
        assertNull(e.changeError())
        assertEquals(1, e.done.kept)
        assertTrue(x in drive.nodes)
    }

    @Test fun `una respuesta perdida no repite la eliminacion`() = runTest {
        val a = drive.folder(Ids.root, "A")
        toss(a)
        val e = trash()
        var lost = false
        drive.lose = { it.startsWith("DELETE") && !lost.also { lost = true } }
        e.changes.purge(listOf(a))
        pass(60)
        assertNull(e.changeError())
        assertEquals(1, writes("DELETE"))
        assertEquals(0, e.done.kept)
        assertEquals(emptyList<String>(), e.names())
    }

    @Test fun `a medias sin red se queda donde iba y se retoma`() = runTest {
        val all = List(3) { drive.file(Ids.root, "$it.txt").also { id -> toss(id) } }
        val e = trash()
        drive.before = { if (it == "DELETE /api/nodes/${all[1]}") throw IOException("cut") else null }
        e.changes.purge(all)
        pass(60)
        assertEquals("network", e.changeError())
        assertEquals(1, e.done.done)
        drive.before = { null }
        e.changes.retry(e.done.id)
        pass(5)
        assertNull(e.changeError())
        assertTrue(all.none { it in drive.nodes })
    }

    @Test fun `lo que tiene una rotacion comprometida se elimina en la web`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(a, "B")
        toss(a)
        drive.keyring(1, emptyMap(), rotations = setOf(b))
        val e = trash()
        e.changes.purge(listOf(a))
        pass(5)
        assertEquals("rotation_pending", e.changeError())
        assertEquals(0, writes("DELETE"))
    }

    @Test fun `sin conexion no se cambia nada`() = runTest {
        toss(drive.file(Ids.root, "a.txt"))
        trash().close()
        settle()
        drive.offline = true
        val e = trash()
        val id = e.ui.value.rows.single().id
        e.changes.purge(listOf(id))
        e.changes.restore(listOf(id))
        pass(60)
        assertEquals(0, drive.writes.size)
        assertTrue(e.changeError() != null)
    }

    @Test fun `el uso se mide otra vez si cambio mientras se media`() = runTest {
        val x = drive.file(Ids.root, "x.txt")
        toss(x)
        val e = trash()
        val s = e.storage.value!!
        assertEquals(listOf(45L, 30L), listOf(s.trash, s.oldVersions))
        assertEquals(10 to 30, s.keep)
        assertEquals(Storage.Level.LOW, s.level)
        val before = drive.calls.count { it == "/api/me/usage" }
        e.measure()
        testScheduler.advanceTimeBy(0)
        e.measure()
        settle()
        assertTrue(drive.calls.count { it == "/api/me/usage" } - before in 1..2)
        // Políticas sin sentido no se enseñan.
        drive.usage = """{"usedBytes":1,"quotaBytes":100,"trashRetentionDays":-4,"versionKeepCount":10}"""
        e.measure()
        settle()
        assertNull(e.storage.value!!.trashDays)
        assertNull(e.storage.value!!.keep)
    }

    @Test fun `solo se elimina o se restaura lo propio`() = runTest {
        val ana = drive.Person(Id.random(), "ana")
        val team = drive.folder(ana.root, "Equipo")
        val f = drive.file(team, "a.txt")
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        val e = opened()
        pass(1)
        // Aunque el servidor diga que está en la papelera.
        drive.tamper = { _, l -> l.onEach { if (it.getString("id") == f.toString()) it.put("trashedAt", drive.trashedAt) } }
        e.pull()
        pass(1)
        e.openSection(Section.TRASH)
        pass(1)
        assertEquals(emptyList<String>(), e.names())
        for (run in listOf(e.changes::purge, e.changes::restore)) {
            run(listOf(f))
            pass(5)
            assertEquals("forbidden", e.changeError())
        }
        assertEquals(0, drive.writes.size)
    }

    @Test fun `eliminar mira las rotaciones del llavero de ahora`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(a, "B")
        toss(a)
        val e = trash()
        // Otro dispositivo la apunta después de la última sincronización.
        drive.keyring(1, emptyMap(), rotations = setOf(b))
        e.changes.purge(listOf(a))
        pass(5)
        assertEquals("rotation_pending", e.changeError())
        // Al reintentar, otra vez con lo último: ya se terminó allí.
        drive.keyring(2, emptyMap())
        assertEquals(0, writes("DELETE"))
        e.changes.retry(e.done.id)
        pass(5)
        assertNull(e.changeError())
        assertFalse(a in drive.nodes)
    }

    @Test fun `una rotacion que no se sabe donde esta impide eliminar`() = runTest {
        val a = drive.folder(Ids.root, "A")
        toss(a)
        drive.keyring(1, emptyMap(), rotations = setOf(Id.random()))
        val e = trash()
        e.changes.purge(listOf(a))
        pass(5)
        assertEquals("rotation_pending", e.changeError())
        assertTrue(e.done.inTrash)
        assertEquals(0, writes("DELETE"))
    }
}
