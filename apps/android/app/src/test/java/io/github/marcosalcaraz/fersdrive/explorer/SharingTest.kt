package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.crypto.RequestFragment
import io.github.marcosalcaraz.fersdrive.crypto.decodeFragment
import io.github.marcosalcaraz.fersdrive.crypto.decryptRequestTitle
import io.github.marcosalcaraz.fersdrive.crypto.deriveLinkKeys
import io.github.marcosalcaraz.fersdrive.crypto.encodeFragment
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForUser
import io.github.marcosalcaraz.fersdrive.crypto.unwrapLinkNodeKey
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.Instant

/** Compartir con personas, enlaces y solicitudes, con el servidor de `FakeSharing`. */
class SharingTest : WriteTestBase() {
    private val s = drive.sharing
    private val eva = s.person("eva")
    private val leo = s.person("leo")
    private val a = drive.folder(Ids.root, "A")
    private val file = drive.file(a, "f.txt", ByteArray(5) { 7 })

    private fun Explorer.sheet() = people.ui.value!!

    private fun TestScope.shared(id: Id = a): Explorer = opened().also {
        it.people.open(id, "A", id == a)
        pass(1)
        assertTrue(it.sheet().loaded)
    }

    /** Hace algo en el diálogo y espera; devuelve el error. */
    private fun TestScope.act(e: Explorer, seconds: Int = 30, block: Sharing.() -> Unit): String? {
        e.people.block()
        pass(seconds)
        assertNull("no acaba", e.people.ui.value?.busy)
        return e.people.ui.value?.error
    }

    private fun TestScope.find(e: Explorer, name: String): Candidate {
        assertNull(act(e) { find(name) })
        return e.sheet().candidate!!
    }

    private fun TestScope.share(e: Explorer, name: String = "eva", role: GrantRole = GrantRole.READER) {
        val c = find(e, name)
        assertNull(act(e) { add(c, role, verified = false, accept = false) })
    }

    // --- Personas --------------------------------------------------------------------------

    @Test fun `compartir por primera vez fija sus claves y sella para ellas`() = runTest {
        val e = shared()
        val c = find(e, "eva")
        assertEquals(Trust.NEW, c.trust.trust)
        assertEquals(eva.contact().second["fingerprint"], c.fingerprint)
        assertNull(act(e) { add(c, GrantRole.EDITOR, verified = true, accept = false) })
        assertTrue(s.canRead(eva, file))
        assertEquals("editor", s.out.values.single().role)
        val grant = s.out.keys.single()
        assertEquals(KeyringPrefs.GrantRecord(a, eva.id.toString()), s.prefs.grants[grant])
        assertTrue(s.prefs.contacts.getValue(eva.id.toString()).verified)
        assertEquals(listOf("eva"), e.sheet().people.map { it.share.grantee.username })
        assertTrue(e.sheet().people.single().trust.verified)
        assertEquals("already_shared", act(e) { add(c, GrantRole.READER, verified = false, accept = false) })
    }

    @Test fun `buscar a quien no existe, con otro formato o con otra respuesta`() = runTest {
        val e = shared()
        assertEquals("user_not_found", act(e) { find("nadie") })
        assertEquals("user_not_found", act(e) { find("a b") })
        // El servidor presenta a otra persona, o a mí.
        drive.before = { if ("lookup" in it) FakeServer.ok(s.identity(leo).toString()) else null }
        assertEquals("bad_response", act(e) { find("eva") })
        assertNull(e.sheet().candidate)
    }

    @Test fun `unas claves cambiadas no reciben nada hasta aceptarlas`() = runTest {
        s.keyring(emptyList(), eva)
        val before = eva.contact().second["fingerprint"]
        eva.identity = Identity.generate()
        val e = shared()
        val c = find(e, "eva")
        assertEquals(Trust.CHANGED, c.trust.trust)
        assertEquals(before, c.trust.previous)
        assertEquals("contact_key_changed", act(e) { add(c, GrantRole.READER, verified = false, accept = false) })
        assertTrue(s.out.isEmpty() && s.prefs.grants.isEmpty())
        assertEquals(before, s.prefs.contacts.getValue(eva.id.toString()).fingerprint)
        assertNull(act(e) { add(c, GrantRole.READER, verified = false, accept = true) })
        assertTrue(s.canRead(eva, file))
        assertFalse(s.prefs.contacts.getValue(eva.id.toString()).verified)
    }

    @Test fun `un nombre conocido con otro id es un cambio de claves`() = runTest {
        s.keyring(emptyList(), eva)
        val fake = drive.Person(Id.random(), "eva")
        s.people[0] = fake
        val e = shared()
        val c = find(e, "eva")
        assertEquals(Trust.CHANGED, c.trust.trust)
        assertEquals("contact_key_changed", act(e) { add(c, GrantRole.READER, verified = false, accept = false) })
        assertTrue(s.out.isEmpty())
    }

