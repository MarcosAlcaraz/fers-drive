package io.github.marcosalcaraz.fersdrive.crypto

import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec

/** Etiquetas HKDF-SHA256 v1 (salt vacío, contexto en `info`); las de `packages/crypto`. */
internal object Labels {
    const val AUTH = "fd/v1/auth"
    const val PW_KEK = "fd/v1/pw-kek"
    const val REC_AUTH = "fd/v1/rec-auth"
    const val REC_KEK = "fd/v1/rec-kek"
    const val MK_WRAP = "fd/v1/mk-wrap"
    const val PREFS = "fd/v1/prefs"
    const val LOCAL = "fd/v1/local"
    const val WRAP = "fd/v1/wrap"
    const val META = "fd/v1/meta"
    const val CONTENT = "fd/v1/content"
    const val COMMIT = "fd/v1/commit"
    const val VMETA = "fd/v1/vmeta"
    const val DERIV_THUMB = "fd/v1/deriv/thumb"
    const val DERIV_PREVIEW = "fd/v1/deriv/preview"
    const val LINK_WRAP = "fd/v1/link/wrap"
    const val LINK_AUTH = "fd/v1/link/auth"
    const val OWNER_WRAP = "fd/v1/owner-wrap"
    const val REQ_FRAGMENT = "fd/v1/req/fragment"
    const val REQ_TITLE = "fd/v1/req/title"
    const val REQ_AUTH = "fd/v1/req/auth"
}

private const val HASH_BYTES = 32

internal fun hmacSha256(key: ByteArray, vararg data: ByteArray): ByteArray {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(key, "HmacSHA256"))
    for (d in data) mac.update(d)
    return mac.doFinal()
}

/** HKDF-SHA256 (RFC 5869). */
internal fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: ByteArray, length: Int): ByteArray {
    require(length in 1..255 * HASH_BYTES) { "longitud HKDF inválida" }
    // Un salt vacío equivale a 32 ceros (JCE no admite claves vacías).
    val prk = hmacSha256(if (salt.isEmpty()) ByteArray(HASH_BYTES) else salt, ikm)
    val out = ByteArray(length)
    var block = ByteArray(0)
    var offset = 0
    var n = 1
    while (offset < length) {
        val next = hmacSha256(prk, block, info, u8(n++))
        memzero(block)
        block = next
        val take = minOf(HASH_BYTES, length - offset)
        block.copyInto(out, offset, 0, take)
        offset += take
    }
    memzero(prk, block)
    return out
}

/** Subclave de 32 bytes con salt vacío y la etiqueta `fd/v1/…` como `info`. */
internal fun deriveSubkey(ikm: ByteArray, label: String): ByteArray =
    hkdfSha256(ikm, ByteArray(0), utf8(label), 32)

/** Deriva una subclave, la usa y la borra. */
internal inline fun <T> withSubkey(ikm: ByteArray, label: String, block: (ByteArray) -> T): T {
    val k = deriveSubkey(ikm, label)
    try {
        return block(k)
    } finally {
        memzero(k)
    }
}
