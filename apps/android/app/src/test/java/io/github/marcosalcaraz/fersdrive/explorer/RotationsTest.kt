package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.DropReason
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.yield
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** Rotación, con el servidor de `FakeSharing`, que rechaza lo que el de verdad y abre lo que queda. */
class RotationsTest : WriteTestBase() {
    private val s = drive.sharing
    private val eva = s.person("eva")
    private val leo = s.person("leo")
    private val a = drive.folder(Ids.root, "A")
    private val sub = drive.folder(a, "sub")
    private val file = drive.file(sub, "f.txt", ByteArray(5) { 7 })
    private val toEva = s.grant(eva, a)
    private val toLeo = s.grant(leo, a, GrantRole.EDITOR)

    init {
        s.keyring(listOf(toEva, toLeo), eva, leo)
    }

    private fun TestScope.run(e: Explorer, seconds: Int = 60, block: suspend Rotations.() -> Unit): String? {
        val r = backgroundScope.async {
            try {
                e.changes.exclusive { e.rotations.block() }
                null
            } catch (x: Exception) {
                (x as? TreeError)?.code ?: (x as? io.github.marcosalcaraz.fersdrive.login.LoginError)?.code ?: x.toString()
            }
        }
        pass(seconds)
        assertTrue("no acaba", r.isCompleted)
        return r.getCompleted()
    }

    /** Eva dejó de tener permiso: anotado, y ya no está en el servidor. */
    private fun revoke() {
        s.editKeyring { intend(a, "revoke", toEva.id) }
        s.out.remove(toEva.id)
        drive.pending = setOf(a)
    }

    private fun assertRotated() {
        assertFalse(s.canRead(eva, a) || s.canRead(eva, sub) || s.canRead(eva, file))
        assertTrue(s.canRead(leo, file))
        assertArrayEquals(ByteArray(5) { 7 }, drive.contentOf(file))
        // Si se cortó sin saberlo, se rota de más: nunca de menos.
        assertTrue(drive.epochOf(a) >= 1)
        assertEquals(drive.epochOf(a), s.prefs.epochs[a])
        assertTrue(s.prefs.rotations.isEmpty())
    }

    @Test fun `rotar deja fuera a quien se quito y todo sigue legible`() = runTest {
        val e = opened()
        revoke()
        assertNull(run(e) { rotate(a) })
        assertRotated()
        assertEquals(1, s.rotations)
        assertEquals(setOf(toLeo.id), s.prefs.grants.keys)
        assertEquals(listOf("A"), e.names())
    }

    @Test fun `una rotacion anotada en cualquier dispositivo se retoma al abrir`() = runTest {
        revoke()
        opened()
        pass(5)
        assertRotated()
    }

    @Test fun `lo que solo marca el servidor no se rota sin confirmarlo`() = runTest {
        drive.pending = setOf(a)
        val e = opened()
        pass(5)
        assertEquals(0, s.rotations)
        assertEquals("rotation_pending_owner", run(e) { ensureWritable(sub) })
        assertEquals(0, s.rotations)
    }

    @Test fun `escribir debajo de una rotacion anotada la completa antes`() = runTest {
        val e = opened()
        revoke()
        e.changes.createFolder(sub, "nueva")
        pass(10)
        assertNull(e.changeError())
        assertRotated()
        val made = drive.childrenOf(sub).first { it != file }
        assertEquals("nueva", drive.nameOf(made))
        assertFalse(s.canRead(eva, made))
    }

    /** Cada petición de una rotación, cortada antes y después de llegar. */
    @Test fun `un corte en cualquier paso se recupera y nunca deja nada ilegible`() {
        val steps = listOf("PUT /api/me/prefs", "GET /api/sync", "GET /api/me/prefs", "GET /api/rotations/pending", "GET /api/nodes/$a/rotation", "POST /api/nodes/$a/rotation")
        for (step in steps) for (arrived in listOf(false, true)) for (nth in 0..1) {
            val t = RotationsTest()
            t.cut(step.replace(a.toString(), t.a.toString()), arrived, nth)
        }
    }

