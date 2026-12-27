package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** «Compartido conmigo»: lo que abre, lo que no, y un servidor que miente. */
@OptIn(ExperimentalCoroutinesApi::class)
class SharedTest : WriteTestBase() {
    private val ana = drive.Person(Ids.user2, "ana")
    private val team = drive.folder(ana.root, "Equipo")
    private val doc = drive.file(team, "acta.txt", "hola".toByteArray())

    private fun Explorer.shared() = also {
        it.openSection(Section.SHARED)
        testSettle()
    }
    private var testSettle: () -> Unit = {}

    private fun TestScope.ready(): Explorer {
        testSettle = { settle() }
        return opened().shared()
    }

    private fun Explorer.row(name: String) = ui.value.rows.first { (it.name as? NodeName.Known)?.name == name }
    private fun treesAsked() = drive.calls.count { it.startsWith("/api/shares/received/") && "limit=1000" in it }

    @Test fun `lo de alguien aceptado se navega y se descarga`() = runTest {
        drive.accept(ana)
        drive.share(ana, team)
        val e = ready()
        assertEquals(listOf("Equipo"), e.names())
        val row = e.row("Equipo")
        assertTrue(row.foreign)
        assertEquals("ana", row.owner)
        assertFalse(row.canWrite || row.canStructure || row.shared)
        e.openFolder(team)
        settle()
        assertEquals(listOf("acta.txt"), e.names())
        assertTrue(e.ui.value.foreign)
        assertFalse(e.ui.value.canAdd)
        assertEquals(listOf("Equipo"), e.ui.value.crumbs.map { (it.name as NodeName.Known).name })
        e.save(doc, "acta.txt", SaveMode.DOWNLOAD)
        settle()
        assertArrayEquals("hola".toByteArray(), host.saved.single().out!!.toByteArray())
        assertTrue(e.back())
        assertEquals(Section.SHARED, e.ui.value.place)
        // Lo de otro no se mezcla con «Mi unidad».
        assertTrue(e.back())
        settle()
        assertEquals(emptyList<String>(), e.names())
    }

    @Test fun `de alguien sin aceptar o con otras claves no se pide ni se abre nada`() = runTest {
        val s = drive.share(ana, team)
        val e = ready()
        assertEquals(emptyList<String>(), e.names())
        assertEquals(1, e.ui.value.sharesPending)
        assertEquals(0, treesAsked())
        drive.accept(ana)
        e.pull()
        settle()
        assertEquals(listOf("Equipo"), e.names())
        assertEquals(0, e.ui.value.sharesPending)
        // El servidor cambia las claves de Ana por otras, con todo bien firmado.
        val before = treesAsked()
        ana.identity = Identity.generate()
        drive.shares.clear()
        drive.share(ana, team, id = s.id)
        e.refresh()
        settle()
        assertEquals(emptyList<String>(), e.names())
        assertEquals(1, e.ui.value.sharesBlocked)
        assertEquals(before, treesAsked())
    }

    @Test fun `un nombre ya conocido con otro id se bloquea`() = runTest {
        val fake = drive.Person(Id.random(), "ana")
        val f = drive.folder(fake.root, "Trampa")
        drive.accept(ana)
        drive.share(fake, f)
        val e = ready()
        assertEquals(1, e.ui.value.sharesBlocked)
        assertEquals(0, e.ui.value.sharesPending)
        assertEquals(emptyList<String>(), e.names())
    }

    @Test fun `con un llavero revertido desaparece lo de otros y lo propio sigue`() = runTest {
        drive.file(Ids.root, "mio.txt")
        drive.accept(ana, counter = 5)
        drive.share(ana, team)
        val e = ready()
        assertEquals(listOf("Equipo"), e.names())
        drive.accept(ana, counter = 4)
        e.refresh()
        settle()
        assertEquals("keyring_rollback", e.ui.value.keyringError)
        assertEquals(emptyList<String>(), e.names())
        assertEquals(FolderState.READY, e.ui.value.state)
        e.openRoot()
        settle()
        assertEquals(listOf("mio.txt"), e.names())
    }

