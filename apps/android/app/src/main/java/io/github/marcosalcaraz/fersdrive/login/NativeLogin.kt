package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException

/** Lo que muestra la pantalla de inicio de sesión de una cuenta. */
data class LoginUi(
    val step: Step = Step.CREDENTIALS,
    val busy: Boolean = false,
    /** Ya se sabe si el servidor pide Turnstile (hasta entonces no se puede enviar). */
    val ready: Boolean = false,
    val expired: Boolean = false,
    val error: LoginError? = null,
    val maintenance: Maintenance? = null,
    val turnstile: TurnstileConfig? = null,
    /** Cambia tras cada intento: el token de Turnstile es de un solo uso. */
    val attempt: Int = 0,
) {
    enum class Step { CREDENTIALS, TOTP, OPENING }
}

/** Lo que el inicio de sesión necesita de la cuenta. Todo se llama en el hilo principal. */
interface LoginHost {
    /** Se puede aislar el recuadro de Turnstile (perfiles de WebView). */
    val canIsolateTurnstile: Boolean
    val locked: Boolean

    /** Número del documento que muestra el WebView. */
    val document: Int
    fun transport(): LoginTransport
    fun show(ui: LoginUi?)
    fun sendEvent(name: String, payload: JSONObject): Boolean

    /** Comprueba [current] antes de cada escritura: un intento anulado no pisa una sesión posterior. */
    suspend fun installCookies(setCookies: List<String>, current: () -> Boolean)

    /**
     * Borra la cookie de sesión del perfil y las claves guardadas, solo si la sesión del perfil es
     * [session]: deshacer un intento viejo no puede cerrar una sesión posterior.
     */
    fun clearSession(session: String)

    /** Envuelve las claves para guardarlas (fuera del hilo principal); null si no se puede. */
    suspend fun sealKeys(user: SignedIn): ByteArray?
    fun storeKeys(sealed: ByteArray)
}

/**
 * Inicio de sesión nativo de una cuenta: pantalla, red y entrega única de la MK a la web
 * (openspec, change `acceso-nativo-android`). Solo hilo principal; lo lento va a [io].
 *
 * Todo o nada: la cookie llega al WebView cuando la identidad ya está comprobada, y si la web no
 * confirma que quedó abierta se cierra la sesión y se borra.
 */