    private fun cut(step: String, arrived: Boolean, nth: Int) = runTest {
        val e = opened()
        revoke()
        var seen = 0
        // Desde ahí no hay red: la app se cierra a medias.
        fun cutNow(call: String) = call.startsWith(step) && seen++ == nth
        var dead = false
        drive.before = { call ->
            if (dead || !arrived && cutNow(call)) {
                dead = true
                throw java.io.IOException("cut")
            } else null
        }
        drive.lose = { call -> if (arrived && !dead && cutNow(call)) true.also { dead = true } else false }
        run(e) { rotate(a) }
        e.close()
        // Nada se ha perdido por el camino.
        assertArrayEquals(ByteArray(5) { 7 }, drive.contentOf(file))
        if (s.canRead(eva, a)) assertTrue("$step $arrived $nth", a in s.prefs.rotations)
        drive.before = { null }
        drive.lose = { false }
        host.locked = false
        val again = opened()
        pass(30)
        assertRotated()
        // Y se puede escribir.
        again.changes.createFolder(sub, "x")
        pass(5)
        assertNull(again.changeError())
    }

    @Test fun `una respuesta perdida no rota dos veces`() = runTest {
        val e = opened()
        revoke()
        var once = true
        drive.lose = { it == "POST /api/nodes/$a/rotation" && once.also { once = false } }
        assertNull(run(e) { rotate(a) })
        assertRotated()
        assertEquals(1, s.rotations)
    }

    @Test fun `dos dispositivos a la vez`() = runTest {
        val e = opened()
        revoke()
        var other = true
        drive.before = {
            if (it == "POST /api/nodes/$a/rotation" && other) {
                other = false
                // El otro sube un archivo y vuelve a compartir justo antes.
                drive.file(sub, "otro.txt")
                s.grant(eva, sub).also { g -> s.editKeyring { grants[g.id] = KeyringPrefs.GrantRecord(sub, eva.id.toString()) } }
            }
            null
        }
        assertNull(run(e) { rotate(a) })
        assertEquals(1, s.rotations)
        assertFalse(s.canRead(eva, a))
        // Ese permiso es posterior: se mantiene.
        assertTrue(s.canRead(eva, sub))
        assertEquals(3, s.subtree(a).count { drive.epochOf(it) > 0 && it != a })
    }

    @Test fun `una revocacion anotada en otro dispositivo mientras se rota sigue en pie`() = runTest {
        val e = opened()
        revoke()
        drive.lose = {
            if (it == "POST /api/nodes/$a/rotation" && s.rotations == 1) s.editKeyring { intend(a, "revoke", toLeo.id) }
            false
        }
        assertNull(run(e) { rotate(a) })
        // Al terminar se retoma, ya sin Leo.
        assertEquals(2, s.rotations)
        assertFalse(s.canRead(leo, a) || toLeo.id in s.out)
        assertTrue(s.prefs.rotations.isEmpty())
    }

    /** Otro dispositivo quita a Leo en cualquier momento: solo lo anota, o además lo borra del servidor. */
    @Test fun `quitar a alguien desde otro dispositivo en cualquier paso lo deja fuera`() {
        for (deleted in listOf(false, true)) for (arrived in listOf(false, true)) {
            var nth = 0
            while (RotationsTest().meanwhile(nth, arrived, deleted)) nth++
            assertTrue("$nth", nth > 8)
        }
    }

    private fun meanwhile(nth: Int, arrived: Boolean, deleted: Boolean): Boolean {
        var hit = false
        runTest {
            val e = opened()
            revoke()
            var seen = 0
            fun other() {
                if (seen++ != nth) return
                hit = true
                s.editKeyring { intend(a, "revoke", toLeo.id) }
                if (deleted) {
                    s.out.remove(toLeo.id)
                    drive.pending = setOf(a)
                }
            }
            drive.before = { null.also { if (!arrived) other() } }
            drive.lose = { false.also { if (arrived) other() } }
            assertNull("$nth", run(e) { rotate(a) })
            drive.before = { null }
            drive.lose = { false }
            val what = "$nth $arrived $deleted"
            // Nunca con acceso y sin nada anotado.
            if (hit && s.canRead(leo, a)) assertTrue(what, a in s.prefs.rotations)
            e.pull()
            pass(30)
            assertTrue(what, s.prefs.rotations.isEmpty())
            assertFalse(what, s.canRead(eva, a))
            assertEquals(what, !hit, s.canRead(leo, a))
            assertArrayEquals(ByteArray(5) { 7 }, drive.contentOf(file))
        }
        return hit
    }