    @Test fun `un rol o una epoch que el dueno no firmo no abren nada`() = runTest {
        drive.accept(ana)
        val s = drive.share(ana, team)
        s.role = GrantRole.EDITOR
        val e = ready()
        assertEquals(NodeName.Unreadable, e.ui.value.rows.single().name)
        e.changes.createFolder(team, "Intruso")
        pass(1)
        assertNotNull(e.changeError())
        assertEquals(0, drive.writes.size)
        s.role = GrantRole.READER
        s.epoch = 1
        e.pull()
        settle()
        assertEquals(NodeName.Unreadable, e.ui.value.rows.single().name)
    }

    @Test fun `un grant anterior al ya visto es una reversion`() = runTest {
        val old = drive.share(ana, team)
        val sealed = old.sealed
        val signature = old.signature
        drive.accept(ana, grantEpochs = mapOf(old.id to 1))
        var e = ready()
        assertEquals(NodeName.Rollback, e.ui.value.rows.single().name)
        // Sin que lo diga el llavero, basta con haber abierto el nuevo en este teléfono.
        drive.accept(ana, counter = 2)
        drive.rotate(team)
        drive.share(ana, team, id = old.id)
        e.pull()
        settle()
        assertEquals(listOf("Equipo"), e.names())
        e.close()
        drive.shares.getValue(old.id).let {
            it.sealed = sealed
            it.signature = signature
            it.epoch = 0
        }
        e = ready()
        assertEquals(NodeName.Rollback, e.ui.value.rows.single().name)
    }

    @Test fun `un nodo no se cuela por un padre que no vino en su lista`() = runTest {
        val bob = drive.Person(Id.random(), "bob")
        val his = drive.folder(bob.root, "De Bob")
        val inside = drive.file(his, "secreto.txt")
        drive.accept(ana, bob)
        val a = drive.share(ana, team)
        drive.share(bob, his)
        // Los de Bob, servidos en la lista de Ana colgando de una carpeta suya.
        drive.tamper = { s, l ->
            if (s === a) l + JSONObject(drive.nodes.getValue(inside).toString()) + JSONObject(drive.nodes.getValue(his).toString()).put("parentId", team.toString())
            else l
        }
        val e = ready()
        assertEquals(setOf("Equipo", "De Bob"), e.names().toSet())
        e.openFolder(team)
        settle()
        assertEquals(listOf("acta.txt"), e.names())
        e.openFolder(his)
        settle()
        assertEquals(listOf("secreto.txt"), e.names())
        assertEquals("bob", e.ui.value.rows.single().owner)
    }

    @Test fun `quien puede leer una carpeta de otro no cuelga nada suyo en ella`() = runTest {
        val bob = drive.Person(Id.random(), "bob")
        val his = drive.folder(bob.root, "De Bob")
        drive.file(his, "suyo.txt")
        val planted = drive.file(his, "plantado.txt")
        drive.accept(ana, bob)
        val a = drive.share(ana, team)
        drive.share(bob, his)
        // Ana conoce la clave de la carpeta y lo cifra bien, pero llega en su lista y no en la de Bob.
        drive.tamper = { s, l ->
            if (s === a) l + JSONObject(drive.nodes.getValue(planted).toString()) else l.filter { it.getString("id") != planted.toString() }
        }
        val e = ready()
        e.openFolder(his)
        settle()
        assertEquals(listOf("suyo.txt"), e.names())
    }

    /** Un explorador cuyas peticiones van en hilos de verdad, para dejar una a medias. */
    private fun TestScope.threaded(): Explorer {
        host.remember()
        val d = StandardTestDispatcher(testScheduler)
        return Explorer(host, "full", drive, backgroundScope, Dispatchers.IO, d, files = d)
    }

    private fun TestScope.until(done: () -> Boolean) {
        val limit = System.nanoTime() + 10_000_000_000
        while (!done() && System.nanoTime() < limit) {
            Thread.sleep(2)
            pass(1)
        }
        assertTrue(done())
    }