    @Test fun `lo que se acepta es lo que se enseño`() = runTest {
        val e = shared()
        val c = find(e, "eva")
        // Otro dispositivo fija otras claves para esa persona entre medias.
        val other = drive.Person(eva.id, "eva")
        s.keyring(emptyList(), other)
        assertEquals("contact_key_changed", act(e) { add(c, GrantRole.READER, verified = false, accept = true) })
        assertTrue(s.out.isEmpty())
        assertEquals(other.contact().second["fingerprint"], s.prefs.contacts.getValue(eva.id.toString()).fingerprint)
    }

    @Test fun `unas claves mal firmadas no se aceptan nunca`() = runTest {
        val e = shared()
        drive.before = {
            if ("lookup" in it) FakeServer.ok(s.identity(eva).put("pkEnc", encodeB64Url(leo.identity.enc.publicKey)).toString()) else null
        }
        val c = find(e, "eva")
        assertFalse(c.trust.valid)
        assertEquals("contact_key_changed", act(e) { add(c, GrantRole.READER, verified = true, accept = true) })
        assertTrue(s.out.isEmpty() && s.prefs.contacts.isEmpty())
    }

    @Test fun `el permiso consta antes de existir y se olvida si se rechaza`() = runTest {
        val e = shared()
        val c = find(e, "eva")
        drive.before = {
            if (it == "POST /api/nodes/$a/shares") {
                assertEquals(1, s.prefs.grants.size)
                FakeServer.error(403, "forbidden")
            } else null
        }
        assertEquals("forbidden", act(e) { add(c, GrantRole.READER, verified = false, accept = false) })
        assertTrue(s.prefs.grants.isEmpty())
        // Sin respuesta, se queda; y si había llegado, vale.
        drive.before = { if (it == "POST /api/nodes/$a/shares") throw java.io.IOException("cut") else null }
        assertEquals("network", act(e) { add(c, GrantRole.READER, verified = false, accept = false) })
        assertEquals(1, s.prefs.grants.size)
        drive.before = { null }
        drive.lose = { it == "POST /api/nodes/$a/shares" }
        assertNull(act(e) { add(c, GrantRole.READER, verified = false, accept = false) })
        assertTrue(s.out.keys.single() in s.prefs.grants)
    }

    @Test fun `quitar a alguien cambia las claves aunque el servidor diga que no hace falta`() = runTest {
        val e = shared()
        share(e)
        share(e, "leo")
        drive.lose = {
            if (it.startsWith("DELETE /api/shares/")) drive.pending = emptySet()
            false
        }
        assertNull(act(e) { remove(e.sheet().people.first { it.share.grantee.username == "eva" }) })
        assertEquals(1, s.rotations)
        assertFalse(s.canRead(eva, file))
        assertTrue(s.canRead(leo, file))
        assertEquals(listOf("leo"), e.sheet().people.map { it.share.grantee.username })
        assertTrue(s.prefs.rotations.isEmpty())
        assertFalse(e.sheet().rotationPending)
    }

    @Test fun `quitar a alguien y cortarse antes de rotar queda pendiente y se retoma`() = runTest {
        val e = shared()
        share(e)
        var dead = false
        drive.lose = { it.startsWith("DELETE /api/shares/").also { hit -> if (hit) dead = true } }
        drive.before = { if (dead) throw java.io.IOException("cut") else null }
        assertEquals("network", act(e, 60) { remove(e.sheet().people.single()) })
        assertTrue(a in s.prefs.rotations)
        e.close()
        dead = false
        drive.lose = { false }
        opened()
        pass(10)
        assertFalse(s.canRead(eva, file))
        assertTrue(s.prefs.rotations.isEmpty())
    }

    @Test fun `cambiar el rol firma lo que ya habia firmado yo`() = runTest {
        val e = shared()
        share(e)
        val before = s.out.values.single().sealed
        assertNull(act(e) { changeRole(e.sheet().people.single(), GrantRole.EDITOR) })
        assertEquals("editor", s.out.values.single().role)
        assertEquals(before, s.out.values.single().sealed)
        // Un sobre que eligió el servidor, con una clave suya, no lo firmo.
        val evil = ByteArray(32) { 1 }
        s.out.values.single().sealed = encodeB64Url(sealNodeKeyForUser(eva.identity.enc.publicKey, a, 0, evil))
        val sent = writes("PATCH")
        assertEquals("grant_unverified", act(e) { changeRole(e.sheet().people.single(), GrantRole.READER) })
        assertEquals(sent, writes("PATCH"))
    }