    /** Lo anotado con la petición en camino no espera a la próxima sincronización. */
    @Test fun `una revocacion con la rotacion en camino se cumple antes de terminar`() = runTest {
        val e = opened()
        revoke()
        drive.before = {
            if (it == "POST /api/nodes/$a/rotation" && s.rotations == 0) s.editKeyring { addGone(toLeo.id) }
            null
        }
        assertNull(run(e) { rotate(a) })
        assertEquals(2, s.rotations)
        assertFalse(s.canRead(leo, a) || toLeo.id in s.out)
    }

    @Test fun `una revocacion anotada mientras se prepara no llega a sellarse`() = runTest {
        val e = opened()
        revoke()
        drive.before = {
            if (it == "GET /api/nodes/$a/rotation" && s.rotations == 0) s.editKeyring { addGone(toLeo.id) }
            null
        }
        assertNull(run(e) { rotate(a) })
        assertEquals(1, s.rotations)
        assertFalse(s.canRead(leo, a))
    }

    /** Dos aplicaciones de verdad a la vez, con la segunda empezando cada vez un poco más tarde. */
    @Test fun `dos telefonos que quitan a personas distintas a la vez`() {
        for (late in 0..90 step 3) RotationsTest().both(late)
    }

    private fun both(late: Int) = runTest {
        val one = opened()
        val two = opened()
        pass(1)
        val r = listOf(one to toEva, two to toLeo).map { (e, share) ->
            backgroundScope.async {
                if (e === two) repeat(late) { yield() }
                try {
                    e.changes.exclusive {
                        e.rotations.run {
                            s.editKeyring { intend(a, "revoke", share.id) }
                            s.out.remove(share.id)
                            drive.pending = setOf(a)
                            rotate(a)
                        }
                    }
                } catch (_: Exception) {
                    // Pierde la carrera: queda anotado.
                }
            }
        }
        pass(120)
        assertTrue(r.all { it.isCompleted })
        for (e in listOf(one, two)) {
            e.pull()
            pass(30)
        }
        assertTrue("$late", s.prefs.rotations.isEmpty())
        assertFalse("$late", s.canRead(eva, file) || s.canRead(leo, file))
        assertArrayEquals(ByteArray(5) { 7 }, drive.contentOf(file))
        one.changes.createFolder(sub, "x")
        pass(5)
        assertNull(one.changeError())
    }

    // --- Reintentos ----------------------------------------------------------------------------

    private var tries = 0

    /** El servidor contesta esto a cada rotación, y se cuentan. */
    private fun refuse(status: Int, code: String) {
        drive.before = {
            if (it.endsWith("/rotation")) FakeServer.error(status, code).also { tries++ } else null
        }
    }

    @Test fun `un fallo pasajero al retomar se reintenta solo, cada vez mas espaciado`() = runTest {
        revoke()
        refuse(503, "server_busy")
        val e = opened()
        pass(30)
        assertEquals("server_busy", e.people.pending.value.failed.single().second)
        val soon = tries
        pass(3600)
        assertTrue("$tries", tries > soon + 3)
        val hour = tries
        pass(3600)
        assertTrue("$hour $tries", tries - hour < hour)
        assertEquals(a, e.people.pending.value.failed.single().first.id)
        drive.before = { null }
        pass(1000)
        assertRotated()
        assertTrue(e.people.pending.value.failed.isEmpty())
        assertEquals(1, e.people.pending.value.done)
    }

    @Test fun `lo que no se arregla solo espera a reintentar`() = runTest {
        revoke()
        refuse(403, "forbidden")
        val e = opened()
        pass(30)
        assertEquals("forbidden", e.people.pending.value.failed.single().second)
        val before = tries
        assertTrue(before > 0)
        pass(7200)
        e.pull()
        pass(30)
        assertEquals(before, tries)
        drive.before = { null }
        assertEquals(1, e.people.pending.value.failed.size)
        e.people.retry()
        pass(10)
        assertRotated()
        assertTrue(e.people.pending.value.failed.isEmpty())
    }

