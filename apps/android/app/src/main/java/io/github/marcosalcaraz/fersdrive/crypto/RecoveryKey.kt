package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code
import java.util.Locale

/**
 * Clave de recuperación: 128 bits aleatorios + 4 bytes de BLAKE2b-128(`fd/v1/rk-check ‖ 0 ‖ RK`), en
 * base32 de Crockford: `FDRK-XXXX-…` (8 grupos de 4).
 */
object RecoveryKey {
    const val BYTES = 16
    private const val CHECKSUM_BYTES = 4
    private const val PREFIX = "FDRK"
    private const val ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
    private const val CHARS = 32

    /** Lo que `\s` significa en JavaScript, más `- _ .` (separadores al teclear o pegar). */
    private val SEPARATORS =
        Regex("[\\t\\n\\u000B\\f\\r \\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF_.-]")

    private fun checksum(rk: ByteArray): ByteArray =
        blake2b(16, contextAad("fd/v1/rk-check", rk)).copyOf(CHECKSUM_BYTES)

    fun generate(): ByteArray = randomBytes(BYTES)

    fun format(rk: ByteArray): String {
        if (rk.size != BYTES) throw CryptoError(Code.INVALID_RECOVERY_KEY)
        return (listOf(PREFIX) + encode(concatBytes(rk, checksum(rk))).chunked(4)).joinToString("-")
    }

    /** Mayúsculas, sin separadores, prefijo opcional y O→0, I/L→1. Devuelve los 32 caracteres. */
    fun normalize(input: String): String {
        var s = input.uppercase(Locale.ROOT).replace(SEPARATORS, "")
        if (s.startsWith(PREFIX) && s.length == PREFIX.length + CHARS) s = s.substring(PREFIX.length)
        s = s.replace('O', '0').replace('I', '1').replace('L', '1')
        if (s.length != CHARS || s.any { it !in ALPHABET }) {
            throw CryptoError(Code.INVALID_RECOVERY_KEY, "formato de clave de recuperación inválido")
        }
        return s
    }

    /** Normaliza, decodifica y comprueba el checksum. */
    fun parse(input: String): ByteArray {
        val decoded = decode(normalize(input))
        val rk = decoded.copyOf(BYTES)
        val ok = constantTimeEqual(decoded.copyOfRange(BYTES, decoded.size), checksum(rk))
        memzero(decoded)
        if (!ok) {
            memzero(rk)
            throw CryptoError(Code.RECOVERY_CHECKSUM, "checksum de la clave de recuperación incorrecto")
        }
        return rk
    }

    class Keys(
        /** El servidor guarda sha256(recAuth). */
        val recAuth: ByteArray,
        /** Envuelve la MK. */
        val kekRec: ByteArray,
    )

    fun deriveKeys(rk: ByteArray): Keys {
        if (rk.size != BYTES) throw CryptoError(Code.INVALID_RECOVERY_KEY)
        return Keys(deriveSubkey(rk, Labels.REC_AUTH), deriveSubkey(rk, Labels.REC_KEK))
    }

    // 20 bytes ↔ 32 caracteres: nunca hay relleno.
    private fun encode(bytes: ByteArray): String = buildString {
        var acc = 0
        var bits = 0
        for (b in bytes) {
            acc = ((acc shl 8) or (b.toInt() and 0xff)) and 0xfff
            bits += 8
            while (bits >= 5) {
                bits -= 5
                append(ALPHABET[(acc ushr bits) and 31])
            }
        }
    }

    private fun decode(text: String): ByteArray {
        val out = ByteArray(text.length * 5 / 8)
        var acc = 0
        var bits = 0
        var n = 0
        for (c in text) {
            acc = ((acc shl 5) or ALPHABET.indexOf(c)) and 0xfff
            bits += 5
            if (bits >= 8) {
                bits -= 8
                out[n++] = (acc ushr bits).toByte()
            }
        }
        return out
    }
}
