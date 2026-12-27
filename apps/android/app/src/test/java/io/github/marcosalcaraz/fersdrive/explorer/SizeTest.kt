package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.login.MemoryKeys
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.time.ZoneId
import kotlin.system.measureNanoTime

/** 100 000 elementos: abrir desde la copia y buscar. Los topes son holgados; los tiempos se imprimen. */
class SizeTest : CryptoTestBase() {
    @get:Rule val tmp = TemporaryFolder()

    @Test fun `cien mil elementos`() = measure(deep = false)

    /** Las carpetas, unas dentro de otras: la cadena de cada nombre no se recorre entera cada vez. */
    @Test fun `cien mil elementos muy hondos`() = measure(deep = true)

    private fun measure(deep: Boolean) {
        val folders = List(1000) { Id.random() }
        val nodes = List(DriveTree.MAX_NODES.coerceAtMost(100_000) - 1) { i ->
            val folder = i < folders.size
            val id = if (folder) folders[i] else Id.random()
            val parent = if (folder) folders.getOrNull(i - 1)?.takeIf { deep } ?: Ids.root else folders[i % folders.size]
            DriveNode(id, parent, folder, randomBytes(120), randomBytes(73), WrapKind.PARENT, 0, if (folder) null else Id.random(), 5000, false, false, false, i.toLong(), i.toLong()) to
                "Documento de prueba número $i – año ${2000 + i % 27}.pdf"
        }
        val root = DriveNode(Ids.root, null, true, randomBytes(120), randomBytes(73), WrapKind.MASTER, 0, null, 0, false, false, false, 0, 0)
        val account = "ab".repeat(16)
        val cache = TreeCache(AccountFiles(tmp.root), MemoryKeys())
        val times = LinkedHashMap<String, Long>()
        fun <T> time(what: String, block: () -> T): T {
            var out: T? = null
            times[what] = measureNanoTime { out = block() } / 1_000_000
            return out!!
        }
        val g = cache.open(account)
        time("guardar") { cache.save(account, g, "o", "s", Snapshot(Ids.user, Ids.root, 1, nodes + (root to null), emptyList())) }
        repeat(2) { round ->
            val tree = time("abrir desde la copia (${round + 1})") {
                val s = cache.load(account, g, "o", "s")!!
                DriveTree(s.userId, s.rootId, null, EpochFloors(FloorMarks(Ids.user.toString()))).apply {
                    restore(s)
                    assertEquals(if (deep) 1 else 1000, childrenOf(Ids.root).size)
                }
            }
            assertEquals(100_000, tree.size)
            for (q in listOf("primera", "año 2005", "numero 777", "nada de nada")) time("buscar «$q» (${round + 1})") {
                val pass = SearchPass(tree, SearchQuery(q.replace("primera", "documento")), 1, ZoneId.of("UTC"), emptyMap())
                pass.scan(tree.all())
                pass.best()
                assertEquals(0, pass.unread)
            }
        }
        println("100 000 nodos${if (deep) " hondos" else ""}, archivo de ${tmp.root.listFiles()!!.single().length() / 1024} KiB, ms: $times")
        assertTrue("$times", times.values.all { it < 15_000 })
    }
}