    @Test fun `un segundo fallo pasajero no olvida el primero`() = runTest {
        val b = drive.folder(Ids.root, "B")
        s.editKeyring { intend(a, "manual"); intend(b, "manual") }
        drive.before = { if (it.endsWith("/rotation")) FakeServer.error(503, "server_busy") else null }
        val e = opened()
        pass(30)
        assertEquals(setOf(a, b), e.people.pending.value.failed.map { it.first.id }.toSet())
        drive.before = { if (it == "GET /api/nodes/$b/rotation") FakeServer.error(503, "server_busy") else null }
        pass(1000)
        assertEquals(setOf(b), s.prefs.rotations.keys)
        assertEquals(listOf(b), e.people.pending.value.failed.map { it.first.id })
        drive.before = { null }
        pass(1000)
        assertTrue(s.prefs.rotations.isEmpty() && e.people.pending.value.failed.isEmpty())
    }

    // --- Un servidor que miente ----------------------------------------------------------------

    private fun JSONObject.list(key: String) = getJSONArray(key).let { l -> List(l.length()) { l.getJSONObject(it) } }

    @Test fun `el permiso retirado que el servidor trae de vuelta no se mantiene`() = runTest {
        val e = opened()
        revoke()
        s.out[toEva.id] = toEva
        assertNull(run(e) { rotate(a) })
        assertRotated()
        assertFalse(toEva.id in s.out)
    }

    @Test fun `un permiso que no firme yo no se mantiene`() = runTest {
        val e = opened()
        val fake = s.grant(eva, sub, seed = eva.identity.signSeed)
        toEva.role = "editor"
        var dropped = emptyList<DroppedGrant>()
        assertNull(run(e) { dropped = rotate(a).dropped })
        assertEquals(listOf("eva" to DropReason.SIGNATURE, "eva" to DropReason.SIGNATURE), dropped.map { it.username to it.reason })
        assertFalse(s.canRead(eva, a) || s.canRead(eva, sub) || fake.id in s.out)
    }

    @Test fun `a quien no esta en el llavero no se le sella nada`() = runTest {
        val e = opened()
        s.grant(s.person("intrusa"), sub)
        assertEquals("contact_unknown", run(e) { rotate(a) })
        assertEquals(0, s.rotations)
        assertTrue(a in s.prefs.rotations)
    }

    @Test fun `con cualquiera de sus claves cambiada no se renueva el permiso`() {
        for (onlySign in listOf(false, true)) RotationsTest().changedKeys(onlySign)
    }

    private fun changedKeys(onlySign: Boolean) = runTest {
        val e = opened()
        val old = eva.identity
        val new = Identity.generate()
        // Con la misma clave de cifrado, la firma del permiso sigue cuadrando.
        eva.identity = if (onlySign) Identity(old.enc, new.signPublicKey, new.signSeed) else new
        var dropped = emptyList<DroppedGrant>()
        assertNull(run(e) { dropped = rotate(a).dropped })
        assertEquals(listOf("eva" to DropReason.IDENTITY), dropped.map { it.username to it.reason })
        assertFalse(toEva.id in s.out)
        assertFalse(s.canRead(eva, file))
        assertTrue(s.canRead(leo, file))
    }

    @Test fun `una epoch revertida dentro del plan bloquea la rotacion`() = runTest {
        val e = opened()
        // La carpeta de dentro ya se había rotado al quitar a Eva de ella; el servidor sirve la de antes.
        s.editKeyring { raise(sub, 3) }
        assertEquals("key_rollback", run(e) { rotate(a) })
        assertEquals(0, s.rotations)
    }

    @Test fun `un plan de otra cosa o incompleto no se rota`() = runTest {
        val e = opened()
        val b = drive.folder(Ids.root, "B")
        val lies: List<(JSONObject) -> Unit> = listOf(
            { it.put("rootId", b.toString()) },
            { it.put("parentId", b.toString()) },
            { p -> p.list("nodes").first().put("keyEpoch", 7) },
            // Se calla la carpeta de dentro: quedaría con una clave que ya no abre nadie.
            { p ->
                p.put("nodes", JSONArray(p.list("nodes").take(1))).put("versions", JSONArray())
            },
        )
        for (lie in lies) {
            s.tamper = lie
            assertEquals("rotation_stale", run(e) { rotate(a) })
        }
        assertEquals(0, s.rotations)
        s.tamper = {}
        assertNull(run(e) { rotate(a) })
    }

