package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.CryptoTestBase
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Ids
import io.github.marcosalcaraz.fersdrive.crypto.Identity
import io.github.marcosalcaraz.fersdrive.crypto.RotationNode
import io.github.marcosalcaraz.fersdrive.crypto.RotationVersion
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.wrapNodeKey
import io.github.marcosalcaraz.fersdrive.crypto.wrapRootNodeKey
import io.github.marcosalcaraz.fersdrive.login.MemoryKeys
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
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

    /**
     * Lo que se enseña de lo ilegible antes de rotar, con 20 000 nodos en ramas de 4 000 carpetas: ni un nombre se
     * lee, y cada carpeta tiene además un archivo que hay que apartar.
     */
    @Test fun `confirmar lo ilegible no crece con la profundidad`() {
        fun build(depth: Int, files: Boolean): Pair<DriveTree, RotationPlan> {
            val mk = randomBytes(32)
            val tree = DriveTree(Ids.user, Ids.root, null, EpochFloors(FloorMarks(Ids.user.toString())))
            Identity.generate().let { tree.unlock(mk, it.enc.secretKey, 1, it.signSeed) }
            val keys = HashMap<Id, ByteArray>()
            val list = ArrayList<RotationNode>()
            val versions = ArrayList<RotationVersion>()
            fun put(id: Id, parent: Id?, folder: Boolean) {
                val nk = randomBytes(32).also { keys[id] = it }
                val wrapped = if (parent == null) wrapRootNodeKey(mk, nk, Ids.user, id) else wrapNodeKey(keys.getValue(parent), nk, id, parent, 0)
                val meta = randomBytes(80)
                tree.upsert(DriveNode(id, parent, folder, meta, wrapped, if (parent == null) WrapKind.MASTER else WrapKind.PARENT, 0, null, 0, false, false, false, 0, 0))
                if (parent != null) list += RotationNode(id, parent, 0, wrapped, meta)
            }
            put(Ids.root, null, true)
            val top = Id.random()
            put(top, Ids.root, true)
            var at = top
            for (i in 0 until (if (files) 9_999 else 19_999)) {
                val id = Id.random()
                put(id, if (i % depth == 0) top else at, true)
                at = id
                if (files) Id.random().let {
                    put(it, id, false)
                    versions += RotationVersion(Id.random(), it, randomBytes(73))
                }
            }
            tree.loadKeyring(null)
            tree.synced = true
            return tree to RotationPlan(top, Ids.root, list, versions, emptyList(), emptyList(), emptyList())
        }
        for (files in listOf(false, true)) {
            val ms = listOf(10, 4_000).associateWith { depth ->
                val (tree, plan) = build(depth, files)
                measureNanoTime {
                    val items = assertThrows(RotationBlocked::class.java) { tree.prepareRotation(plan, plan.root, emptySet()) }.items
                    assertEquals(if (files) 19_999 else 20_000, items.size)
                    // Y al aceptarla se compara entera, sin que nada sea el mismo objeto.
                    val again = assertThrows(RotationBlocked::class.java) { tree.prepareRotation(plan, plan.root, emptySet()) }.items
                    assertEquals(items, again)
                    assertEquals(depth.coerceAtMost(4_000), items.maxOf { it.path.size } - (if (files) 1 else 0))
                } / 1_000_000
            }
            assertTrue("$ms", ms.getValue(4_000) < 3 * ms.getValue(10) + 3_000)
            println("20 000 nodos ilegibles${if (files) ", la mitad apartados" else ""}, ms por profundidad: $ms")
        }
    }
}