    @Test fun `con las claves cambiadas no se cambia el rol`() = runTest {
        val e = shared()
        share(e)
        eva.identity = Identity.generate()
        assertNull(act(e) { reload() })
        assertEquals(Trust.CHANGED, e.sheet().people.single().trust.trust)
        assertEquals("contact_key_changed", act(e) { changeRole(e.sheet().people.single(), GrantRole.EDITOR) })
        assertEquals("contact_key_changed", act(e) { setVerified(e.sheet().people.single(), true) })
    }

    @Test fun `ni la raiz ni lo que esta en la papelera se comparten`() = runTest {
        drive.nodes.getValue(a).put("trashedAt", "2026-01-02T03:04:05.678Z")
        val e = opened()
        for (id in listOf(Ids.root, file)) {
            e.people.open(id, "x", false)
            pass(1)
            drive.before = { if (it.startsWith("POST")) error("no debía llegar") else null }
            act(e) { createLink("", null, null) }
            assertNotNull(e.sheet().error)
        }
        assertTrue(s.links.isEmpty())
    }

    @Test fun `cerrar el dialogo no corta la rotacion y su fallo se dice`() = runTest {
        val e = shared()
        share(e)
        drive.before = { if (it.endsWith("/rotation")) FakeServer.error(413, "too_large") else null }
        val p = e.sheet().people.single()
        e.people.remove(p)
        assertTrue(e.busy)
        e.people.hide()
        pass(30)
        assertNull(e.people.ui.value)
        assertEquals("too_large", e.people.note.value?.error)
        assertTrue(a in s.prefs.rotations)
        assertFalse(e.busy)
    }

    /** Desde los ajustes: cerrar esta sesión, o que se cierre desde otro sitio. */
    @Test fun `perder la sesion al compartir lo para todo y se retoma al entrar`() {
        for (how in listOf("rechazada", "cerrada")) SharingTest().sessionCut(how)
    }

    private fun sessionCut(how: String) = runTest {
        val e = shared()
        share(e)
        val p = e.sheet().people.single()
        var out = false
        drive.before = {
            if (it == "POST /api/nodes/$a/rotation" && !out) {
                out = true
                if (how == "rechazada") {
                    drive.revoked = true
                    FakeServer.error(401, "unauthorized")
                } else {
                    // Lo que se manda se corta al cerrar: con la sesión de antes se reintentaría.
                    e.close(forget = true)
                    throw java.io.IOException("closed")
                }
            } else null
        }
        e.people.remove(p)
        settle()
        assertTrue(out)
        assertEquals(Step.ENDED, e.ui.value.step)
        assertNull(e.people.ui.value)
        assertFalse(e.busy)
        val calls = drive.calls.size
        // Ni los reintentos ni lo que esperaba turno siguen con la sesión que ya no vale.
        pass(3600)
        assertEquals(calls, drive.calls.size)
        assertEquals(0, s.rotations)
        assertTrue(a in s.prefs.rotations)
        drive.revoked = false
        drive.before = { null }
        val again = opened()
        pass(10)
        assertEquals(1, s.rotations)
        assertFalse(s.canRead(eva, file))
        assertTrue(s.prefs.rotations.isEmpty())
        assertEquals(1, again.people.pending.value.done)
    }

    // --- Enlaces ---------------------------------------------------------------------------

    private fun fragment(url: Secret) = url.value.substringAfter('#')

    /** Lo que ve quien abre la dirección. */
    private fun visit(url: Secret, password: String? = null) = with(drive) {
        val id = Id.parse(url.value.substringAfter("/s/").substringBefore('#'))
        val l = s.links.getValue(id)
        val kdf = l.optJSONObject("password")?.let { KdfParams(it.getLong("memKiB"), it.getLong("iterations"), it.bytes("salt")) }
        val keys = deriveLinkKeys(decodeFragment(fragment(url)), password, kdf)
        if (encodeB64Url(keys.linkAuth) != l.getString("linkAuth")) null
        else unwrapLinkNodeKey(keys.kLink, l.bytes("wrappedNk"), id, l.id("nodeId"))
    }

    @Test fun `un enlace abre la carpeta con su direccion y su contraseña`() = runTest {
        val e = shared()
        val until = Instant.parse("2030-01-01T00:00:00Z")
        assertNull(act(e) { createLink("contraseña", until, 3) })
        val l = e.sheet().links.single()
        val url = e.sheet().urls.getValue(l.id)
        assertTrue(url.value.startsWith("https://drive.test/s/${l.id}#"))
        assertTrue(l.hasPassword)
        assertEquals(until, l.expiresAt)
        assertEquals(3L, l.maxDownloads)
        assertArrayEquals(drive.nk.getValue(a), visit(url, "contraseña"))
        // Tal como la escribiría otro sistema (NFD).
        assertArrayEquals(drive.nk.getValue(a), visit(url, "contrasen\u0303a"))
        assertNull(visit(url, "otra"))
        assertEquals(KeyringPrefs.GrantRecord(a, "link:${l.id}"), s.prefs.grants[l.id])
    }

