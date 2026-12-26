package io.github.marcosalcaraz.fersdrive.upload

/**
 * Android puede no dejar arrancar el servicio. Con la app a la vista se sigue sin él; en segundo plano lo
 * nativo se pausa, con su motivo, en vez de morir a medias, y continúa al volver.
 */
class ServiceCover {
    private var refused = false
    private var visible = false

    /** true: hay que pausar. */
    fun onRefused(): Boolean {
        refused = true
        return !visible
    }

    fun onStarted() {
        refused = false
    }

    /** true: hay que pausar. */
    fun onHidden(): Boolean {
        visible = false
        return refused
    }

    /** El rechazo vale hasta que arranque de verdad: si se oculta antes, hay que pausar. */
    fun onVisible() {
        visible = true
    }
}

/**
 * Estado del servicio de subida, sin Android (probado en la JVM). `wanted` dice si debe seguir en
 * primer plano; `userStopped` recuerda que el usuario pulsó «Detener» hasta que acaben las subidas;
 * sin avisos de progreso durante [stallMs], el servicio se para solo.
 */
class UploadGate(private val stallMs: Long = 2 * 60_000L) {
    @Volatile var wanted = false
        private set
    @Volatile var userStopped = false
        private set
    @Volatile private var lastProgressAt = 0L

    /** Aviso de progreso. true si el servicio debe mostrarse o actualizarse. */
    @Synchronized
    fun onProgress(now: Long): Boolean {
        if (userStopped) return false
        wanted = true
        lastProgressAt = now
        return true
    }

    /** Ya no hay subidas: se olvida también el «Detener» del usuario. */
    @Synchronized
    fun onIdle() {
        wanted = false
        userStopped = false
    }

    @Synchronized
    fun onUserStop() {
        wanted = false
        userStopped = true
    }

    fun stalled(now: Long): Boolean = wanted && now - lastProgressAt >= stallMs

    @Synchronized
    fun onStalled() {
        wanted = false
    }
}
