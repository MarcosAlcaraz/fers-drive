package io.github.marcosalcaraz.fersdrive.update

import io.github.marcosalcaraz.fersdrive.core.Http
import io.github.marcosalcaraz.fersdrive.core.SemVer
import org.json.JSONArray
import org.json.JSONObject

/**
 * Busca versiones nuevas de la app en las releases de GitHub del repositorio público. Como el
 * repositorio también publica versiones del servidor (`v*`), se listan las releases y se toma la
 * más reciente con etiqueta `android-v*` y una APK adjunta (no borrador ni preversión). Nunca instala nada: solo
 * ofrece abrir la página de la release.
 */
object UpdateChecker {
    data class Update(val tag: String, val version: SemVer, val url: String)

    /** Separación mínima entre consultas a GitHub. */
    const val CHECK_EVERY_MS = 15 * 60_000L

    /** ¿Toca consultar? También si el reloj retrocedió. */
    fun shouldCheck(last: Long, now: Long): Boolean = last <= 0 || now - last >= CHECK_EVERY_MS || now < last

    fun pickNewest(json: String, repo: String, current: SemVer): Update? {
        val arr = try {
            JSONArray(json)
        } catch (_: Exception) {
            return null
        }
        var best: Update? = null
        for (i in 0 until minOf(arr.length(), 100)) {
            val r = arr.optJSONObject(i) ?: continue
            if (r.optBoolean("draft") || r.optBoolean("prerelease")) continue
            val tag = r.optString("tag_name")
            val v = SemVer.fromAndroidTag(tag) ?: continue
            if (!hasApk(r)) continue
            val url = r.optString("html_url")
            if (!isReleasePage(url, repo, tag)) continue
            if (best == null || v > best.version) best = Update(tag, v, url)
        }
        return best?.takeIf { it.version > current }
    }

    private fun hasApk(release: JSONObject): Boolean {
        val assets = release.optJSONArray("assets") ?: return false
        return (0 until assets.length()).any {
            assets.optJSONObject(it)?.optString("name")?.endsWith(".apk", ignoreCase = true) == true
        }
    }

    /** `https://github.com/<owner>/<repo>/releases/tag/<tag>` exacto (sin usuario, puerto ni consulta). */
    fun isReleasePage(url: String, repo: String, tag: String): Boolean {
        val uri = try {
            java.net.URI(url)
        } catch (_: Exception) {
            return false
        }
        if (uri.scheme != "https" || uri.host != "github.com" || uri.port != -1) return false
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) return false
        val (owner, name) = repo.split('/').takeIf { it.size == 2 } ?: return false
        return uri.rawPath?.split('/') == listOf("", owner, name, "releases", "tag", tag)
    }

    /** Evento `update.available`: versión sin prefijo, o null si no hay ninguna. */
    fun eventPayload(tag: String?): JSONObject =
        JSONObject().put("version", tag?.removePrefix("android-v") ?: JSONObject.NULL)

    fun check(repo: String, currentVersion: String, userAgent: String): Update? {
        if (repo.isEmpty()) return null
        val current = SemVer.parse(currentVersion.substringBefore('+')) ?: return null
        val body = Http.getText(
            "https://api.github.com/repos/$repo/releases?per_page=30",
            userAgent,
            maxBytes = 2 * 1024 * 1024,
            accept = "application/vnd.github+json",
        )
        return pickNewest(body, repo, current)
    }
}