    @Test fun `un si del servidor que no guardo nada no vale`() = runTest {
        val e = opened()
        revoke()
        drive.before = { if (it == "POST /api/nodes/$a/rotation") FakeServer.ok("{}") else null }
        assertEquals("rotation_unverified", run(e) { rotate(a) })
        assertTrue(a in s.prefs.rotations)
        e.changes.createFolder(sub, "x")
        pass(60)
        assertEquals("rotation_unverified", e.changeError())
        assertEquals(listOf("f.txt"), drive.childNames(sub))
    }

    /** Dice que sí y guarda casi todo: cada parte que se puede comprobar, cambiada o perdida. */
    @Test fun `una rotacion guardada a medias no se da por hecha`() {
        val junk = encodeB64Url(ByteArray(80))
        val lies: List<Pair<String, RotationsTest.() -> Unit>> = listOf(
            "nombre" to { drive.nodes.getValue(sub).put("encMeta", junk) },
            "sobre" to { drive.nodes.getValue(sub).put("wrappedKey", junk) },
            "version" to { drive.versions.getValue(file).put("wrappedCvk", junk) },
            "sin permiso" to { s.out.remove(toLeo.id) },
            "rol" to { toLeo.role = "reader" },
            "firma" to { toLeo.signature = junk },
            "sello" to { toLeo.sealed = junk },
            "epoch del permiso" to { toLeo.epoch-- },
            "permiso retirado" to { s.out[toEva.id] = toEva },
            "enlace" to { s.links.values.single().put("ownerCopy", junk) },
            "solicitud" to { s.requests.values.single().put("ownerKey", junk) },
        )
        for ((what, lie) in lies) RotationsTest().half(what, lie)
    }

    private fun half(what: String, lie: RotationsTest.() -> Unit) = runTest {
        val e = opened()
        e.people.open(a, "A", true)
        pass(1)
        e.people.createLink("", null, null)
        pass(5)
        e.people.createRequest(RequestOptions("Facturas", true, Instant.now().plusSeconds(99999), 5, 1_000_000))
        pass(5)
        revoke()
        // Solo la primera: la app la repetiría al sincronizar.
        drive.before = { if (it == "POST /api/nodes/$a/rotation" && s.rotations > 0) FakeServer.error(503, "server_busy") else null }
        drive.lose = {
            if (it == "POST /api/nodes/$a/rotation") lie()
            false
        }
        assertEquals(what, "rotation_unverified", run(e) { rotate(a) })
        assertTrue(what, a in s.prefs.rotations)
    }

    @Test fun `lo apartado que no quedo en la papelera tampoco`() = runTest {
        val e = opened()
        drive.versions.getValue(file).put("wrappedCvk", encodeB64Url(ByteArray(74)))
        val items = blocked(e)
        drive.before = { if (it == "POST /api/nodes/$a/rotation" && s.rotations > 0) FakeServer.error(503, "server_busy") else null }
        drive.lose = {
            if (it == "POST /api/nodes/$a/rotation") drive.nodes.getValue(file).put("trashedAt", JSONObject.NULL)
            false
        }
        assertEquals("rotation_unverified", run(e) { rotate(a, items) })
        assertTrue(a in s.prefs.rotations)
    }

    @Test fun `con el llavero revertido no se rota`() = runTest {
        s.editKeyring { }
        val old = drive.encPrefs
        s.editKeyring { intend(a, "manual") }
        drive.before = { if (it.endsWith("/rotation")) FakeServer.error(503, "x") else null }
        val e = opened()
        pass(60)
        drive.encPrefs = old
        drive.prefsVersion++
        assertEquals("keyring_rollback", run(e) { rotate(a) })
        assertEquals(0, s.rotations)
    }

