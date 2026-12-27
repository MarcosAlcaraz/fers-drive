package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.time.LocalDate
import java.time.LocalDateTime
import java.time.ZoneId

/** Búsqueda y recientes: los mismos casos que `searchIndex.test.ts` y `activity.test.ts`. */
@OptIn(ExperimentalCoroutinesApi::class)
class FindTest : WriteTestBase() {
    private val zone = ZoneId.of("Europe/Madrid")
    private val now = LocalDateTime.of(2026, 12, 24, 12, 0).atZone(zone).toInstant().toEpochMilli()
    private val day = 86_400_000L

    @Test fun `normalizar como la web`() {
        assertEquals("cancion nandu uber facade", normalize("Canción ÑANDÚ Über Façade"))
        assertEquals(listOf("ano", "informe"), tokenize("  Año  año AÑO\u00a0 informe "))
        assertEquals(emptyList<String>(), tokenize("   "))
        val name = "Presupuesto AÑO 2026 – año nuevo.xlsx"
        assertEquals(listOf("AÑO", "año"), highlights(name, tokenize("ano")).map { name.substring(it) })
        assertEquals(listOf("aaaa"), highlights("aaaa", listOf("aa", "a")).map { "aaaa".substring(it) })
        val emoji = "e\u0301😀Ñu"
        assertEquals(listOf("😀"), highlights(emoji, listOf("😀")).map { emoji.substring(it) })
        assertEquals(listOf("e\u0301"), highlights(emoji, listOf("e")).map { emoji.substring(it) })
        assertEquals(emptyList<IntRange>(), highlights("x", emptyList()))
    }

    @Test fun relevancia() {
        assertEquals(3, score("cancion de cuna", listOf("canci")))
        assertEquals(2, score("mi cancion", listOf("canci")))
        assertEquals(1, score("micancion", listOf("canci")))
        assertEquals(5, score("cancion de cuna", listOf("canci", "cuna")))
        assertEquals(-1, score("cancion", listOf("canci", "cuna")))
        assertEquals(1, score("a1b", listOf("b")))
        assertEquals(2, score("a_b", listOf("b")))
    }

    @Test fun `rangos de fecha`() {
        fun range(q: SearchQuery) = q.range(now, zone)
        fun start(d: LocalDate) = d.atStartOfDay(zone).toInstant().toEpochMilli()
        assertEquals(start(LocalDate.of(2026, 12, 24)), range(SearchQuery(modified = ModifiedFilter.TODAY)).first)
        assertEquals(start(LocalDate.of(2026, 1, 1)), range(SearchQuery(modified = ModifiedFilter.YEAR)).first)
        assertEquals(now - 7 * day, range(SearchQuery(modified = ModifiedFilter.WEEK)).first)
        val r = range(SearchQuery(modified = ModifiedFilter.CUSTOM, from = LocalDate.of(2026, 11, 1), to = LocalDate.of(2026, 11, 30)))
        assertEquals(start(LocalDate.of(2026, 11, 1))..start(LocalDate.of(2026, 12, 1)) - 1, r)
    }

    private fun Explorer.find(q: SearchQuery, wait: () -> Unit): List<String> {
        openSection(Section.SEARCH)
        search(q)
        wait()
        return names()
    }