    /** El contenido de lo recibido sale del servidor y se queda por el camino hasta [release]. */
    private inner class Hung {
        private val gate = CountDownLatch(1)
        private val left = CountDownLatch(1)
        val waiting get() = left.count == 0L
        init {
            drive.after = {
                left.countDown()
                gate.await(20, TimeUnit.SECONDS)
            }
        }
        fun release() {
            drive.after = {}
            gate.countDown()
        }
    }

    @Test fun `lo de otros, por lento que sea, no frena lo propio`() = runTest {
        drive.accept(ana)
        drive.share(ana, team)
        val hung = Hung()
        val e = threaded()
        try {
            e.open()
            until { hung.waiting }
            e.changes.createFolder(Ids.root, "Mia")
            until { drive.childrenOf(Ids.root).isNotEmpty() && e.names() == listOf("Mia") }
            assertNull(e.changeError())
        } finally {
            hung.release()
        }
        e.openSection(Section.SHARED)
        until { e.names() == listOf("Equipo") }
        e.close()
    }

    @Test fun `una lista pedida antes de un cambio no lo deshace a la vista`() = runTest {
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        val e = threaded()
        e.open()
        until { !e.ui.value.refreshing && e.ui.value.synced }
        e.openFolder(team)
        until { e.names() == listOf("acta.txt") }
        val hung = Hung()
        try {
            e.pull()
            until { hung.waiting }
            e.changes.rename(doc, "nueva.txt")
            until { drive.nameOf(doc) == "nueva.txt" && e.names() == listOf("nueva.txt") }
            // Y ya no se puede volver a preguntar.
            drive.onCall = { if (it.startsWith("/api/shares")) throw java.io.IOException("cut") else null }
        } finally {
            hung.release()
        }
        until { !e.ui.value.refreshing }
        pass(2)
        assertEquals(listOf("nueva.txt"), e.names())
        e.close()
    }

    @Test fun `lo que llega cuando su dueno ya no es de confianza no se pone`() = runTest {
        drive.accept(ana)
        drive.share(ana, team)
        val hung = Hung()
        val e = threaded()
        try {
            e.open()
            until { hung.waiting }
            drive.accept(counter = 2)
            val before = drive.calls.count { it == "/api/me/prefs" }
            e.refresh()
            until { drive.calls.count { it == "/api/me/prefs" } > before }
            pass(1)
            // Y ya no se puede volver a preguntar.
            drive.onCall = { if (it == "/api/shares/received") throw java.io.IOException("cut") else null }
        } finally {
            hung.release()
        }
        e.openSection(Section.SHARED)
        until { !e.ui.value.refreshing }
        assertEquals("network", e.ui.value.sharedError)
        assertEquals(emptyList<String>(), e.names())
        e.close()
    }

    @Test fun `en cuanto el llavero deja de confiar no se escribe en lo suyo`() = runTest {
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        // Otro dispositivo la quita del llavero; la lista de lo recibido no llega.
        drive.accept(counter = 2)
        drive.onCall = { if (it.startsWith("/api/shares")) throw java.io.IOException("cut") else null }
        e.refresh()
        settle()
        assertEquals("network", e.ui.value.sharedError)
        assertEquals(emptyList<String>(), e.names())
        e.changes.createFolder(team, "x")
        pass(60)
        assertNotNull(e.changeError())
        assertEquals(0, drive.writes.size)
    }

    @Test fun `lo mio no se sustituye por lo que diga compartir otro`() = runTest {
        val mine = drive.folder(Ids.root, "Mia")
        drive.accept(ana)
        val s = drive.share(ana, team)
        drive.tamper = { _, l -> l + JSONObject(drive.nodes.getValue(mine).toString()).put("parentId", team.toString()) }
        val e = ready()
        e.openFolder(team)
        settle()
        assertEquals(listOf("acta.txt"), e.names())
        s.node = mine
        e.openRoot()
        e.pull()
        settle()
        assertEquals(listOf("Mia"), e.names())
        assertFalse(e.row("Mia").foreign)
    }