    /** Lo que se enseña al dueño. */
    private fun TestScope.blocked(e: Explorer, accepted: Set<Unreadable> = emptySet()): Set<Unreadable> {
        var items = emptySet<Unreadable>()
        assertEquals("rotation_blocked", run(e) {
            try {
                rotate(a, accepted)
            } catch (x: RotationBlocked) {
                items = x.items
                throw x
            }
        })
        return items
    }

    @Test fun `lo ilegible bloquea hasta que el dueño lo aparta, y solo eso`() = runTest {
        val e = opened()
        val bad = drive.folder(a, "mala")
        val inside = drive.file(bad, "dentro.txt")
        drive.nodes.getValue(bad).put("wrappedKey", encodeB64Url(ByteArray(74)))
        val first = blocked(e)
        first.single().run {
            assertEquals(listOf(bad, true, setOf(inside), null, listOf("A"), true), listOf(id, apart, this.inside, name, path, folder))
        }
        // Aceptar una lista no acepta otra: ni otro elemento, ni el mismo con más cosas dentro, ni uno de más.
        blocked(e, setOf(Unreadable(file, true, emptySet(), null, null, false)))
        val more = drive.file(bad, "otro.txt")
        val second = blocked(e, first)
        assertEquals(setOf(inside, more), second.single().inside)
        blocked(e, second + first)
        assertEquals(0, s.rotations)
        var out: Rotated? = null
        assertNull(run(e) { out = rotate(a, second) })
        assertEquals(1, out!!.quarantined)
        assertEquals(Ids.root.toString(), drive.nodes.getValue(bad).getString("parentId"))
        assertFalse(drive.nodes.getValue(bad).isNull("trashedAt"))
        assertEquals(bad.toString(), drive.nodes.getValue(inside).getString("parentId"))
        assertArrayEquals(ByteArray(5) { 7 }, drive.contentOf(file))
    }

    @Test fun `lo que se va a apartar lleva el nombre que se pudo leer`() = runTest {
        val e = opened()
        e.openFolder(sub)
        settle()
        s.tamper = { p -> p.list("nodes").first { it.getString("id") == file.toString() }.put("wrappedKey", encodeB64Url(ByteArray(74))) }
        blocked(e).single().run { assertEquals(listOf(file, "f.txt", listOf("A", "sub")), listOf(id, name, path)) }
    }

    @Test fun `aceptar una lista no vale si cambia el nombre, la ruta o el tipo que se enseño`() = runTest {
        val e = opened()
        drive.nodes.getValue(sub).put("encMeta", encodeB64Url(ByteArray(80)))
        drive.touch(sub)
        val shown = blocked(e)
        val item = shown.single()
        fun like(name: String? = item.name, path: Unreadable.Place? = item.within, folder: Boolean = item.folder) =
            setOf(Unreadable(sub, false, emptySet(), name, path, folder))
        assertEquals(shown, like())
        blocked(e, like(name = "otra"))
        blocked(e, like(path = Unreadable.Place("B", null)))
        blocked(e, like(path = Unreadable.Place("A", Unreadable.Place(null, null))))
        blocked(e, like(folder = false))
        // Otro dispositivo cambia el nombre de su carpeta con la lista a la vista.
        val meta = io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta(drive.nk.getValue(a), a, io.github.marcosalcaraz.fersdrive.crypto.NodeMeta(mapOf("name" to "Z")))
        drive.touch(a).put("encMeta", encodeB64Url(meta))
        val now = blocked(e, shown)
        assertEquals(listOf("Z"), now.single().path)
        assertEquals(0, s.rotations)
        assertNull(run(e) { rotate(a, now) })
        assertEquals(1, s.rotations)
    }

    @Test fun `un nombre ilegible no se sustituye sin aceptarlo`() = runTest {
        val e = opened()
        revoke()
        drive.nodes.getValue(sub).put("encMeta", encodeB64Url(ByteArray(80)))
        drive.touch(sub)
        val items = blocked(e)
        items.single().run { assertEquals(listOf(sub, false, emptySet<Id>(), null, listOf("A")), listOf(id, apart, inside, name, path)) }
        assertEquals(0, s.rotations)
        assertTrue(a in s.prefs.rotations)
        // Aceptar que se aparte no es aceptar que se renombre.
        blocked(e, setOf(Unreadable(sub, true, emptySet(), null, null, true)))
        assertNull(run(e) { rotate(a, items) })
        assertRotated()
        assertEquals("recuperado-${sub.toString().take(8)}", drive.nameOf(sub))
        assertEquals(a.toString(), drive.nodes.getValue(sub).getString("parentId"))
        assertTrue(drive.nodes.getValue(sub).isNull("trashedAt"))
    }

