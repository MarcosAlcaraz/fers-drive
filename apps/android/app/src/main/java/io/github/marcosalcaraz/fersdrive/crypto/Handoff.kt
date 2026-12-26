package io.github.marcosalcaraz.fersdrive.crypto

/**
 * Entrega única de la MK al worker de la web tras un inicio de sesión nativo. Misma carga que
 * `packages/crypto/src/handoff.ts`: `fd/v1/app-handoff ‖ 0 ‖ nonce(32) ‖ pk(32) ‖
 * BLAKE2b-256(origen) ‖ userId(16) ‖ MK(32)` en una sealed box hacia la clave efímera del worker.
 */
class HandoffContext(val nonce: ByteArray, val origin: String, val userId: Id)

private fun handoffPrefix(ctx: HandoffContext, recipientPk: ByteArray): ByteArray {
    require(ctx.nonce.size == KEY_BYTES) { "nonce de 32 bytes requerido" }
    require(recipientPk.size == KEY_BYTES) { "clave pública de 32 bytes requerida" }
    return contextAad("fd/v1/app-handoff", ctx.nonce, recipientPk, blake2b(32, utf8(ctx.origin)), ctx.userId.toBytes())
}

fun sealAppHandoff(recipientPk: ByteArray, ctx: HandoffContext, mk: ByteArray): ByteArray {
    require(mk.size == KEY_BYTES) { "MK de 32 bytes requerida" }
    val plain = concatBytes(handoffPrefix(ctx, recipientPk), mk)
    try {
        return sealToPublicKey(recipientPk, plain)
    } finally {
        memzero(plain)
    }
}

/** Lado del worker. En la app solo lo usan las pruebas (vector compartido con la web). */
internal fun openAppHandoff(keys: BoxKeyPair, sealed: ByteArray, ctx: HandoffContext): ByteArray =
    openWithPrefix(keys, sealed, handoffPrefix(ctx, keys.publicKey))
