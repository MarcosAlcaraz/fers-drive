package io.github.marcosalcaraz.fersdrive.login

import android.annotation.SuppressLint
import android.content.Context
import android.net.Uri
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ServiceWorkerClient
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.ProfileStore
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import io.github.marcosalcaraz.fersdrive.core.NavigationPolicy
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.web.AccountSession
import java.net.URLEncoder

/** Página contenedora y qué puede cargar el recuadro de Turnstile (sin Android, para probarlo). */
class TurnstilePage(private val origin: String, private val config: TurnstileConfig, language: String, action: String = "login") {
    val url = "$origin/__app/turnstile"
    private val frameOrigin = config.origin ?: origin
    private val frame = "$frameOrigin/turnstile.html#" + listOf(
        "sitekey" to config.siteKey,
        "origin" to origin,
        "action" to action,
        "lang" to if (language == "es") "es" else "en",
    ).joinToString("&") { (k, v) -> "$k=${URLEncoder.encode(v, "UTF-8")}" }

    fun allows(url: String, isMainFrame: Boolean): Boolean {
        if (isMainFrame) return url == this.url
        if (url.startsWith("data:") || url.startsWith("blob:") || url.startsWith("about:")) return true
        val target = ServerUrl.originOf(url) ?: return false
        if (target == NavigationPolicy.CLOUDFLARE_CHALLENGES) return true
        // Solo el documento del widget, no el resto del servidor.
        return target == frameOrigin && url.substringBefore('#').substringBefore('?').removePrefix(target) in WIDGET_FILES
    }

    fun headers(nonce: String): Map<String, String> = mapOf(
        "Content-Security-Policy" to
            "default-src 'none'; script-src 'nonce-$nonce'; style-src 'nonce-$nonce'; frame-src $frameOrigin; " +
            "base-uri 'none'; form-action 'none'",
        "Referrer-Policy" to "no-referrer",
        "Cache-Control" to "no-store",
    )

    // Los valores interpolados ya son seguros: orígenes normalizados, `&` escapado y el resto en URL.
    fun html(nonce: String): String = """<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<style nonce="$nonce">body{margin:0}iframe{border:0;width:300px;height:70px;display:block}</style></head>
<body><iframe id="f" sandbox="allow-scripts allow-same-origin" referrerpolicy="no-referrer" src="${frame.replace("&", "&amp;")}"></iframe>
<script nonce="$nonce">
addEventListener('message', function (e) {
  if (e.source !== document.getElementById('f').contentWindow || e.origin !== '$frameOrigin') return;
  var d = e.data;
  if (!d || d.type !== 'fd-turnstile') return;
  $JS_OBJECT.postMessage(typeof d.token === 'string' ? d.token : '');
});
</script></body></html>"""

    companion object {
        const val JS_OBJECT = "fdTurnstileBox"
        private const val MAX_TOKEN = 4096
        private val WIDGET_FILES = setOf("/turnstile.html", "/turnstile.js", "/turnstile.css")
        private val TOKEN = Regex("^[\\x21-\\x7e]{1,$MAX_TOKEN}$")

        /** Token acotado, o null si caducó, falló o no lo parece. */
        fun tokenOf(raw: String?): String? = raw?.takeIf(TOKEN::matches)
    }
}

/**
 * WebView mínimo para la comprobación de Cloudflare: perfil propio sin datos de ninguna cuenta y sin
 * el puente. Solo devuelve el token; nunca recibe el usuario, la contraseña, claves ni cookies.
 * La página contenedora la pone la app en el origen de la cuenta, que es el que exige el widget.
 */
// Solo se crea si hay perfiles (LoginHost.canIsolateTurnstile) y WEB_MESSAGE_LISTENER.
@SuppressLint("RequiresFeature", "ViewConstructor", "SetJavaScriptEnabled")
class TurnstileBox(
    context: Context,
    private val page: TurnstilePage,
    origin: String,
    private val onToken: (String?) -> Unit,
) : WebView(context), WebViewCompat.WebMessageListener {
    private val nonce = encodeB64Url(io.github.marcosalcaraz.fersdrive.crypto.randomBytes(16))

    init {
        val profile = ProfileStore.getInstance().getOrCreateProfile(PROFILE)
        WebViewCompat.setProfile(this, PROFILE)
        profile.serviceWorkerController.setServiceWorkerClient(object : ServiceWorkerClient() {
            override fun shouldInterceptRequest(request: WebResourceRequest) = AccountSession.forbidden()
        })
        with(settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportMultipleWindows(false)
            setGeolocationEnabled(false)
            safeBrowsingEnabled = true
        }
        setBackgroundColor(android.graphics.Color.TRANSPARENT)
        webViewClient = Client()
        webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) = request.deny()
        }
        WebViewCompat.addWebMessageListener(this, TurnstilePage.JS_OBJECT, setOf(origin), this)
        loadUrl(page.url)
    }

    override fun onPostMessage(
        view: WebView,
        message: WebMessageCompat,
        sourceOrigin: Uri,
        isMainFrame: Boolean,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (isMainFrame && message.type == WebMessageCompat.TYPE_STRING) onToken(TurnstilePage.tokenOf(message.data))
    }

    private inner class Client : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean =
            !page.allows(request.url.toString(), request.isForMainFrame)

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val url = request.url.toString()
            return when {
                !page.allows(url, request.isForMainFrame) -> AccountSession.forbidden()
                request.isForMainFrame ->
                    WebResourceResponse("text/html", "utf-8", 200, "OK", page.headers(nonce), page.html(nonce).byteInputStream())
                else -> null
            }
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            onToken(null)
            return true
        }
    }

    companion object {
        const val PROFILE = "fd-turnstile"
    }
}