    @Test fun `de un nombre ilegible se conserva el remitente que aun se lea`() = runTest {
        val e = opened()
        val fields = mapOf("name" to 7L, "sender" to "Ana")
        // Abre, pero su nombre no vale.
        val raw = io.github.marcosalcaraz.fersdrive.crypto.rawNodeMeta(drive.nk.getValue(file), file, fields)
        drive.nodes.getValue(file).put("encMeta", encodeB64Url(raw))
        drive.touch(file)
        val items = blocked(e)
        assertNull(run(e) { rotate(a, items) })
        val now = io.github.marcosalcaraz.fersdrive.crypto.decryptNodeMeta(drive.nk.getValue(file), file, with(drive) { drive.nodes.getValue(file).bytes("encMeta") })
        assertEquals(mapOf("name" to "recuperado-${file.toString().take(8)}", "sender" to "Ana"), now.fields)
    }

    @Test fun `un archivo con una version ilegible se aparta con su clave de antes`() = runTest {
        val e = opened()
        drive.versions.getValue(file).put("wrappedCvk", encodeB64Url(ByteArray(74)))
        val before = drive.nk.getValue(file)
        val items = blocked(e)
        assertNull(run(e) { rotate(a, items) })
        val n = drive.nodes.getValue(file)
        assertEquals(Ids.root.toString(), n.getString("parentId"))
        assertArrayEquals(
            before,
            io.github.marcosalcaraz.fersdrive.crypto.unwrapNodeKey(drive.nk.getValue(Ids.root), with(drive) { n.bytes("wrappedKey") }, file, Ids.root, 0),
        )
    }

    @Test fun `una rotacion sobre algo que vuelve a verse se retoma sola`() = runTest {
        s.editKeyring { intend(a, "revoke", toEva.id) }
        val hidden = listOf(a, sub, file).associateWith { drive.nodes.remove(it)!! }
        val e = opened()
        pass(5)
        assertEquals(listOf(a), e.people.pending.value.missing)
        assertEquals(0, s.rotations)
        s.out.remove(toEva.id)
        drive.nodes += hidden
        hidden.keys.forEach(drive::touch)
        e.pull()
        pass(5)
        assertTrue(e.people.pending.value.missing.isEmpty())
        assertRotated()
    }

    /** Un permiso que no firmé yo está en lo que se rota: hay que decir que se pierde, y por qué. */
    private fun Explorer.told() = people.pending.value.dropped.map { it.username to it.reason }

    @Test fun `escribir, mover y restaurar avisan de los accesos que se pierden al rotar`() {
        for (how in listOf("escribir", "mover", "restaurar")) RotationsTest().tells(how)
    }

    private fun tells(how: String) = runTest {
        val e = opened()
        val max = s.person("max")
        s.keyring(emptyList(), max)
        s.grant(max, sub, seed = Identity.generate().signSeed)
        when (how) {
            "escribir" -> {
                s.editKeyring { intend(a, "revoke", toEva.id) }
                s.out.remove(toEva.id)
                e.changes.createFolder(sub, "nueva")
            }
            "mover" -> e.changes.move(listOf(sub), Ids.root, "sub", null)
            else -> {
                listOf(sub, a).forEach { drive.touch(it).put("trashedAt", drive.trashedAt) }
                e.pull()
                pass(1)
                e.changes.restore(listOf(sub))
            }
        }
        pass(10)
        assertNull(how, e.changeError())
        assertEquals(how, 1, s.rotations)
        assertEquals(how, listOf("max" to DropReason.SIGNATURE), e.told())
        e.people.dismissPending()
        assertTrue(e.told().isEmpty())
    }

    @Test fun `una importacion sin aceptar se queda para la web`() = runTest {
        val e = opened()
        drive.nodes.getValue(file).put("wrapKind", "sealed_import").put("wrapRef", Id.random().toString())
        assertEquals("import_pending", run(e) { rotate(a) })
        assertEquals(0, s.rotations)
    }

