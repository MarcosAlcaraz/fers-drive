package io.github.marcosalcaraz.fersdrive.web

import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow

/**
 * Lo que una web muestra a pantalla completa (como mucho una cosa). [T] es la vista en la app. Solo
 * se usa desde el hilo principal.
 */
class Fullscreen<T : Any> {
    private class Shown<T>(val owner: String, val onHidden: () -> Unit)

    private var shown: Shown<T>? = null
    private val _content = MutableStateFlow<T?>(null)
    val content = _content.asStateFlow()

    /** [onHidden] avisa a la web de que ya no se ve; se llama una sola vez. */
    fun enter(owner: String, content: T, allowed: Boolean, onHidden: () -> Unit) {
        if (!allowed) return onHidden()
        exit()
        shown = Shown(owner, onHidden)
        _content.value = content
    }

    /** Sale, si hay algo (y es de [owner], si se indica). */
    fun exit(owner: String? = null): Boolean {
        val s = shown ?: return false
        if (owner != null && s.owner != owner) return false
        // Antes de avisar: la web responde pidiendo ocultar otra vez.
        shown = null
        _content.value = null
        s.onHidden()
        return true
    }
}
