package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.NodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.encryptNodeMeta
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.login.FakeServer
import io.github.marcosalcaraz.fersdrive.login.LoginResponse
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.Dispatchers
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

private const val MIB = 1 shl 20

class UploadsTest : WriteTestBase() {
    private fun source(size: Int, name: String = "foto.jpg", ref: String? = "content://$name") =
        FakeSource(randomBytes(size), name, ref).also { if (ref != null) host.sources[ref] = it }

    private fun Explorer.upload(vararg s: FakeSource, to: Id = Ids.root) = uploads.add(to) { Gathered(s.map { it.picked() }) }
    private fun Explorer.item() = uploadsUi.value.items.single()

    @Test fun `sube por trozos lo que otro dispositivo abre`() = runTest {
        val e = opened()
        host.held += "content://otro"
        val files = listOf(source(0, "vacio"), source(MIB, "justo"), source(9 * MIB + 5, "grande"))
        e.upload(*files.toTypedArray())
        pass(1)
        assertEquals(0, e.uploadsUi.value.count)
        assertEquals(3, e.uploadsUi.value.done)
        assertFalse(e.uploadsUi.value.active)
        for (f in files) {
            val id = drive.childrenOf(Ids.root).first { drive.nameOf(it) == f.name }
            assertArrayEquals(f.bytes, drive.contentOf(id))
            assertEquals(mapOf("size" to f.bytes.size.toLong(), "mtime" to 1000L, "mime" to "image/jpeg", "srcName" to f.name), drive.metaOf(id).fields)
            assertEquals(0, f.open)
        }
        assertEquals(listOf("grande", "justo", "vacio"), e.names())
        // Nadie usa ya ningún permiso.
        assertEquals(emptySet<String>(), host.held)
        pass(5)
        assertNull(host.queue)
    }

    @Test fun `un corte continua con los trozos que faltan`() = runTest {
        val e = opened()
        val f = source(9 * MIB)
        var puts = 0
        drive.onPut = {
            if (++puts == 2) drive.offline = true
            null
        }
        e.upload(f)
        pass(60)
        assertEquals(UploadWait.NETWORK, e.item().wait)
        drive.offline = false
        pass(60)
        assertEquals(1, e.uploadsUi.value.done)
        assertEquals(9, drive.received)
        assertEquals(1, writes("POST /api/files"))
        assertArrayEquals(f.bytes, drive.contentOf(only(Ids.root)))
    }

    @Test fun `la creacion sin respuesta se adopta`() = runTest {
        val e = opened()
        var lost = false
        drive.lose = { c -> c == "POST /api/files" && !lost.also { lost = true } }
        val f = source(2 * MIB)
        e.upload(f)
        pass(60)
        assertEquals(1, writes("POST /api/files"))
        assertArrayEquals(f.bytes, drive.contentOf(only(Ids.root)))
    }

    @Test fun `el final sin respuesta no se repite`() = runTest {
        val e = opened()
        var lost = false
        drive.lose = { c -> c.endsWith("/complete") && !lost.also { lost = true } }
        e.upload(source(MIB))
        pass(60)
        assertEquals(1, e.uploadsUi.value.done)
        assertEquals(1, drive.completed)
        assertEquals(1, writes("POST /api/files"))
        assertEquals(1, drive.childrenOf(Ids.root).size)
    }

    @Test fun `si el archivo cambia mientras sube se empieza con otra clave`() = runTest {
        val e = opened()
        val f = source(9 * MIB)
        val first = arrayOfNulls<JSONObject>(1)
        drive.onPut = {
            if (first[0] == null) {
                first[0] = drive.uploads.values.single().body
                f.bytes = randomBytes(9 * MIB)
                f.mtime = 2000
            }
            null
        }
        e.upload(f)
        pass(60)
        val id = only(Ids.root)
        assertArrayEquals(f.bytes, drive.contentOf(id))
        assertEquals(1, drive.completed)
        assertFalse(first[0]!!.getString("id") == drive.versionOf(id).toString())
        // Nada del primer intento queda en el servidor.
        assertEquals(0, drive.uploads.size)
    }

    @Test fun `un archivo que no para de cambiar acaba en error`() = runTest {
        val e = opened()
        val f = source(MIB)
        drive.onPut = {
            f.mtime = f.mtime!! + 1
            null
        }
        e.upload(f)
        pass(60)
        assertEquals("source_changed", e.item().error)
        assertEquals(3, writes("POST /api/files"))
        assertEquals(0, drive.completed)
    }

