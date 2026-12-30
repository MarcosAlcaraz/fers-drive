package io.github.marcosalcaraz.fersdrive

import android.annotation.SuppressLint
import android.app.Application
import android.content.ActivityNotFoundException
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.view.View
import android.webkit.CookieManager
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebStorage
import android.widget.Toast
import androidx.core.net.toUri
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewFeature
import io.github.marcosalcaraz.fersdrive.account.Account
import io.github.marcosalcaraz.fersdrive.account.AccountPanels
import io.github.marcosalcaraz.fersdrive.account.Page
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol
import io.github.marcosalcaraz.fersdrive.core.Http
import io.github.marcosalcaraz.fersdrive.core.Labels
import io.github.marcosalcaraz.fersdrive.core.PhoneClip
import io.github.marcosalcaraz.fersdrive.core.SecretClipboard
import io.github.marcosalcaraz.fersdrive.core.SecretScreens
import io.github.marcosalcaraz.fersdrive.core.RateLimiter
import io.github.marcosalcaraz.fersdrive.core.ServerProbe
import io.github.marcosalcaraz.fersdrive.explorer.Activity
import io.github.marcosalcaraz.fersdrive.explorer.Explorer
import io.github.marcosalcaraz.fersdrive.explorer.Explorers
import io.github.marcosalcaraz.fersdrive.explorer.Gathered
import io.github.marcosalcaraz.fersdrive.explorer.SourceError
import io.github.marcosalcaraz.fersdrive.explorer.Watch
import io.github.marcosalcaraz.fersdrive.explorer.watched
import io.github.marcosalcaraz.fersdrive.files.IncomingShares
import io.github.marcosalcaraz.fersdrive.files.PendingOpens
import io.github.marcosalcaraz.fersdrive.lock.AppLock
import io.github.marcosalcaraz.fersdrive.login.CookieJar
import io.github.marcosalcaraz.fersdrive.login.KeyVault
import io.github.marcosalcaraz.fersdrive.login.LoginMode
import io.github.marcosalcaraz.fersdrive.login.LoginUi
import io.github.marcosalcaraz.fersdrive.login.PasswordStrength
import io.github.marcosalcaraz.fersdrive.login.ShownKey
import io.github.marcosalcaraz.fersdrive.login.SignedIn
import io.github.marcosalcaraz.fersdrive.settings.AppSettings
import io.github.marcosalcaraz.fersdrive.settings.Settings
import io.github.marcosalcaraz.fersdrive.update.UpdateChecker
import io.github.marcosalcaraz.fersdrive.upload.Transfers
import io.github.marcosalcaraz.fersdrive.upload.UploadService
import io.github.marcosalcaraz.fersdrive.web.AccountSession
import io.github.marcosalcaraz.fersdrive.web.Fullscreen
import io.github.marcosalcaraz.fersdrive.web.WebViewPool
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharingStarted
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.flow.map
import kotlinx.coroutines.flow.stateIn
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.lang.ref.WeakReference
import java.security.SecureRandom