    // --- Mover -------------------------------------------------------------------------------

    @Test fun `sacar algo de lo compartido lo rota`() = runTest {
        val e = opened()
        e.changes.move(listOf(sub), Ids.root, "sub", null)
        pass(10)
        assertNull(e.changeError())
        assertEquals(Rotation.NO, e.change.value!!.rotation)
        assertFalse(s.canRead(eva, sub) || s.canRead(leo, file))
        assertTrue(s.canRead(eva, a))
        assertEquals("sub", drive.nameOf(sub))
        assertTrue(s.prefs.rotations.isEmpty())
        // Y volver a meterlo no rota nada.
        e.changes.undo(e.change.value!!.id)
        pass(10)
        assertEquals(1, s.rotations)
        assertTrue(s.canRead(eva, file))
    }

    @Test fun `la intencion se anota antes de mover y se retira si no se movio`() = runTest {
        val e = opened()
        drive.before = {
            if (it == "PATCH /api/nodes/$sub") {
                assertEquals("move", s.prefs.rotations[sub]?.reason)
                FakeServer.error(403, "forbidden")
            } else null
        }
        e.changes.move(listOf(sub), Ids.root, "sub", null)
        pass(10)
        assertEquals("forbidden", e.changeError())
        assertTrue(s.prefs.rotations.isEmpty())
        assertEquals(0, s.rotations)
    }

    @Test fun `si se movio y se corto antes de rotar, se retoma`() = runTest {
        val e = opened()
        var dead = false
        drive.before = { if (dead) throw java.io.IOException("cut") else null }
        drive.lose = { (it == "PATCH /api/nodes/$sub").also { hit -> if (hit) dead = true } }
        e.changes.move(listOf(sub), Ids.root, "sub", null)
        pass(60)
        assertEquals("network", e.changeError())
        e.close()
        assertTrue(s.canRead(eva, sub))
        assertTrue(sub in s.prefs.rotations)
        dead = false
        drive.lose = { false }
        opened()
        pass(10)
        assertFalse(s.canRead(eva, sub))
        assertTrue(s.prefs.rotations.isEmpty())
    }

    @Test fun `restaurar en mi unidad lo que estaba compartido lo rota`() = runTest {
        val e = opened()
        e.changes.trash(listOf(file), "f.txt")
        pass(5)
        drive.nodes.getValue(sub).put("trashedAt", "2026-01-02T03:04:05.678Z")
        drive.touch(sub)
        e.changes.undo(e.change.value!!.id)
        pass(10)
        assertNull(e.changeError())
        assertTrue(e.change.value!!.toRoot)
        assertFalse(s.canRead(eva, file))
        assertEquals("f.txt", drive.nameOf(file))
    }

    // --- Llavero -------------------------------------------------------------------------------

    @Test fun `dos dispositivos que escriben el llavero a la vez conservan lo de ambos`() = runTest {
        val e = opened()
        var other = true
        drive.before = {
            if (it == "PUT /api/me/prefs" && other) {
                other = false
                s.editKeyring { intend(sub, "manual") }
            }
            null
        }
        drive.before.let { b -> drive.before = { c -> b(c) ?: if (c.endsWith("/rotation")) FakeServer.error(403, "forbidden") else null } }
        assertEquals("forbidden", run(e) { rotate(a) })
        assertEquals(setOf(a, sub), s.prefs.rotations.keys)
        assertEquals(2, s.prefs.contacts.size)
    }

    @Test fun `lo que esta version no conoce del llavero se conserva`() {
        val p = KeyringPrefs.parse(mapOf("v" to 3L, "imports" to listOf(mapOf("id" to "x", "closed" to false)), "nuevo" to 5L))
        assertEquals(5L, p.copy().toJson()["nuevo"])
        assertEquals(listOf(mapOf("id" to "x", "closed" to false)), p.toJson()["imports"])
        assertEquals(listOf("v", "contacts", "rotations", "grants", "gone", "epochs", "grantEpochs", "imports", "nuevo"), p.toJson().keys.toList())
    }
}
