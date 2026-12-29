package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.setValue

/** Ampliación de una imagen centrada en su hueco. [x] e [y] son lo que se aparta del centro, en píxeles. */
internal class Zoom {
    var scale by mutableFloatStateOf(1f)
        private set
    var x by mutableFloatStateOf(0f)
        private set
    var y by mutableFloatStateOf(0f)
        private set
    private var viewW = 0f
    private var viewH = 0f
    private var w = 0f
    private var h = 0f
    val zoomed get() = scale > 1f

    /** El hueco y la proporción de la imagen. Al girar se queda dentro. */
    fun measure(viewWidth: Int, viewHeight: Int, ratio: Float) {
        viewW = viewWidth.toFloat()
        viewH = viewHeight.toFloat()
        w = minOf(viewW, viewH * ratio)
        h = if (ratio > 0) w / ratio else 0f
        move(0f, 0f)
    }

    /** Amplía por [by] dejando quieto el punto ([px], [py]) del hueco. */
    fun by(by: Float, px: Float, py: Float) {
        val next = (scale * by).coerceIn(1f, MAX)
        val k = next / scale
        val cx = px - viewW / 2
        val cy = py - viewH / 2
        scale = next
        x = cx - (cx - x) * k
        y = cy - (cy - y) * k
        move(0f, 0f)
    }

    /** Desplaza sin dejar huecos a los lados. */
    fun move(dx: Float, dy: Float) {
        val mx = maxOf(0f, (w * scale - viewW) / 2)
        val my = maxOf(0f, (h * scale - viewH) / 2)
        x = (x + dx).coerceIn(-mx, mx)
        y = (y + dy).coerceIn(-my, my)
    }

    /** Doble toque: acerca a ese punto, o vuelve a verse entera. */
    fun toggle(px: Float, py: Float) = by(if (zoomed) 1 / scale else STEP, px, py)

    fun step(closer: Boolean) = by(if (closer) 2f else 0.5f, viewW / 2, viewH / 2)

    companion object {
        /** Tope de la web. */
        const val MAX = 8f
        const val STEP = 3f
    }
}

/** Horizontal de una columna de páginas ampliada; lo vertical es el desplazamiento de la lista. */
internal class PageZoom {
    var scale by mutableFloatStateOf(1f)
        private set
    var x by mutableFloatStateOf(0f)
        private set
    val zoomed get() = scale > 1f

    /** Amplía con ([px]) quieto en un hueco de [width]; devuelve cuánto creció de verdad. */
    fun by(by: Float, px: Float, width: Float): Float {
        val next = (scale * by).coerceIn(1f, Zoom.MAX)
        val k = next / scale
        scale = next
        x = (x + px) * k - px
        move(0f, width)
        return k
    }

    fun move(dx: Float, width: Float) {
        x = (x - dx).coerceIn(0f, width * (scale - 1))
    }
}
