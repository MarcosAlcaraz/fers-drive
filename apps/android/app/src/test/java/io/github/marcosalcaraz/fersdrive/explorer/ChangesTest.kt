package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class ChangesTest : WriteTestBase() {
    @Test fun `crea una carpeta que otro dispositivo abre`() = runTest {
        val e = opened()
        e.changes.createFolder(Ids.root, "Fotos")
        pass(1)
        assertNull(e.changeError())
        assertEquals(listOf("Fotos"), drive.childNames(Ids.root))
        assertEquals(listOf("Fotos"), e.names())
    }

    @Test fun `respuesta perdida al crear deja una sola carpeta`() = runTest {
        val e = opened()
        var lost = false
        drive.lose = { c -> c == "POST /api/nodes" && !lost.also { lost = true } }
        e.changes.createFolder(Ids.root, "Fotos")
        pass(60)
        assertNull(e.changeError())
        assertEquals(1, writes("POST /api/nodes"))
        assertEquals(listOf("Fotos"), drive.childNames(Ids.root))
    }

    @Test fun `un corte antes de llegar se repite y otro despues de todos se reconcilia al reintentar`() = runTest {
        val e = opened()
        var cut = true
        drive.before = { if (it == "POST /api/nodes" && cut) throw IOException("cut") else null }
        e.changes.createFolder(Ids.root, "Fotos")
        pass(60)
        assertEquals("network", e.changeError())
        cut = false
        // Llega, pero el teléfono se queda sin red justo después.
        drive.lose = { c -> (c == "POST /api/nodes").also { if (it) drive.offline = true } }
        e.changes.retry(e.change.value!!.id)
        pass(60)
        assertEquals("network", e.changeError())
        drive.offline = false
        drive.lose = { false }
        e.changes.retry(e.change.value!!.id)
        pass(60)
        assertNull(e.changeError())
        assertEquals(listOf("Fotos"), drive.childNames(Ids.root))
    }

    @Test fun `renombrar, tambien con la respuesta perdida`() = runTest {
        val id = drive.file(Ids.root, "a.txt")
        val e = opened()
        var lost = false
        drive.lose = { c -> c.startsWith("PATCH") && !lost.also { lost = true } }
        e.changes.rename(id, "b.txt")
        pass(60)
        assertNull(e.changeError())
        assertEquals("b.txt", drive.nameOf(id))
        assertEquals(1, writes("PATCH"))
    }

    @Test fun `mover y deshacer`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(Ids.root, "B")
        val f = drive.file(a, "f.txt", "hola".toByteArray())
        val e = opened()
        e.changes.move(listOf(f), b, "f.txt", "B")
        pass(1)
        assertEquals(listOf("f.txt"), drive.childNames(b))
        assertTrue(e.change.value!!.canUndo)
        e.changes.undo(e.change.value!!.id)
        pass(1)
        assertEquals(listOf("f.txt"), drive.childNames(a))
        assertFalse(e.change.value!!.canUndo)
        assertArrayEquals("hola".toByteArray(), drive.contentOf(f))
    }

    @Test fun `mover con la respuesta perdida no se repite`() = runTest {
        val b = drive.folder(Ids.root, "B")
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        var lost = false
        drive.lose = { c -> c.startsWith("PATCH") && !lost.also { lost = true } }
        e.changes.move(listOf(f), b, "f.txt", "B")
        pass(60)
        assertNull(e.changeError())
        assertEquals(1, writes("PATCH"))
        e.changes.undo(e.change.value!!.id)
        pass(60)
        assertEquals(listOf("B", "f.txt"), drive.childNames(Ids.root))
    }

    @Test fun `mover una carpeta dentro de si misma no pide nada`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(a, "B")
        val e = opened()
        e.changes.move(listOf(a), b, "A", "B")
        pass(1)
        assertEquals("cycle", e.changeError())
        assertEquals(0, drive.writes.size)
    }

    @Test fun `mover fuera de algo compartido se deja a la web, aunque el servidor lo oculte`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val f = drive.file(a, "f.txt")
        val free = drive.file(Ids.root, "g.txt")
        drive.keyring(1, emptyMap(), grants = mapOf(a to "alguien"))
        val e = opened()
        e.changes.move(listOf(free, f), Ids.root, null, null)
        pass(1)
        assertEquals("access_lost", e.changeError())
        assertEquals(f, e.change.value!!.item)
        assertEquals(0, drive.writes.size)
        // Hacia dentro nadie pierde nada.
        e.changes.move(listOf(free), a, "g.txt", "A")
        pass(1)
        assertNull(e.changeError())
    }

    @Test fun `nada se cifra hacia una carpeta revertida`() = runTest {
        val a = drive.folder(Ids.root, "A")
        drive.keyring(1, mapOf(a to 2L))
        val e = opened()
        e.changes.createFolder(a, "secreto")
        pass(1)
        assertEquals("key_rollback", e.changeError())
        e.uploads.add(a) { Gathered(listOf(FakeSource(ByteArray(3)).picked())) }
        pass(1)
        assertEquals("key_rollback", e.uploadsUi.value.prepareError)
        assertEquals(0, drive.writes.size)
    }

    @Test fun `con una rotacion pendiente no se escribe`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(Ids.root, "B")
        drive.keyring(1, emptyMap(), rotations = setOf(a))
        drive.pending = setOf(b)
        val e = opened()
        e.changes.createFolder(a, "x")
        pass(1)
        assertEquals("rotation_pending", e.changeError())
        e.changes.createFolder(b, "x")
        pass(1)
        assertEquals("rotation_pending_owner", e.changeError())
        assertEquals(0, drive.writes.size)
    }

    @Test fun `con un llavero nuevo anunciado y sin leer no se escribe`() = runTest {
        val a = drive.folder(Ids.root, "A")
        drive.keyring(1, emptyMap())
        val e = opened()
        drive.keyring(2, mapOf(a to 5L))
        drive.touch(a)
        drive.before = { if (it == "GET /api/me/prefs") FakeServer.error(503, "x") else null }
        e.refresh()
        pass(1)
        e.changes.createFolder(a, "x")
        pass(60)
        assertEquals("network", e.changeError())
        drive.before = { null }
        e.changes.retry(e.change.value!!.id)
        pass(60)
        assertEquals("key_rollback", e.changeError())
        assertEquals(0, drive.writes.size)
    }

    @Test fun `papelera y deshacer`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val f = drive.file(a, "f.txt")
        val e = opened()
        e.changes.trash(listOf(f), "f.txt")
        pass(1)
        assertEquals(emptyList<String>(), drive.childNames(a))
        val trashed = e.change.value!!.id
        // Mientras, otro dispositivo tira la carpeta: vuelve a «Mi unidad».
        drive.nodes.getValue(a).put("trashedAt", "2026-01-02T03:04:05.678Z")
        drive.touch(a)
        e.changes.undo(trashed)
        pass(1)
        assertNull(e.changeError())
        assertTrue(e.change.value!!.toRoot)
        assertEquals(listOf("f.txt"), drive.childNames(Ids.root))
    }

    @Test fun `una copia cortada continua sin duplicar`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val sub = drive.folder(a, "sub")
        drive.file(a, "1.txt", "uno".toByteArray())
        drive.file(sub, "2.txt", "dos".toByteArray())
        val e = opened()
        drive.before = { if ("/copy" in it) throw IOException("cut") else null }
        e.changes.copy(listOf(a))
        pass(60)
        assertEquals("network", e.changeError())
        drive.before = { null }
        var lost = false
        drive.lose = { c -> "/copy" in c && !lost.also { lost = true } }
        e.changes.retry(e.change.value!!.id)
        pass(60)
        assertNull(e.changeError())
        assertEquals(listOf("A", "Copia de A"), drive.childNames(Ids.root))
        val copy = drive.childrenOf(Ids.root).first { it != a }
        assertEquals(listOf("1.txt", "sub"), drive.childNames(copy))
        val one = drive.childrenOf(copy).first { drive.nameOf(it) == "1.txt" }
        assertArrayEquals("uno".toByteArray(), drive.contentOf(one))
        val two = only(drive.childrenOf(copy).first { it != one })
        assertArrayEquals("dos".toByteArray(), drive.contentOf(two))
    }

    @Test fun `un lote que falla dice cuantos y sigue con el resto`() = runTest {
        val ids = List(3) { drive.file(Ids.root, "$it.txt") }
        val e = opened()
        drive.before = { if (it == "POST /api/nodes/${ids[1]}/trash") FakeServer.error(403, "forbidden") else null }
        e.changes.trash(ids, null)
        pass(1)
        assertEquals("forbidden", e.changeError())
        assertEquals(1, e.change.value!!.done)
        drive.before = { null }
        e.changes.retry(e.change.value!!.id)
        pass(1)
        assertNull(e.changeError())
        assertEquals(3, writes("POST"))
        assertEquals(emptyList<String>(), e.names())
    }

    @Test fun `destacar y quitar`() = runTest {
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        e.changes.star(listOf(f), true)
        pass(1)
        assertTrue(e.ui.value.rows.single().starred)
        e.changes.star(listOf(f), false)
        pass(1)
        assertFalse(e.ui.value.rows.single().starred)
    }

    @Test fun `la carpeta cambio de claves mientras tanto`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val e = opened()
        // Recién comprobado: no se vuelve a sincronizar antes de escribir.
        e.changes.createFolder(Ids.root, "B")
        pass(1)
        drive.rotate(a)
        e.changes.createFolder(a, "x")
        pass(60)
        assertNull(e.changeError())
        assertEquals(listOf("x"), drive.childNames(a))
    }

    @Test fun `una sesion caducada cierra y no sigue`() = runTest {
        val f = List(2) { drive.file(Ids.root, "$it.txt") }
        val e = opened()
        drive.revoked = true
        e.changes.trash(f, null)
        pass(60)
        assertEquals(1, host.lost)
        assertEquals(Step.ENDED, e.ui.value.step)
        assertEquals(0, drive.nodes.values.count { !it.isNull("trashedAt") })
    }

    @Test fun `una respuesta con otro nodo no se acepta`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val e = opened()
        drive.before = { if (it == "POST /api/nodes") FakeServer.ok(JSONObject(drive.nodes.getValue(a).toString()).toString()) else null }
        e.changes.createFolder(Ids.root, "x")
        pass(60)
        assertEquals("bad_response", e.changeError())
    }

    @Test fun `la seleccion se poda y se borra al cambiar de carpeta`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        e.select(setOf(a, f))
        drive.purge(f)
        e.refresh()
        settle()
        assertEquals(setOf(a), e.selection.value)
        e.openFolder(a)
        settle()
        assertEquals(emptySet<Id>(), e.selection.value)
    }

    // --- Copiar la versión que se abrió ---------------------------------------------------------

    @Test fun `si el original cambia justo al copiar se copia la version nueva`() = runTest {
        val f = drive.file(Ids.root, "f.txt", "vieja".toByteArray())
        val e = opened()
        var edited = false
        drive.before = {
            if ("/copy" in it && !edited) {
                edited = true
                drive.edit(f, "nueva".toByteArray())
            }
            null
        }
        e.changes.copy(listOf(f))
        pass(60)
        assertNull(e.changeError())
        val copy = drive.childrenOf(Ids.root).single { it != f }
        assertArrayEquals("nueva".toByteArray(), drive.contentOf(copy))
    }

    @Test fun `un original que no para de cambiar acaba en error y sin copia`() = runTest {
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        var tries = 0
        drive.before = {
            if ("/copy" in it) drive.edit(f, "${++tries}".toByteArray())
            null
        }
        e.changes.copy(listOf(f))
        pass(60)
        assertEquals("version_changed", e.changeError())
        assertEquals(2, tries)
        assertEquals(listOf(f), drive.childrenOf(Ids.root))
    }

    @Test fun `un servidor que no conoce la version de origen no copia`() = runTest {
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        drive.strictCopy = true
        var tries = 0
        drive.before = {
            if ("/copy" in it) tries++
            null
        }
        e.changes.copy(listOf(f))
        pass(60)
        assertEquals("server_outdated", e.changeError())
        assertEquals(1, tries)
        assertEquals(listOf(f), drive.childrenOf(Ids.root))
    }

    @Test fun `una copia de otra version no se da por buena`() = runTest {
        val f = drive.file(Ids.root, "f.txt", "vieja".toByteArray())
        val e = opened()
        drive.blindCopy = true
        var edited = false
        var cut = false
        drive.before = {
            if ("/copy" in it && !edited) {
                edited = true
                drive.edit(f, "nueva".toByteArray())
            }
            null
        }
        // Tampoco si la respuesta se pierde y aparece al sincronizar.
        drive.lose = { c -> "/copy" in c && !cut.also { cut = true } }
        e.changes.copy(listOf(f))
        pass(60)
        assertEquals("copy_mismatch", e.changeError())
        assertEquals(0, e.change.value!!.done)
        assertEquals(listOf(f), drive.childrenOf(Ids.root))
        e.changes.retry(e.change.value!!.id)
        pass(60)
        assertNull(e.changeError())
        assertArrayEquals("nueva".toByteArray(), drive.contentOf(drive.childrenOf(Ids.root).single { it != f }))
    }

    @Test fun `si la comprobacion de la copia se corta no se copia otra vez`() = runTest {
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        drive.before = { if (it.endsWith("/versions") && "$f" !in it) throw IOException("cut") else null }
        e.changes.copy(listOf(f))
        pass(60)
        assertEquals("network", e.changeError())
        drive.before = { null }
        e.changes.retry(e.change.value!!.id)
        pass(60)
        assertNull(e.changeError())
        assertEquals(1, writes("POST /api/nodes/$f/copy"))
        assertEquals(2, drive.childrenOf(Ids.root).size)
    }

    @Test fun `si no se sabe como quedo la copia no se hace otra`() = runTest {
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        drive.before = { if (it.endsWith("/versions") && "$f" !in it) FakeServer.ok("[]") else null }
        e.changes.copy(listOf(f))
        pass(60)
        assertEquals("bad_response", e.changeError())
        drive.before = { null }
        e.changes.retry(e.change.value!!.id)
        pass(60)
        assertNull(e.changeError())
        assertEquals(1, writes("POST /api/nodes/$f/copy"))
        assertEquals(2, drive.childrenOf(Ids.root).size)
    }

    // --- Mover y rotaciones ---------------------------------------------------------------------

    @Test fun `mover mira siempre lo ultimo compartido, tambien entre dos elementos`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(Ids.root, "B")
        val files = List(2) { drive.file(a, "$it.txt") }
        val e = opened()
        // Deja el árbol recién comprobado.
        e.changes.createFolder(Ids.root, "C")
        settle()
        drive.lose = { c ->
            if (c == "PATCH /api/nodes/${files[0]}") drive.keyring(1, emptyMap(), grants = mapOf(a to "alguien"))
            false
        }
        e.changes.move(files, b, null, "B")
        settle()
        assertEquals("access_lost", e.changeError())
        assertEquals(1, e.change.value!!.done)
        assertEquals(1, writes("PATCH"))
        e.changes.move(listOf(files[1]), b, "1.txt", "B")
        settle()
        assertEquals("access_lost", e.changeError())
        assertEquals(1, writes("PATCH"))
    }

    @Test fun `la rotacion de lo ya movido se avisa aunque el lote falle`() = runTest {
        val b = drive.folder(Ids.root, "B")
        val files = List(2) { drive.file(Ids.root, "$it.txt") }
        val e = opened()
        drive.lose = { c ->
            if (c == "PATCH /api/nodes/${files[0]}") drive.pending = setOf(files[0])
            false
        }
        drive.before = { if (it == "PATCH /api/nodes/${files[1]}") FakeServer.error(403, "forbidden") else null }
        e.changes.move(files, b, null, "B")
        pass(5)
        assertEquals("forbidden", e.changeError())
        assertEquals(Rotation.YES, e.change.value!!.rotation)
    }

    @Test fun `si no se puede preguntar por la rotacion se mira despues`() = runTest {
        val b = drive.folder(Ids.root, "B")
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        var moved = false
        drive.lose = { c ->
            if (c.startsWith("PATCH")) {
                moved = true
                drive.pending = setOf(f)
            }
            false
        }
        drive.before = { if (moved && it == "GET /api/rotations/pending") FakeServer.error(503, "x") else null }
        e.changes.move(listOf(f), b, "f.txt", "B")
        pass(5)
        assertNull(e.changeError())
        assertEquals(Rotation.UNKNOWN, e.change.value!!.rotation)
        // Cerrar el aviso no lo olvida.
        e.changes.dismiss(e.change.value!!.id)
        drive.before = { null }
        e.resumed()
        pass(5)
        assertEquals(Rotation.YES, e.change.value!!.rotation)
        assertEquals(f, e.change.value!!.item)
        assertFalse(e.changes.unchecked)
    }

    @Test fun `restaurar en otra carpeta tambien mira lo ultimo compartido`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val f = drive.file(a, "f.txt")
        val e = opened()
        e.changes.createFolder(Ids.root, "C")
        settle()
        e.changes.trash(listOf(f), "f.txt")
        settle()
        drive.keyring(1, emptyMap(), grants = mapOf(a to "alguien"))
        drive.nodes.getValue(a).put("trashedAt", "2026-01-02T03:04:05.678Z")
        drive.touch(a)
        e.changes.undo(e.change.value!!.id)
        settle()
        assertEquals("access_lost", e.changeError())
        assertFalse(drive.nodes.getValue(f).isNull("trashedAt"))
    }

    @Test fun `deshacer devuelve a la carpeta de la que salio, aunque otro dispositivo lo moviera antes`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(Ids.root, "B")
        val c = drive.folder(Ids.root, "C")
        val f = drive.file(a, "f.txt")
        val e = opened()
        e.changes.createFolder(Ids.root, "D")
        settle()
        drive.put(f, c, "f.txt", false)
        e.changes.move(listOf(f), b, "f.txt", "B")
        settle()
        assertEquals(listOf(f), drive.childrenOf(b))
        e.changes.undo(e.change.value!!.id)
        settle()
        assertEquals(listOf(f), drive.childrenOf(c))
    }

    // --- Papelera -------------------------------------------------------------------------------

    @Test fun `lo eliminado del todo mientras se tiraba no se puede deshacer`() = runTest {
        val f = List(3) { drive.file(Ids.root, "$it.txt") }
        val e = opened()
        // Uno llega sin respuesta y se elimina; otro ya no estaba.
        drive.lose = { c -> (c == "POST /api/nodes/${f[0]}/trash").also { if (it) drive.purge(f[0]) } }
        drive.before = {
            if (it == "POST /api/nodes/${f[1]}/trash" && f[1] in drive.nodes) drive.purge(f[1])
            null
        }
        e.changes.trash(f.take(2), null)
        pass(60)
        assertNull(e.changeError())
        assertEquals(2, e.change.value!!.gone)
        assertFalse(e.change.value!!.canUndo)
        drive.before = { null }
        e.changes.trash(listOf(f[2]), null)
        pass(5)
        assertEquals(0, e.change.value!!.gone)
        assertTrue(e.change.value!!.canUndo)
    }

    @Test fun `una respuesta que no lo tira no se cree`() = runTest {
        val f = drive.file(Ids.root, "f.txt")
        val e = opened()
        drive.before = { if (it.endsWith("/trash")) FakeServer.ok(drive.nodes.getValue(f).toString()) else null }
        e.changes.trash(listOf(f), "f.txt")
        pass(60)
        assertEquals("bad_response", e.changeError())
        assertFalse(e.change.value!!.canUndo)
    }

    @Test fun `una carpeta no se copia dentro de si misma`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val sub = drive.folder(a, "sub")
        val deep = drive.folder(sub, "hondo")
        drive.file(a, "1.txt")
        val other = drive.file(Ids.root, "suelto.txt")
        val e = opened()
        for (to in listOf(a, sub, deep)) {
            e.changes.copy(listOf(other, a), to)
            pass(2)
            assertEquals("cycle", e.changeError())
            // Ni siquiera lo que sí se podía.
            assertEquals(0, drive.writes.size)
            e.changes.dismiss(e.change.value!!.id)
        }
        // Junto a ella, o en otra de fuera, sí.
        e.changes.copy(listOf(sub), a)
        pass(2)
        assertNull(e.changeError())
    }

    @Test fun `si el destino acaba dentro del original se copia lo que habia al empezar`() = runTest {
        val a = drive.folder(Ids.root, "A")
        drive.file(a, "f.txt")
        val b = drive.folder(Ids.root, "B")
        val e = opened()
        var once = false
        drive.lose = { c -> c == "POST /api/nodes" && !once.also { once = true } }
        drive.before = {
            // Otro dispositivo la mueve; con la respuesta perdida se vuelve a sincronizar.
            if (it == "POST /api/nodes" && !once) drive.put(b, a, "B", true)
            null
        }
        e.changes.copy(listOf(a), b)
        pass(10)
        assertNull(e.changeError())
        assertEquals(listOf("A"), drive.childNames(b))
        assertEquals(listOf("f.txt"), drive.childNames(only(b)))
    }
}