    @Test fun `una lista que no acaba no cuelga ni toca lo propio`() = runTest {
        drive.file(Ids.root, "mio.txt")
        drive.accept(ana)
        drive.share(ana, team)
        var asked = 0
        val page = drive.nodes.getValue(doc).toString()
        drive.onCall = {
            if (it.startsWith("/api/shares/received/")) {
                asked++
                FakeServer.ok("""{"nodes":[$page],"hasMore":true}""")
            } else null
        }
        val e = ready()
        assertEquals("bad_response", e.ui.value.sharedError)
        // Al abrir y al entrar en la vista: la segunda página ya no avanza.
        assertEquals(4, asked)
        // Avanzando siempre un poco: hasta el tope de páginas.
        asked = 0
        drive.onCall = {
            if (it.startsWith("/api/shares/received/")) {
                val id = "00000000-0000-4000-8000-%012d".format(++asked)
                FakeServer.ok("""{"nodes":[${JSONObject(page).put("id", id)}],"hasMore":true}""")
            } else null
        }
        e.pull()
        settle()
        assertEquals(1, e.ui.value.sharesLeft)
        assertEquals(200, asked)
        e.refresh()
        settle()
        assertEquals("no se repite en cada sincronización", 200, asked)
        e.openRoot()
        settle()
        assertEquals(listOf("mio.txt"), e.names())
        assertFalse(e.ui.value.refreshing)
    }

    @Test fun `sin red en lo de otros queda lo de antes, y un grant retirado no estorba`() = runTest {
        val other = drive.folder(ana.root, "Otra")
        drive.accept(ana)
        drive.share(ana, team)
        val gone = drive.share(ana, other)
        val e = ready()
        assertEquals(listOf("Equipo", "Otra"), e.names())
        drive.onCall = { if (it.startsWith("/api/shares")) throw java.io.IOException("cut") else null }
        e.pull()
        settle()
        assertEquals("network", e.ui.value.sharedError)
        assertNull(e.ui.value.error)
        assertEquals(listOf("Equipo", "Otra"), e.names())
        // Se retira entre la lista y su contenido.
        drive.onCall = { if (it.contains(gone.id.toString())) FakeServer.error(404, "not_found") else null }
        e.pull()
        settle()
        assertNull(e.ui.value.sharedError)
        assertEquals(listOf("Equipo"), e.names())
    }

    @Test fun `los arboles no se vuelven a bajar si nada lo pide`() = runTest {
        drive.accept(ana)
        drive.share(ana, team)
        val e = opened()
        assertEquals(1, treesAsked())
        repeat(3) {
            e.refresh()
            settle()
        }
        assertEquals(1, treesAsked())
        e.pull()
        settle()
        assertEquals(2, treesAsked())
    }

    // --- Cambios y subidas --------------------------------------------------------------------

    @Test fun `con permiso de editor se cambia y se sube, y su dueno lo abre`() = runTest {
        val sub = drive.folder(team, "Fotos")
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        assertTrue(e.row("Equipo").canWrite)
        assertFalse("la raíz recibida no se mueve ni se tira", e.row("Equipo").canStructure)
        e.openFolder(team)
        settle()
        assertTrue(e.ui.value.canAdd && e.row("acta.txt").canStructure)
        e.changes.createFolder(team, "Nueva")
        pass(1)
        assertNull(e.changeError())
        e.changes.rename(doc, "acta 2.txt")
        pass(1)
        e.changes.move(listOf(doc), sub, null, null)
        pass(1)
        assertNull(e.changeError())
        assertEquals(listOf("Fotos", "Nueva"), drive.childNames(team))
        assertEquals(listOf("acta 2.txt"), drive.childNames(sub))
        val f = FakeSource(randomBytes(5000), "foto.jpg")
        e.uploads.add(sub) { Gathered(listOf(f.picked())) }
        pass(1)
        val up = drive.childrenOf(sub).first { drive.nameOf(it) == "foto.jpg" }
        assertArrayEquals(f.bytes, drive.contentOf(up))
        assertEquals(listOf("Fotos", "Nueva"), e.names())
        // La papelera de otro solo la vacía o la deshace su dueño.
        e.changes.trash(listOf(sub), "Fotos")
        pass(1)
        assertNull(e.changeError())
        assertFalse(e.change.value!!.canUndo)
        assertEquals(listOf("Nueva"), e.names())
    }