    @Test fun `ni el fragmento ni la contraseña salen del telefono`() = runTest {
        val seen = ArrayList<String>()
        drive.before = {
            seen += it
            null
        }
        val e = shared()
        val password = "una-clave-larga"
        assertNull(act(e) { createLink(password, null, null) })
        val l = e.sheet().links.single()
        val url = e.sheet().urls.getValue(l.id)
        assertNull(act(e) { editLink(l, To(Secret("otra-clave-larga")), null, null) })
        assertNull(act(e) { showLink(e.sheet().links.single()) })
        assertNull(act(e) { createRequest(RequestOptions("Título secreto", true, Instant.now().plusSeconds(9999), 5, 1_000_000)) })
        val req = e.sheet().urls.getValue(e.sheet().requests.single().request.id)
        val all = (seen + s.bodies).joinToString("\n")
        val secret = RequestFragment.decode(fragment(req)).reqSecret
        for (x in listOf(fragment(url), fragment(req), encodeB64Url(secret), password, "otra-clave-larga", "Título secreto")) assertFalse(x in all)
        // Ni en lo que acabaría en un registro.
        for (x in listOf(url.toString(), e.sheet().toString())) assertFalse(fragment(url) in x || fragment(req) in x)
        // Al cerrar o bloquear, fuera.
        e.hide()
        assertNull(e.people.ui.value)
    }

    @Test fun `editar un enlace conserva su direccion y solo cambia lo pedido`() = runTest {
        val e = shared()
        val until = Instant.parse("2030-01-01T00:00:00Z")
        assertNull(act(e) { createLink("", until, null) })
        val l = e.sheet().links.single()
        val url = e.sheet().urls.getValue(l.id)
        assertNull(act(e) { editLink(l, null, null, To(9)) })
        assertEquals(9L, e.sheet().links.single().maxDownloads)
        assertEquals(until, e.sheet().links.single().expiresAt)
        assertArrayEquals(drive.nk.getValue(a), visit(url))
        assertNull(act(e) { editLink(e.sheet().links.single(), To(Secret("nueva")), To(null), null) })
        assertNull(e.sheet().links.single().expiresAt)
        assertArrayEquals(drive.nk.getValue(a), visit(url, "nueva"))
        assertNull(act(e) { editLink(e.sheet().links.single(), To(null), null, null) })
        assertFalse(e.sheet().links.single().hasPassword)
        assertArrayEquals(drive.nk.getValue(a), visit(url))
    }

    @Test fun `revocar un enlace cambia las claves y no vuelve aunque el servidor lo traiga`() = runTest {
        val e = shared()
        share(e, "leo")
        assertNull(act(e) { createLink("", null, null) })
        val l = e.sheet().links.single()
        val copy = JSONObject(s.links.getValue(l.id).toString())
        assertNull(act(e) { revokeLink(l) })
        assertEquals(1, s.rotations)
        assertTrue(l.id.toString() in s.prefs.gone)
        assertFalse(l.id in s.prefs.grants)
        assertTrue(s.canRead(leo, file))
        // Resucitado, incluso con la epoch de ahora: ni se enseña, ni se edita, ni se re-envuelve.
        s.links[l.id] = copy.put("keyEpoch", 1)
        assertNull(act(e) { reload() })
        val back = e.sheet().links.single()
        assertEquals("forbidden", act(e) { showLink(back) })
        assertEquals("forbidden", act(e) { editLink(back, To(Secret("x")), null, null) })
        assertNull(act(e) { rotate() })
        assertTrue(s.links.isEmpty())
    }

    @Test fun `un enlace de unas claves anteriores no se enseña`() = runTest {
        val e = shared()
        assertNull(act(e) { createLink("", null, null) })
        val l = e.sheet().links.single()
        val copy = JSONObject(s.links.getValue(l.id).toString())
        assertNull(act(e) { rotate() })
        // Tras rotar sigue valiendo con la misma dirección.
        val url = run {
            assertNull(act(e) { showLink(e.sheet().links.single()) })
            e.sheet().urls.getValue(l.id)
        }
        assertArrayEquals(drive.nk.getValue(a), visit(url))
        s.links[l.id] = copy
        assertNull(act(e) { reload() })
        assertEquals("stale_key", act(e) { showLink(e.sheet().links.single()) })
    }

    @Test fun `sacar algo de una carpeta con enlace lo rota`() = runTest {
        val e = shared()
        assertNull(act(e) { createLink("", null, null) })
        e.changes.move(listOf(file), Ids.root, "f.txt", null)
        pass(10)
        assertEquals(1L, drive.epochOf(file))
    }

