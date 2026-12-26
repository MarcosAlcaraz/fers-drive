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
import java.util.Locale

/** Lo que muestra la pantalla nativa de una cuenta: inicio de sesión, alta, configuración o recuperación. */
data class LoginUi(
    val step: Step = Step.CREDENTIALS,
    val mode: LoginMode = LoginMode.LOGIN,
    val busy: Boolean = false,
    /** Ya se sabe si el servidor pide Turnstile (hasta entonces no se puede enviar). */
    val ready: Boolean = false,
    val expired: Boolean = false,
    val error: LoginError? = null,
    val maintenance: ServerText? = null,
    val turnstile: TurnstileConfig? = null,
    /** Cambia tras cada intento: el token de Turnstile es de un solo uso. */
    val attempt: Int = 0,
    /** Por qué hay que iniciar sesión tras un alta o una recuperación (código), y con qué usuario. */
    val notice: String? = null,
    val username: String = "",
    // --- Alta, configuración y recuperación ---
    val brand: String = "",
    val link: LinkInfo? = null,
    /** La cuenta que se recupera tiene verificación en dos pasos. */
    val needTotp: Boolean = false,
    val key: ShownKey? = null,
    val totp: TotpSecret? = null,
) {
    /**
     * Inicio de sesión: CREDENTIALS → TOTP → OPENING. Lo demás: LOADING → FORM, o RECOVER y
     * NEW_PASSWORD → RECOVERY_KEY → SUBMIT o TOTP_SETUP → OPENING. INVALID_LINK es un final.
     */
    enum class Step {
        CREDENTIALS, TOTP, OPENING,
        LOADING, INVALID_LINK, FORM, RECOVER, NEW_PASSWORD, RECOVERY_KEY, TOTP_SETUP, SUBMIT,
    }

    /** Se envía al confirmar la clave (con TOTP obligatorio, al escribir el código). */
    val turnstileOnSubmit: Boolean get() = turnstile != null && mode != LoginMode.RECOVER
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

    /** Se puede medir una contraseña nueva con la regla de la web. */
    val canScorePasswords: Boolean

    /** Fuerza de 0 a 4, o null si no se pudo medir. */
    suspend fun scorePassword(password: String, inputs: List<String>): Int?

    /** Abre una página de la web de la cuenta (documento nuevo). */
    fun openPage(path: String)
}

/**
 * Inicio de sesión nativo de una cuenta: pantalla, red y entrega única de la MK a la web
 * (openspec, change `acceso-nativo-android`). Solo hilo principal; lo lento va a [io].
 *
 * Todo o nada: la cookie llega al WebView cuando la identidad ya está comprobada, y si la web no
 * confirma que quedó abierta se cierra la sesión y se borra.
 *
 * El alta, la configuración y la recuperación (change `registro-nativo-android`) usan la misma
 * máquina, el mismo vale y la misma entrega.
 */