    @Test fun `de solo lectura no sale ninguna escritura`() = runTest {
        drive.accept(ana)
        drive.share(ana, team)
        val e = ready()
        val tries = listOf<() -> Unit>(
            { e.changes.createFolder(team, "x") },
            { e.changes.rename(doc, "x") },
            { e.changes.trash(listOf(doc), null) },
            { e.changes.copy(listOf(doc)) },
        )
        for (t in tries) {
            t()
            pass(1)
            assertEquals("forbidden", e.changeError())
        }
        e.uploads.add(team) { Gathered(listOf(FakeSource(ByteArray(10)).picked())) }
        pass(1)
        assertEquals(0, drive.writes.size)
        // Destacar es mío.
        e.changes.star(listOf(doc), true)
        pass(1)
        assertNull(e.changeError())
        e.openSection(Section.STARRED)
        settle()
        assertEquals(listOf("acta.txt"), e.names())
    }

    @Test fun `entre raices no se mueve, se copia`() = runTest {
        val bob = drive.Person(Id.random(), "bob")
        val his = drive.folder(bob.root, "De Bob")
        val second = drive.folder(ana.root, "Otra de Ana")
        val mine = drive.file(Ids.root, "mio.txt")
        drive.accept(ana, bob)
        drive.share(ana, team, GrantRole.EDITOR)
        drive.share(ana, second, GrantRole.EDITOR)
        drive.share(bob, his, GrantRole.EDITOR)
        val e = ready()
        for ((what, to) in listOf(doc to his, doc to second, doc to Ids.root, mine to team)) {
            e.changes.move(listOf(what), to, null, null)
            pass(1)
            assertEquals("other_share", e.changeError())
        }
        assertEquals(0, drive.writes.size)
        e.changes.copy(listOf(team), Ids.root)
        pass(2)
        assertNull(e.changeError())
        val copy = drive.childrenOf(Ids.root).first { drive.nameOf(it) == "Equipo" }
        val inside = drive.childrenOf(copy).single()
        assertEquals("acta.txt", drive.nameOf(inside))
        assertArrayEquals("hola".toByteArray(), drive.contentOf(inside))
        // Es mío, con otra clave: a Ana no le llega nada.
        assertFalse(copy in drive.theirs || inside in drive.theirs)
        assertFalse(drive.nk.getValue(inside).contentEquals(drive.nk.getValue(doc)))
    }

    @Test fun `si dejan de ser de fiar justo antes de escribir, no se escribe`() = runTest {
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        ana.identity = Identity.generate()
        val f = drive.file(team, "otro.txt")
        e.changes.move(listOf(doc), f, null, null)
        pass(1)
        e.changes.move(listOf(doc), team, null, null)
        pass(1)
        assertNotNull(e.changeError())
        assertEquals(0, drive.writes.size)
    }

    @Test fun `lo abierto de otros no se olvida antes de saber que hay`() = runTest {
        drive.accept(ana)
        drive.share(ana, team)
        var e = opened()
        e.opened(doc)
        pass(2)
        e.close()
        host.tree = null
        drive.onCall = { if (it.startsWith("/api/shares")) throw java.io.IOException("cut") else null }
        e = opened()
        e.opened(drive.file(Ids.root, "mio.txt"))
        pass(2)
        e.close()
        drive.onCall = { null }
        e = opened()
        e.openSection(Section.RECENT)
        settle()
        assertEquals(setOf("acta.txt", "mio.txt"), e.names().toSet())
    }

    @Test fun `la carpeta de otro cambio de claves mientras tanto`() = runTest {
        drive.accept(ana)
        val s = drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        drive.rotate(team)
        drive.share(ana, team, GrantRole.EDITOR, id = s.id)
        e.changes.createFolder(team, "Nueva")
        pass(5)
        assertNull(e.changeError())
        assertEquals(listOf("Nueva", "acta.txt"), drive.childNames(team))
    }