    @Test fun `cambiado o sin fecha en pausa no se mezcla con lo ya subido`() = runTest {
        for (mtime in listOf(1000L, null)) {
            val e = opened()
            val f = source(9 * MIB, "f$mtime").also { it.mtime = mtime }
            var paused = false
            drive.onPut = {
                if (!paused && drive.received % 9 >= 4) {
                    paused = true
                    e.uploads.pause(e.item().id)
                }
                null
            }
            e.upload(f)
            pass(5)
            assertEquals(UploadStatus.PAUSED, e.item().status)
            val before = drive.uploads.values.single().version
            if (mtime != null) f.mtime = 3000
            f.bytes = randomBytes(9 * MIB)
            e.uploads.resume(e.item().id)
            pass(60)
            val id = drive.childrenOf(Ids.root).first { drive.nameOf(it) == f.name }
            assertArrayEquals(f.bytes, drive.contentOf(id))
            assertFalse(before == drive.versionOf(id))
            e.close()
        }
    }

    @Test fun `pausa y sigue donde estaba`() = runTest {
        val e = opened()
        val f = source(9 * MIB)
        var paused = false
        drive.onPut = {
            if (!paused && drive.received == 4) {
                paused = true
                e.uploads.pause(e.item().id)
            }
            null
        }
        e.upload(f)
        pass(5)
        assertEquals(UploadStatus.PAUSED, e.item().status)
        assertNull(e.item().error)
        assertFalse(e.uploads.busy)
        assertEquals(0, f.open)
        e.uploads.resume(e.item().id)
        pass(5)
        assertArrayEquals(f.bytes, drive.contentOf(only(Ids.root)))
        assertEquals(1, writes("POST /api/files"))
        assertTrue(drive.received <= 13)
    }

    @Test fun `tras morir el proceso continua`() = runTest {
        val a = opened()
        val f = source(9 * MIB)
        drive.onPut = {
            if (drive.received >= 4) drive.offline = true
            null
        }
        a.upload(f)
        pass(20)
        assertNotNull(host.queue)
        assertFalse(String(host.queue!!, Charsets.ISO_8859_1).contains("foto"))
        a.close()
        assertNotNull(host.queue)
        drive.offline = false
        drive.onPut = { null }
        val b = opened()
        pass(20)
        assertEquals(0, b.uploadsUi.value.count)
        assertEquals(9, drive.received)
        assertEquals(1, writes("POST /api/files"))
        assertArrayEquals(f.bytes, drive.contentOf(only(Ids.root)))
        assertNull(host.queue)
    }

    @Test fun `terminada justo antes de morir no se repite`() = runTest {
        val a = opened()
        drive.lose = { c -> c.endsWith("/complete").also { if (it) drive.offline = true } }
        a.upload(source(MIB))
        pass(20)
        a.close()
        drive.offline = false
        drive.lose = { false }
        val b = opened()
        pass(20)
        assertEquals(0, b.uploadsUi.value.count)
        assertEquals(1, drive.completed)
        assertEquals(1, drive.childrenOf(Ids.root).size)
    }

    @Test fun `sin permiso pide el archivo y con el mismo continua`() = runTest {
        val a = opened()
        val f = source(9 * MIB)
        drive.onPut = {
            if (drive.received >= 4) drive.offline = true
            null
        }
        a.upload(f)
        pass(20)
        a.close()
        drive.offline = false
        drive.onPut = { null }
        host.sources.clear()
        val b = opened()
        pass(20)
        assertEquals(UploadStatus.NEEDS_FILE, b.item().status)
        assertFalse(b.uploads.busy)
        b.uploads.provide(b.item().id) { Gathered(listOf(f.picked())) }
        pass(20)
        assertEquals(9, drive.received)
        assertArrayEquals(f.bytes, drive.contentOf(only(Ids.root)))
    }

    @Test fun `una pausada sigue en pausa tras morir el proceso, y la cola de otro usuario se ignora`() = runTest {
        val a = opened()
        drive.onPut = {
            a.uploads.pause(a.item().id)
            null
        }
        a.upload(source(MIB))
        pass(20)
        a.close()
        val b = opened()
        pass(20)
        assertEquals(UploadStatus.PAUSED, b.item().status)
        b.close()
        host.queue = randomBytes(200)
        val c = opened()
        pass(20)
        assertEquals(0, c.uploadsUi.value.count)
        assertNull(host.queue)
    }

