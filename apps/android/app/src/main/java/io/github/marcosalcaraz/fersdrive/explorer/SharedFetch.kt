package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.withContext
import java.util.concurrent.atomic.AtomicInteger

/** Una descarga de los árboles recibidos, con topes para todos juntos. */
internal class SharedFetch(private val api: DriveApi, private val io: CoroutineDispatcher) {
    private val pages = AtomicInteger()
    private val nodes = AtomicInteger()

    suspend fun trees(grants: List<Received>): List<Pair<Received, List<DriveNode>>> =
        grants.chunked(AT_ONCE).flatMap { some ->
            coroutineScope { some.map { g -> async { tree(g)?.let { g to it } } }.awaitAll() }.filterNotNull()
        }

    /** null si lo dejaron de compartir mientras tanto. */
    private suspend fun tree(g: Received): List<DriveNode>? {
        val out = ArrayList<DriveNode>()
        var after: Id? = null
        while (true) {
            if (pages.incrementAndGet() > MAX_PAGES) throw LoginError("too_many_shared")
            val (page, more) = try {
                withContext(io) { api.receivedNodes(g.id, after) }
            } catch (e: LoginError) {
                if (e.status == 404) return null
                throw e
            }
            // Un elemento puede venir en varios grants: esto acota la bajada; el árbol, lo que queda.
            if (nodes.addAndGet(page.size) > 2 * DriveTree.MAX_NODES) throw LoginError("too_many_shared")
            out += page
            if (!more || page.isEmpty()) return out
            val last = page.last().id
            // Un cursor que no avanza no acabaría nunca.
            if (after != null && last.toString() <= after.toString()) throw LoginError("bad_response")
            after = last
        }
    }

    private companion object {
        const val AT_ONCE = 4
        const val MAX_PAGES = 2000
    }
}
