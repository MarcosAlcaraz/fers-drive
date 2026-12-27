package io.github.marcosalcaraz.fersdrive.account

import org.json.JSONArray
import org.json.JSONObject

/**
 * Una cuenta de la app: un servidor (origen) más la sesión que viva en su perfil de WebView.
 * Nunca guarda contraseñas, claves ni cookies: solo lo que muestra la tarjeta (las claves envueltas
 * van aparte, en `login/KeyVault.kt`).
 */
data class Account(
    val id: String,
    val origin: String,
    val label: String,
    val signedIn: Boolean = false,
    val username: String? = null,
    val serverName: String? = null,
    val serverVersion: String? = null,
    val turnstileOrigin: String? = null,
    val createdAt: Long,
    val lastUsedAt: Long,
    /** Eligió «Seguir en la web»: el explorador no se abre en ella hasta que lo pida. */
    val web: Boolean = false,
) {
    /** Perfil de WebView aislado de esta cuenta. */
    val profileName: String get() = "acct-$id"

    override fun toString(): String = "Account(id=$id)"

    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("origin", origin)
        .put("label", label)
        .put("signedIn", signedIn)
        .putOpt("username", username)
        .putOpt("serverName", serverName)
        .putOpt("serverVersion", serverVersion)
        .putOpt("turnstileOrigin", turnstileOrigin)
        .put("createdAt", createdAt)
        .put("lastUsedAt", lastUsedAt)
        .put("web", web)

    companion object {
        private val ID = Regex("^[a-f0-9]{16,64}$")

        fun fromJson(o: JSONObject): Account? {
            val id = o.optString("id")
            val origin = o.optString("origin")
            if (!ID.matches(id) || !origin.startsWith("https://")) return null
            return Account(
                id = id,
                origin = origin,
                label = o.optString("label").ifEmpty { origin.removePrefix("https://") },
                signedIn = o.optBoolean("signedIn", false),
                username = o.optString("username").ifEmpty { null },
                serverName = o.optString("serverName").ifEmpty { null },
                serverVersion = o.optString("serverVersion").ifEmpty { null },
                turnstileOrigin = o.optString("turnstileOrigin").ifEmpty { null },
                createdAt = o.optLong("createdAt"),
                lastUsedAt = o.optLong("lastUsedAt"),
                web = o.optBoolean("web", false),
            )
        }

        fun listToJson(list: List<Account>): String = JSONArray(list.map { it.toJson() }).toString()

        fun listFromJson(text: String?): List<Account> {
            if (text.isNullOrEmpty()) return emptyList()
            return try {
                val arr = JSONArray(text)
                (0 until arr.length()).mapNotNull { i -> arr.optJSONObject(i)?.let(::fromJson) }
                    .distinctBy { it.id }
            } catch (_: Exception) {
                emptyList()
            }
        }
    }
}