class NativeLogin(
    private val host: LoginHost,
    private val origin: String,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val clock: () -> Long,
) {
    private class Pending(val ticket: HandoffTicket, val sealedKeys: ByteArray?)

    var ui: LoginUi? = null
        private set(value) {
            field = value
            host.show(value)
        }
    private var flow: LoginFlow? = null
    private var pending: Pending? = null
    private var remember = false
    /** Documento que pidió la pantalla: el único al que se entregan las claves. */
    private var document = 0
    /** Sesión que se está instalando o entregando. */
    private var installing: String? = null

    /** La web está en su página de inicio de sesión. */
    fun open(expired: Boolean) {
        if (ui != null) {
            // La página se recargó tras una entrega fallida: la pantalla sigue, para la nueva.
            if (flow == null) document = host.document
            return
        }
        document = host.document
        ui = LoginUi(expired = expired)
        loadConfig()
    }

    fun loadConfig() {
        val start = ui ?: return
        if (start.busy || start.ready) return
        val shown = start.copy(busy = true, error = null)
        ui = shown
        val api = LoginApi(host.transport())
        scope.launch {
            val result = withContext(io) { runCatching { api.config() } }
            if (ui !== shown) return@launch
            val config = result.getOrNull()
            ui = when {
                config == null -> shown.copy(busy = false, error = errorOf(result.exceptionOrNull()))
                // Sin perfiles, el recuadro compartiría sesión con la cuenta: formulario web.
                config.turnstile != null && !host.canIsolateTurnstile -> return@launch dismiss()
                else -> shown.copy(busy = false, ready = true, turnstile = config.turnstile, maintenance = config.maintenance)
            }
        }
    }

    fun submit(username: String, password: String, remember: Boolean, turnstile: String?) {
        val now = ui ?: return
        if (now.busy || !now.ready || now.step != LoginUi.Step.CREDENTIALS) return
        if (document != host.document) return close()
        val f = LoginFlow(LoginApi(host.transport()))
        flow = f
        this.remember = remember
        advance(f) { f.password(username, password, remember, turnstile) }
    }

    fun submitTotp(code: String) {
        val f = flow ?: return
        val now = ui ?: return
        if (now.busy || now.step != LoginUi.Step.TOTP) return
        advance(f) { f.totp(code) }
    }

    /** De TOTP a usuario y contraseña. */
    fun restart() {
        val now = ui ?: return
        if (now.step != LoginUi.Step.TOTP) return
        abandon()
        ui = credentials(now, null)
    }

    /** Cierra la pantalla y deja el formulario web. */
    fun dismiss() {
        close()
        host.sendEvent("login.dismissed", JSONObject())
    }

    fun close() {
        if (pending != null || ui?.step == LoginUi.Step.OPENING) undo()
        abandon()
        ui = null
    }

    private fun advance(f: LoginFlow, block: () -> SignedIn?) {
        ui = ui?.copy(busy = true, error = null, expired = false)
        scope.launch {
            val result = withContext(io) { runCatching(block) }
            val user = result.getOrNull()
            if (flow !== f) {
                // Cancelado mientras respondía el servidor: la sesión pudo abrirse después.
                user?.close()
                withContext(io) { f.abandon() }
                return@launch
            }
            val now = ui ?: return@launch
            when {
                user != null -> handOver(f, user)
                result.isSuccess -> ui = now.copy(step = LoginUi.Step.TOTP, busy = false, attempt = now.attempt + 1)
                else -> onError(f, now, errorOf(result.exceptionOrNull()))
            }
        }
    }

    private fun onError(f: LoginFlow, now: LoginUi, error: LoginError) {
        val expiredTotp = error.code == "unauthorized"
        if (now.step == LoginUi.Step.TOTP && !f.authenticated && !expiredTotp) {
            ui = now.copy(busy = false, error = error)
            return
        }
        flow = null
        scope.launch(io) { f.abandon() }
        ui = credentials(now, if (expiredTotp) LoginError("totp_expired") else error)
    }

    private fun credentials(from: LoginUi, error: LoginError?) =
        from.copy(step = LoginUi.Step.CREDENTIALS, busy = false, expired = false, error = error, attempt = from.attempt + 1)

    // --- Entrega a la web --------------------------------------------------------------------

    private suspend fun handOver(f: LoginFlow, user: SignedIn) {
        val document = document
        val session = f.session
        installing = session
        ui = ui?.copy(step = LoginUi.Step.OPENING, busy = true)
        val mk = user.keys.mk.copyOf()
        val sealedKeys = try {
            host.sealKeys(user)
        } finally {
            user.close()
        }
        if (flow === f) host.installCookies(f.cookies) { flow === f }
        if (flow !== f) {
            // La cuenta se cerró o la página cambió entretanto.
            memzero(mk)
            session?.let(host::clearSession)
            return
        }
        val p = Pending(HandoffTicket(origin, user.userId, mk, document, clock), sealedKeys)
        pending = p
        val event = JSONObject().put("nonce", encodeB64Url(p.ticket.nonce)).put("remember", remember)
        if (document != host.document || !host.sendEvent("login.completed", event)) return fail()
        scope.launch {
            delay(HandoffTicket.TTL_MS)
            // Entregadas las claves, la web tiene otro tanto para terminar.
            if (pending === p && p.ticket.delivered) delay(HandoffTicket.TTL_MS)
            if (pending === p) fail()
        }
    }

    /** `login.claim`: la caja sellada para la web, o null si no se espera ninguna entrega. */
    fun claim(nonce: ByteArray, pk: ByteArray): ByteArray? {
        val p = pending ?: return null
        val sealed = if (host.locked) null else p.ticket.claim(nonce, pk, host.document)
        if (sealed == null) fail()
        return sealed
    }

    /**
     * `login.finish`: la web quedó abierta (o no). Solo con true puede la web dar la sesión por
     * buena; si no (p. ej. llegó tarde y aquí ya se deshizo), tiene que cerrarla.
     */
    fun finish(nonce: ByteArray, ok: Boolean): Boolean {
        val p = pending ?: return false
        if (!p.ticket.matches(nonce)) return false
        if (!ok || !p.ticket.delivered) {
            fail()
            return false
        }
        pending = null
        installing = null
        flow = null
        ui = null
        p.sealedKeys?.let(host::storeKeys)
        return true
    }

    /**
     * Otra página en el WebView: la que pidió la pantalla ya no existe y el intento no vale para la
     * nueva, que la pedirá si la necesita.
     */
    fun onNewDocument() {
        if (ui?.step == LoginUi.Step.OPENING) fail() else if (ui != null) close()
    }

    /** La web abrió sesión por su cuenta (formulario web o sesión recuperada). */
    fun onSignedIn() {
        if (ui != null && ui?.step != LoginUi.Step.OPENING) close()
    }

    private fun fail() {
        val now = ui
        undo()
        abandon()
        ui = now?.let { credentials(it, LoginError("handoff_failed")) }
    }

    private fun undo() {
        pending?.ticket?.revoke()
        pending = null
        installing?.let(host::clearSession)
        installing = null
    }

    /** Olvida el intento en curso y cierra su sesión en el servidor. */
    private fun abandon() {
        val f = flow ?: return
        flow = null
        // Con una petición en marcha, quien la espera lo hace al terminar.
        if (ui?.busy == true && ui?.step != LoginUi.Step.OPENING) return
        scope.launch(io) { f.abandon() }
    }

    private fun errorOf(e: Throwable?): LoginError = when (e) {
        is LoginError -> e
        is CryptoError -> LoginError(e.code.id)
        is IOException -> LoginError("network")
        else -> LoginError("generic")
    }
}
