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

    /** «A», compartida con eva, con «x.txt» dentro; los dos en la papelera. */
    private inner class Shared {
        val s = drive.sharing
        val eva = s.person("eva")
        val a = drive.folder(Ids.root, "A")
        val x = drive.file(a, "x.txt")
        val out = s.grant(eva, a)

        init {
            s.keyring(listOf(out), eva)
            listOf(x, a).forEach { toss(it) }
        }
    }

    @Test fun `restaurar en Mi unidad lo que era de una carpeta compartida cambia sus claves`() = runTest {
        val t = Shared()
        assertTrue(t.s.canRead(t.eva, t.x))
        val e = trash()
        e.changes.restore(listOf(t.x))
        pass(10)
        assertNull(e.changeError())
        assertTrue(e.done.toRoot)
        assertEquals(listOf("x.txt"), drive.childNames(Ids.root))
        assertEquals(1, t.s.rotations)
        assertFalse(t.s.canRead(t.eva, t.x))
        assertTrue(t.s.prefs.rotations.isEmpty())
    }

    @Test fun `si se corta tras restaurar, el cambio de claves queda anotado y se retoma`() = runTest {
        val t = Shared()
        val e = trash()
        var dead = false
        drive.before = { if (dead || it.endsWith("/rotation")) throw IOException("cut").also { dead = true } else null }
        e.changes.restore(listOf(t.x))
        pass(60)
        assertTrue(t.x in t.s.prefs.rotations)
        e.close()
        settle()
        drive.before = { null }
        opened()
        pass(10)
        assertEquals(1, t.s.rotations)
        assertFalse(t.s.canRead(t.eva, t.x))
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

    // --- Lo que el llavero sabía de lo eliminado ---------------------------------------------

    /** «A» en la papelera, compartida, con «B» dentro y una rotación a medias; «C» es otra, igual de compartida. */
    private inner class Known {
        val s = drive.sharing
        val eva = s.person("eva")
        val a = drive.folder(Ids.root, "A", 2)
        val b = drive.folder(a, "B", 2)
        val c = drive.folder(Ids.root, "C", 2)
        val revoked = Id.random()
        val kept = s.grant(eva, c)

        /** El servidor no deja terminarla. */
        val stuck = { call: String -> if (call.endsWith("/rotation")) FakeServer.error(413, "too_large") else null }

        init {
            s.keyring(listOf(s.grant(eva, a), s.grant(eva, b), kept), eva) {
                intend(b, "revoke", Id.random())
                listOf(a, b, c).forEach { raise(it, 2) }
                addGone(revoked)
            }
            toss(a)
            drive.before = stuck
        }

        /** De lo eliminado, nada; de lo demás, todo. */
        fun assertForgotten() {
            assertEquals(setOf(kept.id), s.prefs.grants.keys)
            assertTrue(s.prefs.rotations.isEmpty())
            assertEquals(setOf(c), s.prefs.epochs.keys)
            assertEquals("lo quitado sigue quitado", setOf(revoked.toString()), s.prefs.gone)
            val marks = FloorMarks.parse(Ids.user.toString(), host.floors!!)
            assertTrue(marks.purging.isEmpty())
            assertTrue(a !in marks.epochs && b !in marks.epochs)
        }
    }

    @Test fun `al eliminar se olvidan sus permisos, rotaciones y suelos, y solo los suyos`() = runTest {
        val t = Known()
        val e = trash()
        e.changes.purge(listOf(t.a))
        pass(10)
        assertNull(e.changeError())
        assertFalse(t.a in drive.nodes)
        t.assertForgotten()
        e.pull()
        pass(5)
        assertTrue(e.people.pending.value.run { missing.isEmpty() && failed.isEmpty() })
    }

    @Test fun `si se corta al eliminar o al olvidar, se termina al volver a abrir`() {
        for (step in listOf("DELETE", "PUT /api/me/prefs")) for (arrived in listOf(false, true)) TrashTest().cutPurge(step, arrived)
    }

    private fun cutPurge(step: String, arrived: Boolean) = runTest {
        val t = Known()
        val e = trash()
        pass(1)
        var dead = false
        var noted = false
        drive.before = {
            // Un cierre a la fuerza no guarda nada: tiene que constar en disco antes de pedirlo.
            if (!dead && it.startsWith("DELETE")) noted = host.floors?.let { f -> FloorMarks.parse(Ids.user.toString(), f).purging.isNotEmpty() } == true
            if (dead || !arrived && it.startsWith(step)) throw IOException("cut").also { dead = true }
            else t.stuck(it)
        }
        drive.lose = { arrived && !dead && it.startsWith(step) && true.also { dead = true } }
        e.changes.purge(listOf(t.a))
        pass(60)
        assertTrue(dead)
        assertTrue("anotado antes de eliminar", noted)
        e.close()
        settle()
        drive.lose = { false }
        drive.before = t.stuck
        val again = trash()
        pass(10)
        val gone = t.a !in drive.nodes
        assertEquals("$step $arrived", step != "DELETE" || arrived, gone)
        if (!gone) {
            // No se eliminó: no se olvida nada, y se puede volver a pedir.
            assertEquals(3, t.s.prefs.grants.size)
            assertTrue(t.b in t.s.prefs.rotations)
            assertEquals("aún podría llegar", setOf(t.a), notes().purging.keys)
            assertEquals("no se pide solo", 0, writes("DELETE"))
            again.changes.purge(listOf(t.a))
            pass(10)
        }
        t.assertForgotten()
    }

    private fun notes() = FloorMarks.parse(Ids.user.toString(), host.floors!!)

    @Test fun `sin poder anotarlo en disco no se elimina`() = runTest {
        val t = Known()
        val e = trash()
        pass(1)
        host.diskFull = true
        e.changes.purge(listOf(t.a))
        pass(10)
        assertEquals("purge_unsaved", e.changeError())
        assertEquals(0, writes("DELETE"))
        host.diskFull = false
        pass(700)
        assertTrue(notes().purging.isEmpty())
        e.changes.purge(listOf(t.a))
        pass(10)
        assertNull(e.changeError())
        t.assertForgotten()
    }

    /** Se corta tres veces sin respuesta y el usuario lo deja. */
    private fun TestScope.uncertain(t: Known): Explorer {
        val e = trash()
        drive.before = { if (it.startsWith("DELETE")) throw IOException("cut") else t.stuck(it) }
        e.changes.purge(listOf(t.a))
        pass(60)
        assertEquals("network", e.changeError())
        e.pull()
        pass(5)
        assertEquals(setOf(t.a), notes().purging.keys)
        return e
    }

    @Test fun `una peticion sin respuesta que llega tarde se termina de limpiar`() = runTest {
        val t = Known()
        val e = uncertain(t)
        drive.before = t.stuck
        listOf(t.b, t.a).forEach(drive::purge)
        e.pull()
        pass(5)
        t.assertForgotten()
    }

    @Test fun `lo restaurado tras una peticion sin respuesta se usa igual y no pierde lo suyo`() = runTest {
        val t = Known()
        val e = uncertain(t)
        val asked = drive.calls.count { it.startsWith("DELETE") }
        drive.before = t.stuck
        e.changes.restore(listOf(t.a))
        pass(10)
        e.openFolder(Ids.root)
        pass(5)
        assertTrue("A" in e.names())
        // Que después no se vea no es por aquella petición.
        val hidden = drive.nodes.remove(t.a)!! to drive.nodes.remove(t.b)!!
        listOf(t.a, t.b).forEach(drive::purgeNote)
        e.pull()
        pass(5)
        assertTrue(t.a in t.s.prefs.epochs && t.b in t.s.prefs.rotations)
        assertEquals(3, t.s.prefs.grants.size)
        drive.nodes[t.a] = hidden.first
        drive.nodes[t.b] = hidden.second
        listOf(t.a, t.b).forEach(drive::touch)
        e.pull()
        pass(5)
        assertEquals(asked, drive.calls.count { it.startsWith("DELETE") })
        // De vuelta a la papelera y eliminado de verdad: ahora sí.
        toss(t.a)
        e.pull()
        pass(5)
        e.openSection(Section.TRASH)
        e.changes.purge(listOf(t.a))
        pass(10)
        t.assertForgotten()
    }

    @Test fun `un rechazo confirmado retira la anotacion`() = runTest {
        val t = Known()
        val e = trash()
        drive.before = { if (it.startsWith("DELETE")) FakeServer.error(403, "forbidden") else t.stuck(it) }
        e.changes.purge(listOf(t.a))
        pass(10)
        assertEquals("forbidden", e.changeError())
        assertTrue(notes().purging.isEmpty())
        assertEquals(3, t.s.prefs.grants.size)
    }

    @Test fun `lo que el servidor deja de ensenar sin haberlo eliminado yo no se olvida`() = runTest {
        val t = Known()
        val x = drive.file(Ids.root, "x.txt")
        toss(x)
        val e = trash()
        listOf(t.a, t.b).forEach(drive::purge)
        e.changes.purge(listOf(x))
        pass(10)
        assertNull(e.changeError())
        assertEquals(3, t.s.prefs.grants.size)
        assertEquals(setOf(t.a, t.b, t.c), t.s.prefs.epochs.keys)
        assertTrue(t.b in t.s.prefs.rotations)
    }

    @Test fun `lo que otro dispositivo saco antes de eliminar conserva lo suyo`() = runTest {
        val t = Known()
        val e = trash()
        drive.before = {
            if (it.startsWith("DELETE")) drive.put(t.b, Ids.root, "B", true, 2)
            t.stuck(it)
        }
        e.changes.purge(listOf(t.a))
        pass(10)
        assertFalse(t.a in drive.nodes)
        assertTrue(t.b in drive.nodes && t.b in t.s.prefs.rotations && t.b in t.s.prefs.epochs)
        assertFalse(t.a in t.s.prefs.epochs)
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

    @Test fun `una rotacion que no se sabe donde esta no impide eliminar y se puede descartar`() = runTest {
        val a = drive.folder(Ids.root, "A")
        toss(a)
        val lost = Id.random()
        drive.keyring(1, emptyMap(), rotations = setOf(lost))
        val e = trash()
        e.changes.purge(listOf(a))
        pass(5)
        assertNull(e.changeError())
        assertFalse(a in drive.nodes)
        assertEquals(setOf(lost), drive.sharing.prefs.rotations.keys)
        assertEquals(listOf(lost), e.people.pending.value.missing)
        e.people.discard(lost)
        pass(5)
        assertTrue(drive.sharing.prefs.rotations.isEmpty())
        assertTrue(e.people.pending.value.missing.isEmpty())
    }
}
