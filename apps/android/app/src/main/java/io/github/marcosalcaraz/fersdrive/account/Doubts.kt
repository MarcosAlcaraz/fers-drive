package io.github.marcosalcaraz.fersdrive.account

import io.github.marcosalcaraz.fersdrive.explorer.AccountFiles
import io.github.marcosalcaraz.fersdrive.login.b64
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.json.JSONObject
import java.io.File
import kotlin.math.abs

/**
 * Un cambio de claves enviado del que no se sabe el resultado. Se anota antes de enviar, para poder
 * explicarlo aunque la app muera a mitad. Sin secretos: las sales son públicas.
 */
data class Doubt(val password: Salts? = null, /** La clave de recuperación nueva quizá no se guardó. */ val recovery: Boolean = false) {
    /** Contraseña que quedó: [NEW], [OLD], otra ([OTHER]) o aún no se puede decir ([UNKNOWN]). */
    enum class Outcome { NEW, OLD, OTHER, UNKNOWN }

    class Salts(val old: ByteArray, val new: ByteArray, val at: Long) {
        /** Mientras un envío pueda seguir en camino, ver la de antes no significa que no se vaya a aplicar. */
        fun outcome(salt: ByteArray, now: Long): Outcome = when {
            salt.contentEquals(new) -> Outcome.NEW
            !salt.contentEquals(old) -> Outcome.OTHER
            abs(now - at) < IN_FLIGHT_MS -> Outcome.UNKNOWN
            else -> Outcome.OLD
        }
    }

    val any get() = password != null || recovery

    fun serialize(): ByteArray = JSONObject().put("recovery", recovery).apply {
        password?.let { put("old", encodeB64Url(it.old)).put("new", encodeB64Url(it.new)).put("at", it.at) }
    }.toString().toByteArray()

    companion object {
        const val IN_FLIGHT_MS = 120_000L

        fun parse(data: ByteArray): Doubt? = try {
            val o = JSONObject(String(data))
            Doubt(if (o.has("new")) Salts(o.b64("old"), o.b64("new"), o.getLong("at")) else null, o.getBoolean("recovery"))
        } catch (_: Exception) {
            null
        }
    }
}

/** `files/doubts/<cuenta>`. Sobrevive al cierre de sesión y se borra al quitar la cuenta. Bloquea. */
class DoubtStore(dir: File) {
    private val files = AccountFiles(dir)

    fun load(): Map<String, Doubt> = files.ids().mapNotNull { id -> files.load(id)?.let(Doubt::parse)?.let { id to it } }.toMap()
    fun save(id: String, doubt: Doubt) {
        if (doubt.any) files.save(id, doubt.serialize()) else files.delete(id)
    }
    fun retain(ids: Set<String>) = files.retain(ids)
}
