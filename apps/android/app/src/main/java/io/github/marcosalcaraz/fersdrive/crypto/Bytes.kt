package io.github.marcosalcaraz.fersdrive.crypto

import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction

/** Mayor entero que JavaScript representa sin pérdida: ningún tamaño ni contador puede pasarlo. */
const val MAX_SAFE_INTEGER = 9_007_199_254_740_991L

/**
 * UTF-8 como `TextEncoder`: un sustituto suelto se codifica como U+FFFD (la codificación de Java
 * pondría «?», y la misma contraseña daría otra clave que en la web).
 */
internal fun utf8(text: String): ByteArray {
    if (text.none(Char::isSurrogate)) return text.toByteArray(Charsets.UTF_8)
    val out = StringBuilder(text.length)
    var i = 0
    while (i < text.length) {
        val c = text[i]
        if (c.isHighSurrogate() && i + 1 < text.length && text[i + 1].isLowSurrogate()) {
            out.append(c).append(text[i + 1])
            i += 2
        } else {
            out.append(if (c.isSurrogate()) '\uFFFD' else c)
            i++
        }
    }
    return out.toString().toByteArray(Charsets.UTF_8)
}

/** UTF-8 estricto, sin la marca BOM inicial (como `TextDecoder('utf-8', { fatal: true })`). */
@Throws(CharacterCodingException::class)
internal fun fromUtf8(bytes: ByteArray): String =
    Charsets.UTF_8.newDecoder()
        .onMalformedInput(CodingErrorAction.REPORT)
        .onUnmappableCharacter(CodingErrorAction.REPORT)
        .decode(ByteBuffer.wrap(bytes))
        .toString()
        .removePrefix("\uFEFF")

internal fun concatBytes(vararg parts: ByteArray): ByteArray {
    val out = ByteArray(parts.sumOf { it.size })
    var offset = 0
    for (p in parts) {
        p.copyInto(out, offset)
        offset += p.size
    }
    return out
}

internal fun u8(value: Int): ByteArray {
    require(value in 0..0xff) { "u8 fuera de rango" }
    return byteArrayOf(value.toByte())
}

internal fun u32be(value: Long): ByteArray {
    require(value in 0..0xffffffffL) { "u32 fuera de rango" }
    return ByteArray(4) { (value ushr (24 - 8 * it)).toByte() }
}

internal fun u64be(value: Long): ByteArray {
    require(value in 0..MAX_SAFE_INTEGER) { "u64 fuera de rango" }
    return ByteArray(8) { (value ushr (56 - 8 * it)).toByte() }
}

/** Comparación en tiempo constante respecto al contenido (la longitud no es secreta). */
internal fun constantTimeEqual(a: ByteArray, b: ByteArray): Boolean {
    if (a.size != b.size) return false
    var diff = 0
    for (i in a.indices) diff = diff or (a[i].toInt() xor b[i].toInt())
    return diff == 0
}

/**
 * Pone a cero los buffers indicados. La máquina virtual puede haber dejado copias (recolector,
 * JNI), pero reduce la ventana en la que un secreto permanece en memoria.
 */
fun memzero(vararg buffers: ByteArray?) {
    for (b in buffers) b?.fill(0)
}
