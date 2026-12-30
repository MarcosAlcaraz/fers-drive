package io.github.marcosalcaraz.fersdrive.account

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.login.AccountKeys
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginTransport
import io.github.marcosalcaraz.fersdrive.login.NativeLogin
import io.github.marcosalcaraz.fersdrive.login.ShownKey
import io.github.marcosalcaraz.fersdrive.login.TotpSecret
import io.github.marcosalcaraz.fersdrive.login.UNKNOWN_OUTCOME
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.IOException

/** Lo que los ajustes de una cuenta necesitan de la app. Salvo que se diga, desde el hilo principal. */
interface PanelHost {
    /** Claves guardadas en el teléfono, o null. Bloquea: fuera del hilo principal. */
    fun openKeys(userId: Id, sessionSecret: ByteArray): AccountKeys?

    /** El teléfono puede medir una contraseña nueva con la regla de la web. */
    val canScorePasswords: Boolean
    suspend fun scorePassword(password: String, inputs: List<String>): Int?

    /** Ya no se va a medir ninguna. */
    fun closeMeter()

    /** Lo que quedó en duda, y cómo cambia. [saveDoubt] vuelve cuando está en disco. */
    val doubt: Doubt
    suspend fun saveDoubt(doubt: Doubt)

    /** El servidor renovó la cookie de dispositivo conocido. */
    fun deviceCookie(setCookie: String)

    /** Cambió algo que la web de debajo tiene cargado. */
    fun accountChanged()

    /** El servidor ya no acepta la sesión. */
    fun sessionLost()

    /** Sesión cerrada en todos los dispositivos, también en este. */
    fun signedOut()

    /** Borra del teléfono lo que solo sirve para ver más deprisa. */
    suspend fun clearLocalData()

    /** Olvida suelos y contadores de esta cuenta, y vuelve a abrirla. */
    fun forgetMarks()
}

enum class Page { INDEX, PASSWORD, TOTP, RECOVERY, SESSIONS, DATA, ABOUT }

/** Resultado de algo, para decirlo. */
enum class Done {
    PASSWORD_CHANGED, PASSWORD_UNCHANGED, KEY_SAVED, KEY_DISCARDED,
    TOTP_ON, TOTP_OFF, TOTP_DISCARDED, SESSIONS_CLOSED, DATA_CLEARED,
}

data class PanelUi(
    val page: Page = Page.INDEX,
    val busy: Boolean = false,
    /** Pidiendo los datos de la cuenta; se puede ir de una página a otra. */
    val loading: Boolean = false,
    val me: Me? = null,
    val brand: String = "",
    val error: LoginError? = null,
    val done: Done? = null,
    /** Contraseña que quedó tras un cambio en duda; se ve también fuera de los ajustes. */
    val settled: Done? = null,
    val doubt: Doubt = Doubt(),
    /** Clave de recuperación nueva, a la vista y sin enviar. */
    val key: ShownKey? = null,
    /** Clave ya confirmada cuyo envío quedó en duda: se puede repetir. */
    val canResend: Boolean = false,
    val totp: TotpSecret? = null,
    val sessions: List<DeviceSession>? = null,
    val about: ServerAbout? = null,
    /** Cambia cuando los campos de contraseña ya no hacen falta. */
    val form: Int = 0,
)

/**
 * Ajustes de una cuenta con la sesión de su explorador. Solo hilo principal; la red y Argon2id van a [io].
 * Una operación a la vez. Las contraseñas llegan, se derivan y no se guardan; lo derivado se borra al
 * terminar, y lo que está a medias en la pantalla, al salir de ella, bloquear o perder la sesión.
 */
