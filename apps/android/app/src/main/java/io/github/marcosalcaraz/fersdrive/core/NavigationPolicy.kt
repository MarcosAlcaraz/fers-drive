package io.github.marcosalcaraz.fersdrive.core

import java.net.URI
import java.util.Locale

/**
 * Qué puede cargar el WebView de una cuenta. Solo el origen de la cuenta navega en el nivel
 * superior; el origen del widget de Turnstile y `challenges.cloudflare.com` solo dentro de iframes.
 * El resto de navegaciones de nivel superior se abre en el navegador del sistema; cualquier otra
 * petición se bloquea.
 */
class NavigationPolicy(private val accountOrigin: String) {
    @Volatile
    var turnstileOrigin: String? = null

    enum class TopLevel { ALLOW, EXTERNAL, BLOCK }

    fun topLevel(url: String): TopLevel {
        val scheme = schemeOf(url) ?: return TopLevel.BLOCK
        return when (scheme) {
            "https" -> if (ServerUrl.originOf(url) == accountOrigin) TopLevel.ALLOW else TopLevel.EXTERNAL
            "http", "mailto" -> TopLevel.EXTERNAL
            // about:blank y similares no navegan a ningún sitio; el resto (file, content, intent,
            // javascript, data…) nunca.
            "about" -> if (url == "about:blank") TopLevel.ALLOW else TopLevel.BLOCK
            else -> TopLevel.BLOCK
        }
    }

    /** ¿Se permite esta petición (subrecurso o documento de un iframe)? */
    fun allowRequest(url: String, isMainFrame: Boolean): Boolean {
        val scheme = schemeOf(url) ?: return false
        if (scheme == "data" || scheme == "blob" || scheme == "about") return !isMainFrame
        if (scheme != "https") return false
        val origin = ServerUrl.originOf(url) ?: return false
        if (origin == accountOrigin) return true
        if (isMainFrame) return false
        return origin == turnstileOrigin || origin == CLOUDFLARE_CHALLENGES
    }

    companion object {
        const val CLOUDFLARE_CHALLENGES = "https://challenges.cloudflare.com"

        /** URL que se puede abrir en el navegador del sistema desde `external.open`: solo https. */
        fun isExternalOpenAllowed(url: String): Boolean {
            if (url.length > 2048) return false
            val uri = try {
                URI(url)
            } catch (_: Exception) {
                return false
            }
            return uri.scheme?.lowercase(Locale.ROOT) == "https" && !uri.host.isNullOrEmpty() &&
                uri.rawUserInfo == null
        }

        private fun schemeOf(url: String): String? {
            val i = url.indexOf(':')
            if (i <= 0) return null
            val s = url.substring(0, i).lowercase(Locale.ROOT)
            return if (s.all { it.isLetterOrDigit() || it == '+' || it == '-' || it == '.' }) s else null
        }
    }
}
