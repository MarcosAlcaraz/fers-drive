package io.github.marcosalcaraz.fersdrive.login

import io.github.marcosalcaraz.fersdrive.crypto.HandoffContext
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.constantTimeEqual
import io.github.marcosalcaraz.fersdrive.crypto.memzero
import io.github.marcosalcaraz.fersdrive.crypto.randomBytes
import io.github.marcosalcaraz.fersdrive.crypto.sealAppHandoff

/**
 * Permiso para entregar la MK a la web una sola vez, creado al completar un inicio de sesión nativo.
 * Vale para un documento, un nonce y [TTL_MS]. Cualquier intento lo consume, también si falla.
 * [clock] es monotónico. Se queda con [mk] y la borra al consumirse.
 */
class HandoffTicket(
    private val origin: String,
    private val userId: Id,
    private val mk: ByteArray,
    private val document: Int,
    private val clock: () -> Long,
) {
    val nonce: ByteArray = randomBytes(32)
    private val expires = clock() + TTL_MS
    private var used = false

    /** La caja sellada llegó a salir. */
    var delivered = false
        private set

    fun matches(other: ByteArray): Boolean = constantTimeEqual(nonce, other)

    /** Caja sellada para [pk], o null si no procede. */
    fun claim(nonce: ByteArray, pk: ByteArray, document: Int): ByteArray? {
        if (used) return null
        used = true
        try {
            if (!matches(nonce) || document != this.document || clock() > expires) return null
            return sealAppHandoff(pk, HandoffContext(this.nonce, origin, userId), mk).also { delivered = true }
        } catch (_: IllegalArgumentException) {
            // Clave pública inválida.
            return null
        } finally {
            memzero(mk)
        }
    }

    fun revoke() {
        used = true
        memzero(mk)
    }

    companion object {
        const val TTL_MS = 60_000L
    }
}
