package io.github.marcosalcaraz.fersdrive.core

/** Como mucho una acción por clave cada [intervalMs] (relojes inyectables para las pruebas). */
class RateLimiter(private val intervalMs: Long = 1000L, private val clock: () -> Long = System::currentTimeMillis) {
    private val last = HashMap<String, Long>()

    @Synchronized
    fun tryAcquire(key: String): Boolean {
        val now = clock()
        val prev = last[key]
        if (prev != null && now - prev < intervalMs) return false
        last[key] = now
        return true
    }
}

/** Textos que llegan del servidor para mostrarlos: sin control ni marcas bidi, acotados. */
object Labels {
    private val UNSAFE = Regex("[\\p{Cc}\\p{Cf}\\u2028\\u2029]")

    fun clean(text: String?, max: Int = 64): String? {
        if (text == null) return null
        val s = text.replace(UNSAFE, "").trim()
        if (s.isEmpty()) return null
        val cps = s.codePoints().toArray()
        return if (cps.size <= max) s else String(cps, 0, max).trimEnd() + "…"
    }
}
