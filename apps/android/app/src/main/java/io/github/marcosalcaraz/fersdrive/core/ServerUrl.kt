package io.github.marcosalcaraz.fersdrive.core

import java.net.IDN
import java.net.URI
import java.util.Locale

/** Origen `https://host[:puerto]` de un servidor, o el motivo por el que no se acepta. */
sealed interface ServerUrlResult {
    data class Ok(val origin: String) : ServerUrlResult
    data class Invalid(val reason: Reason) : ServerUrlResult

    enum class Reason { EMPTY, HTTPS_REQUIRED, MALFORMED, CREDENTIALS, PATH_NOT_ALLOWED }
}

object ServerUrl {
    private const val MAX_LENGTH = 2048

    /**
     * Normaliza lo que escribe el usuario a un origen HTTPS: sin esquema se asume `https://`;
     * `http://` y otros esquemas se rechazan; host en minúsculas y en ASCII (IDN); sin usuario ni
     * contraseña; sin el puerto 443; ruta vacía o `/` (la web vive en la raíz del origen); se
     * descartan consulta y fragmento.
     */
    fun normalize(input: String): ServerUrlResult {
        val raw = input.trim()
        if (raw.isEmpty()) return ServerUrlResult.Invalid(ServerUrlResult.Reason.EMPTY)
        if (raw.length > MAX_LENGTH || raw.any { it.isWhitespace() || it.code < 0x20 }) {
            return ServerUrlResult.Invalid(ServerUrlResult.Reason.MALFORMED)
        }
        val schemeMatch = Regex("^([A-Za-z][A-Za-z0-9+.-]*)://").find(raw)
        val withScheme = when {
            schemeMatch == null -> {
                // «host:puerto» sin esquema no debe leerse como esquema «host».
                "https://$raw"
            }
            schemeMatch.groupValues[1].equals("https", ignoreCase = true) -> raw
            else -> return ServerUrlResult.Invalid(ServerUrlResult.Reason.HTTPS_REQUIRED)
        }
        val uri = try {
            URI(withScheme)
        } catch (_: Exception) {
            return ServerUrlResult.Invalid(ServerUrlResult.Reason.MALFORMED)
        }
        if (uri.rawUserInfo != null) return ServerUrlResult.Invalid(ServerUrlResult.Reason.CREDENTIALS)
        val path = uri.rawPath ?: ""
        if (path.isNotEmpty() && path != "/") {
            return ServerUrlResult.Invalid(ServerUrlResult.Reason.PATH_NOT_ALLOWED)
        }
        // `URI` no reconoce hosts no ASCII (IDN): se leen de la autoridad «host[:puerto]».
        var port = uri.port
        val host = uri.host ?: run {
            val m = Regex("""^([^:\[\]@]+)(?::(\d{1,5}))?$""").matchEntire(uri.rawAuthority ?: "")
                ?: return ServerUrlResult.Invalid(ServerUrlResult.Reason.MALFORMED)
            port = m.groupValues[2].toIntOrNull() ?: -1
            m.groupValues[1]
        }
        val asciiHost = try {
            if (host.startsWith("[")) host.lowercase(Locale.ROOT)
            else IDN.toASCII(host.trimEnd('.'), IDN.USE_STD3_ASCII_RULES).lowercase(Locale.ROOT)
        } catch (_: Exception) {
            return ServerUrlResult.Invalid(ServerUrlResult.Reason.MALFORMED)
        }
        if (asciiHost.isEmpty()) return ServerUrlResult.Invalid(ServerUrlResult.Reason.MALFORMED)
        if (port == 0 || port > 65535) return ServerUrlResult.Invalid(ServerUrlResult.Reason.MALFORMED)
        val portPart = if (port == -1 || port == 443) "" else ":$port"
        val origin = "https://$asciiHost$portPart"
        // Lo que se acepta aquí debe poder compararse luego con originOf (navegación y puente).
        if (originOf(origin) != origin) return ServerUrlResult.Invalid(ServerUrlResult.Reason.MALFORMED)
        return ServerUrlResult.Ok(origin)
    }

    /** Enlace de invitación o configuración: `<servidor>/invite#<token>` o `/setup#<token>`. No es un `data class`. */
    class AccountLink(val origin: String, val path: String)

    private val ACCOUNT_LINK = Regex("^(.+)(/(?:invite|setup)#[A-Za-z0-9_-]{43})$")

    fun accountLink(input: String): AccountLink? {
        val m = ACCOUNT_LINK.matchEntire(input.trim()) ?: return null
        val server = normalize(m.groupValues[1]) as? ServerUrlResult.Ok ?: return null
        return AccountLink(server.origin, m.groupValues[2])
    }

    /**
     * Origen comparable de una URL (`esquema://host[:puerto]`, sin puerto por defecto), o null
     * si no es http(s) o no se puede leer.
     */
    fun originOf(url: String): String? {
        val uri = try {
            URI(url)
        } catch (_: Exception) {
            return null
        }
        val scheme = uri.scheme?.lowercase(Locale.ROOT) ?: return null
        if (scheme != "https" && scheme != "http") return null
        if (uri.rawUserInfo != null) return null
        val host = uri.host?.lowercase(Locale.ROOT)?.trimEnd('.') ?: return null
        if (host.isEmpty()) return null
        val port = uri.port
        val default = if (scheme == "https") 443 else 80
        val portPart = if (port == -1 || port == default) "" else ":$port"
        return "$scheme://$host$portPart"
    }

    /** Host para mostrar (sin esquema). */
    fun displayHost(origin: String): String = origin.removePrefix("https://")
}