class AccountPanel(
    private val host: PanelHost,
    transport: LoginTransport,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val now: () -> Long,
) {
    private val api = AccountApi(transport)
    private val _ui = MutableStateFlow(PanelUi(doubt = host.doubt))
    val ui: StateFlow<PanelUi> = _ui.asStateFlow()

    private var closed = false
    private var loading: Job? = null

    /** Se salió de la pantalla con una operación en marcha: al acabar no queda nada suyo. */
    private var left = false
    private var password: PasswordChange? = null
    private var recovery: RecoveryChange? = null

    /** La clave que se está enviando, por si aún se está guardando el kit. */
    private var confirmed: ShownKey? = null

    private fun set(change: PanelUi.() -> PanelUi) {
        _ui.value = _ui.value.change()
    }

    /**
     * Ejecuta [block] si no hay otra cosa en marcha. Un 401 por la sesión la da por perdida; lo demás se
     * enseña. [after] corre siempre al final.
     */
    private fun run(after: () -> Unit = {}, block: suspend () -> Unit) {
        if (closed || _ui.value.busy) return
        left = false
        set { copy(busy = true, error = null, done = null) }
        scope.launch {
            var error: LoginError? = null
            try {
                loading?.join()
                block()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = errorOf(e)
            }
            after()
            if (left) dropSecrets()
            if (closed) return@launch
            set { copy(busy = false, error = error) }
            if (error?.code == "unauthorized") host.sessionLost()
        }
    }

    private suspend fun <T> net(block: () -> T): T = withContext(io) { block() }

    // --- Pantalla --------------------------------------------------------------------------

    /** Con el explorador ya abierto: avisos de la cuenta y lo que quedara en duda. */
    fun start() {
        if (closed || loading?.isActive == true) return
        set { copy(loading = true, error = null) }
        loading = scope.launch {
            var error: LoginError? = null
            try {
                val (me, brand) = net { api.me() to api.brandName() }
                set { copy(me = me, brand = brand) }
                settle()
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                error = errorOf(e)
            }
            if (closed) return@launch
            set { copy(loading = false, error = error ?: this.error) }
            if (error?.code == "unauthorized") host.sessionLost()
        }
    }

    fun open(page: Page) {
        if (closed || _ui.value.busy) return
        leavePage()
        set { copy(page = page, error = null, done = null) }
        when (page) {
            Page.SESSIONS -> refresh()
            Page.ABOUT -> if (_ui.value.about == null) refresh()
            else -> if (_ui.value.me == null) start()
        }
    }

    /** Vuelve a pedir lo que enseña la página. */
    fun refresh() {
        when (_ui.value.page) {
            Page.SESSIONS -> run { loadSessions() }
            Page.ABOUT -> run { net { api.about() }.let { set { copy(about = it) } } }
            else -> start()
        }
    }

    /** true si atrás se atiende aquí. Con algo en marcha no se sale de su página. */
    fun back(): Boolean {
        val at = _ui.value
        if (at.page == Page.INDEX) return false
        if (at.busy) return true
        leavePage()
        set { copy(page = Page.INDEX, error = null) }
        return true
    }

    /** La pantalla deja de verse (atrás, bloqueo, otra cuenta). */
    fun hide() {
        if (_ui.value.busy) {
            left = true
            dropShown()
        } else {
            leavePage()
        }
        host.closeMeter()
    }

    private fun leavePage() {
        dropShown()
        dropSecrets()
        if (_ui.value.page == Page.PASSWORD) host.closeMeter()
    }

    /** Lo que se estaba enseñando y aún no se ha enviado: ya no vale, y se dice. */
    private fun dropShown() {
        val key = _ui.value.key
        key?.discarded = true
        val done = when {
            key != null -> Done.KEY_DISCARDED
            _ui.value.totp != null -> Done.TOTP_DISCARDED
            else -> null
        }
        set { copy(key = null, totp = null, done = done, form = form + 1) }
    }

    private fun dropSecrets() {
        dropPassword()
        recovery?.wipe()
        recovery = null
        confirmed = null
        set { copy(canResend = false) }
    }

    fun close() {
        if (closed) return
        hide()
        closed = true
    }

    fun dismissSettled() = set { copy(settled = null) }

    // --- Contraseña ------------------------------------------------------------------------

    val canChangePassword get() = host.canScorePasswords

    suspend fun score(text: String): Int? = host.scorePassword(text, inputs())

    private fun inputs() = listOf(_ui.value.me?.username.orEmpty(), _ui.value.brand)

    fun changePassword(current: String, next: String) {
        if (_ui.value.me == null || current.isEmpty()) return
        run(after = ::dropPassword) {
            val score = if (NativeLogin.tooShort(next)) 0 else score(next) ?: throw LoginError("strength_unavailable")
            if (score < NativeLogin.MIN_SCORE) throw LoginError("weak_password")
            // Con uno anterior en duda no se empieza otro.
            settle()
            if (_ui.value.doubt.password != null) throw LoginError("password_maybe")
            val change = net { PasswordChange.prepare(api, current, next, host::openKeys) }
            password = change
            val note: Doubt.() -> Doubt = { copy(password = Doubt.Salts(change.oldSalt, change.newSalt, now())) }
            if (!deliver(change, note) { copy(password = null) }) throw LoginError("password_maybe")
            api.deviceCookie?.let(host::deviceCookie)
            set { copy(done = Done.PASSWORD_CHANGED, settled = null, form = form + 1) }
        }
    }

    private fun dropPassword() {
        password?.wipe()
        password = null
    }

    private suspend fun doubt(change: Doubt.() -> Doubt) {
        val next = host.doubt.change()
        host.saveDoubt(next)
        set { copy(doubt = next) }
    }

    /**
     * Envía [change], y otra vez lo mismo si no se sabe qué pasó. Se anota ([note]) antes de cada envío, por
     * si la app muere a mitad, y se quita ([clear]) en cuanto se sabe. false: sigue sin saberse.
     */
    private suspend fun deliver(change: KeyChange, note: Doubt.() -> Doubt, clear: Doubt.() -> Doubt): Boolean {
        val before = host.doubt
        try {
            for (pause in RETRIES) {
                delay(pause)
                if (!left) doubt(note)
                if (left) {
                    if (change.uncertain) return false
                    throw LoginError("interrupted")
                }
                if (net { change.send(api) }) {
                    doubt(clear)
                    return true
                }
            }
            return false
        } catch (e: Exception) {
            // No se aplicó: vuelve a valer lo que hubiera en duda de otro anterior.
            if (e !is CancellationException && !change.uncertain) doubt { before }
            throw e
        }
    }

    /** Mira qué contraseña quedó. */
    fun check() = run {
        settle()
        if (_ui.value.doubt.password != null) throw LoginError("password_maybe")
    }

    private suspend fun settle() {
        val salts = host.doubt.password ?: return
        val salt = net { api.keys() }.kdf?.salt ?: throw LoginError("bad_response")
        val done = when (salts.outcome(salt, now())) {
            Doubt.Outcome.UNKNOWN -> return
            Doubt.Outcome.NEW -> Done.PASSWORD_CHANGED
            Doubt.Outcome.OLD -> Done.PASSWORD_UNCHANGED
            Doubt.Outcome.OTHER -> null
        }
        doubt { copy(password = null) }
        set { copy(settled = done) }
    }

    // --- Clave de recuperación -------------------------------------------------------------

    /** Comprueba la contraseña y enseña una clave nueva. Aún no se envía nada. */
    fun newKey(current: String) {
        val me = _ui.value.me ?: return
        if (current.isEmpty() || _ui.value.key != null) return
        run {
            dropSecrets()
            val (change, display) = net { RecoveryChange.prepare(api, current, host::openKeys) }
            recovery = change
            if (left) throw LoginError("interrupted")
            set { copy(key = ShownKey(display, me.username, brand), form = form + 1) }
        }
    }

    fun confirmKey(typed: String) {
        val key = _ui.value.key ?: return
        if (_ui.value.busy) return
        if (!key.confirms(typed)) return set { copy(error = LoginError("group_mismatch"), done = null) }
        confirmed = key
        set { copy(key = null) }
        resendKey()
    }

    /** Envía la clave confirmada, o la repite si quedó en duda. */
    fun resendKey() {
        val change = recovery ?: return
        run {
            try {
                if (!deliver(change, { copy(recovery = true) }) { copy(recovery = false) }) throw LoginError("recovery_maybe")
                dropSecrets()
                set { copy(done = Done.KEY_SAVED) }
            } catch (e: Exception) {
                // Rechazada con seguridad: la clave que se vio no vale y hay que generar otra.
                if (change.uncertain) set { copy(canResend = true) }
                else {
                    confirmed?.discarded = true
                    dropSecrets()
                    set { copy(done = Done.KEY_DISCARDED) }
                }
                throw e
            }
        }
    }

    // --- Verificación en dos pasos ---------------------------------------------------------

    private var totpUnsure = false

    fun beginTotp(current: String) {
        if (_ui.value.me == null || current.isEmpty()) return
        run {
            val secret = net { Reauth.of(api, current, host::openKeys).use { api.beginTotp(it.authKey) } }
            totpUnsure = false
            if (left) throw LoginError("interrupted")
            set { copy(totp = secret, form = form + 1) }
        }
    }

    fun enableTotp(code: String) {
        if (_ui.value.totp == null) return
        run {
            settleTotp(true) { api.enableTotp(code) }
            set { copy(totp = null, done = Done.TOTP_ON) }
        }
    }

    fun disableTotp(current: String, code: String) {
        if (_ui.value.me?.admin != false || current.isEmpty()) return
        run {
            totpUnsure = false
            settleTotp(false) { Reauth.of(api, current, host::openKeys).use { api.disableTotp(it.authKey, code) } }
            set { copy(done = Done.TOTP_OFF, form = form + 1) }
        }
    }

    /**
     * Si un envío queda sin respuesta, manda lo que diga la cuenta. Un rechazo claro sin envíos en duda es
     * un rechazo: que otra sesión la activara con otro secreto no puede pasar por éxito.
     */
    private suspend fun settleTotp(on: Boolean, send: () -> Unit) {
        try {
            net(send)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            val code = (e as? LoginError)?.code
            if (code == "unauthorized") throw e
            if (e is IOException || code in UNKNOWN_OUTCOME) totpUnsure = true
            if (!totpUnsure || net { runCatching { api.me() } }.getOrNull()?.totp != on) throw e
        }
        totpUnsure = false
        set { copy(me = me?.copy(totp = on)) }
        host.accountChanged()
    }

    // --- Sesiones --------------------------------------------------------------------------

    private suspend fun loadSessions(): List<DeviceSession> = net { api.sessions() }.also { set { copy(sessions = it) } }

    fun closeSession(id: Id) = run { closeSessions { it.id == id } }

    fun closeOthers() = run {
        // Con la lista de ahora: pudo entrar alguien desde que se enseñó.
        loadSessions()
        closeSessions { true }
        set { copy(done = Done.SESSIONS_CLOSED) }
    }

    private suspend fun closeSessions(which: (DeviceSession) -> Boolean) {
        val all = _ui.value.sessions.orEmpty().filter { !it.current && which(it) }
        for (s in all) {
            net { api.closeSession(s.id) }
            set { copy(sessions = sessions?.filter { it.id != s.id }) }
        }
        // Lo que diga la lista del servidor, no la respuesta.
        if (loadSessions().any { s -> all.any { it.id == s.id } }) throw LoginError("bad_response")
    }

    /** Cierra todas, también esta. Solo se da por hecho cuando el servidor ya no acepta la sesión. */
    fun closeAll() = run {
        val error = net { runCatching { api.closeAllSessions() } }.exceptionOrNull()
        val after = net { runCatching { api.me() } }.exceptionOrNull()
        when {
            (after as? LoginError)?.code == "unauthorized" -> Unit
            error != null -> throw error
            // Respondió que sí y luego se fue la red.
            after is IOException -> Unit
            else -> throw LoginError("bad_response")
        }
        // Cerrado mientras tanto: de esta sesión ya se ocupó otro.
        if (!closed) host.signedOut()
    }

    // --- Avisos y datos --------------------------------------------------------------------

    /** «Entendido»: como en la web, desaparece ya aunque no llegue al servidor. */
    fun ackFailedLogins() {
        val me = _ui.value.me ?: return
        if (closed || me.failedLogins == 0) return
        set { copy(me = me.copy(failedLogins = 0)) }
        scope.launch {
            val ok = net { runCatching { api.ackFailedLogins() } }.isSuccess
            if (ok && !closed) host.accountChanged()
        }
    }

    fun clearLocalData() = run {
        host.clearLocalData()
        set { copy(done = Done.DATA_CLEARED) }
    }

    fun forgetMarks() {
        if (!closed && !_ui.value.busy) host.forgetMarks()
    }

    private fun errorOf(e: Exception): LoginError = when (e) {
        is LoginError -> e
        is CryptoError -> LoginError(e.code.id)
        is IOException -> LoginError("network")
        else -> LoginError("generic")
    }

    internal companion object {
        /** Pausa antes de cada envío del mismo cambio. */
        val RETRIES = listOf(0L, 2_000L, 5_000L)
    }
}
