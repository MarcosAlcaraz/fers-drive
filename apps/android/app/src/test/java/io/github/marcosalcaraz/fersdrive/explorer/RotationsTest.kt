package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.DropReason
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.async
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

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

    @Test fun `unas claves de contacto cambiadas pierden su permiso`() = runTest {
        val e = opened()
        eva.identity = io.github.marcosalcaraz.fersdrive.crypto.Identity.generate()
        var dropped = emptyList<DroppedGrant>()
        assertNull(run(e) { dropped = rotate(a).dropped })
        assertEquals(DropReason.SIGNATURE, dropped.single().reason)
        assertFalse(toEva.id in s.out)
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

    @Test fun `lo ilegible bloquea hasta que el dueño lo aparta, y solo eso`() = runTest {
        val e = opened()
        val bad = drive.folder(a, "mala")
        val inside = drive.file(bad, "dentro.txt")
        drive.nodes.getValue(bad).put("wrappedKey", encodeB64Url(ByteArray(74)))
        var ids = emptySet<Id>()
        val block: suspend Rotations.() -> Unit = {
            try {
                rotate(a)
            } catch (x: RotationBlocked) {
                ids = x.ids
                throw x
            }
        }
        assertEquals("rotation_blocked", run(e, block = block))
        assertEquals(setOf(bad), ids)
        // Aceptar una cosa no acepta otra.
        assertEquals("rotation_blocked", run(e) { rotate(a, setOf(file)) })
        assertEquals(0, s.rotations)
        var out: Rotated? = null
        assertNull(run(e) { out = rotate(a, ids) })
        assertEquals(1, out!!.quarantined)
        assertEquals(Ids.root.toString(), drive.nodes.getValue(bad).getString("parentId"))
        assertFalse(drive.nodes.getValue(bad).isNull("trashedAt"))
        assertEquals(bad.toString(), drive.nodes.getValue(inside).getString("parentId"))
        assertArrayEquals(ByteArray(5) { 7 }, drive.contentOf(file))
    }

    @Test fun `un archivo con una version ilegible se aparta con su clave de antes`() = runTest {
        val e = opened()
        drive.versions.getValue(file).put("wrappedCvk", encodeB64Url(ByteArray(74)))
        val before = drive.nk.getValue(file)
        assertNull(run(e) { rotate(a, setOf(file)) })
        val n = drive.nodes.getValue(file)
        assertEquals(Ids.root.toString(), n.getString("parentId"))
        assertArrayEquals(
            before,
            io.github.marcosalcaraz.fersdrive.crypto.unwrapNodeKey(drive.nk.getValue(Ids.root), with(drive) { n.bytes("wrappedKey") }, file, Ids.root, 0),
        )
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
