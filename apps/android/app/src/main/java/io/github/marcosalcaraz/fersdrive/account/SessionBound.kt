package io.github.marcosalcaraz.fersdrive.account

/**
 * Efectos de una operación en la app, atados a la sesión que la empezó: puede acabar con otra sesión en la
 * misma cuenta, o con otra cuenta a la vista.
 */
class SessionBound(private val session: String, private val sessionNow: () -> String?, private val onScreen: () -> Boolean) {
    val current get() = sessionNow() == session

    /** Claves, cookies y web de la cuenta: solo si su sesión sigue siendo esa. */
    fun run(effect: () -> Unit): Boolean {
        if (!current) return false
        effect()
        return true
    }

    /** Cambiar de pantalla: solo si se están viendo los ajustes de esa cuenta. */
    fun navigate(go: () -> Unit) {
        if (onScreen()) go()
    }
}