    // --- Solicitudes -----------------------------------------------------------------------

    private fun TestScope.request(e: Explorer): Id {
        assertNull(act(e) { createRequest(RequestOptions("Facturas", true, Instant.now().plusSeconds(99999), 5, 1_000_000)) })
        return e.sheet().requests.last().request.id
    }

    @Test fun `lo recibido por una solicitud se acepta con una clave nueva`() = runTest {
        val e = shared()
        val r = request(e)
        assertEquals("Facturas", e.sheet().requests.single().title)
        val url = e.sheet().urls.getValue(r)
        assertTrue(url.value.startsWith("https://drive.test/r/$r#"))
        // Quien la abre lee el título con el fragmento.
        val f = RequestFragment.decode(fragment(url))
        assertEquals("Facturas", with(drive) { decryptRequestTitle(f.reqSecret, r, s.requests.getValue(r).bytes("encTitle")) })
        val id = s.receive(r, "factura.pdf", "Ana", ByteArray(9) { 3 })
        val old = drive.nk.getValue(id)
        e.pull()
        pass(5)
        assertEquals("parent", drive.nodes.getValue(id).getString("wrapKind"))
        assertFalse(old.contentEquals(drive.nk.getValue(id)))
        assertEquals("factura.pdf", drive.nameOf(id))
        assertArrayEquals(ByteArray(9) { 3 }, drive.contentOf(id))
        e.openFolder(a)
        pass(1)
        assertEquals(setOf("f.txt", "factura.pdf"), e.names().toSet())
    }

    @Test fun `un si con otra clave no se da por aceptado`() = runTest {
        val e = shared()
        val r = request(e)
        val id = s.receive(r, "x.pdf")
        drive.before = { if (it == "POST /api/nodes/$id/adopt") FakeServer.ok(drive.nodes.getValue(id).toString()) else null }
        e.people.accept(id)
        pass(5)
        assertEquals("adopt_unverified", e.people.note.value?.error)
        assertEquals("sealed_request", drive.nodes.getValue(id).getString("wrapKind"))
    }

    @Test fun `una aceptacion cuya respuesta se pierde vale si llego`() = runTest {
        val e = shared()
        val r = request(e)
        val id = s.receive(r, "x.pdf")
        drive.lose = { it == "POST /api/nodes/$id/adopt" }
        e.people.accept(id)
        pass(5)
        assertNull(e.people.note.value?.error)
        assertEquals("x.pdf", drive.nameOf(id))
    }

    @Test fun `no se acepta nada de otra carpeta, de una solicitud borrada ni con una rotacion pendiente`() = runTest {
        val e = shared()
        val r = request(e)
        val b = drive.folder(Ids.root, "B")
        val moved = s.receive(r, "movido.pdf").also { drive.nodes.getValue(it).put("parentId", b.toString()) }
        val fine = s.receive(r, "bien.pdf")
        drive.pending = setOf(a)
        e.people.accept(moved)
        pass(5)
        assertEquals("request_pending", e.people.note.value?.error)
        e.people.accept(fine)
        pass(5)
        assertEquals("rotation_pending_owner", e.people.note.value?.error)
        drive.pending = emptySet()
        s.editKeyring { addGone(r) }
        e.people.accept(fine)
        pass(5)
        assertEquals("forbidden", e.people.note.value?.error)
        for (id in listOf(moved, fine)) assertEquals("sealed_request", drive.nodes.getValue(id).getString("wrapKind"))
    }

    @Test fun `borrar una solicitud acepta antes lo recibido`() = runTest {
        val e = shared()
        val r = request(e)
        val id = s.receive(r, "x.pdf")
        assertNull(act(e) { deleteRequest(e.sheet().requests.single().request) })
        assertEquals("x.pdf", drive.nameOf(id))
        assertTrue(s.requests.isEmpty() && e.sheet().requests.isEmpty())
        assertTrue(r.toString() in s.prefs.gone)
    }

    @Test fun `borrar una solicitud reserva su sitio antes de tocarla, y lo suelta solo si no se borro`() = runTest {
        val e = shared()
        val r = request(e)
        val id = s.receive(r, "x.pdf")
        fun delete() = act(e) { deleteRequest(e.sheet().requests.single().request) }
        val reserved = ArrayList<Boolean>()
        var fail: (String) -> Boolean = { it.endsWith("/adopt") }
        drive.before = {
            if (it.endsWith("/close") || it.startsWith("DELETE")) reserved += r.toString() in s.prefs.gone
            if (fail(it)) FakeServer.error(403, "forbidden") else null
        }
        // Falla antes de pedir el borrado: sigue siendo una solicitud como las demás.
        assertEquals("forbidden", delete())
        assertEquals(listOf(true), reserved)
        assertFalse(r.toString() in s.prefs.gone)
        // El servidor se niega a borrarla.
        fail = { it.startsWith("DELETE") }
        assertEquals("forbidden", delete())
        assertFalse(r.toString() in s.prefs.gone)
        assertEquals("x.pdf", drive.nameOf(id))
        // Sin respuesta quizá se borró: no se suelta, y al repetirlo se termina.
        fail = { it.startsWith("DELETE") && throw java.io.IOException("cut") }
        assertEquals("network", delete())
        assertTrue(r.toString() in s.prefs.gone)
        fail = { false }
        assertNull(delete())
        assertTrue(reserved.all { it })
        assertTrue(s.requests.isEmpty() && r.toString() in s.prefs.gone)
    }

