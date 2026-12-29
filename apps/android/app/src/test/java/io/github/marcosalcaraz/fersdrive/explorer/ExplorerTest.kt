package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.PASSWORD
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

@OptIn(ExperimentalCoroutinesApi::class)
class ExplorerTest : CryptoTestBase() {
    private val drive = FakeDrive()
    private val host = FakeExplorerHost(drive)

    private fun TestScope.explorer(): Explorer {
        val d = StandardTestDispatcher(testScheduler)
        return Explorer(host, "full", drive, backgroundScope, d, d)
    }

    /** `backgroundScope` no cuenta para `advanceUntilIdle`: se ejecuta lo pendiente a mano. */
    private fun TestScope.settle() = testScheduler.runCurrent()

    private fun TestScope.opened(): Explorer {
        host.remember()
        return explorer().also {
            it.open()
            settle()
        }
    }

    private fun Explorer.names() = ui.value.rows.map { (it.name as? NodeName.Known)?.name ?: it.name.toString() }

    private fun Explorer.find(name: String) = ui.value.rows.first { (it.name as? NodeName.Known)?.name == name }

    // --- Almacenamiento ---------------------------------------------------------------------

    private fun usage(used: Long, quota: String) = FakeServer.ok("""{"usedBytes":$used,"quotaBytes":$quota}""")

    private fun disk(id: String, free: Long, status: String = "active", min: String = "null", with: String = "") =
        """{"id":"$id","status":"$status","available":true,"freeBytes":$free,"minFreeBytes":$min,"sharesFilesystemWith":[$with]}"""

    private fun server(max: Long, vararg disks: String) =
        FakeServer.ok("""{"usedBytes":30,"limits":{"maxBytes":$max,"minFreeBytes":50},"targets":[${disks.joinToString()}]}""")

    @Test fun `con cuota se ve lo usado y lo que queda`() = runTest {
        val e = opened()
        assertNull(e.storage.value)
        for ((used, expected) in listOf(20L to Storage.Level.OK, 90L to Storage.Level.LOW, 120L to Storage.Level.FULL)) {
            drive.onCall = { if (it == "/api/me/usage") usage(used, "100") else null }
            e.measure()
            settle()
            assertEquals(Storage(used, 100, maxOf(0, 100 - used)), e.storage.value)
            assertEquals(expected, e.storage.value!!.level)
        }
        assertFalse("/api/admin/storage" in drive.calls)
        // Sin conexión queda lo último.
        drive.offline = true
        e.measure()
        settle()
        assertEquals(120L, e.storage.value!!.used)
    }

    @Test fun `sin cuota queda lo que admita el servidor`() = runTest {
        val e = opened()
        fun left(res: io.github.marcosalcaraz.fersdrive.login.LoginResponse): Long? {
            drive.onCall = { if (it == "/api/me/usage") usage(20, "null") else if (it == "/api/admin/storage") res else null }
            e.measure()
            settle()
            assertEquals(20L, e.storage.value!!.used)
            assertNull(e.storage.value!!.quota)
            return e.storage.value!!.left
        }
        assertEquals("el tope", 70L, left(server(100, disk("a", 1000))))
        assertEquals("el disco", 10L, left(server(1000, disk("a", 60))))
        assertEquals("cada disco una vez", 30L, left(server(1000, disk("a", 60), disk("b", 60, with = "\"a\""), disk("c", 40, min = "20"), disk("d", 900, status = "retired"))))
        assertEquals(0L, left(server(10, disk("a", 1000))))
        assertNull("no es administrador", left(FakeServer.error(403, "forbidden")))
        assertEquals(Step.READY, e.ui.value.step)
    }

    // --- Abrir ------------------------------------------------------------------------------

    @Test fun `con claves guardadas no pide nada`() = runTest {
        drive.folder(Ids.root, "Fotos")
        drive.file(Ids.root, "nota.txt")
        val e = opened()
        assertEquals(Step.READY, e.ui.value.step)
        assertEquals(FolderState.READY, e.ui.value.state)
        assertEquals(listOf("Fotos", "nota.txt"), e.names())
        assertFalse(e.ui.value.refreshing)
    }