/** Lo que solo puede hacer la actividad visible (selectores, permisos, chooser). */
interface ActivityHost {
    /** Selector del sistema para crear un documento; responde en [AppController.onKitDestination]. */
    fun createTextDocument(name: String): Boolean
    fun launchFileChooser(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean
    suspend fun requestPermission(permission: String): Boolean
    fun startActivitySafely(intent: Intent): Boolean

    /** Impide las capturas de la ventana desde ya. */
    fun protectWindow()

    /** Selector del sistema para subir; responde en [AppController.onUploadsPicked]. */
    fun pickUploads(folder: Boolean, multiple: Boolean): Boolean
}

enum class Screen { WEB, ADD_SERVER, SETTINGS, ACCOUNT }

/**
 * Estado de la app durante la vida del proceso: cuentas, cuenta activa, WebViews vivos, lotes
 * compartidos, subidas, bloqueo y actualizaciones. La actividad solo lo muestra.
 */
// Los perfiles solo se usan si multiProfile (WebViewFeature.MULTI_PROFILE).
@SuppressLint("RequiresFeature", "InlinedApi")
class AppController(val app: Application) {
    val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    val settings = AppSettings(app)
    val multiProfile: Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)
    val bridgeSupported: Boolean = WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)
    val pool = WebViewPool(this)
    val incoming = IncomingShares(app)
    val lock = AppLock(this)
    /** Vídeo de la web a pantalla completa. */
    val fullscreen = Fullscreen<View>()

    private val _accounts = MutableStateFlow<List<Account>>(emptyList())
    val accounts: StateFlow<List<Account>> = _accounts.asStateFlow()
    val settingsState = settings.settings.stateIn(scope, SharingStarted.Eagerly, io.github.marcosalcaraz.fersdrive.settings.Settings())

    private val _loaded = MutableStateFlow(false)
    val loaded = _loaded.asStateFlow()
    private val _activeId = MutableStateFlow<String?>(null)
    val activeId = _activeId.asStateFlow()
    private val _screen = MutableStateFlow(Screen.WEB)
    val screen = _screen.asStateFlow()
    private val _switcher = MutableStateFlow(false)
    val switcherOpen = _switcher.asStateFlow()
    private val _shareChoice = MutableStateFlow<IncomingShares.Batch?>(null)
    val shareChoice = _shareChoice.asStateFlow()
    private val _loadErrors = MutableStateFlow<Set<String>>(emptySet())
    val loadErrors = _loadErrors.asStateFlow()
    private val _update = MutableStateFlow<Pair<String, String>?>(null)
    val update = _update.asStateFlow()
    /** Cambia cada vez que se recrea un WebView, para que la vista lo vuelva a colocar. */
    private val _bridgeReady = MutableStateFlow<Set<String>>(emptySet())
    val bridgeReady = _bridgeReady.asStateFlow()
    private val _poolVersion = MutableStateFlow(0)
    val poolVersion = _poolVersion.asStateFlow()

    /** Inicios de sesión nativos abiertos, por cuenta. */
    private val _logins = MutableStateFlow<Map<String, LoginUi>>(emptyMap())
    val logins = _logins.asStateFlow()

    val strength = PasswordStrength(app, Dispatchers.IO)

    private val vault = KeyVault(File(app.filesDir, "keys"))
    /** Las claves guardadas se tocan en orden: un borrado nunca adelanta a una escritura anterior. */
    @OptIn(ExperimentalCoroutinesApi::class)
    private val vaultIo = Dispatchers.IO.limitedParallelism(1)

    /** Lo guardado con la app bloqueada, a la espera del selector de apps. */
    val pendingOpens = PendingOpens(scope, lock.locked, ::sessionOf)

    /** Explorador nativo de cada cuenta (vacío con el ajuste apagado). */
    val explorers = Explorers(this, vault, vaultIo)

    /** Ajustes de cada cuenta con el explorador abierto. */
    val panels = AccountPanels(this, vault, vaultIo)

    /** Pantallas con claves a la vista, y lo que se copia en ellas. */
    val secrets = SecretScreens { host?.get()?.protectWindow() }
    val clipboard = SecretClipboard(PhoneClip(app), scope)

    private var host: WeakReference<ActivityHost>? = null
    private val transfers = Transfers()
    private var shareTimeout: Job? = null

    val userAgent = "FersDriveAndroid/${BuildConfig.VERSION_NAME}"

    init {
        scope.launch {
            val list = settings.accountsNow()
            _accounts.value = list
            if (!multiProfile) installSharedServiceWorkerPolicy()
            // Perfiles huérfanos (borrado interrumpido), antes de crear ningún WebView.
            cleanOrphanProfiles(list)
            launch(vaultIo) {
                val ids = list.map { it.id }.toSet()
                vault.retain(ids)
                // Apagado, no queda ninguna copia: puede que la app muriera al borrarlas.
                explorers.retain(ids, copies = settings.snapshot().nativeExplorer)
            }
            val active = settings.activeAccountId()?.takeIf { id -> list.any { it.id == id } }
                ?: list.maxByOrNull { it.lastUsedAt }?.id
            _activeId.value = active
            if (settings.snapshot().updateCheck) {
                _update.value = settings.cachedUpdate()?.takeIf { isNewer(it.first) }
            }
            _loaded.value = true
            settings.accounts.collect { _accounts.value = it }
        }
        // Lo que decide si hay que abrir (o cerrar) el explorador nativo.
        scope.launch {
            combine(loaded, settingsState.map { it.nativeExplorer }, activeId, lock.locked, logins.map { it.keys }) { l, on, id, locked, open ->
                listOf(l, on, id, locked, open)
            }.distinctUntilChanged().collect { explorers.ensure() }
        }
        // Bloqueada o en otra cuenta, un vídeo ni se ve ni se sigue oyendo.
        scope.launch {
            lock.locked.collect {
                if (it) {
                    explorers.closeViewers()
                    panels.hide()
                }
                holdMedia()
            }
        }
        scope.launch {
            activeId.collect {
                explorers.closeViewers(except = it)
                panels.hide(except = it)
                fullscreen.exit()
                holdMedia()
            }
        }
        // Se salga como se salga, en los ajustes de la cuenta no queda nada a medias.
        scope.launch { screen.collect { if (it != Screen.ACCOUNT) panels.hide() } }
    }

    fun attachHost(h: ActivityHost?) {
        host = h?.let { WeakReference(it) }
    }

    fun detachHost(h: ActivityHost) {
        if (host?.get() !== h) return
        host = null
        // La vista pertenece a la ventana que se va.
        fullscreen.exit()
    }

    private fun holdMedia() {
        if (lock.locked.value) fullscreen.exit()
        pool.all().forEach(::applyMediaHold)
    }

    /** También con cada página nueva: una recarga pierde la orden anterior. */
    fun applyMediaHold(session: AccountSession) =
        session.holdMedia(lock.locked.value || session.account.id != _activeId.value || explorers.shown(session.account.id) != null)

    fun enterFullscreen(id: String, view: View, onHidden: () -> Unit) {
        val allowed = !lock.locked.value && _activeId.value == id && _screen.value == Screen.WEB && host?.get() != null &&
            explorers.shown(id) == null
        fullscreen.enter(id, view, allowed, onHidden)
    }

    fun setNativeExplorer(on: Boolean) = scope.launch {
        settings.setNativeExplorer(on)
        // Encenderlo es pedirlo en todas.
        if (on) settings.updateAccounts { list -> list.map { it.copy(web = false) } }
        else {
            // Que ya esté cerrado cuando se borre lo suyo.
            settingsState.first { !it.nativeExplorer }
            explorers.turnedOff()
        }
    }

    /** «Seguir en la web» en esa cuenta, o volver al explorador. */
    fun preferWeb(id: String, web: Boolean) = scope.launch {
        settings.updateAccounts { list -> list.map { if (it.id == id) it.copy(web = web) else it } }
        accounts.first { list -> list.none { it.id == id && it.web != web } }
        if (web) pool.get(id)?.openPage("/")
        explorers.ensure()
    }

    // --- Cuentas ---------------------------------------------------------------------------

    fun account(id: String?): Account? = accounts.value.firstOrNull { it.id == id }

    /** Sesión de la cuenta activa (la crea si hace falta). */
    fun activeSession(): AccountSession? {
        val acc = account(_activeId.value) ?: return null
        return pool.obtain(acc)
    }

    fun switchTo(id: String) {
        if (account(id) == null) return
        _activeId.value = id
        _switcher.value = false
        _screen.value = Screen.WEB
        scope.launch {
            settings.setActive(id)
            settings.updateAccounts { list -> list.map { if (it.id == id) it.copy(lastUsedAt = System.currentTimeMillis()) else it } }
        }
        deliverIncoming(id)
    }

    suspend fun addAccount(origin: String, label: String, info: ServerProbe.Info, startPath: String? = null): String {
        val now = System.currentTimeMillis()
        val id = ByteArray(16).also(SecureRandom()::nextBytes).joinToString("") { "%02x".format(it) }
        val acc = Account(
            id = id,
            origin = origin,
            label = label.trim().take(BridgeProtocol.MAX_LABEL).ifEmpty { origin.removePrefix("https://") },
            serverVersion = info.version,
            turnstileOrigin = info.turnstileOrigin,
            createdAt = now,
            lastUsedAt = now,
        )
        settings.updateAccounts { it + acc }
        _accounts.value = (_accounts.value.filterNot { it.id == id }) + acc
        if (startPath != null) startPaths[id] = startPath
        // Un lote compartido antes de tener cuentas va a la primera.
        incoming.unassigned().forEach { it.accountId = id }
        switchTo(id)
        return id
    }

    /** Página con la que se abre una cuenta recién añadida (enlace de alta); solo en memoria. */
    private val startPaths = HashMap<String, String>()

    fun takeStartPath(id: String): String? = startPaths.remove(id)

    fun renameAccount(id: String, label: String) = scope.launch {
        val clean = label.trim().take(BridgeProtocol.MAX_LABEL)
        if (clean.isEmpty()) return@launch
        settings.updateAccounts { list -> list.map { if (it.id == id) it.copy(label = clean) else it } }
    }

    /** Quita una cuenta y todos sus datos locales (perfil del WebView incluido). */
    fun removeAccount(id: String) = scope.launch {
        val acc = account(id) ?: return@launch
        explorers.remove(id)
        panels.remove(id)
        pendingOpens.cancel(id)
        incoming.releaseAccount(id)
        onUploadActivity(id, false, 0, 0)
        if (multiProfile) {
            // Primero se vacía (cookies y almacenamiento), por si el borrado del perfil falla.
            try {
                ProfileStore.getInstance().getProfile(acc.profileName)?.let { p ->
                    p.cookieManager.removeAllCookies(null)
                    p.webStorage.deleteAllData()
                }
            } catch (_: Exception) {
            }
            pool.remove(id)
            // El WebView se destruye de forma asíncrona: se reintenta en los siguientes ciclos.
            for (wait in listOf(0L, 250L, 1000L)) {
                delay(wait)
                val deleted = try {
                    ProfileStore.getInstance().deleteProfile(acc.profileName)
                } catch (_: Exception) {
                    false
                }
                if (deleted || ProfileStore.getInstance().getProfile(acc.profileName) == null) break
            }
            // Si sigue en uso, cleanOrphanProfiles lo borra en el siguiente arranque.
        } else {
            pool.remove(id)
            val others = accounts.value.filter { it.id != id }
            when {
                others.isEmpty() -> {
                    CookieManager.getInstance().removeAllCookies(null)
                    WebStorage.getInstance().deleteAllData()
                }
                others.none { it.origin == acc.origin } -> clearSharedOrigin(acc.origin)
            }
        }
        forgetKeys(id)
        settings.updateAccounts { list -> list.filterNot { it.id == id } }
        if (_activeId.value == id) {
            val next = accounts.value.filter { it.id != id }.maxByOrNull { it.lastUsedAt }?.id
            _activeId.value = next
            settings.setActive(next)
        }
        _poolVersion.value++
    }

    /** Sin perfiles: borra lo que se pueda del origen en el perfil compartido. */
    private fun clearSharedOrigin(origin: String) {
        WebStorage.getInstance().deleteOrigin(origin)
        val cm = CookieManager.getInstance()
        val host = origin.removePrefix("https://").substringBefore(':')
        // CookieManager no dice el dominio ni la ruta: se caducan las variantes posibles
        // (cookie de host, Domain= del host y de sus dominios padre; rutas / y /api).
        val labels = host.split('.')
        val domains = listOf(null) + (0 until maxOf(labels.size - 1, 1)).map { labels.drop(it).joinToString(".") }
        val paths = listOf("/", "/api", "/api/")
        cm.getCookie(origin)?.split(';')?.map { it.substringBefore('=').trim() }?.filter { it.isNotEmpty() }?.forEach { name ->
            for (d in domains) for (p in paths) {
                cm.setCookie(origin, "$name=; Max-Age=0; Path=$p; Secure" + (d?.let { "; Domain=$it" } ?: ""))
            }
        }
        cm.flush()
    }

    /** Sin perfiles: el service worker compartido solo llega a los orígenes de las cuentas. */
    private fun installSharedServiceWorkerPolicy() {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_BASIC_USAGE) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.SERVICE_WORKER_SHOULD_INTERCEPT_REQUEST)
        ) return
        androidx.webkit.ServiceWorkerControllerCompat.getInstance().setServiceWorkerClient(
            object : androidx.webkit.ServiceWorkerClientCompat() {
                override fun shouldInterceptRequest(request: android.webkit.WebResourceRequest): android.webkit.WebResourceResponse? {
                    val url = request.url.toString()
                    val ok = accounts.value.any { a ->
                        io.github.marcosalcaraz.fersdrive.core.NavigationPolicy(a.origin)
                            .also { it.turnstileOrigin = a.turnstileOrigin }.allowRequest(url, false)
                    }
                    return if (ok) null else AccountSession.forbidden()
                }
            },
        )
    }

    /** Perfiles que ya no corresponden a ninguna cuenta (p. ej. un borrado interrumpido). */
    private fun cleanOrphanProfiles(list: List<Account>) {
        if (!multiProfile) return
        val keep = list.map { it.profileName }.toSet()
        val store = ProfileStore.getInstance()
        store.allProfileNames.filter { it.startsWith("acct-") && it !in keep }.forEach {
            try {
                store.deleteProfile(it)
            } catch (_: Exception) {
            }
        }
    }

    private val sessionPending = HashMap<String, Triple<Boolean, String?, String?>>()

    /** Como mucho una escritura por cuenta y segundo; siempre se aplica el último estado. */
    fun onSessionChanged(id: String, signedIn: Boolean, username: String?, serverName: String?) {
        // Sesión cerrada o caducada: sus claves ya no sirven.
        if (signedIn) {
            pendingOpens.check(id)
            explorers.ensure(retry = true)
        } else {
            forgetKeys(id)
        }
        val first = !sessionPending.containsKey(id)
        sessionPending[id] = Triple(signedIn, Labels.clean(username), Labels.clean(serverName))
        if (!first) return
        scope.launch {
            while (true) {
                val (s, u, n) = sessionPending[id] ?: break
                settings.updateAccounts { list ->
                    list.map { if (it.id == id) it.copy(signedIn = s, username = u, serverName = n) else it }
                }
                delay(1000)
                if (sessionPending[id] == Triple(s, u, n)) {
                    sessionPending.remove(id)
                    break
                }
            }
        }
    }

    /** Refresca el origen de Turnstile de una cuenta (puede cambiar en el servidor). */
    fun refreshServerInfo(id: String) = scope.launch {
        val acc = account(id) ?: return@launch
        val t = withContext(Dispatchers.IO) { ServerProbe.fetchTurnstileOrigin(acc.origin, userAgent) }
        pool.get(id)?.policy?.turnstileOrigin = t
        if (t != acc.turnstileOrigin) {
            settings.updateAccounts { list -> list.map { if (it.id == id) it.copy(turnstileOrigin = t) else it } }
        }
    }

    // --- Inicio de sesión nativo -------------------------------------------------------------

    fun showLogin(id: String, ui: LoginUi?) {
        _logins.value = if (ui == null) _logins.value - id else _logins.value + (id to ui)
        closeMeter()
    }

    /** Sin ninguna pantalla que lo use, el medidor (y lo que hubiera en su memoria) se cierra. */
    fun closeMeter() {
        if (_logins.value.values.none { it.mode != LoginMode.LOGIN }) scope.launch { strength.close() }
    }

    private class Kit(val key: ShownKey, val text: String)
    private var kit: Kit? = null

    /** Guarda el kit de emergencia donde elija el usuario. */
    fun saveKit(key: ShownKey, text: String) {
        kit = Kit(key, text)
        if (host?.get()?.createTextDocument(key.fileName) != true) {
            kit = null
            toast(app.getString(R.string.recovery_save_failed))
        }
    }

    /**
     * Destino elegido (o null). Solo se escribe si esa clave sigue valiendo: si el intento se
     * anuló o el proceso se reinició, el documento vacío que creó el selector se borra.
     */
    fun onKitDestination(uri: Uri?) {
        val k = kit
        kit = null
        if (uri == null) return
        scope.launch {
            val saved = k != null && withContext(Dispatchers.IO) {
                try {
                    val out = app.contentResolver.openOutputStream(uri, "wt") ?: return@withContext false
                    // Abrirlo puede tardar (nube): se mira justo antes y después de escribir.
                    out.use { if (!k.key.discarded) it.write(k.text.toByteArray(Charsets.UTF_8)) }
                    !k.key.discarded
                } catch (_: Exception) {
                    false
                }
            }
            if (!saved) withContext(Dispatchers.IO) {
                try {
                    android.provider.DocumentsContract.deleteDocument(app.contentResolver, uri)
                } catch (_: Exception) {
                }
            }
            toast(app.getString(if (saved) R.string.recovery_saved_file else R.string.recovery_save_failed))
        }
    }

    /** Copia un secreto, que se borra solo (ver [SecretClipboard]). */
    fun copySecret(text: String) {
        clipboard.copy(text)
        copied()
    }

    fun copyLink(url: String) {
        clipboard.copyLink(url)
        copied()
    }

    /** Desde Android 13 lo confirma el sistema. */
    private fun copied() {
        if (Build.VERSION.SDK_INT < 33) toast(app.getString(R.string.copied))
    }

    /** Ajustes de la cuenta activa; sin su explorador abierto, los de la web. */
    fun showAccountSettings(page: Page = Page.INDEX) {
        val id = _activeId.value ?: return
        val panel = panels.open.value[id]
        if (panel == null) {
            show(Screen.WEB)
            return explorers.openInWeb(id, "/settings")
        }
        panel.open(page)
        show(Screen.ACCOUNT)
    }

    /** Abre el alta de TOTP en la app de códigos; [uri] ya se comprobó (`TotpSecret.of`). */
    fun openAuthenticator(uri: String) {
        val intent = Intent(Intent.ACTION_VIEW, uri.toUri())
        val ok = try {
            host?.get()?.startActivitySafely(intent) ?: false
        } catch (_: SecurityException) {
            false
        }
        if (!ok) toast(app.getString(R.string.totp_no_app))
    }

    /** Un enlace, a la app que se elija. */
    fun sendText(text: String) = launchChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text), R.string.share_with)

    suspend fun sealKeys(account: Account, user: SignedIn): ByteArray? =
        withContext(vaultIo) { vault.seal(account.id, account.origin, user) }

    fun storeKeys(id: String, sealed: ByteArray) {
        scope.launch(vaultIo) {
            try {
                vault.store(id, sealed)
                withContext(Dispatchers.Main) { explorers.keysStored(id) }
            } catch (_: IOException) {
                // Sin copia: la fase 2 pedirá la contraseña.
                vault.delete(id)
            }
        }
    }

    /** El servidor rechazó la sesión del explorador. */
    fun onExplorerSessionLost(account: Account) {
        val dead = explorers.open.value[account.id]?.session
        if (CookieJar.sessionOf(cookies(account).getCookie(account.origin)) != dead) return explorers.ensure()
        dropSession(account)
    }

    /** La sesión de la cuenta ya no vale: fuera las claves de la app y las que guardó su web, que pide entrar. */
    fun dropSession(account: Account) {
        // Antes de que se cierre el explorador, que es quien lo sabe.
        val user = explorers.open.value[account.id]?.userId
        forgetKeys(account.id)
        // Si su WebView se había descartado, hace falta uno para borrar solo eso.
        val web = pool.obtain(account)
        scope.launch { web.endSession(user) }
    }

    /** Quita la sesión del perfil de la cuenta. */
    fun clearCookie(account: Account) {
        val manager = cookies(account)
        manager.setCookie(account.origin, CookieJar.CLEAR_SESSION)
        scope.launch(Dispatchers.IO) { manager.flush() }
    }

    /** Sin perfiles, otra cuenta del mismo origen guarda lo de su web en el mismo sitio. */
    fun sharesWebStorage(account: Account) =
        !multiProfile && accounts.value.any { it.id != account.id && it.origin == account.origin }

    /** Todo lo que guardan las páginas del origen de una cuenta. Compartido con otra, nada: perdería sus datos. */
    fun clearWebStorage(account: Account) {
        when {
            sharesWebStorage(account) -> Unit
            multiProfile -> ProfileStore.getInstance().getProfile(account.profileName)?.webStorage?.deleteOrigin(account.origin)
            else -> WebStorage.getInstance().deleteOrigin(account.origin)
        }
    }

    /** Cookie de sesión del perfil de una cuenta, o null. */
    fun sessionOf(id: String): String? =
        account(id)?.let { CookieJar.sessionOf(cookies(it).getCookie(it.origin)) }

    /** Cookies del perfil de una cuenta (o las compartidas, sin perfiles). */
    fun cookies(account: Account): CookieManager =
        if (multiProfile) ProfileStore.getInstance().getOrCreateProfile(account.profileName).cookieManager
        else CookieManager.getInstance()

    /** Las claves guardadas y todo lo abierto con ellas. */
    fun forgetKeys(id: String) {
        pendingOpens.cancel(id)
        explorers.forget(id)
        scope.launch(vaultIo) { vault.delete(id) }
    }

    // --- Pantallas -------------------------------------------------------------------------

    fun showSwitcher() {
        _switcher.value = true
    }

    fun hideSwitcher() {
        _switcher.value = false
    }

    /** La ventana no se deja capturar. Antes de Android 13 es la única forma de tapar la miniatura de Recientes. */
    fun secureWindow(s: Settings) = s.flagSecure || (Build.VERSION.SDK_INT < 33 && lock.enabled())

    fun show(screen: Screen) {
        if (screen != Screen.WEB) fullscreen.exit()
        _switcher.value = false
        _screen.value = screen
    }

    /** Atrás: cierra lo nativo, luego historial web; false para salir. */
    fun handleBack(): Boolean {
        if (_shareChoice.value != null) {
            _shareChoice.value?.let { incoming.release(it.id) }
            _shareChoice.value = null
            return true
        }
        if (_switcher.value) {
            _switcher.value = false
            return true
        }
        if (_screen.value == Screen.ACCOUNT && panels.open.value[_activeId.value]?.back() == true) return true
        if (_screen.value != Screen.WEB && accounts.value.isNotEmpty()) {
            _screen.value = Screen.WEB
            return true
        }
        if (fullscreen.exit()) return true
        val id = _activeId.value ?: return false
        explorers.shown(id)?.let { return it.back() }
        if (id !in _logins.value && explorers.backFromWeb(id)) return true
        val session = pool.get(id) ?: return false
        if (session.login.ui != null) return session.login.back()
        val wv = session.webView
        if (wv.canGoBack()) {
            wv.goBack()
            return true
        }
        return false
    }

    fun setLoadError(id: String, error: Boolean) {
        _loadErrors.value = if (error) _loadErrors.value + id else _loadErrors.value - id
    }

    fun onRendererGone(id: String) {
        scope.launch {
            pool.remove(id)
            _poolVersion.value++
        }
    }

    fun reload(id: String) {
        setLoadError(id, false)
        pool.get(id)?.webView?.reload()
    }

    // --- Archivos --------------------------------------------------------------------------

    fun showFileChooser(callback: ValueCallback<Array<Uri>>, params: WebChromeClient.FileChooserParams): Boolean {
        val h = host?.get() ?: return false
        return h.launchFileChooser(callback, params)
    }

    suspend fun requestPermission(permission: String): Boolean = host?.get()?.requestPermission(permission) ?: false

    /**
     * Guardado con la sesión [session]. «Abrir con» y «Enviar» esperan al desbloqueo; si esa sesión deja
     * de estar, no se abre nada y [discard] borra el archivo.
     */
    fun onSaved(
        accountId: String,
        session: String?,
        mode: BridgeProtocol.SaveMode,
        uri: Uri,
        name: String,
        mime: String,
        discard: () -> Unit,
    ) {
        val (intent, title) = when (mode) {
            BridgeProtocol.SaveMode.DOWNLOAD -> return toast(app.getString(R.string.saved_to_downloads))
            BridgeProtocol.SaveMode.OPEN -> Intent(Intent.ACTION_VIEW).setDataAndType(uri, mime) to R.string.open_with
            BridgeProtocol.SaveMode.SHARE ->
                Intent(Intent.ACTION_SEND).setType(mime).putExtra(Intent.EXTRA_STREAM, uri) to R.string.share_with
        }
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        pendingOpens.add(accountId, session, { scope.launch(Dispatchers.IO) { discard() } }) { launchChooser(intent, title) }
    }

    private fun launchChooser(intent: Intent, title: Int) {
        val chooser = Intent.createChooser(intent, app.getString(title))
        val ok = host?.get()?.startActivitySafely(chooser) ?: false
        if (!ok) toast(app.getString(R.string.no_app_to_open))
    }

    fun onUnsupportedDownload() = toast(app.getString(R.string.download_unsupported))

    private val navLimiter = RateLimiter()

    /** Navegación de nivel superior a otro sitio: al navegador, como mucho una por segundo. */
    fun openExternalNavigation(url: String) {
        if (navLimiter.tryAcquire("nav")) openExternal(url)
    }

    /** Abre una URL https (comprobada con el mismo parser que usará el intent). */
    fun openExternal(url: String): Boolean {
        val uri = url.toUri()
        if (uri.scheme != "https" || uri.host.isNullOrEmpty() || uri.userInfo != null) return false
        val intent = Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)
        val ok = host?.get()?.startActivitySafely(intent) ?: try {
            app.startActivity(intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            true
        } catch (_: ActivityNotFoundException) {
            false
        }
        if (!ok) toast(app.getString(R.string.no_app_to_open))
        return true
    }

    fun hasLegacyStoragePermission(): Boolean =
        androidx.core.content.ContextCompat.checkSelfPermission(app, android.Manifest.permission.WRITE_EXTERNAL_STORAGE) ==
            android.content.pm.PackageManager.PERMISSION_GRANTED

    /** Android 8-9: pide el permiso de Descargas sin que ninguna petición del puente espere. */
    fun askLegacyStoragePermission() {
        scope.launch {
            if (requestPermission(android.Manifest.permission.WRITE_EXTERNAL_STORAGE)) {
                toast(app.getString(R.string.storage_permission_granted))
            }
        }
    }

    fun toast(text: String) = Toast.makeText(app, text, Toast.LENGTH_LONG).show()

    // --- Compartir hacia la app ------------------------------------------------------------

    fun handleShareIntent(intent: Intent) {
        if (intent.action != Intent.ACTION_SEND && intent.action != Intent.ACTION_SEND_MULTIPLE) return
        scope.launch {
            loaded.first { it }
            val batch = withContext(Dispatchers.IO) { incoming.fromIntent(intent) }
            if (batch == null) {
                toast(app.getString(R.string.share_nothing))
                return@launch
            }
            if (batch.truncated) toast(app.getString(R.string.share_truncated, IncomingShares.MAX_FILES))
            incoming.add(batch)
            val list = accounts.value
            when {
                list.isEmpty() -> {
                    toast(app.getString(R.string.share_add_server_first))
                    show(Screen.ADD_SERVER)
                }
                list.size == 1 -> chooseShareTarget(batch, list[0].id)
                else -> _shareChoice.value = batch
            }
        }
    }

    fun chooseShareTarget(batch: IncomingShares.Batch, accountId: String) {
        _shareChoice.value = null
        batch.accountId = accountId
        if (!settingsState.value.nativeExplorer) return switchTo(accountId)
        // Lo sube el explorador si se abre sin pedir nada; si no, la web.
        batch.routing = true
        switchTo(accountId)
        scope.launch {
            val explorer = explorers.ready(accountId)
            val files = if (explorer == null) emptyList() else Watch().let { w ->
                try {
                    watched(scope, explorers.files, Dispatchers.IO, w, Explorer.SHARE_MS) { explorers.phone.shared(batch, w) }
                } catch (_: SourceError) {
                    // La otra app no responde: que lo intente la web.
                    emptyList()
                }
            }
            batch.routing = false
            // La cuenta pudo quitarse, o la sesión cambiar, mientras tanto.
            if (incoming.pendingFor(accountId).none { it === batch }) return@launch
            if (files.isNotEmpty() && explorers.open.value[accountId] === explorer) {
                incoming.release(batch.id)
                explorers.backToExplorer(accountId)
                explorer!!.offer(files)
            } else {
                explorers.showWeb(accountId)
                deliverIncoming(accountId)
            }
        }
    }

    // --- Subidas del explorador nativo -----------------------------------------------------

    private class Pick(val accountId: String, val explorer: Explorer, val folder: Boolean, val add: ((Watch) -> Gathered) -> Unit)
    private var pick: Pick? = null

    /** Elige con el selector del sistema lo que recibirá [add], si para entonces sigue el mismo explorador. */
    fun pickUploads(accountId: String, explorer: Explorer, folder: Boolean, multiple: Boolean, add: ((Watch) -> Gathered) -> Unit) {
        pick = Pick(accountId, explorer, folder, add)
        if (host?.get()?.pickUploads(folder, multiple) == true) return
        pick = null
        toast(app.getString(R.string.explorer_no_picker))
    }

    fun onUploadsPicked(uris: List<Uri>) {
        val p = pick
        pick = null
        if (uris.isEmpty()) return
        scope.launch {
            // Nada se sube mientras la app está bloqueada.
            lock.locked.first { !it }
            // Otra sesión, o Android cerró la app con el selector delante.
            if (p == null || explorers.open.value[p.accountId] !== p.explorer) {
                return@launch toast(app.getString(R.string.explorer_pick_lost))
            }
            p.add { w -> if (p.folder) explorers.phone.folder(uris[0], w) else explorers.phone.documents(uris, w) }
        }
    }

    fun cancelShareChoice() {
        _shareChoice.value?.let { incoming.release(it.id) }
        _shareChoice.value = null
    }

    fun onBridgeLost(id: String) {
        _bridgeReady.value = _bridgeReady.value - id
        // El documento que subía ya no existe: fuera la notificación y la prioridad.
        if (transfers.hasWeb(id)) onUploadActivity(id, false, 0, 0)
    }

    fun onBridgeReady(id: String) {
        pool.get(id)?.let(::applyMediaHold)
        _bridgeReady.value = _bridgeReady.value + id
        pool.get(id)?.onBridgeReady()
        refreshServerInfo(id)
        deliverIncoming(id)
        if (_update.value != null) pool.get(id)?.let(::sendUpdate)
    }

    /** Entrega los lotes de una cuenta en cuanto su web ha dicho `hello`. */
    private var unlockWait: Job? = null

    private fun deliverIncoming(id: String) {
        // Solo lo que la web aún no ha empezado a leer (lo demás ya lo tiene).
        val pending = incoming.unacknowledgedFor(id)
        if (pending.isEmpty()) return
        // Nada se sube mientras la app está bloqueada.
        if (lock.locked.value) {
            if (unlockWait?.isActive != true) {
                unlockWait = scope.launch {
                    lock.locked.first { !it }
                    _activeId.value?.let(::deliverIncoming)
                }
            }
            return
        }
        val session = pool.get(id)
        if (session == null || !session.bridge.ready) {
            shareTimeout?.cancel()
            shareTimeout = scope.launch {
                delay(30_000)
                if (incoming.unacknowledgedFor(id).any { !it.delivered } && pool.get(id)?.bridge?.ready != true) {
                    toast(app.getString(if (bridgeSupported) R.string.share_server_unsupported else R.string.share_webview_unsupported))
                }
            }
            return
        }
        // Lo sube la web, que pregunta dónde.
        explorers.showWeb(id)
        for (b in pending) {
            if (session.bridge.sendEvent("incoming.files", incoming.eventPayload(b))) b.delivered = true
        }
    }

    // --- Subidas ---------------------------------------------------------------------------

    /** Subidas que hace la web de una cuenta. */
    fun onUploadActivity(id: String, active: Boolean, done: Long, total: Long) {
        val before = transfers.notice() != null
        transfers.web(id, active, done, total)
        pool.get(id)?.setUploading(active)
        showTransfers(before)
    }

    private var alive: Job? = null

    /** Transferencias del explorador nativo de una cuenta; null, ninguna. */
    fun onNativeActivity(id: String, activity: Activity?) {
        val before = transfers.notice() != null
        transfers.native(id, activity)
        if (!transfers.nativeActive) {
            alive?.cancel()
            alive = null
            if (before) showTransfers(true)
            return
        }
        showTransfers(before)
        // Una petición lenta no avisa de nada y el servicio la daría por parada.
        if (alive == null) alive = scope.launch {
            while (true) {
                delay(30_000)
                showTransfers(true)
            }
        }
    }

    private fun showTransfers(before: Boolean) {
        val notice = transfers.notice()
        if (notice != null) {
            scope.launch {
                requestPermission(android.Manifest.permission.POST_NOTIFICATIONS)
            }
            UploadService.update(app, notice)
        } else if (before || UploadService.gate.wanted || UploadService.gate.userStopped) {
            UploadService.stop(app)
        }
    }

    // --- Actualizaciones -------------------------------------------------------------------

    private fun isNewer(tag: String): Boolean {
        val current = io.github.marcosalcaraz.fersdrive.core.SemVer.parse(BuildConfig.VERSION_NAME.substringBefore('+')) ?: return false
        val v = io.github.marcosalcaraz.fersdrive.core.SemVer.fromAndroidTag(tag) ?: return false
        return v > current
    }

    private var updateJob: Job? = null

    /**
     * Al abrir la app y al volver a ella: pregunta a GitHub como mucho cada 15 minutos y, si no
     * toca o falla, sirve el último resultado. Los fallos son silenciosos.
     */
    fun checkForUpdate() {
        if (updateJob?.isActive == true) return
        updateJob = scope.launch {
            loaded.first { it }
            try {
                refreshUpdate()
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Sin red o sin poder guardar: se reintenta la próxima vez que se abra la app.
            }
        }
    }

    private suspend fun refreshUpdate() {
        if (!settings.snapshot().updateCheck) return
        setUpdate(settings.cachedUpdate()?.takeIf { isNewer(it.first) })
        val now = System.currentTimeMillis()
        if (!UpdateChecker.shouldCheck(settings.lastUpdateCheck(), now)) return
        val found = try {
            withContext(Dispatchers.IO) {
                UpdateChecker.check(BuildConfig.UPDATE_REPO, BuildConfig.VERSION_NAME, userAgent)
            }
        } catch (_: Http.Status) {
            // GitHub respondió (p. ej. 403/429): se espera a la siguiente ventana.
            settings.setLastUpdateCheck(now)
            return
        }
        settings.setUpdateResult(now, found?.tag, found?.url)
        setUpdate(found?.let { it.tag to it.url })
    }

    fun setUpdateCheck(enabled: Boolean) {
        updateJob?.cancel()
        scope.launch {
            settings.setUpdateCheck(enabled)
            if (enabled) checkForUpdate() else setUpdate(null)
        }
    }

    private fun setUpdate(value: Pair<String, String>?) {
        if (_update.value == value) return
        _update.value = value
        pool.all().forEach(::sendUpdate)
    }

    /** Cuenta a la web qué versión nueva hay (o ninguna), para el botón de su cabecera. */
    private fun sendUpdate(session: AccountSession) {
        session.bridge.sendEvent("update.available", UpdateChecker.eventPayload(_update.value?.first))
    }

    /** Abre la página de la versión nueva; la dirección es siempre la que comprobó la app. */
    fun openUpdate(): Boolean = _update.value?.let { openExternal(it.second) } ?: false
}
