package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext

/**
 * Una descarga de los árboles recibidos, con topes para todos juntos: [room] elementos distintos en memoria,
 * y páginas y elementos bajados en total. Si no caben, se queda fuera el más grande, no los demás.
 * Todo salvo las peticiones, en el hilo de quien llama.
 */
internal class SharedFetch(private val api: DriveApi, private val io: CoroutineDispatcher, private val room: Int) {
    /** [lists]: un grant que ya viene entero dentro de otro va sin nodos propios. [left]: los que no caben. */
    class Result(val lists: List<Pair<Received, List<DriveNode>>>, val left: List<Received>)

    private class Load(val grant: Received) {
        val nodes = ArrayList<DriveNode>()

        /** Raíces de otros grants que llegaron en esta lista. */
        val covers = HashSet<Id>()
        var gone = false
    }

    /** El mismo elemento en varias listas se guarda una vez. */
    private class Held(val node: DriveNode) {
        var uses = 0
    }
    private val held = HashMap<Id, Held>()
    private var kept = 0
    private var pages = 0
    private var work = 0
    private val loads = LinkedHashMap<Id, Load>()
    private val left = ArrayList<Received>()
    private var nested = emptySet<Id>()

    suspend fun trees(grants: List<Received>): Result {
        // `nested` lo dice el servidor, pero solo ahorra trabajo: si el de fuera no lo trae, se pide.
        val (inner, outer) = grants.partition { it.nested }
        nested = inner.mapTo(HashSet()) { it.node }
        load(outer)
        fun covered(g: Received) = loads.values.any { g.node in it.covers && it.grant.owner.id == g.owner.id }
        while (true) {
            // Quitar uno grande puede dejar sin cubrir a los de dentro.
            val missing = inner.filter { it.id !in loads && !covered(it) }.take(AT_ONCE)
            if (missing.isEmpty()) break
            load(missing)
        }
        val lists = grants.mapNotNull { g ->
            val load = loads[g.id]
            if (load != null && !load.gone) g to load.nodes
            else if (load == null && covered(g)) g to emptyList<DriveNode>()
            else null
        }
        return Result(lists, left)
    }

    private suspend fun load(grants: List<Received>) = grants.chunked(AT_ONCE).forEach { some ->
        coroutineScope { some.map { g -> async { fetch(Load(g).also { loads[g.id] = it }) } }.awaitAll() }
    }

    private suspend fun fetch(l: Load) {
        var after: Id? = null
        var asked = 0
        while (!l.gone) {
            if (++asked > MAX_PAGES_EACH || ++pages > MAX_PAGES || work >= MAX_WORK) return leave(l)
            val (page, more) = try {
                withContext(io) { api.receivedNodes(l.grant.id, after) }
            } catch (e: LoginError) {
                // Lo dejaron de compartir mientras tanto.
                if (e.status == 404) return release(l)
                throw e
            }
            work += page.size
            if (l.gone) return
            page.forEach { keep(l, it) }
            while (kept > room) leave(loads.values.filter { !it.gone }.maxBy { it.nodes.size })
            if (!more || page.isEmpty()) return
            val last = page.last().id
            // Un cursor que no avanza no acabaría nunca.
            if (after != null && last.toString() <= after.toString()) throw LoginError("bad_response")
            after = last
        }
    }

    private fun keep(l: Load, n: DriveNode) {
        val known = held[n.id]
        val h = known ?: Held(n).also { held[n.id] = it }
        if (known == null) kept++
        if (h.node.same(n)) {
            h.uses++
            l.nodes += h.node
        } else {
            // Otra versión del mismo: cuenta como uno más.
            kept++
            l.nodes += n
        }
        if (n.id in nested) l.covers += n.id
    }

    private fun leave(l: Load) {
        if (l.gone) return
        left += l.grant
        release(l)
    }

    private fun release(l: Load) {
        l.gone = true
        for (n in l.nodes) {
            val h = held[n.id]
            if (h?.node !== n) kept--
            else if (--h.uses == 0) {
                held.remove(n.id)
                kept--
            }
        }
        l.nodes.clear()
        l.nodes.trimToSize()
        l.covers.clear()
    }

    private companion object {
        const val AT_ONCE = 4
        const val MAX_PAGES = 2000

        /** Uno solo que llegue en migajas no gasta las de los demás. */
        const val MAX_PAGES_EACH = 2 * DriveTree.MAX_NODES / DriveApi.PAGE
        const val MAX_WORK = 5 * DriveTree.MAX_NODES
    }
}