    // --- Un grant que cambia ------------------------------------------------------------------

    private fun cutTrees() {
        drive.onCall = { if ("/nodes?limit=1000" in it) throw java.io.IOException("cut") else null }
    }

    @Test fun `un grant que cambia deja de valer en el acto aunque no se pueda bajar`() = runTest {
        val other = drive.folder(ana.root, "Otra")
        drive.accept(ana)
        val s = drive.share(ana, team, GrantRole.EDITOR)
        drive.share(ana, other)
        val changes = listOf(
            "rol" to { drive.share(ana, team, GrantRole.READER, id = s.id) },
            "epoch y clave" to { drive.rotate(team); drive.share(ana, team, GrantRole.EDITOR, id = s.id) },
            "sobre" to { drive.share(ana, team, GrantRole.EDITOR, id = s.id) },
        )
        for ((what, change) in changes) {
            drive.onCall = { null }
            drive.share(ana, team, GrantRole.EDITOR, id = s.id)
            val e = ready()
            assertEquals(what, setOf("Equipo", "Otra"), e.names().toSet())
            e.openFolder(team)
            settle()
            assertEquals(listOf("acta.txt"), e.names())
            change()
            cutTrees()
            e.refresh()
            settle()
            assertEquals(what, FolderState.UNAVAILABLE, e.ui.value.state)
            assertEquals(emptyList<String>(), e.names())
            assertEquals(1, e.ui.value.sharesDown)
            e.changes.createFolder(team, "x")
            pass(60)
            assertNotNull(what, e.changeError())
            assertEquals(what, 0, drive.calls.count { it == "/api/nodes" })
            e.back()
            settle()
            assertEquals("lo que no cambió sigue", listOf("Otra"), e.names())
            // Al reintentar, con lo de ahora.
            drive.onCall = { null }
            e.pull()
            settle()
            assertEquals(0, e.ui.value.sharesDown)
            e.openFolder(team)
            settle()
            assertEquals(listOf("acta.txt"), e.names())
            e.close()
            host.tree = null
        }
    }

    @Test fun `lo de dentro con su propio grant sigue cuando cambia el de fuera`() = runTest {
        val sub = drive.folder(team, "Fotos")
        drive.file(sub, "playa.jpg")
        drive.accept(ana)
        val s = drive.share(ana, team)
        drive.share(ana, sub).nested = true
        val e = ready()
        assertEquals(listOf("Equipo"), e.names())
        drive.share(ana, team, GrantRole.EDITOR, id = s.id)
        cutTrees()
        e.refresh()
        settle()
        assertEquals(listOf("Fotos"), e.names())
        e.openFolder(sub)
        settle()
        assertEquals(listOf("playa.jpg"), e.names())
    }

    // --- Muchos grants ------------------------------------------------------------------------

    private suspend fun fetch(room: Int): SharedFetch.Result {
        val api = DriveApi(drive)
        return SharedFetch(api, Dispatchers.Unconfined, room).trees(api.received())
    }
    private fun many(parent: Id, count: Int) = repeat(count) { drive.folder(parent, "c$it") }

    @Test fun `el que no cabe se queda fuera, y los demas no`() = runTest {
        val big = drive.folder(ana.root, "Enorme")
        many(big, 30)
        val inside = drive.folder(big, "Dentro")
        val small = drive.folder(ana.root, "Pequeña")
        many(small, 5)
        val b = drive.share(ana, big)
        val s = drive.share(ana, small)
        val i = drive.share(ana, inside).also { it.nested = true }
        drive.pageSize = 7
        val r = fetch(20)
        assertEquals(listOf(b.id), r.left.map { it.id })
        assertEquals(mapOf(s.id to 6, i.id to 1), r.lists.associate { it.first.id to it.second.size })
        // Con sitio, están todos y lo de dentro no se pide aparte.
        drive.calls.clear()
        val all = fetch(1000)
        assertEquals(emptyList<Received>(), all.left)
        assertEquals(mapOf(b.id to 32, s.id to 6, i.id to 0), all.lists.associate { it.first.id to it.second.size })
        assertEquals(0, drive.calls.count { i.id.toString() in it })
    }

