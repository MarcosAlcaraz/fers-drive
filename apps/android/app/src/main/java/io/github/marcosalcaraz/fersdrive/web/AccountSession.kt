package io.github.marcosalcaraz.fersdrive.web

import android.annotation.SuppressLint
import android.content.MutableContextWrapper
import android.graphics.Bitmap
import android.net.Uri
import android.os.SystemClock
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProfileStore
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.BuildConfig
import io.github.marcosalcaraz.fersdrive.account.Account
import io.github.marcosalcaraz.fersdrive.bridge.BridgeHandler
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.core.NavigationPolicy
import io.github.marcosalcaraz.fersdrive.login.CookieJar
import io.github.marcosalcaraz.fersdrive.login.LoginHost
import io.github.marcosalcaraz.fersdrive.login.LoginHttp
import io.github.marcosalcaraz.fersdrive.login.LoginTransport
import io.github.marcosalcaraz.fersdrive.login.LoginMode
import io.github.marcosalcaraz.fersdrive.login.LoginUi
import io.github.marcosalcaraz.fersdrive.login.NativeLogin
import io.github.marcosalcaraz.fersdrive.login.SignedIn
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.ByteArrayInputStream
import kotlin.coroutines.resume

/**
 * El WebView vivo de una cuenta: perfil aislado, endurecimiento, política de navegación y puente.
 * Se crea con un `MutableContextWrapper` para sobrevivir a la recreación de la actividad.
 */
