package io.github.marcosalcaraz.fersdrive.upload

import io.github.marcosalcaraz.fersdrive.explorer.Activity

/** Lo que enseña la única notificación de transferencias; nunca nombres. */
data class Notice(
    val kind: Kind,
    val done: Long,
    val total: Long,
    /** En nativo se cuentan bytes y sale el porcentaje; la web manda sus propias cuentas. */
    val percent: Boolean,
) {
    enum class Kind { UPLOAD, DOWNLOAD, BOTH }
}

/** Suma lo que transfieren la web y los exploradores nativos de todas las cuentas. */
class Transfers {
    private val web = HashMap<String, Pair<Long, Long>>()
    private val native = HashMap<String, Activity>()

    fun web(id: String, active: Boolean, done: Long, total: Long) {
        if (active) web[id] = done to total else web.remove(id)
    }

    fun native(id: String, activity: Activity?) {
        if (activity?.any == true) native[id] = activity else native.remove(id)
    }

    fun hasWeb(id: String) = id in web
    val nativeActive get() = native.isNotEmpty()

    /** null: no hay nada en marcha. */
    fun notice(): Notice? {
        if (native.isEmpty()) {
            if (web.isEmpty()) return null
            return Notice(Notice.Kind.UPLOAD, web.values.sumOf { it.first }, web.values.sumOf { it.second }, percent = false)
        }
        val up = web.isNotEmpty() || native.values.any { it.uploading }
        val down = native.values.any { it.downloading }
        // Las cuentas de la web pueden ser archivos y no bytes: no se suman con las nativas.
        return Notice(
            if (up && down) Notice.Kind.BOTH else if (up) Notice.Kind.UPLOAD else Notice.Kind.DOWNLOAD,
            native.values.sumOf { it.done },
            native.values.sumOf { it.total },
            percent = true,
        )
    }
}