    @Test fun `los mismos elementos en varios grants cuentan una vez`() = runTest {
        many(team, 13)
        val sub = drive.folder(team, "Fotos")
        many(sub, 13)
        repeat(5) { drive.share(ana, team, id = Id.random()) }
        // El servidor no dice que esté dentro.
        drive.share(ana, sub)
        val r = fetch(31)
        assertEquals(emptyList<Received>(), r.left)
        assertEquals(6, r.lists.size)
        assertEquals(1, r.lists.flatMap { it.second }.filter { it.id == doc }.distinctBy { System.identityHashCode(it) }.size)
    }

    @Test fun `al quitar el que no cabe se libera tambien lo que difiere entre listas`() = runTest {
        val big = drive.folder(ana.root, "Enorme")
        many(big, 9)
        val small = drive.folder(ana.root, "Pequeña")
        many(small, 6)
        val b = drive.share(ana, big)
        // Los mismos con otra versión, y uno más: cuentan aparte, 10 + 11.
        val twin = drive.share(ana, big)
        val s = drive.share(ana, small)
        var n = 0
        drive.tamper = { from, l ->
            if (from !== twin) l
            else (l + JSONObject(l.last().toString()).put("id", Id.random().toString())).map { JSONObject(it.toString()).put("changeSeq", 9000 + ++n) }
        }
        val r = fetch(20)
        assertEquals(listOf(twin.id), r.left.map { it.id })
        assertEquals(mapOf(b.id to 10, s.id to 7), r.lists.associate { it.first.id to it.second.size })
    }

    @Test fun `lo de dentro solo se da por traido si es del mismo dueno`() = runTest {
        val bob = drive.Person(Id.random(), "bob")
        val his = drive.folder(bob.root, "De Bob")
        val a = drive.share(ana, team)
        val b = drive.share(bob, his).also { it.nested = true }
        drive.tamper = { s, l -> if (s === a) l + JSONObject(drive.nodes.getValue(his).toString()).put("parentId", team.toString()) else l }
        assertEquals(1, fetch(100).lists.first { it.first.id == b.id }.second.size)
    }

    @Test fun `una lista sin fin no se lleva las demas`() = runTest {
        val other = drive.folder(ana.root, "Otra")
        drive.accept(ana)
        val s = drive.share(ana, team)
        drive.share(ana, other)
        var asked = 0
        val page = drive.nodes.getValue(doc).toString()
        drive.onCall = {
            if (s.id.toString() in it) {
                val id = "00000000-0000-4000-8000-%012d".format(++asked)
                FakeServer.ok("""{"nodes":[${JSONObject(page).put("id", id)}],"hasMore":true}""")
            } else null
        }
        val e = ready()
        assertEquals(listOf("Otra"), e.names())
        assertEquals(1, e.ui.value.sharesLeft)
        assertNull(e.ui.value.sharedError)
    }

    // --- Lo vigente antes de escribir ---------------------------------------------------------

    @Test fun `con las claves de antes no sale ni un intento`() = runTest {
        drive.accept(ana)
        val s = drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        drive.rotate(team)
        drive.share(ana, team, GrantRole.EDITOR, id = s.id)
        e.changes.createFolder(team, "Nueva")
        pass(5)
        assertNull(e.changeError())
        assertEquals("el primero ya va con la clave nueva", 1, drive.calls.count { it == "/api/nodes" })
        assertEquals(listOf("Nueva", "acta.txt"), drive.childNames(team))
    }

    @Test fun `una subcarpeta rotada tambien se ve antes de escribir`() = runTest {
        val sub = drive.folder(team, "Fotos")
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        // El grant es el mismo: solo lo dice la cadena.
        drive.rotate(sub)
        val asked = treesAsked()
        e.changes.createFolder(sub, "Nueva")
        pass(5)
        assertNull(e.changeError())
        assertEquals(1, drive.calls.count { it == "/api/nodes" })
        assertEquals(asked + 1, treesAsked())
    }