    @Test fun `la cola de antes no se pisa mientras se lee`() = runTest {
        val a = opened()
        drive.onPut = {
            a.uploads.pauseAll("stopped")
            null
        }
        a.upload(source(MIB, "antes"))
        pass(20)
        a.close()
        host.loadMs = 5000
        val b = opened()
        b.upload(source(MIB, "nueva"))
        pass(3)
        b.close()
        host.loadMs = 0
        drive.onPut = { null }
        opened()
        pass(20)
        assertTrue("antes" in drive.childrenOf(Ids.root).filter { !drive.nodes.getValue(it).isNull("currentVersionId") }.map(drive::nameOf))
    }

    @Test fun `duplicados y carpetas`() = runTest {
        val dir = drive.folder(Ids.root, "Viaje")
        val old = drive.file(dir, "foto.jpg", "vieja".toByteArray())
        val e = opened()
        val one = source(10)
        val two = source(20, "otra.jpg")
        e.uploads.add(Ids.root) { Gathered(listOf(one.picked("Viaje"), two.picked("Viaje", "sub"), one.picked("Viaje")), skipped = 1) }
        pass(1)
        val q = e.uploadsUi.value.question!!
        assertTrue(q.canReplace)
        assertEquals(1, e.uploadsUi.value.skipped)
        e.uploads.answer(q.id, replace = true)
        pass(1)
        e.uploads.answer(e.uploadsUi.value.question!!.id, replace = false)
        pass(1)
        assertEquals(listOf("Viaje"), drive.childNames(Ids.root))
        assertEquals(listOf("foto (1).jpg", "foto.jpg", "sub"), drive.childNames(dir))
        assertArrayEquals(one.bytes, drive.contentOf(old))
        assertEquals(1, writes("POST /api/nodes/$old/versions"))
    }

    @Test fun `cancelar en la pregunta no sube nada`() = runTest {
        drive.file(Ids.root, "foto.jpg")
        val e = opened()
        e.upload(source(10), source(10, "otra.jpg"))
        pass(1)
        e.uploads.answer(e.uploadsUi.value.question!!.id, null)
        pass(1)
        assertEquals(0, drive.writes.size)
        assertFalse(e.uploads.busy)
    }

    @Test fun `la creacion de carpetas cortada no las duplica`() = runTest {
        val e = opened()
        drive.lose = { c -> (c == "POST /api/nodes").also { if (it) drive.offline = true } }
        e.uploads.add(Ids.root) { Gathered(listOf(source(10).picked("Viaje"))) }
        pass(60)
        assertEquals("network", e.uploadsUi.value.prepareError)
        drive.offline = false
        drive.lose = { false }
        e.uploads.retryPrepare()
        pass(60)
        assertEquals(listOf("Viaje"), drive.childNames(Ids.root))
        assertEquals(1, drive.completed)
    }

    @Test fun `la cuota se dice y se puede reintentar`() = runTest {
        val e = opened()
        drive.before = { if (it == "POST /api/files") FakeServer.error(413, "quota_exceeded") else null }
        e.upload(source(10))
        pass(1)
        assertEquals("quota_exceeded", e.item().error)
        drive.before = { null }
        e.uploads.resume(e.item().id)
        pass(1)
        assertEquals(1, drive.completed)
    }

    @Test fun `cancelar borra lo empezado`() = runTest {
        val e = opened()
        drive.onPut = {
            if (drive.received >= 4) e.uploads.cancel(e.item().id)
            null
        }
        val f = source(9 * MIB)
        e.upload(f)
        pass(10)
        assertEquals(0, e.uploadsUi.value.count)
        assertEquals(0, drive.uploads.size)
        assertEquals(0, drive.childrenOf(Ids.root).size)
        assertEquals(0, f.open)
        assertNull(host.queue)
    }

    @Test fun `cancelar mientras termina no la quita`() = runTest {
        val e = opened()
        drive.before = {
            if (it.endsWith("/complete")) e.uploads.cancel(e.item().id)
            null
        }
        e.upload(source(10))
        pass(5)
        assertEquals(1, e.uploadsUi.value.done)
        assertEquals(1, drive.childrenOf(Ids.root).size)
    }