class NativeLogin(
    private val host: LoginHost,
    private val origin: String,
    private val scope: CoroutineScope,
    private val io: CoroutineDispatcher,
    private val clock: () -> Long,
) {
    private class Next(val notice: String, val username: String, val from: AccountFlow)
    private class Pending(val ticket: HandoffTicket, val sealedKeys: ByteArray?)

    var ui: LoginUi? = null
        private set(value) {
            // La clave deja la pantalla sin confirmarse: ya no sirve, tampoco para guardarla.
            val old = field?.key
            if (old != null && value?.key !== old && value?.step != LoginUi.Step.SUBMIT) old.discarded = true
            field = value
            host.show(value)
        }
    private var flow: Attempt? = null
    /** Intento con una petición en marcha: quien la espera lo cierra si ya no es el actual. */
    private var inFlight: Attempt? = null
    private var linkToken: String? = null
    private var rootName = ""
    /** Aviso y usuario para el próximo inicio de sesión de esta cuenta. */
    private var next: Next? = null
    private var pending: Pending? = null
    private var remember = false
    /** Documento que pidió la pantalla: el único al que se entregan las claves. */
    private var document = 0
    /** Sesión que se está instalando o entregando. */
    private var installing: String? = null

    /** La web está en su página de inicio de sesión. */
    fun open(expired: Boolean) {
        val now = ui
        if (now != null && now.mode == LoginMode.LOGIN) {
            // La página se recargó tras una entrega fallida: la pantalla sigue, para la nueva.
            if (flow == null) document = host.document
            return
        }
        if (now?.step == LoginUi.Step.OPENING) return
        close()
        document = host.document
        val after = next
        next = null
        ui = LoginUi(expired = expired && after == null, notice = after?.notice, username = after?.username.orEmpty())
        loadConfig()
    }

    /**
     * La web está en su página de alta, configuración o recuperación. false si aquí no se puede
     * (entonces se usa la página). El [token] del enlace solo se guarda en memoria.
     */
    fun openAccount(mode: LoginMode, token: String?): Boolean {
        require(mode != LoginMode.LOGIN && (token != null) == (mode != LoginMode.RECOVER))
        if (!host.canScorePasswords) return false
        val now = ui
        if (now?.step == LoginUi.Step.OPENING) return false
        if (now != null && now.mode == mode && linkToken == token && document == host.document) return true
        close()
        document = host.document
        linkToken = token
        begin(mode, null)
        return true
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
        signIn(f) { f.password(username, password, remember, turnstile) }
    }

    fun submitTotp(code: String) {
        val f = flow as? LoginFlow ?: return
        val now = ui ?: return
        if (now.busy || now.step != LoginUi.Step.TOTP) return
        signIn(f) { f.totp(code) }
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
        // Con la clave de recuperación ya mostrada no se empieza otra alta en la web.
        if (ui?.key != null || (flow as? AccountFlow)?.uncertain == true) return
        close()
        host.sendEvent("login.dismissed", JSONObject())
    }

    fun close() {
        if (pending != null || ui?.step == LoginUi.Step.OPENING) undo()
        // Un envío sin respuesta pudo aplicarse: se explica en el próximo inicio de sesión.
        (flow as? AccountFlow)?.takeIf { it.uncertain && inFlight !== it }?.let { next = Next("account_maybe", it.username, it) }
        abandon()
        linkToken = null
        ui = null
    }

    private fun signIn(f: LoginFlow, block: () -> SignedIn?) = advance(f, block, { now, e -> onError(f, now, e) }) { now, user ->
        if (user != null) handOver(f, user)
        else ui = now.copy(step = LoginUi.Step.TOTP, attempt = now.attempt + 1)
    }

    /**
     * Ejecuta un paso de [f] fuera del hilo principal. Si entretanto el intento se anuló, su
     * resultado se descarta y se cierra la sesión que hubiera abierto.
     */
    private fun <T> advance(
        f: Attempt,
        block: suspend () -> T,
        failed: (LoginUi, LoginError) -> Unit,
        done: suspend (LoginUi, T) -> Unit,
    ) {
        ui = ui?.copy(busy = true, error = null, expired = false, notice = null)
        inFlight = f
        scope.launch {
            val result = withContext(io) { runCatching { block() } }
            if (inFlight === f) inFlight = null
            if (flow !== f) {
                // Cancelado mientras respondía el servidor: la sesión pudo abrirse después.
                (result.getOrNull() as? AutoCloseable)?.close()
                // Y la cuenta pudo crearse: el usuario ya confirmó su clave, solo tiene que entrar.
                if (f is AccountFlow && (f.authenticated || f.uncertain)) {
                    tellNext(Next(if (f.authenticated) "account_ready" else "account_maybe", f.username, f))
                }
                withContext(io) { f.abandon() }
                return@launch
            }
            val now = (ui ?: return@launch).copy(busy = false)
            val error = result.exceptionOrNull()
            @Suppress("UNCHECKED_CAST")
            if (error != null) failed(now, errorOf(error)) else done(now, result.getOrNull() as T)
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

    // --- Alta, configuración y recuperación ----------------------------------------------------

    private fun begin(mode: LoginMode, error: LoginError?) {
        val f = AccountFlow(LoginApi(host.transport()), mode, linkToken)
        flow = f
        remember = false
        ui = LoginUi(step = LoginUi.Step.LOADING, mode = mode)
        load(f, error)
    }

    private fun load(f: AccountFlow, after: LoginError?) = advance(
        f,
        // Medir una contraseña cualquiera deja el medidor cargado y comprueba que funciona.
        { f.load() to (host.scorePassword("x", emptyList()) != null) },
        { now, e ->
            // Lo gastó un intento anterior de esta misma pantalla.
            if (e.code == "invalid_link" && next?.from?.repeats(f) == true) return@advance goSignIn()
            ui = if (e.code == "invalid_link") now.copy(step = LoginUi.Step.INVALID_LINK) else now.copy(error = e)
        },
    ) { now, (start, scored) ->
        // Lo que aquí no se puede hacer igual se hace en la página.
        if (!scored || (start.config.turnstile != null && !host.canIsolateTurnstile)) return@advance dismiss()
        ui = now.copy(
            step = if (f.mode == LoginMode.RECOVER) LoginUi.Step.RECOVER else LoginUi.Step.FORM,
            ready = true,
            turnstile = start.config.turnstile,
            brand = start.brand,
            link = start.link,
            error = after,
        )
    }

    /** Reintenta la carga inicial. */
    fun reload() {
        val f = flow as? AccountFlow ?: return
        val now = ui ?: return
        if (!now.busy && now.step == LoginUi.Step.LOADING) load(f, null)
    }

    /** El intento de [step] que puede avanzar ahora, para el documento que lo pidió. */
    private fun account(vararg step: LoginUi.Step): AccountFlow? {
        val f = flow as? AccountFlow ?: return null
        val now = ui ?: return null
        if (now.busy || now.step !in step) return null
        if (document == host.document) return f
        close()
        return null
    }

    fun startRecovery(username: String, key: String, code: String?, turnstile: String?) {
        val f = account(LoginUi.Step.RECOVER) ?: return
        advance(f, { f.startRecovery(username, key, code, turnstile) }, { now, e ->
            // La primera vez que se pide el código no es un error.
            val ask = e.code == "totp_required" && !now.needTotp
            ui = now.copy(needTotp = now.needTotp || ask, error = if (ask) null else e, attempt = now.attempt + 1)
        }) { now, _ -> ui = now.copy(step = LoginUi.Step.NEW_PASSWORD) }
    }

    /** Fuerza de la contraseña que se está escribiendo, con las palabras que la web también cuenta. */
    suspend fun score(username: String, password: String): Int? =
        host.scorePassword(password, listOf(username, ui?.brand.orEmpty()))

    /** Contraseña elegida (y aviso aceptado): deriva las claves y muestra la de recuperación. */
    fun prepare(username: String, password: String, accepted: Boolean) {
        val f = account(LoginUi.Step.FORM, LoginUi.Step.NEW_PASSWORD) ?: return
        val start = ui ?: return
        if (start.step == LoginUi.Step.FORM && !accepted) return
        val name = when (f.mode) {
            LoginMode.RECOVER -> f.username
            LoginMode.SETUP -> start.link?.username.orEmpty()
            else -> username.trim().lowercase(Locale.ROOT)
        }
        if (f.mode == LoginMode.INVITE && !USERNAME.matches(name)) return
        advance(f, {
            val score = if (tooShort(password)) 0 else host.scorePassword(password, listOf(name, start.brand)) ?: throw LoginError("strength_unavailable")
            if (score < MIN_SCORE) throw LoginError("weak_password")
            f.prepare(name, password)
        }, { now, e -> ui = now.copy(error = e) }) { now, display ->
            ui = now.copy(step = LoginUi.Step.RECOVERY_KEY, key = ShownKey(display, name, now.brand), attempt = now.attempt + 1)
        }
    }

    /** El usuario dice que guardó la clave y teclea un grupo. Solo entonces se envía algo. */
    fun confirmKey(typed: String, turnstile: String?, rootName: String) {
        val f = account(LoginUi.Step.RECOVERY_KEY) ?: return
        val now = ui ?: return
        if (now.key?.confirms(typed) != true) {
            ui = now.copy(error = LoginError("group_mismatch"))
            return
        }
        this.rootName = rootName
        ui = now.copy(step = LoginUi.Step.SUBMIT, key = null, error = null)
        send(f, turnstile)
    }

    fun retrySubmit(turnstile: String?) {
        send(account(LoginUi.Step.SUBMIT) ?: return, turnstile)
    }

    private fun send(f: AccountFlow, turnstile: String?) {
        if (ui?.link?.totpRequired == true) {
            advance(f, {
                f.build(rootName)
                f.beginTotp()
            }, { now, e -> submitFailed(f, now, e) }) { now, secret ->
                ui = now.copy(step = LoginUi.Step.TOTP_SETUP, totp = secret, attempt = now.attempt + 1)
            }
        } else {
            advance(f, {
                f.build(rootName)
                f.submit(null, turnstile)
            }, { now, e -> submitFailed(f, now, e) }) { _, user -> handOver(f, user) }
        }
    }

    fun submitTotpSetup(code: String, turnstile: String?) {
        val f = account(LoginUi.Step.TOTP_SETUP) ?: return
        advance(f, { f.submit(code, turnstile) }, { now, e -> submitFailed(f, now, e) }) { _, user -> handOver(f, user) }
    }

    private fun submitFailed(f: AccountFlow, now: LoginUi, e: LoginError) {
        when {
            // Ya está hecho en el servidor: no hay nada que repetir.
            f.authenticated -> signInInstead(if (e.code == "identity_mismatch") e.code else "account_ready")
            e.code == "account_maybe" -> signInInstead(e.code)
            e.code == "invalid_link" && f.mode != LoginMode.RECOVER -> {
                abandon()
                ui = LoginUi(step = LoginUi.Step.INVALID_LINK, mode = f.mode, brand = now.brand)
            }
            // Hay que volver a elegir; lo preparado (y la clave mostrada) ya no vale.
            e.code == "invalid_link" -> startOver(LoginError("recovery_expired"))
            e.code == "username_taken" || e.code == "conflict" -> startOver(e)
            else -> ui = now.copy(error = e, attempt = now.attempt + 1)
        }
    }

    /** Aviso para el inicio de sesión: el que ya se ve sin usar, o el próximo. */
    private fun tellNext(result: Next) {
        val now = ui
        if (now?.step == LoginUi.Step.CREDENTIALS && flow == null) {
            ui = now.copy(notice = result.notice, username = result.username)
            return
        }
        next = result
        // El mismo trámite otra vez en pantalla, que ya no se puede repetir: a iniciar sesión.
        if (now?.step in ACCOUNT_START && (flow as? AccountFlow)?.repeats(result.from) == true) goSignIn()
    }

    /** Cierra la pantalla y abre la página de inicio de sesión, donde se verá [next]. */
    private fun goSignIn() {
        close()
        host.openPage("/login")
    }

    private fun startOver(error: LoginError?) {
        val mode = ui?.mode ?: return
        abandon()
        begin(mode, error)
    }

    /** «Empezar de nuevo»: descarta lo preparado. Si el servidor pudo aplicarlo, a iniciar sesión. */
    fun cancel() {
        val now = ui ?: return
        val f = flow as? AccountFlow ?: return
        if (now.busy) return
        if (f.uncertain) signInInstead("account_maybe") else startOver(null)
    }

    /** Deja la pantalla y abre la página de inicio de sesión. */
    fun leave() {
        val now = ui ?: return
        if (now.busy && now.step != LoginUi.Step.LOADING) return
        goSignIn()
    }

    /** Atrás: true si se atiende aquí. Con la clave a la vista no hace nada: se perdería sin avisar. */
    fun back(): Boolean {
        val now = ui ?: return false
        when (now.step) {
            LoginUi.Step.CREDENTIALS, LoginUi.Step.LOADING, LoginUi.Step.INVALID_LINK -> return false
            LoginUi.Step.FORM -> return now.busy
            LoginUi.Step.TOTP -> restart()
            LoginUi.Step.OPENING -> return now.mode != LoginMode.LOGIN
            LoginUi.Step.RECOVER -> leave()
            LoginUi.Step.NEW_PASSWORD -> cancel()
            LoginUi.Step.RECOVERY_KEY, LoginUi.Step.TOTP_SETUP, LoginUi.Step.SUBMIT -> Unit
        }
        return true
    }

    /**
     * La cuenta ya existe (o ya tiene la contraseña nueva) pero no se pudo abrir aquí. El usuario
     * tiene su contraseña y confirmó su clave: solo le falta entrar, en un documento nuevo.
     */
    private fun signInInstead(notice: String) {
        val f = flow as? AccountFlow
        undo()
        abandon()
        linkToken = null
        ui = null
        next = f?.let { Next(notice, it.username, it) }
        host.openPage("/login")
    }

    // --- Entrega a la web --------------------------------------------------------------------

    private suspend fun handOver(f: Attempt, user: SignedIn) {
        val document = document
        val session = f.session
        installing = session
        ui = ui?.copy(step = LoginUi.Step.OPENING, busy = true, totp = null)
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
        linkToken = null
        next = null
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
        next = null
    }

    private fun fail() {
        val now = ui
        if (now != null && now.mode != LoginMode.LOGIN) return signInInstead("account_ready")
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
        if (inFlight === f) return
        scope.launch(io) { f.abandon() }
    }

    private fun errorOf(e: Throwable?): LoginError = when (e) {
        is LoginError -> e
        is CryptoError -> LoginError(e.code.id)
        is IOException -> LoginError("network")
        else -> LoginError("generic")
    }

    companion object {
        const val MIN_LENGTH = 12
        const val MIN_SCORE = 3
        private val ACCOUNT_START =
            setOf(LoginUi.Step.LOADING, LoginUi.Step.INVALID_LINK, LoginUi.Step.FORM, LoginUi.Step.RECOVER)

        fun tooShort(password: String) = password.codePointCount(0, password.length) < MIN_LENGTH
    }
}