    @Test fun `sin claves pide la contrasena y no la manda`() = runTest {
        drive.file(Ids.root, "nota.txt")
        val e = explorer()
        e.open()
        settle()
        assertEquals(Step.UNLOCK, e.ui.value.step)
        e.unlock("otra")
        settle()
        assertEquals("wrong_password", e.ui.value.error?.code)
        assertFalse(e.ui.value.busy)
        assertNull(host.storedBytes)
        e.unlock(PASSWORD)
        settle()
        assertEquals(Step.READY, e.ui.value.step)
        assertEquals(listOf("nota.txt"), e.names())
        // Se envuelven las claves de verdad, no buffers ya borrados.
        assertArrayEquals(drive.server.mk, host.sealed!!.first)
        assertArrayEquals(drive.server.identity.enc.secretKey, host.sealed!!.second)
        assertArrayEquals(drive.server.secret, host.sealed!!.third)
        assertArrayEquals(byteArrayOf(1), host.storedBytes)
        assertTrue(drive.server.log.none { "login" in it.first || it.second.orEmpty().contains(drive.server.authKey) })
    }

    @Test fun `claves publicas cambiadas o parametros rebajados`() = runTest {
        val e = explorer()
        e.open()
        settle()
        drive.server.pkEnc = randomBytes(32)
        e.unlock(PASSWORD)
        settle()
        assertEquals("identity_mismatch", e.ui.value.error?.code)
        drive.server.memKiB = 8
        e.unlock(PASSWORD)
        settle()
        assertEquals("kdf_below_floor", e.ui.value.error?.code)
        assertEquals(Step.UNLOCK, e.ui.value.step)
        assertNull(host.storedBytes)
    }

    @Test fun `sin sesion completa manda la web y no se toca nada`() = runTest {
        drive.revoked = true
        val e = opened()
        assertEquals(Step.ENDED, e.ui.value.step)
        assertEquals(0, host.lost)
    }

    @Test fun `sin red al abrir se puede reintentar`() = runTest {
        drive.offline = true
        val e = opened()
        assertEquals(Step.FAILED, e.ui.value.step)
        assertEquals("network", e.ui.value.error?.code)
        drive.offline = false
        e.refresh()
        settle()
        assertEquals(Step.READY, e.ui.value.step)
    }

    @Test fun `las claves llegan despues de pedir la contrasena`() = runTest {
        val e = explorer()
        e.open()
        settle()
        host.remember()
        e.keysStored()
        settle()
        assertEquals(Step.READY, e.ui.value.step)
    }

    @Test fun `cerrar mientras se deriva no deja claves ni las guarda`() = runTest {
        val e = explorer()
        e.open()
        settle()
        drive.onCall = {
            if (it == "/api/session/unlock") e.close()
            null
        }
        e.unlock(PASSWORD)
        settle()
        assertEquals(Step.ENDED, e.ui.value.step)
        assertNull(host.storedBytes)
        assertEquals(emptyList<Row>(), e.ui.value.rows)
    }

    // --- Carpetas ---------------------------------------------------------------------------

