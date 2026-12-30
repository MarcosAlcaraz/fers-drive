package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.ui.formatBytes
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Locale

class RowsTest {
    @Suppress("UNCHECKED_CAST")
    internal fun row(name: String?, folder: Boolean = false, size: Long = 0, at: Long = 0) = Row(
        Id.random(), folder, name?.let(NodeName::Known) ?: NodeName.Unreadable, FileKind.GENERIC, if (folder) null else size, at,
        starred = false, shared = false, parent = null, foreign = false, owner = null, canWrite = true, canStructure = true, trashed = false,
        where = null, bucket = null, version = null, sortKey = name as Comparable<Any>?, path = null,
    )

    private fun order(rows: List<Row>, sort: Sort) = rows.sortedWith(sort.comparator()).map { (it.name as? NodeName.Known)?.name ?: "?" }

    @Test fun `solo lo importado sin aceptar se abre en la web`() {
        fun sealed(received: Boolean, trashed: Boolean = false) = Row(
            Id.random(), false, NodeName.Sealed, FileKind.GENERIC, 1, 1,
            starred = false, shared = false, parent = null, foreign = false, owner = null, canWrite = true, canStructure = true, trashed = trashed,
            where = null, bucket = null, version = null, sortKey = null, path = null, received = received,
        )
        assertFalse(row("a.txt").inWeb)
        assertFalse(row(null).inWeb)
        assertTrue(sealed(received = false).inWeb)
        assertFalse(sealed(received = false, trashed = true).inWeb)
        assertFalse("una solicitud se acepta aquí", sealed(received = true).inWeb)
    }

    @Test fun `orden como en la web`() {
        val rows = listOf(row("b", size = 1, at = 3), row("a", size = 5, at = 1), row(null, size = 9, at = 9), row("z", true), row("y", true, at = 2))
        assertEquals(listOf("y", "z", "?", "a", "b"), order(rows, Sort()))
        assertEquals(listOf("z", "y", "b", "a", "?"), order(rows, Sort(SortKey.NAME, false)))
        // Las carpetas no tienen tamaño: entre ellas, por nombre.
        assertEquals(listOf("z", "y", "?", "a", "b"), order(rows, Sort(SortKey.SIZE, false)))
        assertEquals(listOf("z", "y", "a", "b", "?"), order(rows, Sort(SortKey.MODIFIED, true)))
    }

    @Test fun `la columna activa invierte y otra empieza por lo natural`() {
        assertEquals(Sort(SortKey.NAME, false), Sort().next(SortKey.NAME))
        assertEquals(Sort(SortKey.SIZE, false), Sort().next(SortKey.SIZE))
        assertEquals(Sort(SortKey.NAME, true), Sort(SortKey.SIZE, true).next(SortKey.NAME))
    }

    @Test fun `tipo por extension y despues por mime`() {
        assertEquals(FileKind.FOLDER, FileKind.of(true, "x.pdf", null))
        assertEquals(FileKind.IMAGE, FileKind.of(false, "Foto.JPG", null))
        assertEquals(FileKind.PDF, FileKind.of(false, "a.pdf", "image/png"))
        assertEquals(FileKind.VIDEO, FileKind.of(false, "sin extension", "video/mp4"))
        assertEquals(FileKind.GENERIC, FileKind.of(false, ".env", null))
        assertEquals(FileKind.GENERIC, FileKind.of(false, null, null))
    }

    @Test fun `tamano aproximado`() {
        assertEquals(10, DriveApi.estimatePlainSize(64 + 10 + 28))
        assertEquals(0, DriveApi.estimatePlainSize(0))
    }

    @Test fun `el orden guardado se lee igual`() {
        for (k in SortKey.entries) for (up in listOf(true, false)) assertEquals(Sort(k, up), Sort.parse(Sort(k, up).toString()))
        assertEquals(Sort(), Sort.parse(null))
        assertEquals(Sort(), Sort.parse("OTRO:false"))
    }

    @Test fun `tamanos como en la web`() {
        val es = Locale.forLanguageTag("es")
        assertEquals("512 B", formatBytes(512, es))
        assertEquals("1.5 KB", formatBytes(1536, Locale.ENGLISH))
        assertEquals("1,5 KB", formatBytes(1536, es))
        assertEquals("5 GB", formatBytes(5_000_000_000, Locale.ENGLISH))
        assertEquals("20 GB", formatBytes(20_000_000_000, es))
    }
}
