package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.files.PhoneFiles
import io.github.marcosalcaraz.fersdrive.upload.Notice
import io.github.marcosalcaraz.fersdrive.upload.Transfers
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class TransfersTest {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun `una sola notificacion para la web y lo nativo`() {
        val t = Transfers()
        assertNull(t.notice())
        t.web("a", true, 2, 5)
        assertEquals(Notice(Notice.Kind.UPLOAD, 2, 5, percent = false), t.notice())
        t.native("b", Activity(uploading = false, downloading = true, done = 10, total = 100))
        assertEquals(Notice(Notice.Kind.BOTH, 10, 100, percent = true), t.notice())
        t.web("a", false, 0, 0)
        assertEquals(Notice.Kind.DOWNLOAD, t.notice()!!.kind)
        t.native("b", Activity(uploading = false, downloading = false, done = 0, total = 0))
        assertFalse(t.nativeActive)
        assertNull(t.notice())
    }

    @Test fun `la cola de cada cuenta va en su archivo y se borra con ella`() {
        val dir = File(tmp.root, "uploads")
        val files = AccountFiles(dir)
        val a = "a".repeat(16)
        val b = "b".repeat(16)
        assertEquals(emptySet<String>(), files.ids())
        files.save(a, byteArrayOf(1))
        files.save(b, byteArrayOf(2))
        assertArrayEquals(byteArrayOf(2), files.load(b))
        files.retain(setOf(b))
        assertNull(files.load(a))
        files.delete(b)
        assertEquals(emptySet<String>(), files.ids())
        assertThrows(IllegalArgumentException::class.java) { files.save("../x", byteArrayOf(1)) }
    }

    @Test fun `un proveedor sin acceso aleatorio se lee igual`() {
        val data = ByteArray(1000) { it.toByte() }
        var opened = 0
        val r = PhoneFiles.StreamReader(Watch()) {
            opened++
            data.inputStream()
        }
        val buf = ByteArray(100)
        r.read(500, buf, 100)
        assertArrayEquals(data.copyOfRange(500, 600), buf)
        r.read(600, buf, 50)
        assertEquals(1, opened)
        r.read(0, buf, 100)
        assertArrayEquals(data.copyOf(100), buf)
        assertEquals(2, opened)
        assertTrue(r.endsAt(1000))
        assertFalse(r.endsAt(999))
        assertEquals("source_changed", assertThrows(SourceError::class.java) { r.read(950, buf, 100) }.code)
    }

    @Test fun `nombres de archivo`() {
        assertEquals("ab.txt", PhoneFiles.cleanName("a\u0000b.txt"))
        assertEquals("archivo", PhoneFiles.cleanName(null))
        assertEquals("a (2).txt", keepBothName("a.txt", setOf("a.txt", "a (1).txt")))
        assertEquals(3, baseNameLength("a.b.txt", folder = false))
        assertEquals(5, baseNameLength(".conf", folder = false))
    }
}
