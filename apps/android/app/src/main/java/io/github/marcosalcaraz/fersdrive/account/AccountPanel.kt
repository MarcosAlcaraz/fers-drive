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

    /** Lo que quedó en duda, y cómo cambia. [saveDoubt] vuelve cuando está en disco, o lanza y no cambia nada. */
    val doubt: Doubt
    suspend fun saveDoubt(doubt: Doubt)

    /** El servidor renovó la cookie de dispositivo conocido. */
    fun deviceCookie(setCookie: String)

    /** Cambió algo que la web de debajo tiene cargado. */
    fun accountChanged()

    /** El servidor ya no acepta la sesión. */
    fun sessionLost()

    /** Quita la sesión de este teléfono. [everywhere]: se comprobó que el servidor las cerró todas. */
    fun signedOut(everywhere: Boolean)

    /** Borra del teléfono lo que solo sirve para ver más deprisa; false si no se pudo borrar lo de la web. */
    suspend fun clearLocalData(user: Id): Boolean

    /** Olvida suelos y contadores de esta cuenta, y vuelve a abrirla; false si no se pudo. */
    suspend fun forgetMarks(user: Id): Boolean
}

enum class Page { INDEX, PASSWORD, TOTP, RECOVERY, SESSIONS, DATA, ABOUT }

