package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import java.util.Locale

/**
 * Clave de recuperación que se está mostrando. Solo en memoria, y no es un `data class`: su
 * `toString` (registros, estado de Compose) no la enseña.
 */
class ShownKey(val display: String, val username: String, val brand: String) {
    /** El intento se anuló con la clave a la vista: no se debe guardar. */
    @Volatile var discarded = false
        internal set

    private val groups = display.split('-').drop(1)

    /** Grupo al azar que hay que teclear, contando desde 0 (8 grupos: sin sesgo). */
    val index = (randomBytes(1)[0].toInt() and 0xff) % groups.size

    fun confirms(typed: String): Boolean = normalizeGroup(typed) == groups[index]

    /** Nombre del archivo, el mismo que pone la web. */
    val fileName: String get() = "${brand.replace(Regex("[^A-Za-z0-9_.-]+"), "-")}-recovery-$username.txt"

    companion object {
        /** Como `normalizeRecoveryGroup` de la web: mayúsculas, sin separadores, O→0 e I/L→1. */
        fun normalizeGroup(input: String): String = input.uppercase(Locale.ROOT)
            .replace(Regex("[\\s\\u00A0\\uFEFF_.-]"), "").replace('O', '0').replace('I', '1').replace('L', '1')
    }
}
