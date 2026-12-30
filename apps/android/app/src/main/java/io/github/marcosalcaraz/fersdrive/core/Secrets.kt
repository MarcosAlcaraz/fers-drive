package io.github.marcosalcaraz.fersdrive.core

import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/** Pantallas con secretos a la vista. Solo hilo principal. */
class SecretScreens(private val secure: () -> Unit) {
    private val _shown = MutableStateFlow(0)

    /** Mientras no sea 0, la ventana no se deja capturar. */
    val shown = _shown.asStateFlow()

    /** Protege la ventana antes de volver: lo que se dibuje después ya no se puede capturar. */
    fun enter() {
        _shown.value++
        secure()
    }

    fun leave() {
        _shown.value--
    }
}

/** El portapapeles del sistema. */
interface Clip {
    /** [ours]: marcado como secreto de la app, que luego se borra. */
    fun put(text: String, ours: Boolean)

    /** ¿Lo que hay lo puso la app como secreto? null: Android no deja mirarlo sin la app delante. */
    fun ours(): Boolean?
    fun clear()
}

/**
 * Los secretos copiados se borran al minuto, o antes si se deja la pantalla donde estaban, y solo si siguen
 * siendo lo último copiado. Sin la app delante Android no deja saberlo: se borran al volver a ella.
 */
class SecretClipboard(private val clip: Clip, private val scope: CoroutineScope) {
    /** Hay que borrarlo en cuanto se pueda. Al arrancar, también lo que dejara un proceso anterior. */
    private var due = true
    private var timer: Job? = null

    fun copy(secret: String) {
        clip.put(secret, ours = true)
        due = false
        timer?.cancel()
        timer = scope.launch {
            delay(LIFE_MS)
            expire()
        }
    }

    /** La dirección de un enlace: se copia para pegarla en otra app, así que se queda. */
    fun copyLink(url: String) = clip.put(url, ours = false)

    fun expire() {
        due = true
        onFocus()
    }

    /** La app vuelve a estar delante. */
    fun onFocus() {
        if (!due) return
        when (clip.ours()) {
            null -> return
            true -> clip.clear()
            false -> Unit
        }
        due = false
        timer?.cancel()
    }

    companion object {
        const val LIFE_MS = 60_000L
    }
}