/** Resultado de algo, para decirlo. */
enum class Done {
    PASSWORD_CHANGED, PASSWORD_OTHER, KEY_SAVED, KEY_SAVED_MAYBE, KEY_DISCARDED,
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
    /** Con el cambio en duda, la contraseña que vale ahora es la anterior. */
    val oldPassword: Boolean = false,
    /** Clave de recuperación nueva, a la vista y sin enviar. */
    val key: ShownKey? = null,
    /** Clave ya confirmada cuyo envío quedó en duda: se puede repetir. */
    val canResend: Boolean = false,
    val totp: TotpSecret? = null,
    val sessions: List<DeviceSession>? = null,
    /** No consta que se cerraran todas: se puede quitar la sesión solo de aquí. */
    val canLeave: Boolean = false,
    val about: ServerAbout? = null,
    /** Cambia cuando los campos de contraseña ya no hacen falta. */
    val form: Int = 0,
) {
    /** Lo dice el servidor, que es quien lo comprueba: solo decide si se enseña la administración. */
    val admin get() = me?.admin == true
}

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
            // Con una activación enviada no consta que no se activara: lo explica su aviso.
            _ui.value.totp != null && !_ui.value.doubt.totp -> Done.TOTP_DISCARDED
            else -> null
        }
        set { copy(key = null, totp = null, done = done, canLeave = false, form = form + 1) }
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
            // Uno anterior en duda se mira antes. Si no llegó, este lo deja sin efecto al terminar.
            settle()
            val change = net { PasswordChange.prepare(api, current, next, host::openKeys) }
            password = change
            set { copy(oldPassword = false) }
            val note: Doubt.() -> Doubt = { copy(password = Doubt.Salts(change.oldSalt, change.newSalt)) }
            // Las claves de recuperación enviadas antes llevaban la contraseña que se acaba de sustituir.
            if (!deliver(change, note) { copy(password = null, sealed = recovery) }) throw LoginError("password_maybe")
            api.deviceCookie?.let(host::deviceCookie)
            set { copy(done = Done.PASSWORD_CHANGED, settled = null, form = form + 1) }
        }
    }

    private fun dropPassword() {
        password?.wipe()
        password = null
    }

    /** Anota, y si no queda en disco lanza: sin nota no se envía. */
    private suspend fun doubt(change: Doubt.() -> Doubt) {
        val next = host.doubt.change()
        if (next != host.doubt) host.saveDoubt(next)
        set { copy(doubt = next) }
    }

    /** Quita una duda. Si no se puede escribir, sigue avisando: de más, no de menos. */
    private suspend fun undoubt(change: Doubt.() -> Doubt) = try {
        doubt(change)
    } catch (_: LoginError) {
    }

    /** El usuario da por resuelto lo que estaba en duda. Si no se puede escribir, el aviso sigue y se dice. */
    fun resolve(change: Doubt.() -> Doubt) = run {
        try {
            doubt(change)
        } catch (e: LoginError) {
            throw if (e.code == "doubt_unsaved") LoginError("doubt_kept") else e
        }
        set { copy(oldPassword = oldPassword && doubt.password != null) }
    }

    /**
     * Envía [change], y otra vez lo mismo si no se sabe qué pasó. Se anota ([note]) antes de enviar, por
     * si la app muere a mitad, y se quita ([clear]) en cuanto se sabe. false: sigue sin saberse.
     */
    private suspend fun deliver(change: KeyChange, note: Doubt.() -> Doubt, clear: Doubt.() -> Doubt): Boolean {
        val before = host.doubt
        try {
            doubt(note)
            for (pause in RETRIES) {
                delay(pause)
                if (left) {
                    if (change.uncertain) return false
                    throw LoginError("interrupted")
                }
                if (net { change.send(api) }) {
                    undoubt(clear)
                    return true
                }
            }
            return false
        } catch (e: Exception) {
            // No se aplicó: vuelve a valer lo que hubiera en duda de otro anterior.
            if (e !is CancellationException && !change.uncertain) undoubt { before }
            throw e
        }
    }

    /** Mira qué contraseña quedó. */
    fun check() = run { settle() }

    private suspend fun settle() {
        val salts = host.doubt.password ?: return
        val salt = net { api.keys() }.kdf?.salt ?: throw LoginError("bad_response")
        val done = when (salts.outcome(salt)) {
            Doubt.Outcome.OLD -> return set { copy(oldPassword = true) }
            Doubt.Outcome.NEW -> Done.PASSWORD_CHANGED
            Doubt.Outcome.OTHER -> Done.PASSWORD_OTHER
        }
        undoubt { copy(password = null) }
        set { copy(settled = done, oldPassword = false) }
    }

    // --- Clave de recuperación -------------------------------------------------------------

    /** Había otra clave en duda al generar esta: si llega después, la sustituye. */
    private var otherPending = false

    /**
     * Comprueba la contraseña y enseña una clave nueva. Aún no se envía nada. Con otra en duda hace falta
     * [despiteDoubt]: el usuario ya sabe que tiene que guardarlas todas.
     */
    fun newKey(current: String, despiteDoubt: Boolean = false) {
        val me = _ui.value.me ?: return
        if (current.isEmpty() || _ui.value.key != null) return
        otherPending = host.doubt.recoveryPending
        if (otherPending && !despiteDoubt) return set { copy(error = LoginError("recovery_pending"), done = null) }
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
                if (!deliver(change, { copy(recovery = true, sealed = false) }) { copy(recovery = otherPending, sealed = false) }) throw LoginError("recovery_maybe")
                dropSecrets()
                set { copy(done = if (otherPending) Done.KEY_SAVED_MAYBE else Done.KEY_SAVED) }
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

    fun beginTotp(current: String) {
        val me = _ui.value.me ?: return
        if (current.isEmpty()) return
        run {
            val secret = try {
                net { Reauth.of(api, current, host::openKeys).use { api.beginTotp(it.authKey) } }
            } catch (e: LoginError) {
                // Ya estaba activada: quizá por lo que quedó en duda.
                if (e.code == "conflict") readTotp()
                throw e
            }
            val shown = TotpSecret.of(secret, _ui.value.brand, me.username)
            // Un secreto nuevo deja sin efecto cualquier activación anterior que siguiera en camino.
            if (host.doubt.totp) undoubt { copy(totp = false) }
            if (left) throw LoginError("interrupted")
            set { copy(totp = shown, form = form + 1) }
        }
    }

    /**
     * Solo una respuesta afirmativa prueba que se activó con este secreto. Sin ella, la cuenta dice si está
     * activada pero no con cuál: pudo hacerlo otro dispositivo. Queda en duda, y se avisa.
     */
    fun enableTotp(code: String) {
        if (_ui.value.totp == null) return
        run {
            val before = host.doubt.totp
            doubt { copy(totp = true) }
            if (left) {
                undoubt { copy(totp = before) }
                throw LoginError("interrupted")
            }
            try {
                net { api.enableTotp(code) }
            } catch (e: CancellationException) {
                throw e
            } catch (e: Exception) {
                // «Ya está activada» también puede ser el eco de este mismo envío, repetido por la red.
                val conflict = (e as? LoginError)?.code == "conflict"
                val unknown = isUnknown(e)
                if (!unknown && !conflict && !before) {
                    undoubt { copy(totp = false) }
                    if (left) set { copy(done = Done.TOTP_DISCARDED) }
                    throw e
                }
                if ((e as? LoginError)?.code == "unauthorized") throw e
                if (readTotp() == true) {
                    set { copy(totp = null) }
                    host.accountChanged()
                    throw LoginError("totp_which")
                }
                throw if (unknown) LoginError("totp_maybe") else e
            }
            undoubt { copy(totp = false) }
            set { copy(me = me?.copy(totp = true), totp = null, done = Done.TOTP_ON) }
            host.accountChanged()
        }
    }

    fun disableTotp(current: String, code: String) {
        if (_ui.value.me?.admin != false || current.isEmpty()) return
        run {
            try {
                net { Reauth.of(api, current, host::openKeys).use { sent(it, code) } }
            } catch (e: Unanswered) {
                if (readTotp() != false) throw LoginError("totp_off_maybe")
            }
            // El código valió, o ya no hace falta ninguno.
            if (host.doubt.totp) undoubt { copy(totp = false) }
            set { copy(me = me?.copy(totp = false), done = Done.TOTP_OFF, form = form + 1) }
            host.accountChanged()
        }
    }

    /** La petición de desactivar salió y no se sabe qué hizo; antes de ella, un fallo de red es solo eso. */
    private class Unanswered : Exception()

    private fun sent(auth: Reauth, code: String) = try {
        api.disableTotp(auth.authKey, code)
    } catch (e: Exception) {
        // «No estaba activada» puede ser el eco de un intento anterior.
        throw if (isUnknown(e) || (e as? LoginError)?.code == "conflict") Unanswered() else e
    }

    private fun isUnknown(e: Exception) = e is IOException || (e as? LoginError)?.code in UNKNOWN_OUTCOME

    /** Si los dos pasos están activados ahora; null si no se pudo mirar. */
    private suspend fun readTotp(): Boolean? = try {
        net { api.me() }.totp.also { on -> set { copy(me = me?.copy(totp = on)) } }
    } catch (e: IOException) {
        null
    } catch (e: LoginError) {
        if (e.code == "unauthorized") throw e
        null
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

    /**
     * Cierra todas, también esta. Solo se da por hecho si el servidor dice que sí y ya no acepta esta sesión.
     * Si solo consta lo segundo, este teléfono queda limpio, sin afirmar nada de los demás. Si no consta
     * nada, no se toca nada y se ofrece [leaveHere].
     */
    fun closeAll() = run {
        val error = net { runCatching { api.closeAllSessions() } }.exceptionOrNull()
        val after = net { runCatching { api.me() } }.exceptionOrNull()
        if ((after as? LoginError)?.code == "unauthorized") return@run host.signedOut(everywhere = error == null)
        set { copy(canLeave = true) }
        // Un rechazo claro lo es; lo demás, incluido un «sí» con la sesión aún viva, no consta.
        throw if (error is LoginError && !isUnknown(error)) error else LoginError("sessions_maybe")
    }

    /** Quita la sesión de este teléfono, sin decir nada de las demás. Cerrarla en el servidor no se espera. */
    fun leaveHere() = run {
        scope.launch(io) { runCatching { api.logout() } }
        host.signedOut(everywhere = false)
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

    fun clearLocalData() {
        val me = _ui.value.me ?: return
        run {
            if (!host.clearLocalData(me.id)) throw LoginError("web_data")
            set { copy(done = Done.DATA_CLEARED) }
        }
    }

    fun forgetMarks() {
        val me = _ui.value.me ?: return
        run { if (!host.forgetMarks(me.id)) throw LoginError("web_data") }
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
