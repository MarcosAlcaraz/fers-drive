package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.decodeFragment
import io.github.marcosalcaraz.fersdrive.crypto.encodeFragment
import io.github.marcosalcaraz.fersdrive.crypto.sealNodeKeyForUser
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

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
            act(e) { rotate() }
            assertNotNull(e.sheet().error)
        }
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

    @Test fun `el fragmento decodifica solo su forma canonica`() {
        assertThrows(CryptoError::class.java) { decodeFragment(encodeFragment(ByteArray(32)) + "=") }
    }
}