    @Test fun `una rotacion mientras se borra una solicitud no pierde lo recibido`() = runTest {
        val e = shared()
        val r = request(e)
        val id = s.receive(r, "x.pdf")
        s.editKeyring { intend(a, "revoke") }
        drive.before = { if (it.startsWith("DELETE")) FakeServer.error(403, "forbidden") else null }
        assertNotNull(act(e) { deleteRequest(e.sheet().requests.single().request) })
        pass(5)
        assertEquals(1, s.rotations)
        // La rotación no la borró por su cuenta: si el borrado no llega a hacerse, sigue siendo una más.
        assertTrue(r in s.requests && r.toString() !in s.prefs.gone)
        e.pull()
        pass(5)
        assertEquals("x.pdf", drive.nameOf(id))
        assertEquals("parent", drive.nodes.getValue(id).getString("wrapKind"))
    }

    @Test fun `una solicitud con algo sin aceptar no se borra ni se olvida`() = runTest {
        val e = shared()
        val r = request(e)
        val id = s.receive(r, "x.pdf")
        var hide = true
        drive.before = {
            // Llega otro justo entre aceptar y borrar.
            if (it == "DELETE /api/requests/$r" && hide) {
                hide = false
                s.receive(r, "tarde.pdf")
            }
            null
        }
        assertEquals("request_pending", act(e) { deleteRequest(e.sheet().requests.single().request) })
        assertFalse(r.toString() in s.prefs.gone)
        e.pull()
        pass(5)
        assertEquals(setOf("f.txt", "x.pdf", "tarde.pdf"), drive.childrenOf(a).map(drive::nameOf).toSet())
        assertNotNull(id)
    }

    @Test fun `rotar conserva la solicitud y lo recibido`() = runTest {
        val e = shared()
        val r = request(e)
        val fragment = fragment(e.sheet().urls.getValue(r))
        assertNull(act(e) { rotate() })
        assertNull(act(e) { showRequest(e.sheet().requests.single().request) })
        assertEquals(fragment, fragment(e.sheet().urls.getValue(r)))
        val id = s.receive(r, "x.pdf")
        e.pull()
        pass(5)
        assertEquals("x.pdf", drive.nameOf(id))
    }

    // --- Aceptar y salir -------------------------------------------------------------------

    private val ana = drive.Person(Id.random(), "ana")

    private fun fromAna(): FakeDrive.Share {
        val f = drive.folder(ana.root, "de Ana")
        drive.file(f, "suyo.txt")
        return drive.share(ana, f)
    }

    @Test fun `aceptar a quien comparte conmigo fija lo que se enseño`() = runTest {
        fromAna()
        val e = opened()
        e.openSection(Section.SHARED)
        pass(5)
        val shown = e.ui.value.strangers.single()
        assertEquals(ana.contact().second["fingerprint"], shown.fingerprint)
        assertTrue(e.names().isEmpty())
        // El servidor cambia sus claves después de enseñarlas: se fija lo enseñado y lo nuevo queda bloqueado.
        ana.identity = Identity.generate()
        e.people.acceptOwner(shown)
        pass(5)
        assertEquals(shown.fingerprint, s.prefs.contacts.getValue(ana.id.toString()).fingerprint)
        assertTrue(e.names().isEmpty())
        val changed = e.ui.value.strangers.single()
        assertEquals(1, e.ui.value.sharesBlocked)
        assertEquals(shown.fingerprint, changed.trust.previous)
        // Aceptadas a sabiendas, y vuelto a compartir con ellas, se ve.
        drive.shares.clear()
        fromAna()
        e.people.acceptOwner(changed)
        pass(5)
        assertNull(e.people.note.value?.error)
        assertEquals(listOf("de Ana"), e.names())
        assertTrue(e.ui.value.strangers.isEmpty())
    }

