package io.github.marcosalcaraz.fersdrive.account

import io.github.marcosalcaraz.fersdrive.explorer.AccountFiles
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.b64
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.nio.channels.FileChannel
import java.nio.file.StandardOpenOption

/**
 * Cambios de la cuenta enviados de los que no se sabe el resultado. Se anotan antes de enviar, para poder
 * explicarlos aunque la app muera a mitad. Sin secretos: las sales son públicas.
 */
data class Doubt(
    val password: Salts? = null,
    /** Una clave de recuperación enviada pudo guardarse, o guardarse más tarde. */
    val recovery: Boolean = false,
    /** Esa clave ya no puede llegar más tarde: su envío exige una contraseña que se cambió después. */
    val sealed: Boolean = false,
    /** Se envió una activación de los dos pasos. */
    val totp: Boolean = false,
    /** Había una nota y no se puede leer: no se sabe qué quedó a medias. */
    val unreadable: Boolean = false,
) {
    /** Contraseña que hay ahora en la cuenta. */
    enum class Outcome { NEW, OLD, OTHER }

    class Salts(val old: ByteArray, val new: ByteArray) {
        /**
         * [Outcome.OLD] solo dice cuál vale ahora: un envío retenido aún puede llegar, tarde lo que tarde. Las
         * otras dos son definitivas, porque ese envío exige la contraseña anterior.
         */
        fun outcome(salt: ByteArray): Outcome = when {
            salt.contentEquals(new) -> Outcome.NEW
            salt.contentEquals(old) -> Outcome.OLD
            else -> Outcome.OTHER
        }
    }

    /** Una clave de recuperación enviada podría sustituir a la que se genere ahora. */
    val recoveryPending get() = (recovery && !sealed) || unreadable

    val any get() = password != null || recovery || totp || unreadable

    fun serialize(): ByteArray = JSONObject().put("recovery", recovery).put("sealed", sealed).put("totp", totp).put("unreadable", unreadable).apply {
        password?.let { put("old", encodeB64Url(it.old)).put("new", encodeB64Url(it.new)) }
    }.toString().toByteArray()

    companion object {
        val UNREADABLE = Doubt(unreadable = true)

        fun parse(data: ByteArray): Doubt = try {
            val o = JSONObject(String(data))
            Doubt(
                if (o.has("new")) Salts(o.b64("old"), o.b64("new")) else null,
                o.getBoolean("recovery"), o.getBoolean("sealed"), o.getBoolean("totp"), o.getBoolean("unreadable"),
            )
        } catch (_: Exception) {
            UNREADABLE
        }
    }
}

/** `files/doubts/<cuenta>`. Sobrevive al cierre de sesión y se borra al quitar la cuenta. Bloquea. */
class DoubtStore private constructor(private val dir: File, private val files: AccountFiles, private val delete: (String) -> Unit) {
    constructor(dir: File) : this(dir, AccountFiles(dir))
    private constructor(dir: File, files: AccountFiles) : this(dir, files, files::delete)

    /** Con otro borrado, para probar que falle. */
    internal constructor(dir: File, delete: (String) -> Unit) : this(dir, AccountFiles(dir), delete)

    /** Un archivo que está y no se puede leer es una duda, no la ausencia de una. */
    fun load(ids: Set<String>): Map<String, Doubt> = ids.mapNotNull { id ->
        val doubt = try {
            files.read(id)?.let(Doubt::parse)
        } catch (_: IOException) {
            Doubt.UNREADABLE
        }
        doubt?.takeIf { it.any }?.let { id to it }
    }.toMap()

    /**
     * Vuelve cuando está en disco, también el nombre del archivo; si no se pudo, lanza `doubt_unsaved`. Sin
     * dudas se borra el archivo y, si no se deja, se escribe encima una nota sin ninguna: si no, volverían.
     */
    fun save(id: String, doubt: Doubt) {
        if (!doubt.any) delete(id)
        if ((doubt.any || File(dir, id).exists()) && !files.save(id, doubt.serialize())) throw LoginError("doubt_unsaved")
        if (!dir.exists()) return
        try {
            for (d in listOfNotNull(dir, dir.parentFile)) FileChannel.open(d.toPath(), StandardOpenOption.READ).use { it.force(true) }
        } catch (_: IOException) {
            throw LoginError("doubt_unsaved")
        }
    }

    fun retain(ids: Set<String>) = files.retain(ids)
}