    @Test fun `todas las palabras, filtros y papelera`() = runTest {
        val ana = drive.Person(Ids.user2, "ana")
        val team = drive.folder(ana.root, "Equipo")
        drive.file(team, "cancionero.pdf")
        drive.accept(ana)
        drive.share(ana, team)
        val music = drive.folder(Ids.root, "Música")
        drive.file(music, "Canción de cuna.mp3")
        drive.file(Ids.root, "Presupuesto 2026.xlsx")
        drive.folder(Ids.root, "Fotos del año")
        val old = drive.file(Ids.root, "Mi canción favorita.MP3")
        drive.nodes.getValue(old).put("updatedAt", "2020-01-01T00:00:00.000Z")
        val bin = drive.folder(Ids.root, "Vieja canción")
        drive.file(bin, "canción tirada.mp3")
        drive.touch(bin).put("trashedAt", "2026-01-01T00:00:00.000Z")
        val e = opened()
        fun find(q: SearchQuery) = e.find(q) { pass(1) }.sorted()
        assertEquals(listOf("Canción de cuna.mp3", "Mi canción favorita.MP3", "cancionero.pdf"), find(SearchQuery("CANCI")))
        assertEquals("la contiene, no empieza por ella", "Mi canción favorita.MP3", e.names().last())
        assertEquals(listOf("Canción de cuna.mp3"), find(SearchQuery("canción cuna")))
        assertEquals(listOf("Música"), e.ui.value.rows.single().where)
        assertEquals(listOf("Fotos del año"), find(SearchQuery("ano")))
        assertEquals(emptyList<String>(), find(SearchQuery("zzz")))
        assertEquals(emptyList<String>(), find(SearchQuery("  ")))
        assertEquals(listOf("cancionero.pdf"), find(SearchQuery("canc", owner = OwnerFilter.OTHERS)))
        assertEquals(listOf("cancionero.pdf"), find(SearchQuery("canc", place = PlaceFilter.SHARED)))
        assertEquals(2, find(SearchQuery("canc", owner = OwnerFilter.ME)).size)
        assertEquals(2, find(SearchQuery("canc", place = PlaceFilter.DRIVE)).size)
        assertEquals(listOf("Canción de cuna.mp3", "Mi canción favorita.MP3"), find(SearchQuery(kind = FileKind.AUDIO)))
        assertEquals(
            listOf("Mi canción favorita.MP3"),
            find(SearchQuery("canc", modified = ModifiedFilter.CUSTOM, from = LocalDate.of(2019, 12, 30), to = LocalDate.of(2020, 1, 2))),
        )
        // Solo lo que se tiró, no lo de dentro; y desde ahí no se hace nada.
        assertEquals(listOf("Vieja canción"), find(SearchQuery("canc", place = PlaceFilter.TRASH)))
        assertTrue(e.ui.value.rows.single().trashed)
    }

    @Test fun `buscar no hace ninguna peticion`() = runTest {
        val a = drive.folder(Ids.root, "Fotos")
        drive.file(a, "playa.jpg")
        val e = opened()
        drive.calls.clear()
        e.find(SearchQuery("playa")) { pass(1) }
        assertEquals(listOf("playa.jpg"), e.names())
        e.visible(e.ui.value.rows, thumbs = true)
        pass(1)
        assertEquals(emptyList<String>(), drive.calls)
    }

    @Test fun `al escribir deprisa solo vale lo ultimo`() = runTest {
        drive.file(Ids.root, "uno.txt")
        drive.file(Ids.root, "dos.txt")
        val e = opened()
        e.openSection(Section.SEARCH)
        e.search(SearchQuery("uno"))
        settle()
        e.search(SearchQuery("dos"))
        pass(1)
        assertEquals(listOf("dos.txt"), e.names())
        assertEquals(1, e.ui.value.found)
        // Al volver a entrar se empieza de cero.
        e.back()
        e.openSection(Section.SEARCH)
        settle()
        assertEquals(SearchQuery(), e.ui.value.query)
        assertEquals(emptyList<String>(), e.names())
    }

    @Test fun `con miles de resultados se ensenan los mejores`() = runTest {
        repeat(2100) { drive.folder(Ids.root, "carpeta $it") }
        val e = opened()
        e.find(SearchQuery("carpeta")) { pass(1) }
        assertEquals(2100, e.ui.value.found)
        assertEquals(2000, e.ui.value.rows.size)
        assertEquals(0, e.ui.value.unread)
    }

    // --- Recientes ------------------------------------------------------------------------------

    @Test fun `recientes por fecha, con lo abierto y lo subido, tambien al volver a entrar`() = runTest {
        val a = drive.file(Ids.root, "a.txt")
        drive.nodes.getValue(a).put("updatedAt", "2020-01-01T00:00:00.000Z")
        val b = drive.file(Ids.root, "b.txt")
        drive.nodes.getValue(b).put("updatedAt", "2021-01-01T00:00:00.000Z")
        val t = drive.file(Ids.root, "tirado.txt")
        drive.touch(t).put("trashedAt", "2026-01-01T00:00:00.000Z")
        drive.folder(Ids.root, "Carpeta")
        var e = opened()
        e.openSection(Section.RECENT)
        settle()
        assertEquals(listOf("b.txt", "a.txt"), e.names())
        assertEquals(Bucket.EARLIER, e.ui.value.rows[0].bucket)
        e.save(a, "a.txt", SaveMode.DOWNLOAD)
        pass(2)
        assertEquals(listOf("a.txt", "b.txt"), e.names())
        assertEquals(Bucket.TODAY, e.ui.value.rows[0].bucket)
        e.close()
        assertFalse("a.txt" in String(host.recents!!, Charsets.ISO_8859_1) || a.toString() in String(host.recents!!, Charsets.ISO_8859_1))
        e = opened()
        e.openSection(Section.RECENT)
        settle()
        assertEquals(listOf("a.txt", "b.txt"), e.names())
        // De otra cuenta, o dañados: se empieza de cero.
        e.close()
        host.recents = ByteArray(80)
        e = opened()
        e.openSection(Section.RECENT)
        settle()
        assertEquals(listOf("b.txt", "a.txt"), e.names())
    }

