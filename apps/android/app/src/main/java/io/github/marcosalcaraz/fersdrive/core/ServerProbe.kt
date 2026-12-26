package io.github.marcosalcaraz.fersdrive.core

import org.json.JSONObject
import java.io.IOException

/** Comprueba que un origen es un servidor de Fer's Drive (`GET /api/health`). */
object ServerProbe {
    data class Info(val version: String, val turnstileOrigin: String?, val tooOld: Boolean)

    sealed interface Result {
        data class Ok(val info: Info) : Result
        data class Failed(val reason: Reason, val httpCode: Int? = null) : Result
    }

    enum class Reason { NETWORK, REDIRECT, HTTP, NOT_FERS_DRIVE }

    /** Lee `{status:'ok', version}`; null si no es la respuesta de un Fer's Drive. */
    fun parseHealth(body: String): String? = try {
        val o = JSONObject(body)
        val version = o.optString("version")
        if (o.optString("status") == "ok" && SemVer.parse(version) != null) version else null
    } catch (_: Exception) {
        null
    }

    /** Origen dedicado de Turnstile de `/api/auth/config` (solo https), o null. */
    fun parseTurnstileOrigin(body: String): String? = try {
        val v = JSONObject(body).optString("turnstileOrigin")
        if (v.startsWith("https://")) ServerUrl.originOf(v) else null
    } catch (_: Exception) {
        null
    }

    fun isTooOld(version: String, minimum: String): Boolean {
        val v = SemVer.parse(version) ?: return true
        val min = SemVer.parse(minimum) ?: return false
        return v < min
    }

    fun probe(origin: String, userAgent: String, minimum: String): Result {
        val version = try {
            parseHealth(Http.getText("$origin/api/health", userAgent))
        } catch (e: Http.Status) {
            return Result.Failed(if (e.code in 300..399) Reason.REDIRECT else Reason.HTTP, e.code)
        } catch (_: IOException) {
            return Result.Failed(Reason.NETWORK)
        } catch (_: SecurityException) {
            return Result.Failed(Reason.NETWORK)
        } ?: return Result.Failed(Reason.NOT_FERS_DRIVE)
        return Result.Ok(Info(version, fetchTurnstileOrigin(origin, userAgent), isTooOld(version, minimum)))
    }

    fun fetchTurnstileOrigin(origin: String, userAgent: String): String? = try {
        parseTurnstileOrigin(Http.getText("$origin/api/auth/config", userAgent))
    } catch (_: Exception) {
        null
    }
}
