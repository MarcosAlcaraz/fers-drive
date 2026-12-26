package io.github.marcosalcaraz.fersdrive.web

import android.content.Context
import android.content.MutableContextWrapper
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.account.Account

/**
 * WebViews vivos, como mucho [MAX_LIVE] (LRU). Cambiar a una cuenta con WebView vivo es
 * instantáneo; las demás se recrean al volver (su sesión sigue en su perfil). Nunca se expulsa la
 * cuenta activa ni una con una subida o un alta en curso.
 */
class WebViewPool(private val controller: AppController) {
    companion object {
        const val MAX_LIVE = 3
    }

    private val live = LinkedHashMap<String, AccountSession>(8, 0.75f, true)
    private var baseContext: Context = controller.app

    fun get(id: String): AccountSession? = live[id]

    fun all(): Collection<AccountSession> = live.values

    fun obtain(account: Account): AccountSession {
        live[account.id]?.let { return it }
        val session = AccountSession(controller, account, MutableContextWrapper(baseContext))
        live[account.id] = session
        trim(account.id)
        return session
    }

    private fun trim(keep: String) {
        while (live.size > MAX_LIVE) {
            val victim = live.entries.firstOrNull { it.key != keep && !it.value.uploading && !it.value.creatingAccount } ?: return
            live.remove(victim.key)
            victim.value.destroy()
        }
    }

    fun remove(id: String) {
        live.remove(id)?.destroy()
    }

    /** La actividad nueva pasa a ser el contexto de los WebViews (diálogos, selectores). */
    fun attach(context: Context) {
        baseContext = context
        live.values.forEach { it.context.baseContext = context }
    }

    fun detach(context: Context) {
        if (baseContext !== context) return
        baseContext = controller.app
        live.values.forEach { it.context.baseContext = controller.app }
    }
}