    @Test fun `registro acotado que ignora lo mal formado`() {
        val r = Recents()
        val ids = List(Recents.MAX + 10) { Id.random() }
        ids.forEachIndexed { i, id -> r.record(id, Recents.Kind.OPEN, i.toLong()) }
        val saved = r.save()
        assertEquals(Recents.MAX, (saved["events"] as List<*>).size)
        val good = Id.random()
        val back = Recents()
        back.load(mapOf("v" to 1L, "events" to listOf(listOf(good.toString(), 5L, "open"), listOf("x", 5L, "open"), listOf(good.toString(), "n", "open"), 3L, null)))
        assertEquals(listOf(listOf(good.toString(), 5L, "open")), back.save()["events"])
        back.load(saved)
        assertEquals(Recents.MAX, (back.save()["events"] as List<*>).size)
        back.load(null)
        assertTrue(back.retain { false })
        assertEquals(emptyList<Any>(), back.save()["events"])
    }

    @Test fun `grupos por fecha`() {
        fun bucket(at: Long) = Recents.bucket(at, now, zone)
        assertEquals(Bucket.TODAY, bucket(now - 11 * 3_600_000))
        assertEquals(Bucket.WEEK, bucket(now - 13 * 3_600_000))
        assertEquals(Bucket.MONTH, bucket(now - 8 * day))
        assertEquals(Bucket.EARLIER, bucket(now - 40 * day))
    }

    @Test fun `el ajuste solo sigue apagado para quien lo apago`() {
        assertTrue(io.github.marcosalcaraz.fersdrive.settings.Settings.nativeExplorer(null))
        assertTrue(io.github.marcosalcaraz.fersdrive.settings.Settings.nativeExplorer(true))
        assertFalse(io.github.marcosalcaraz.fersdrive.settings.Settings.nativeExplorer(false))
        // Antes de leerlos no se enseña: quien lo apagó no debe verlo ni un momento.
        assertFalse(io.github.marcosalcaraz.fersdrive.settings.Settings().nativeExplorer)
    }

    @Test fun `lo abierto antes de leer el registro tambien se guarda`() = runTest {
        val old = drive.file(Ids.root, "viejo.txt")
        val f = drive.file(Ids.root, "nuevo.txt")
        for (id in listOf(old, f)) drive.nodes.getValue(id).put("updatedAt", "2020-01-01T00:00:00.000Z")
        var e = opened()
        e.opened(old)
        pass(2)
        e.close()
        // Con la copia a la vista y la sincronización sin llegar.
        drive.onCall = { if (it.startsWith("/api/sync")) throw java.io.IOException("cut") else null }
        e = opened()
        e.opened(f)
        pass(5)
        drive.onCall = { null }
        e.refresh()
        pass(5)
        e.close()
        e = opened()
        e.openSection(Section.RECENT)
        settle()
        assertEquals(listOf("nuevo.txt", "viejo.txt"), e.names())
        assertTrue(e.ui.value.rows.all { it.bucket == Bucket.TODAY })
    }

    @Test fun `la web elegida en una cuenta se recuerda, y el ajuste manda`() {
        val a = io.github.marcosalcaraz.fersdrive.account.Account(id = "ab".repeat(16), origin = "https://x.example", label = "x", createdAt = 1, lastUsedAt = 1)
        fun back(b: io.github.marcosalcaraz.fersdrive.account.Account) = io.github.marcosalcaraz.fersdrive.account.Account.fromJson(b.toJson())!!
        val on = io.github.marcosalcaraz.fersdrive.settings.Settings(nativeExplorer = true)
        assertTrue(on.explores(back(a)))
        assertFalse(on.explores(back(a.copy(web = true))))
        assertFalse(on.copy(nativeExplorer = false).explores(back(a)))
        // Las cuentas de antes no lo llevan.
        assertFalse(io.github.marcosalcaraz.fersdrive.account.Account.fromJson(a.toJson().apply { remove("web") })!!.web)
    }
}