// Los perfiles solo se usan si controller.multiProfile (WebViewFeature.MULTI_PROFILE).
@SuppressLint("RequiresFeature")
class AccountSession(
    private val controller: AppController,
    val account: Account,
    val context: MutableContextWrapper,
) : LoginHost {
    val policy = NavigationPolicy(account.origin).also { it.turnstileOrigin = account.turnstileOrigin }
    val bridge = BridgeHandler(controller, account.id, account.origin)
    val webView: WebView = WebView(context)
    val login = NativeLogin(this, account.origin, controller.scope, Dispatchers.IO, SystemClock::elapsedRealtime)
    private val cookies: CookieManager get() = controller.cookies(account)
    /** Alta, configuración o recuperación a medias: destruirla perdería la clave que se está mostrando. */
    val creatingAccount get() = login.ui?.let { it.mode != LoginMode.LOGIN } == true
    @Volatile var uploading = false
        private set

    init {
        if (controller.multiProfile) {
            // Debe ir antes de cualquier otro uso del WebView.
            val profile = ProfileStore.getInstance().getOrCreateProfile(account.profileName)
            WebViewCompat.setProfile(webView, account.profileName)
            // Las peticiones del service worker no pasan por el WebViewClient: misma política.
            profile.serviceWorkerController.setServiceWorkerClient(
                object : android.webkit.ServiceWorkerClient() {
                    override fun shouldInterceptRequest(request: WebResourceRequest): WebResourceResponse? =
                        if (policy.allowRequest(request.url.toString(), false)) null else forbidden()
                },
            )
        }
        configure()
        bridge.login = login
        if (WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            WebViewCompat.addWebMessageListener(webView, JS_OBJECT, setOf(account.origin), bridge)
        }
        // Un enlace de alta pegado al añadir la cuenta: se abre en su página, una sola vez.
        webView.loadUrl(account.origin + (controller.takeStartPath(account.id) ?: "/"))
    }

    companion object {
        const val JS_OBJECT = "fersDriveNative"
        private val EMPTY = ByteArray(0)
        private const val HOLD_MEDIA = "window.fdMediaHold=true;window.dispatchEvent(new Event('fdMediaHold'));" +
            "document.querySelectorAll('video,audio').forEach(function(m){m.pause()})"
        /** Entrada nueva del historial, con la forma que usa React Router (`usr`, `key`, `idx`). */
        private const val NAVIGATE = "(function(p){var s=history.state;history.pushState({usr:null," +
            "key:Math.random().toString(36).slice(2,10),idx:(s&&s.idx||0)+1},'',p);" +
            "window.dispatchEvent(new PopStateEvent('popstate',{state:history.state}));return true})"
        /** ¿Hay un enrutador en marcha? Deja su `idx` en la entrada en cuanto arranca. */
        private const val ROUTER = "!!(history.state&&typeof history.state.idx==='number')"
        private const val RELEASE_MEDIA = "window.fdMediaHold=false"

        fun forbidden() =
            WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(EMPTY))
    }

    @SuppressLint("SetJavaScriptEnabled")
    private fun configure() {
        webView.layoutParams = ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        with(webView.settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            @Suppress("DEPRECATION")
            allowFileAccessFromFileURLs = false
            @Suppress("DEPRECATION")
            allowUniversalAccessFromFileURLs = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            safeBrowsingEnabled = true
            mediaPlaybackRequiresUserGesture = true
            userAgentString = "$userAgentString FersDriveAndroid/${BuildConfig.VERSION_NAME.substringBefore('+')}"
        }
        webView.webViewClient = Client()
        webView.webChromeClient = Chrome()
        webView.setDownloadListener { _, _, _, _, _ -> controller.onUnsupportedDownload() }
    }

    fun setUploading(active: Boolean) {
        if (uploading == active) return
        uploading = active
        // Durante una subida larga, el renderer conserva su prioridad aunque no se vea.
        webView.setRendererPriorityPolicy(
            if (active) WebView.RENDERER_PRIORITY_IMPORTANT else WebView.RENDERER_PRIORITY_BOUND,
            !active,
        )
    }

    // --- Inicio de sesión nativo --------------------------------------------------------------

    override val canIsolateTurnstile get() = controller.multiProfile
    override val locked get() = controller.lock.locked.value
    override val document get() = bridge.generation

    override fun transport(): LoginTransport =
        LoginHttp(account.origin, webView.settings.userAgentString, CookieJar(cookies.getCookie(account.origin)))

    override fun show(ui: LoginUi?) = controller.showLogin(account.id, ui)

    override fun sendEvent(name: String, payload: JSONObject) = bridge.sendEvent(name, payload)

    override suspend fun installCookies(setCookies: List<String>, current: () -> Boolean) {
        val manager = cookies
        for (c in setCookies) {
            // Las escrituras se aplican en el orden en que se piden, siempre desde el hilo principal.
            if (!current()) return
            suspendCancellableCoroutine { done -> manager.setCookie(account.origin, c) { done.resume(Unit) } }
        }
        withContext(Dispatchers.IO) { manager.flush() }
    }

    override fun clearSession(session: String) {
        val manager = cookies
        if (CookieJar.sessionOf(manager.getCookie(account.origin)) != session) return
        manager.setCookie(account.origin, CookieJar.CLEAR_SESSION)
        controller.scope.launch(Dispatchers.IO) {
            try {
                manager.flush()
            } catch (_: IllegalStateException) {
                // El perfil se acaba de borrar con la cuenta.
            }
        }
        controller.forgetKeys(account.id)
    }

    override suspend fun sealKeys(user: SignedIn): ByteArray? = controller.sealKeys(account, user)

    override fun storeKeys(sealed: ByteArray) = controller.storeKeys(account.id, sealed)

    override val canScorePasswords get() = controller.strength.supported

    override suspend fun scorePassword(password: String, inputs: List<String>) = controller.strength.score(password, inputs)

    /** En otra vuelta del hilo principal: puede pedirse mientras empieza a cargar otra página. */
    override fun openPage(path: String) {
        webView.post { if (!destroyed) webView.loadUrl(account.origin + path) }
    }

    /** Posición en el historial, para saber cuándo «atrás» vuelve al explorador nativo. */
    fun historyIndex(): Int = webView.copyBackForwardList().currentIndex

    private var onLeave: (Int) -> Unit = {}
    private val visits = VisitQueue(controller.scope, ::navigate) { path, wanted ->
        // No saludó a tiempo. Si aun así su enrutador está en marcha, tampoco se recarga.
        if (!destroyed) {
            val before = historyIndex()
            webView.evaluateJavascript("$ROUTER&&$NAVIGATE(${JSONObject.quote(path)})") { moved ->
                if (destroyed || !wanted()) return@evaluateJavascript
                onLeave(before)
                if (moved != "true") webView.loadUrl(account.origin + path)
            }
        }
    }

    /**
     * Va a [path]. Con la web en marcha la mueve su propio enrutador, porque recargarla cortaría lo que
     * esté subiendo; si aún no está lista, espera. [onLeave] recibe la posición del historial al salir.
     */
    fun visit(path: String, onLeave: (Int) -> Unit) {
        this.onLeave = onLeave
        visits.cancel()
        when {
            bridge.ready -> navigate(path)
            // Nada cargado, o solo una página de error: no hay nada que perder.
            historyIndex() < 0 || account.id in controller.loadErrors.value -> {
                onLeave(historyIndex())
                webView.loadUrl(account.origin + path)
            }
            else -> visits.add(path)
        }
    }

    private fun navigate(path: String) {
        if (destroyed) return
        onLeave(historyIndex())
        webView.evaluateJavascript("$NAVIGATE(${JSONObject.quote(path)})", null)
    }

    fun onBridgeReady() = visits.onReady()

    /** De vuelta en el explorador, lo que esperaba ya no hace falta. */
    fun cancelVisit() = visits.cancel()

    /** «¿Olvidaste la contraseña?»: su página pide a la app la pantalla de recuperación. */
    fun openRecovery() {
        login.close()
        openPage("/recover")
    }

    private var destroyed = false

    /** Pausa lo que suene y, hasta soltarlo, nada arranca solo (ver `MediaView.tsx`). */
    fun holdMedia(hold: Boolean) {
        if (!destroyed) webView.evaluateJavascript(if (hold) HOLD_MEDIA else RELEASE_MEDIA, null)
    }

    /** Lo que la web de esta cuenta guarda en el teléfono para ver más deprisa. true: IndexedDB lo confirmó. */
    suspend fun clearWebCopies(user: Id): Boolean = WebStores.run(WebStores.clearCopies(user), ::evaluate)

    /** La web las tiene también en memoria: se recarga, salvo que esté subiendo algo. */
    suspend fun forgetWebMarks(user: Id, root: Id): Boolean = WebStores.run(WebStores.forgetMarks(user, root), ::evaluate).also {
        if (it && !destroyed && !uploading) webView.reload()
    }

    private suspend fun evaluate(script: String): String? = suspendCancellableCoroutine { done ->
        if (destroyed) done.resume(null) else webView.evaluateJavascript(script) { if (done.isActive) done.resume(it) }
    }

    private var ending = false

    /**
     * Sesión terminada: cambia la página por una vacía de la app, en el mismo origen, y borra desde ella las
     * claves que guardó la web. No depende de que el servidor responda ni de su código; de paso, la página
     * anterior y lo que tuviera en memoria desaparecen. Después abre la web, que pide entrar. [user], el de la
     * cuenta si se conoce: hace falta cuando otra comparte el almacén.
     */
    suspend fun endSession(user: Id?) {
        if (destroyed || ending) return
        ending = true
        try {
            webView.stopLoading()
            webView.loadDataWithBaseURL(account.origin + "/", WebStores.BLANK, "text/html", "utf-8", null)
            val blank = WebStores.awaitBlank(::evaluate)
            val script = WebStores.clearKeys(user, controller.sharesWebStorage(account))
            val cleared = script == null || (blank && WebStores.run(script, ::evaluate))
            // Si falla, todo lo del origen, si es solo suyo: se pierden también sus preferencias, pero no quedan claves.
            if (!cleared) controller.clearWebStorage(account)
        } finally {
            ending = false
        }
        openPage("/")
    }

    fun destroy() {
        destroyed = true
        visits.cancel()
        controller.fullscreen.exit(account.id)
        login.close()
        bridge.dispose()
        (webView.parent as? ViewGroup)?.removeView(webView)
        webView.stopLoading()
        webView.webChromeClient = null
        webView.destroy()
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            if (!request.isForMainFrame) return !policy.allowRequest(request.url.toString(), false)
            return when (policy.topLevel(request.url.toString())) {
                NavigationPolicy.TopLevel.ALLOW -> false
                NavigationPolicy.TopLevel.EXTERNAL -> {
                    controller.openExternalNavigation(request.url.toString())
                    true
                }
                NavigationPolicy.TopLevel.BLOCK -> true
            }
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url.toString()
            val allowed = if (request.isForMainFrame) {
                policy.topLevel(url) == NavigationPolicy.TopLevel.ALLOW
            } else {
                policy.allowRequest(url, false)
            }
            return if (allowed) null else forbidden()
        }

        override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
            bridge.onNewDocument()
            controller.setLoadError(account.id, false)
        }

        override fun onPageFinished(view: WebView, url: String?) = controller.applyMediaHold(this@AccountSession)

        /** También con las navegaciones del enrutador, que no cargan otra página. */
        override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) =
            controller.explorers.onWebHistory(account.id)

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            if (request.isForMainFrame) controller.setLoadError(account.id, true)
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            controller.onRendererGone(account.id)
            return true
        }
    }

    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(
            webView: WebView,
            filePathCallback: ValueCallback<Array<Uri>>,
            fileChooserParams: FileChooserParams,
        ): Boolean = controller.showFileChooser(filePathCallback, fileChooserParams)

        // Sin estos dos, el WebView no ofrece pantalla completa en los vídeos.
        override fun onShowCustomView(view: View, callback: CustomViewCallback) =
            controller.enterFullscreen(account.id, view) { callback.onCustomViewHidden() }

        override fun onHideCustomView() {
            controller.fullscreen.exit(account.id)
        }

        // Bloqueada, la web no puede sacar diálogos encima de la pantalla de bloqueo.
        override fun onJsAlert(view: WebView, url: String?, message: String?, result: JsResult): Boolean =
            cancelIfLocked(result)

        override fun onJsConfirm(view: WebView, url: String?, message: String?, result: JsResult): Boolean =
            cancelIfLocked(result)

        override fun onJsBeforeUnload(view: WebView, url: String?, message: String?, result: JsResult): Boolean =
            cancelIfLocked(result)

        override fun onJsPrompt(
            view: WebView,
            url: String?,
            message: String?,
            defaultValue: String?,
            result: JsPromptResult,
        ): Boolean = cancelIfLocked(result)

        private fun cancelIfLocked(result: JsResult): Boolean {
            if (!controller.lock.locked.value) return false
            result.cancel()
            return true
        }

        override fun onPermissionRequest(request: PermissionRequest) {
            request.deny()
        }

        override fun onGeolocationPermissionsShowPrompt(origin: String?, callback: GeolocationPermissions.Callback) {
            callback.invoke(origin, false, false)
        }
    }
}
