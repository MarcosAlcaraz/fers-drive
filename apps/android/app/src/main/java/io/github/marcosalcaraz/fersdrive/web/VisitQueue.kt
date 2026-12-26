package io.github.marcosalcaraz.fersdrive.web

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch

/**
 * Ruta que espera a que la web esté lista. Recargar una página que ya está en marcha cortaría lo que
 * esté subiendo; si no avisa a tiempo, [fallback] decide. Solo cuenta la última pedida.
 */
class VisitQueue(private val scope: CoroutineScope, private val go: (String) -> Unit, private val fallback: (String) -> Unit) {
    private var path: String? = null
    private var timeout: Job? = null

    fun add(next: String) {
        cancel()
        path = next
        timeout = scope.launch {
            delay(TIMEOUT_MS)
            take()?.let(fallback)
        }
    }

    fun onReady() {
        val p = take() ?: return
        timeout?.cancel()
        go(p)
    }

    fun cancel() {
        path = null
        timeout?.cancel()
    }

    private fun take() = path.also { path = null }

    companion object {
        const val TIMEOUT_MS = 8_000L
    }
}