    @Test fun `si no se puede preguntar por lo de otros no se escribe`() = runTest {
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        for (part in listOf("/api/shares/received", "limit=1&")) {
            val e = ready()
            drive.onCall = { if (part in it) throw java.io.IOException("cut") else null }
            e.changes.createFolder(team, "x")
            pass(60)
            assertEquals("network", e.changeError())
            e.changes.dismiss(e.change.value!!.id)
            e.uploads.add(team) { Gathered(listOf(FakeSource(ByteArray(10)).picked())) }
            pass(60)
            assertEquals(0, drive.writes.size)
            drive.onCall = { null }
            e.close()
        }
    }

    @Test fun `un lote pregunta una vez y no baja los arboles`() = runTest {
        val sub = drive.folder(team, "Fotos")
        val files = List(6) { drive.file(team, "f$it.txt") }
        drive.accept(ana)
        drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        drive.calls.clear()
        e.changes.copy(files, sub)
        pass(5)
        assertNull(e.changeError())
        assertEquals(6, drive.childNames(sub).size)
        // Con cada sincronización y una vez para el lote.
        assertTrue(drive.calls.count { it == "/api/shares/received" } <= 3)
        assertEquals("la carpeta y su raíz", 2, drive.calls.count { "limit=1&" in it })
        e.changes.move(files.take(2), sub, null, null)
        pass(5)
        assertNull(e.changeError())
        assertEquals("ninguno entero", 0, treesAsked())
    }

    private fun TestScope.uploading(change: () -> Unit): Explorer {
        val e = ready()
        var once = false
        drive.onPut = {
            if (!once) {
                once = true
                change()
            }
            null
        }
        e.uploads.add(team) { Gathered(listOf(FakeSource(randomBytes(5000)).picked())) }
        pass(60)
        assertTrue(once)
        return e
    }

    @Test fun `una subida a una carpeta que rota mientras tanto no se completa con la clave de antes`() = runTest {
        drive.accept(ana)
        val s = drive.share(ana, team, GrantRole.EDITOR)
        val e = uploading {
            drive.rotate(team)
            drive.share(ana, team, GrantRole.EDITOR, id = s.id)
        }
        assertEquals(1, drive.completed)
        assertEquals("se empezó otra vez", 2, writes("POST /api/files"))
        assertEquals(1, writes("DELETE /api/uploads"))
        assertEquals(listOf("acta.txt", "foto.jpg"), drive.childNames(team))
        assertFalse(e.uploadsUi.value.active)
    }

    @Test fun `si acabo sin respuesta y luego rota la carpeta no se sube otra vez`() = runTest {
        drive.accept(ana)
        val s = drive.share(ana, team, GrantRole.EDITOR)
        val e = ready()
        var lost = false
        drive.lose = { c ->
            val now = c.endsWith("/complete") && !lost
            if (now) {
                lost = true
                drive.rotate(team)
                drive.share(ana, team, GrantRole.EDITOR, id = s.id)
            }
            now
        }
        e.uploads.add(team) { Gathered(listOf(FakeSource(randomBytes(5000)).picked())) }
        pass(60)
        assertTrue(lost)
        assertEquals(1, writes("POST /api/files"))
        assertEquals(1, drive.completed)
        assertEquals(listOf("acta.txt", "foto.jpg"), drive.childNames(team))
        assertEquals(1, e.uploadsUi.value.done)
    }

    @Test fun `una subida no se completa si ya no hay permiso o no se puede saber`() = runTest {
        drive.accept(ana)
        val s = drive.share(ana, team, GrantRole.EDITOR)
        uploading { drive.share(ana, team, GrantRole.READER, id = s.id) }.close()
        assertEquals(0, drive.completed)
        drive.share(ana, team, GrantRole.EDITOR, id = s.id)
        uploading { drive.onCall = { if ("/api/shares/" in it) throw java.io.IOException("cut") else null } }
        assertEquals(0, drive.completed)
    }
}