    @Test fun `navegar, ruta y atras`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val b = drive.folder(a, "B")
        drive.file(b, "f.txt")
        val e = opened()
        assertFalse(e.back())
        e.openFolder(a)
        settle()
        e.openFolder(b)
        settle()
        assertEquals(listOf("f.txt"), e.names())
        assertEquals(listOf("A", "B"), e.ui.value.crumbs.map { (it.name as NodeName.Known).name })
        assertTrue(e.back())
        settle()
        assertEquals(a, e.ui.value.folder)
        e.openFolder(b)
        e.openRoot()
        settle()
        assertEquals(listOf("A"), e.names())
        assertTrue(e.isRoot)
    }

    @Test fun `carpeta borrada en otro dispositivo`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val e = opened()
        e.openFolder(a)
        settle()
        drive.purge(a)
        e.refresh()
        settle()
        assertEquals(FolderState.MISSING, e.ui.value.state)
        assertTrue(e.back())
        settle()
        assertEquals(FolderState.READY, e.ui.value.state)
    }

    @Test fun `sin red la lista sigue a la vista`() = runTest {
        drive.file(Ids.root, "f")
        val e = opened()
        drive.offline = true
        e.refresh()
        settle()
        assertEquals("network", e.ui.value.error?.code)
        assertEquals(listOf("f"), e.names())
        assertFalse(e.ui.value.refreshing)
    }

    @Test fun `miles de elementos por lotes`() = runTest {
        repeat(1500) { drive.file(Ids.root, "archivo %04d".format(1500 - it), ByteArray(0)) }
        val e = opened()
        assertEquals(1500, e.ui.value.rows.size)
        assertEquals("archivo 0001", e.names().first())
        assertTrue(e.ui.value.rows.none { it.name == NodeName.Pending })
        e.setSort(Sort(SortKey.NAME, false))
        settle()
        assertEquals("archivo 1500", e.names().first())
    }

    @Test fun `reversion avisada y recordada en el telefono`() = runTest {
        val a = drive.folder(Ids.root, "A", epoch = 1)
        val old = drive.nodes.getValue(a).toString()
        drive.nk.remove(a)
        drive.put(a, Ids.root, "A", true, epoch = 2)
        opened().close()
        settle()
        drive.nodes[a] = org.json.JSONObject(old)
        drive.touch(a)
        val again = opened()
        assertEquals(NodeName.Rollback, again.ui.value.rows.single().name)
        again.openFolder(a)
        settle()
        assertEquals(FolderState.ROLLBACK, again.ui.value.state)
        assertEquals(emptyList<Row>(), again.ui.value.rows)
    }

    @Test fun `llavero desaparecido, se avisa y lo propio se lee`() = runTest {
        drive.file(Ids.root, "f")
        drive.keyring(2, emptyMap())
        val e = opened()
        assertNull(e.ui.value.keyringError)
        drive.encPrefs = null
        drive.prefsVersion++
        e.refresh()
        settle()
        assertEquals("keyring_rollback", e.ui.value.keyringError)
        assertEquals(listOf("f"), e.names())
    }

    @Test fun `cursor sin avance no se repite sin fin`() = runTest {
        drive.onCall = { if (it.startsWith("/api/sync")) FakeServer.ok("""{"nodes":[],"tombstones":[],"nextSince":0,"hasMore":true}""") else null }
        val e = opened()
        assertEquals("bad_response", e.ui.value.error?.code)
        assertEquals(1, drive.calls.count { it.startsWith("/api/sync") })
    }

    @Test fun `tamano y tipo exactos de lo que se ve`() = runTest {
        repeat(12) { drive.file(Ids.root, "f$it", ByteArray(100 + it), mime = "image/png") }
        val e = opened()
        e.visible(e.ui.value.rows)
        settle()
        assertEquals(12, e.metas.value.size)
        assertEquals("image/png", e.metas.value.values.first().mime)
        val asked = drive.calls.size
        e.visible(e.ui.value.rows)
        settle()
        assertEquals(asked, drive.calls.size)
    }

    // --- Sesión y cierre --------------------------------------------------------------------

    @Test fun `sesion caducada a mitad borra todo`() = runTest {
        val f = drive.file(Ids.root, "f", ByteArray(9000))
        val e = opened()
        // La descarga pide la reanudación con la sesión ya revocada.
        drive.cuts += 5000
        drive.onBlob = { if (drive.ranges.size == 1) drive.revoked = true }
        e.save(f, "f", SaveMode.DOWNLOAD)
        testScheduler.advanceTimeBy(20_000)
        settle()
        assertEquals(1, host.lost)
        assertEquals(Step.ENDED, e.ui.value.step)
        assertEquals(emptyList<Row>(), e.ui.value.rows)
        assertEquals(emptyList<Transfer>(), e.transfers.value)
        assertTrue(host.sinks.single().aborted)
        assertFalse(host.sinks.single().committed)
        // Cerrado, ya no hace nada.
        val calls = drive.calls.size
        e.refresh()
        e.open()
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertEquals(calls, drive.calls.size)
    }

    @Test fun `401 al sincronizar`() = runTest {
        drive.file(Ids.root, "f")
        val e = opened()
        drive.revoked = true
        e.refresh()
        settle()
        assertEquals(1, host.lost)
        assertEquals(emptyList<Row>(), e.ui.value.rows)
    }

    // --- Descargas --------------------------------------------------------------------------

    @Test fun `descarga entera con su nombre y tipo`() = runTest {
        val data = pattern(20_000)
        val f = drive.file(Ids.root, "foto.png", data, "image/png")
        val e = opened()
        e.save(f, "foto.png", SaveMode.OPEN)
        settle()
        val sink = host.saved.single()
        assertArrayEquals(data, sink.out!!.toByteArray())
        assertTrue(sink.committed)
        assertEquals("image/png", sink.mime)
        assertEquals(SaveMode.OPEN, sink.mode)
        assertTrue(e.transfers.value.isEmpty())
        assertFalse(e.busy)
    }

    @Test fun `bloqueada no empieza, y lo que ya bajaba termina`() = runTest {
        val f = drive.file(Ids.root, "f", ByteArray(5000))
        val e = opened()
        host.locked = true
        e.save(f, "f", SaveMode.OPEN)
        settle()
        assertTrue(host.sinks.isEmpty())
        host.locked = false
        drive.onBlob = { host.locked = true }
        e.save(f, "f", SaveMode.OPEN)
        settle()
        assertTrue(host.saved.single().committed)
    }

    @Test fun `contenido alterado o cortado del todo no deja nada`() = runTest {
        val f = drive.file(Ids.root, "f", pattern(20_000))
        val v = drive.versionOf(f)
        val good = drive.blobs.getValue(v)
        val e = opened()
        drive.blobs[v] = good.flip(good.size - 1)
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertEquals("damaged", e.transfers.value.single().error)
        assertTrue(host.sinks.single().aborted)
        assertNull(host.sinks.single().out)
        assertTrue(host.saved.isEmpty())
        // Reintentar con el contenido bueno.
        drive.blobs[v] = good
        e.retry(e.transfers.value.single().id)
        settle()
        assertEquals(1, host.saved.size)
    }

    @Test fun `sin espacio o sin permiso`() = runTest {
        val f = drive.file(Ids.root, "f")
        val e = opened()
        host.allowed = false
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertTrue(e.transfers.value.isEmpty())
        host.allowed = true
        host.broken = true
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertEquals("write_failed", e.transfers.value.single().error)
        assertTrue(host.sinks.single().aborted)
        e.cancel(e.transfers.value.single().id)
        assertTrue(e.transfers.value.isEmpty())
    }

    @Test fun `cancelar a mitad`() = runTest {
        val f = drive.file(Ids.root, "f", pattern(20_000))
        val e = opened()
        drive.onBlob = { e.cancel(e.transfers.value.single().id) }
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertTrue(e.transfers.value.isEmpty())
        assertTrue(host.saved.isEmpty())
        assertFalse(e.busy)
    }

    @Test fun `como mucho dos a la vez y sin repetir`() = runTest {
        val files = List(4) { drive.file(Ids.root, "f$it", ByteArray(100)) }
        val e = opened()
        files.forEach { e.save(it, "f", SaveMode.DOWNLOAD) }
        e.save(files[0], "f", SaveMode.DOWNLOAD)
        assertEquals(4, e.transfers.value.size)
        settle()
        assertEquals(4, host.saved.size)
    }

    @Test fun `cursor que avanza sin acabar nunca`() = runTest {
        var n = 0
        drive.onCall = {
            if (it.startsWith("/api/sync")) {
                n++
                FakeServer.ok("""{"nodes":[],"tombstones":[{"id":"${Id.random()}","changeSeq":$n}],"nextSince":$n,"hasMore":true}""")
            } else null
        }
        val e = opened()
        assertEquals("bad_response", e.ui.value.error?.code)
        assertFalse(e.ui.value.refreshing)
        assertEquals(DriveTree.MAX_PAGES, n)
        // Quien de verdad tenga tanto continúa donde iba.
        drive.onCall = { null }
        drive.calls.clear()
        e.refresh()
        settle()
        assertTrue(drive.calls.any { it.startsWith("/api/sync?since=$n&") })
    }

    @Test fun `llavero anunciado solo en una pagina intermedia`() = runTest {
        val a = drive.folder(Ids.root, "A", epoch = 1)
        drive.keyring(1, emptyMap())
        val e = opened()
        assertEquals(listOf("A"), e.names())
        val announced = drive.prefsVersion
        drive.keyring(2, mapOf(a to 5))
        drive.prefsVersion = announced
        drive.pageSize = 1
        drive.folder(Ids.root, "B")
        drive.folder(Ids.root, "C")
        var first = true
        drive.onCall = {
            if (it.startsWith("/api/sync")) {
                drive.prefsVersion = if (first) announced + 1 else announced
                first = false
            }
            null
        }
        e.refresh()
        settle()
        assertEquals(NodeName.Rollback, e.ui.value.rows.first { it.id == a }.name)
    }

    @Test fun `sincronizacion cortada a mitad se acaba viendo`() = runTest {
        val f = drive.file(Ids.root, "antes")
        val e = opened()
        drive.pageSize = 1
        drive.put(f, Ids.root, "despues", false)
        // La segunda página no trae nada nuevo cuando por fin llega.
        val ghost = Id.random()
        drive.tombstones += org.json.JSONObject().put("id", ghost.toString()).put("changeSeq", 1_000_000)
        var n = 0
        drive.onCall = { if (it.startsWith("/api/sync") && ++n == 2) throw java.io.IOException("corte") else null }
        e.refresh()
        settle()
        assertEquals("network", e.ui.value.error?.code)
        assertEquals(listOf("antes"), e.names())
        drive.tombstones.clear()
        e.refresh()
        settle()
        assertEquals(listOf("despues"), e.names())
    }

    @Test fun `los metadatos no valen para otro camino de claves`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val f = drive.file(a, "f", ByteArray(100), "image/png")
        val e = opened()
        e.openFolder(a)
        settle()
        e.visible(e.ui.value.rows)
        settle()
        assertEquals(100L, e.metas.value[e.find("f").metaKey]?.size)
        // Un cambio que no toca las claves los conserva.
        drive.touch(f).put("starred", true)
        e.refresh()
        settle()
        assertEquals(100L, e.metas.value[e.find("f").metaKey]?.size)
        // Carpeta y archivo con otro sobre y el mismo id de versión.
        drive.put(a, Ids.root, "A", true)
        drive.put(f, a, "f", false)
        e.refresh()
        settle()
        assertNull(e.metas.value[e.find("f").metaKey])
        e.visible(e.ui.value.rows)
        settle()
        assertEquals(100L, e.metas.value[e.find("f").metaKey]?.size)
    }

    @Test fun `editado en otro dispositivo se sincroniza y baja lo nuevo`() = runTest {
        val f = drive.file(Ids.root, "f", pattern(100))
        val e = opened()
        drive.edit(f, pattern(300))
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertArrayEquals(pattern(300), host.saved.single().out!!.toByteArray())
    }

    @Test fun `una version antigua como actual se rechaza, y luego se puede reintentar`() = runTest {
        val f = drive.file(Ids.root, "f", pattern(100))
        val old = drive.edit(f, pattern(300))
        val e = opened()
        drive.onCall = { if (it.endsWith("/versions")) FakeServer.ok("[$old]") else null }
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertEquals("version_mismatch", e.transfers.value.single().error)
        assertTrue(host.sinks.isEmpty())
        assertEquals(2, drive.calls.count { it.endsWith("/versions") })
        drive.onCall = { null }
        e.retry(e.transfers.value.single().id)
        settle()
        assertArrayEquals(pattern(300), host.saved.single().out!!.toByteArray())
    }

    @Test fun `las marcas que no se pudieron guardar se reintentan`() = runTest {
        val a = drive.folder(Ids.root, "A", epoch = 3)
        host.diskFull = true
        val e = opened()
        assertNull(host.floors)
        host.diskFull = false
        e.openFolder(a)
        settle()
        assertEquals(3L, FloorMarks.parse(Ids.user.toString(), host.floors!!).epochs[a])
    }

    @Test fun `cancelar con todo escrito no deja nada`() = runTest {
        val f = drive.file(Ids.root, "f", pattern(5000))
        val e = opened()
        host.onClose = { e.transfers.value.firstOrNull()?.let { e.cancel(it.id) } }
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertTrue(e.transfers.value.isEmpty())
        assertTrue(host.saved.isEmpty())
        assertFalse(host.sinks.single().committed)
        assertTrue(host.sinks.single().aborted)
    }

    @Test fun `cancelar mientras se publica la deja terminar`() = runTest {
        val f = drive.file(Ids.root, "f", pattern(5000))
        val e = opened()
        host.onCommit = { e.cancel(e.transfers.value.single().id) }
        e.save(f, "f", SaveMode.DOWNLOAD)
        settle()
        assertEquals(1, host.saved.size)
        assertFalse(host.sinks.single().aborted)
        assertTrue(e.transfers.value.isEmpty())
    }

    @Test fun `cerrar la sesion mientras se publica para otra app borra el temporal`() = runTest {
        val f = drive.file(Ids.root, "f", pattern(5000))
        val e = opened()
        host.onCommit = { e.close() }
        e.save(f, "f", SaveMode.OPEN)
        settle()
        assertTrue(host.saved.isEmpty())
        assertTrue(host.sinks.single().aborted)
    }

    @Test fun `detener deja las descargas grandes para repetir y no toca las pequenas`() = runTest {
        val big = drive.file(Ids.root, "grande.bin", ByteArray(9 shl 20))
        val e = opened()
        drive.onBlob = { e.halt("stopped") }
        e.save(big, "grande.bin", SaveMode.DOWNLOAD)
        settle()
        val t = e.transfers.value.single()
        assertEquals("stopped", t.error)
        assertFalse(host.sinks.single().committed)
        assertFalse(e.busy)
        drive.onBlob = {}
        e.retry(t.id)
        settle()
        assertTrue(host.sinks.last().committed)
        assertEquals(0, e.transfers.value.size)
        val small = drive.file(Ids.root, "chico.bin")
        e.refresh()
        settle()
        drive.onBlob = { e.halt("stopped") }
        e.save(small, "chico.bin", SaveMode.DOWNLOAD)
        settle()
        assertTrue(host.sinks.last().committed)
    }
}
