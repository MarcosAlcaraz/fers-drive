package io.github.marcosalcaraz.fersdrive.explorer

/**
 * Cuándo «atrás» en la web devuelve al explorador. [entry] es la posición del historial al entrar.
 * Chromium puede saltarse varias entradas de una vez, así que también se mira dónde acabó.
 */
class WebReturn(var entry: Int) {
    private var backing = false

    /** Antes de ir atrás desde [at]: true si toca volver ya al explorador. */
    fun onBack(at: Int): Boolean {
        backing = at > entry + 1
        return !backing
    }

    /** El historial cambió y está en [at]: true si ese «atrás» llegó a la entrada o la pasó. */
    fun onMoved(at: Int): Boolean {
        val was = backing
        backing = false
        return was && at <= entry
    }
}