    @Test fun `salir de algo recibido deja de enseñarlo`() = runTest {
        val g = fromAna()
        drive.accept(ana, grantEpochs = mapOf(g.id to 0L))
        val e = opened()
        e.openSection(Section.SHARED)
        pass(5)
        assertEquals(listOf("de Ana"), e.names())
        e.people.leave(g.node, "de Ana")
        pass(5)
        assertNull(e.people.note.value?.error)
        assertTrue(e.names().isEmpty() && drive.shares.isEmpty())
        assertTrue(s.prefs.grantEpochs.isEmpty())
        // Lo mío no se deja.
        e.people.leave(a, "A")
        pass(5)
        assertEquals("not_found", e.people.note.value?.error)
    }

    @Test fun `tras salir, el mismo permiso con claves anteriores se rechaza en este telefono`() = runTest {
        val f = drive.folder(ana.root, "de Ana")
        val old = drive.share(ana, f)
        val node = drive.nodes.getValue(f).toString()
        val key = drive.nk.getValue(f)
        drive.rotate(f)
        drive.share(ana, f, id = old.id)
        drive.accept(ana)
        val e = opened()
        e.openSection(Section.SHARED)
        pass(5)
        assertEquals(listOf("de Ana"), e.names())
        e.people.leave(f, "de Ana")
        pass(5)
        assertNull(e.people.note.value?.error)
        assertEquals(1L, FloorMarks.parse(Ids.user.toString(), host.floors!!).grants[old.id])
        e.close()

        // El servidor lo devuelve como estaba antes de rotar.
        drive.nodes[f] = JSONObject(node)
        drive.nk[f] = key
        drive.shares[old.id] = old
        host.locked = false
        host.floors = FloorMarks.parse(Ids.user.toString(), host.floors!!).also { it.epochs -= f }.serialize()
        val again = opened()
        again.openSection(Section.SHARED)
        pass(5)
        assertFalse("de Ana" in again.names())

        // Que lo vuelva a compartir sí vale: es otro permiso.
        drive.shares.clear()
        drive.share(ana, f)
        again.pull()
        pass(5)
        assertEquals(listOf("de Ana"), again.names())
    }

    // --- Marcas en disco -------------------------------------------------------------------

    @Test fun `sin poder guardar las marcas se lee pero no se escribe en lo afectado`() = runTest {
        val b = drive.folder(Ids.root, "B")
        drive.file(b, "b.txt")
        val e = opened()
        assertFalse(e.ui.value.floorsUnsaved)
        host.diskFull = true
        drive.rotate(b)
        e.pull()
        pass(1)
        e.openFolder(b)
        settle()
        assertEquals(listOf("b.txt"), e.names())
        assertTrue(e.ui.value.floorsUnsaved)
        e.changes.createFolder(b, "x")
        pass(2)
        assertEquals("floors_unsaved", e.changeError())
        assertEquals(listOf("b.txt"), drive.childNames(b))
        // Lo demás no estaba en juego.
        e.changes.createFolder(a, "y")
        pass(2)
        assertNull(e.changeError())
        host.diskFull = false
        // Se reintenta solo.
        pass(600)
        assertFalse(e.ui.value.floorsUnsaved)
        assertEquals(1L, FloorMarks.parse(Ids.user.toString(), host.floors!!).epochs[b])
        e.changes.createFolder(b, "x")
        pass(2)
        assertNull(e.changeError())
    }

    @Test fun `sin guardar la version del llavero no se escribe en nada`() = runTest {
        s.keyring(emptyList(), eva)
        host.diskFull = true
        val e = opened()
        e.changes.createFolder(a, "y")
        pass(2)
        assertEquals("floors_unsaved", e.changeError())
        e.openFolder(a)
        settle()
        assertEquals(listOf("f.txt"), e.names())
        host.diskFull = false
        pass(600)
        e.changes.createFolder(a, "y")
        pass(2)
        assertNull(e.changeError())
    }

    @Test fun `salir sin poder guardar la marca la deja en el llavero`() = runTest {
        val g = fromAna()
        drive.accept(ana, grantEpochs = mapOf(g.id to 0L))
        s.editKeyring { grantEpochs[g.id] = 0 }
        val e = opened()
        pass(2)
        host.diskFull = true
        drive.rotate(g.node)
        drive.share(ana, g.node, id = g.id)
        e.pull()
        e.openSection(Section.SHARED)
        pass(5)
        e.people.leave(g.node, "de Ana")
        pass(5)
        assertTrue(drive.shares.isEmpty())
        assertTrue(g.id in s.prefs.grantEpochs)
    }

    // --- Límite de revocaciones -------------------------------------------------------------

    private fun fill(keep: Int) = s.editKeyring { repeat(KeyringPrefs.GONE_MAX - keep) { addGone(Id.random()) } }