    @Test fun `cerrar la sesion cancela en el servidor y salir sin mas no`() = runTest {
        for (forget in listOf(false, true)) {
            val e = opened()
            drive.onPut = {
                if (drive.received >= 4) drive.offline = true
                null
            }
            drive.received = 0
            e.upload(source(9 * MIB, "f$forget"))
            pass(10)
            drive.offline = false
            val before = drive.uploads.size
            e.close(forget = forget)
            pass(10)
            assertEquals(if (forget) before - 1 else before, drive.uploads.size)
            host.queue = null
        }
    }

    @Test fun `una carpeta revertida a mitad no se completa`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val e = opened()
        drive.before = {
            if (it.startsWith("POST /api/files")) drive.keyring(1, mapOf(a to 3L))
            null
        }
        drive.onPut = {
            e.refresh()
            null
        }
        e.upload(source(9 * MIB), to = a)
        pass(10)
        assertEquals("key_rollback", e.item().error)
        assertEquals(0, drive.completed)
    }

    @Test fun `una subida que devuelve otra clave o otros datos no se sigue`() = runTest {
        val e = opened()
        drive.onPut = {
            e.uploads.pause(e.item().id)
            null
        }
        e.upload(source(MIB))
        pass(5)
        drive.onPut = { null }
        val u = drive.uploads.values.single()
        val real = u.body.getString("wrappedCvk")
        val before = drive.received
        // De otra versión del mismo servidor: no se abre con su AAD.
        u.body.put("wrappedCvk", real.reversed())
        e.uploads.resume(e.item().id)
        pass(5)
        assertEquals(UploadStatus.ERROR, e.item().status)
        assertEquals(before, drive.received)
    }

    @Test fun `si rotan las claves del archivo a mitad se vuelve a empezar`() = runTest {
        val id = drive.file(Ids.root, "foto.jpg", "vieja".toByteArray())
        val e = opened()
        var rotated = false
        drive.before = {
            if (it.endsWith("/complete") && !rotated) {
                rotated = true
                drive.rotate(id)
            }
            null
        }
        val f = source(MIB)
        e.upload(f)
        pass(1)
        e.uploads.answer(e.uploadsUi.value.question!!.id, true)
        pass(60)
        assertEquals(1, e.uploadsUi.value.done)
        assertArrayEquals(f.bytes, drive.contentOf(id))
    }

    @Test fun `el limite de Android pausa y volver a la app continua`() = runTest {
        val e = opened()
        var once = false
        drive.onPut = {
            if (!once) {
                once = true
                e.halt(Explorer.TIME_LIMIT)
            }
            null
        }
        e.upload(source(MIB))
        pass(5)
        assertEquals(UploadStatus.PAUSED, e.item().status)
        assertEquals("time_limit", e.item().error)
        e.refresh()
        pass(5)
        assertEquals(UploadStatus.PAUSED, e.item().status)
        e.resumed()
        pass(5)
        assertEquals(1, drive.completed)
    }

    @Test fun `bloquear no corta y la sesion caducada si`() = runTest {
        val e = opened()
        host.locked = true
        e.upload(source(MIB, "a"))
        pass(5)
        assertEquals(1, drive.completed)
        drive.onPut = {
            drive.revoked = true
            null
        }
        val f = source(MIB, "b")
        e.upload(f)
        pass(5)
        assertEquals(1, host.lost)
        assertEquals(1, drive.completed)
        assertEquals(0, f.open)
        assertEquals(0, e.uploadsUi.value.count)
    }

    @Test fun `espera su turno con 429 sin gastar intentos`() = runTest {
        val e = opened()
        var n = 0
        drive.onPut = { if (++n <= 20) LoginResponse(429, """{"error":"upload_concurrency","retryAfter":2}""") else null }
        e.upload(source(10))
        pass(5)
        assertEquals(UploadWait.TURN, e.item().wait)
        pass(60)
        assertEquals(1, drive.completed)
    }

    @Test fun `lo compartido espera a la carpeta`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val e = opened()
        e.offer(listOf(source(10, "x", ref = null).picked()))
        e.offer(listOf(source(10, "y", ref = null).picked()))
        assertEquals(2, e.shared.value!!.size)
        e.takeShared(a)
        pass(5)
        assertEquals(listOf("x", "y"), drive.childNames(a))
        assertEquals(setOf("A"), e.browse(null, emptySetOf()).folders.map { (it.name as NodeName.Known).name }.toSet())
    }

    // --- Registro ---------------------------------------------------------------------------

    /** El proceso muere: lo único que queda es [queue]. */
    private fun TestScope.reborn(e: Explorer, queue: ByteArray?): Explorer {
        e.close()
        host.queue = queue
        drive.offline = false
        drive.lose = { false }
        drive.before = { null }
        drive.onPut = { null }
        return opened().also { pass(30) }
    }

    @Test fun `los ids estan guardados antes de crear, tambien los de otro intento`() = runTest {
        val a = opened()
        val f = source(MIB)
        val saved = ArrayList<ByteArray?>()
        drive.before = {
            if (it == "POST /api/files") saved += host.queue
            null
        }
        // El archivo cambia y se empieza con otros ids; esa segunda creación se queda sin respuesta.
        drive.onPut = {
            f.mtime = 2000
            null
        }
        drive.lose = { c -> (c == "POST /api/files" && saved.size == 2).also { if (it) drive.offline = true } }
        a.upload(f)
        pass(5)
        assertEquals(2, saved.size)
        val b = reborn(a, saved[1])
        assertEquals(0, b.uploadsUi.value.count)
        assertEquals(2, writes("POST /api/files"))
        assertEquals(1, drive.completed)
        assertArrayEquals(f.bytes, drive.contentOf(only(Ids.root)))
    }

    @Test fun `sin poder guardar la cola no se crea nada`() = runTest {
        val e = opened()
        host.queueFull = true
        e.upload(source(10))
        pass(5)
        assertEquals("queue_unsaved", e.item().error)
        assertEquals(0, drive.writes.size)
        host.queueFull = false
        e.uploads.resume(e.item().id)
        pass(20)
        assertEquals(1, drive.completed)
        assertNull(host.queue)
    }

    @Test fun `una cola que no se puede leer ni se pisa ni se da por vacia`() = runTest {
        val a = opened()
        drive.onPut = {
            a.uploads.pause(a.item().id)
            null
        }
        a.upload(source(MIB))
        pass(5)
        a.close()
        host.unreadable = true
        val b = opened()
        pass(5)
        assertNotNull(host.queue)
        assertNull(b.uploads.refs)
        host.unreadable = false
        b.refresh()
        pass(5)
        assertEquals(UploadStatus.PAUSED, b.item().status)
        assertEquals(setOf("content://foto.jpg"), b.uploads.refs)
    }

    @Test fun `lo compartido vuelve pidiendo el archivo`() = runTest {
        val a = opened()
        val f = source(9 * MIB, ref = null)
        drive.onPut = {
            if (drive.received >= 4) drive.offline = true
            null
        }
        a.upload(f)
        pass(20)
        val b = reborn(a, host.queue)
        assertEquals(UploadStatus.NEEDS_FILE, b.item().status)
        b.uploads.provide(b.item().id) { Gathered(listOf(f.picked())) }
        pass(20)
        assertEquals(9, drive.received)
        assertEquals(1, writes("POST /api/files"))
        assertArrayEquals(f.bytes, drive.contentOf(only(Ids.root)))
    }

    @Test fun `una carpeta ya creada no se vuelve a crear aunque la renombren`() = runTest {
        val e = opened()
        // La segunda carpeta falla; la primera queda hecha.
        drive.before = { if (it == "POST /api/nodes" && drive.childrenOf(Ids.root).isNotEmpty()) FakeServer.error(403, "forbidden") else null }
        e.uploads.add(Ids.root) { Gathered(listOf(source(10).picked("Viaje", "sub"))) }
        pass(5)
        assertEquals("forbidden", e.uploadsUi.value.prepareError)
        val made = only(Ids.root)
        val other = drive.folder(Ids.root, "Otro nombre")
        drive.nodes.getValue(made).put("encMeta", encodeB64Url(encryptNodeMeta(drive.nk.getValue(made), made, NodeMeta(mapOf("name" to "Playa")))))
        drive.touch(made)
        drive.before = { null }
        e.refresh()
        pass(5)
        e.uploads.retryPrepare()
        pass(20)
        assertNull(e.uploadsUi.value.prepareError)
        assertEquals(listOf("Otro nombre", "Playa"), drive.childNames(Ids.root))
        assertEquals(listOf("sub"), drive.childNames(made))
        assertEquals(emptyList<String>(), drive.childNames(other))
    }

    // --- Completar tras una espera ----------------------------------------------------------

    @Test fun `una rotacion que empieza mientras espera para completar lo impide`() = runTest {
        val a = drive.folder(Ids.root, "A")
        val e = opened()
        var tries = 0
        drive.before = {
            if (it.endsWith("/complete") && ++tries == 1) {
                drive.pending = setOf(a)
                FakeServer.error(503, "x")
            } else null
        }
        e.upload(source(10), to = a)
        pass(5)
        assertEquals("rotation_pending_owner", e.item().error)
        assertEquals(1, tries)
        assertEquals(0, drive.completed)
    }

    // --- Permisos ---------------------------------------------------------------------------

    private fun kept(s: FakeSource): Gathered {
        assertTrue(host.grants.keep(s.ref!!))
        return Gathered(listOf(s.picked()))
    }

    @Test fun `lo que no llega a la cola suelta su permiso`() = runTest {
        drive.file(Ids.root, "foto.jpg")
        val e = opened()
        val s = source(10)
        // Se cancela en la pregunta.
        e.uploads.add(Ids.root) { kept(s) }
        pass(1)
        assertEquals(setOf(s.ref), host.held)
        e.uploads.answer(e.uploadsUi.value.question!!.id, null)
        pass(1)
        assertEquals(emptySet<String>(), host.held)
        // Falla la lectura, o la comprobación de la carpeta, y se descarta.
        for (broken in listOf(true, false)) {
            val gone = drive.folder(Ids.root, "x")
            drive.purge(gone)
            e.uploads.add(gone) { kept(s).also { if (broken) throw SourceError("source_gone") } }
            pass(60)
            assertNotNull(e.uploadsUi.value.prepareError)
            assertEquals(setOf(s.ref), host.held)
            e.uploads.dropPrepare()
            pass(1)
            assertEquals(emptySet<String>(), host.held)
        }
    }

    @Test fun `al recuperar la cola se sueltan los permisos que ya no hacen falta`() = runTest {
        host.held += "content://viejo"
        opened()
        pass(5)
        assertEquals(emptySet<String>(), host.held)
    }

    @Test fun `quitar una subida suelta su permiso y el de las demas no`() = runTest {
        val e = opened()
        drive.onPut = {
            e.uploads.pauseAll("stopped")
            null
        }
        val a = source(10, "a")
        val b = source(10, "b")
        e.uploads.add(Ids.root) { kept(a) }
        e.uploads.add(Ids.root) { kept(b) }
        pass(5)
        assertEquals(setOf(a.ref, b.ref), host.held)
        e.uploads.cancel(e.uploadsUi.value.items.first { it.name == "a" }.id)
        pass(5)
        assertEquals(setOf(b.ref), host.held)
    }

    @Test fun `una app que no responde no deja la subida colgada`() = runTest {
        val e = opened(files = Dispatchers.IO)
        val closed = CountDownLatch(1)
        val stuck = object : UploadSource {
            override val ref: String? = null
            override fun info(w: Watch) = SourceInfo("x", 10, 1)
            override fun open(w: Watch): SourceReader {
                w.hold(AutoCloseable { closed.countDown() })
                closed.await()
                throw SourceError("source_gone")
            }
        }
        e.uploads.add(Ids.root) { Gathered(listOf(Picked(stuck, SourceInfo("x", 10, 1), null))) }
        // Los hilos de lectura son de verdad: se les deja un momento entre tramos.
        repeat(200) {
            Thread.sleep(5)
            pass(10)
        }
        assertEquals("source_stalled", e.item().error)
        assertTrue(closed.await(5, TimeUnit.SECONDS))
    }

    @Test fun `sin servicio pausa y volver a la app continua`() = runTest {
        val e = opened()
        var once = false
        drive.onPut = {
            if (!once) {
                once = true
                e.halt(Explorer.NO_SERVICE)
            }
            null
        }
        e.upload(source(MIB))
        pass(5)
        assertEquals("no_service", e.item().error)
        e.resumed()
        pass(5)
        assertEquals(1, drive.completed)
    }

    private fun emptySetOf(): Set<Id> = emptySet()
}
