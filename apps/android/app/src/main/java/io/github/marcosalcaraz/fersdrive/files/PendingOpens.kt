package io.github.marcosalcaraz.fersdrive.files

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch

/**
 * Archivos descifrados que esperan al desbloqueo para «Abrir con» o «Enviar». Cada uno es de la sesión
 * que lo guardó: si se cierra o cambia, no se abre y se borra. Todo desde el hilo principal.
 */
class PendingOpens(
    private val scope: CoroutineScope,
    private val locked: StateFlow<Boolean>,
    /** Sesión actual de una cuenta; null si no hay, o si la cuenta ya no existe. */
    private val sessionOf: (accountId: String) -> String?,
) {
    private class Waiting(val account: String, val session: String, val discard: () -> Unit) {
        lateinit var job: Job
    }

    private val waiting = ArrayList<Waiting>()

    /** Llama a [open] en cuanto se pueda, o a [discard] si esa sesión ya no está. */
    fun add(account: String, session: String?, discard: () -> Unit, open: () -> Unit) {
        if (session == null || sessionOf(account) != session) return discard()
        if (!locked.value) return open()
        val w = Waiting(account, session, discard)
        waiting += w
        w.job = scope.launch {
            locked.first { !it }
            // Quitado mientras tanto: `drop` ya lo borró.
            if (!waiting.remove(w)) return@launch
            if (sessionOf(account) == session) open() else discard()
        }
    }

    /** La sesión de la cuenta pudo cambiar. */
    fun check(account: String) = drop { it.account == account && sessionOf(account) != it.session }

    /** Sesión cerrada o cuenta quitada. */
    fun cancel(account: String) = drop { it.account == account }

    private fun drop(which: (Waiting) -> Boolean) {
        val gone = waiting.filter(which)
        waiting.removeAll(gone.toSet())
        gone.forEach {
            it.job.cancel()
            it.discard()
        }
    }
}