    @Test fun `con la lista de revocados llena no se olvida ninguno que proteja`() = runTest {
        val e = shared()
        assertNull(act(e) { createLink("", null, null) })
        val r = request(e)
        fill(0)
        val before = s.prefs.gone.toSet()
        assertEquals("gone_full", act(e) { revokeLink(e.sheet().links.single()) })
        assertEquals("gone_full", act(e) { deleteRequest(e.sheet().requests.single().request) })
        assertEquals(before, s.prefs.gone.toSet())
        // Nada a medias: ni quitado, ni cerrado, ni por rotar.
        assertEquals(1, s.links.size)
        assertTrue(s.requests.getValue(r).isNull("closedAt"))
        assertTrue(s.prefs.rotations.isEmpty())
        assertEquals(0, s.rotations)
    }

    @Test fun `con la lista llena se olvida primero lo que ya no abre nada`() = runTest {
        val e = shared()
        assertNull(act(e) { createLink("", null, null) })
        val first = e.sheet().links.single().id
        assertNull(act(e) { revokeLink(e.sheet().links.single()) })
        // Al volver a abrir la app también se sabe.
        val saved = FloorMarks.parse(Ids.user.toString(), host.floors!!)
        assertEquals(a to 0L, saved.gone[first])
        fill(1)
        assertNull(act(e) { createLink("", null, null) })
        val second = e.sheet().links.single().id
        val others = s.prefs.gone.toSet() - first.toString()
        assertNull(act(e) { revokeLink(e.sheet().links.single()) })
        assertEquals(others + second.toString(), s.prefs.gone.toSet())
        assertTrue(s.links.isEmpty())
    }

    @Test fun `que el servidor diga que la carpeta no existe no olvida su revocacion`() = runTest {
        val b = drive.folder(Ids.root, "B")
        val e = shared(b)
        assertNull(act(e) { createLink("", null, null) })
        val old = e.sheet().links.single().id
        assertNull(act(e) { revokeLink(e.sheet().links.single()) })
        // Como si las claves nuevas no constaran: solo queda saber si la carpeta existe.
        val epoch = drive.epochOf(b)
        host.floors = FloorMarks.parse(Ids.user.toString(), host.floors!!).run {
            FloorMarks(userId, epochs, counter, hash, grants, gone.apply { put(old, b to epoch) }).serialize()
        }
        e.close()
        settle()
        val hidden = drive.nodes.remove(b)!!
        drive.purgeNote(b)
        val again = shared()
        assertNull(act(again) { createLink("", null, null) })
        fill(1)
        assertEquals("gone_full", act(again) { revokeLink(again.sheet().links.single()) })
        assertTrue(old.toString() in s.prefs.gone)
        // Eliminada por mí para siempre: ya no hace falta.
        drive.nodes[b] = hidden.put("trashedAt", drive.trashedAt)
        drive.touch(b)
        again.pull()
        pass(5)
        again.changes.purge(listOf(b))
        pass(10)
        assertNull(again.changeError())
        assertNull(act(again) { revokeLink(again.sheet().links.single()) })
        assertFalse(old.toString() in s.prefs.gone)
    }

    @Test fun `la carpeta que diga el servidor no gasta la revocacion de otra`() = runTest {
        val b = drive.folder(Ids.root, "B")
        val e = shared()
        assertNull(act(e) { createLink("", null, null) })
        val r = request(e)
        val l = e.sheet().links.single()
        fun moved(l: OwnerLink, to: Id) = OwnerLink(l.id, to, l.epoch, l.ownerCopy, l.hasPassword, l.expiresAt, l.maxDownloads, l.downloads)
        fun moved(r: OwnerRequest, to: Id) = OwnerRequest(r.id, to, r.epoch, r.pkReq, r.ownerKey, r.encTitle, r.expiresAt, r.maxFiles, r.usedFiles, r.closed)
        val request = e.sheet().requests.single().request
        fun marks() = FloorMarks.parse(Ids.user.toString(), host.floors!!).gone.keys
        // El servidor dice que son de «B».
        assertNull(act(e) { revokeLink(moved(l, b)) })
        act(e) { deleteRequest(moved(request, b)) }
        assertTrue(s.prefs.gone.containsAll(listOf(l.id.toString(), r.toString())))
        assertTrue(marks().isEmpty())
        // Con la de verdad, sí consta de cuál eran.
        drive.pending = emptySet()
        assertNull(act(e) { createLink("", null, null) })
        val again = e.sheet().links.single { it.id != l.id }
        // Aunque el llavero ya no diga de cuál era: su copia abre.
        s.editKeyring { grants -= again.id }
        assertNull(act(e) { revokeLink(again) })
        assertEquals(setOf(again.id), marks())
    }

    @Test fun `el fragmento decodifica solo su forma canonica`() {
        assertThrows(CryptoError::class.java) { decodeFragment(encodeFragment(ByteArray(32)) + "=") }
    }
}
