package io.github.marcosalcaraz.fersdrive.account

import android.annotation.SuppressLint
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.Screen
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.explorer.Explorer
import io.github.marcosalcaraz.fersdrive.explorer.Step
import io.github.marcosalcaraz.fersdrive.login.CookieJar
import io.github.marcosalcaraz.fersdrive.login.KeyVault
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginHttp
import io.github.marcosalcaraz.fersdrive.login.SettingsCookies
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * Los ajustes de cada cuenta con el explorador abierto: nacen con él, usan su sesión y se cierran con él.
 * Solo hilo principal.
 */
class AccountPanels(private val controller: AppController, private val vault: KeyVault, private val vaultIo: CoroutineDispatcher) {
    private class Entry(val explorer: Explorer, val panel: AccountPanel)

    private val live = HashMap<String, Entry>()
    private val _open = MutableStateFlow<Map<String, AccountPanel>>(emptyMap())
    val open = _open.asStateFlow()

    private val store = DoubtStore(File(controller.app.filesDir, "doubts"))
    private val _doubts = MutableStateFlow<Map<String, Doubt>>(emptyMap())

    /** Cambios de claves de cada cuenta cuyo resultado no se sabe; también sin sesión. */
    val doubts = _doubts.asStateFlow()

    init {
        controller.scope.launch {
            controller.loaded.first { it }
            _doubts.value = withContext(vaultIo) {
                val ids = controller.accounts.value.map { it.id }.toSet()
                store.retain(ids)
                store.load(ids)
            }
            controller.explorers.open.collect(::sync)
        }
    }

    private fun sync(explorers: Map<String, Explorer>) {
        for ((id, e) in live.toMap()) if (explorers[id] !== e.explorer) {
            live.remove(id)
            e.panel.close()
        }
        for ((id, explorer) in explorers) {
            if (id in live) continue
            val account = controller.account(id) ?: continue
            val cookies = controller.cookies(account).getCookie(account.origin)
            // Si la sesión acaba de cambiar, el explorador también lo hará.
            if (CookieJar.sessionOf(cookies) != explorer.session) continue
            val panel = AccountPanel(
                Host(account, explorer.session),
                LoginHttp(account.origin, controller.userAgent, SettingsCookies(cookies)),
                controller.scope,
                Dispatchers.IO,
            )
            live[id] = Entry(explorer, panel)
            controller.scope.launch {
                explorer.ui.first { it.open || it.step == Step.ENDED }
                if (live[id]?.panel === panel) panel.start()
            }
        }
        _open.value = live.mapValues { it.value.panel }
    }

    /** Nada queda a medias en las pantallas; en la cuenta [except], sí. */
    fun hide(except: String? = null) = live.forEach { (id, e) -> if (id != except) e.panel.hide() }

    fun remove(id: String) {
        _doubts.value -= id
        // Si no se pudo, se vuelve a intentar al arrancar (`retain`).
        controller.scope.launch(vaultIo) {
            try {
                store.save(id, Doubt())
            } catch (_: LoginError) {
            }
        }
    }

    private inner class Host(private val account: Account, private val session: String) : PanelHost {
        private val bound = SessionBound(session, { controller.sessionOf(account.id) }) {
            controller.activeId.value == account.id && controller.screen.value == Screen.ACCOUNT
        }

        override fun openKeys(userId: Id, sessionSecret: ByteArray) = vault.open(account.id, account.origin, userId, sessionSecret)
        override val canScorePasswords get() = controller.strength.supported
        override suspend fun scorePassword(password: String, inputs: List<String>) = controller.strength.score(password, inputs)
        override fun closeMeter() = controller.closeMeter()

        override val doubt get() = _doubts.value[account.id] ?: Doubt()
        override suspend fun saveDoubt(doubt: Doubt) {
            // La cuenta pudo quitarse mientras respondía el servidor.
            if (controller.account(account.id) == null) throw LoginError("interrupted")
            // Primero en disco: lo que no quede escrito no cuenta.
            withContext(vaultIo) { store.save(account.id, doubt) }
            _doubts.value = if (doubt.any) _doubts.value + (account.id to doubt) else _doubts.value - account.id
        }

        @SuppressLint("RequiresFeature") // `cookies` solo usa perfiles si los hay.
        override fun deviceCookie(setCookie: String) {
            bound.run { controller.cookies(account).setCookie(account.origin, setCookie) }
        }

        override fun accountChanged() {
            // Recargarla cortaría una subida suya: entonces se queda con lo de antes hasta la próxima.
            bound.run {
                controller.pool.get(account.id)?.takeIf { !it.uploading && controller.explorers.shown(account.id) != null }?.webView?.reload()
            }
        }

        override fun sessionLost() {
            if (!bound.run { controller.dropSession(account) }) controller.explorers.ensure()
        }

        override fun signedOut(everywhere: Boolean) {
            val done = bound.run {
                bound.navigate { controller.show(Screen.WEB) }
                controller.clearCookie(account)
                controller.dropSession(account)
            }
            if (done) controller.toast(controller.app.getString(if (everywhere) R.string.sessions_all_closed else R.string.sessions_left_here))
        }

        override suspend fun clearLocalData(user: Id): Boolean {
            controller.explorers.clearCopies(account.id)
            return bound.current && controller.pool.get(account.id)?.clearWebCopies(user) == true
        }

        override suspend fun forgetMarks(user: Id): Boolean {
            // La web, antes: si no se puede, se dice y no se queda a medias.
            val root = controller.explorers.open.value[account.id]?.rootId ?: return false
            if (!bound.current || controller.pool.get(account.id)?.forgetWebMarks(user, root) != true) return false
            controller.explorers.forgetFloors(account.id)
            return true
        }
    }
}
