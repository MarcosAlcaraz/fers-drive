package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code
import java.util.Base64

/** Claves de un enlace público (docs/criptografia.md §2.8). */
class LinkKeys(val kLink: ByteArray, val linkAuth: ByteArray)

/** Sin contraseña: HKDF(linkSecret); con ella: HKDF(linkSecret ‖ Argon2id(contraseña)). */
fun deriveLinkKeys(linkSecret: ByteArray, password: String? = null, params: KdfParams? = null): LinkKeys {
    require(linkSecret.size == KEY_BYTES) { "linkSecret de 32 bytes requerido" }
    require((password == null) == (params == null)) { "la contraseña necesita sus parámetros" }
    if (password == null || params == null) {
        return LinkKeys(deriveSubkey(linkSecret, Labels.LINK_WRAP), deriveSubkey(linkSecret, Labels.LINK_AUTH))
    }
    val pwk = argon2id(password, params)
    val ikm = concatBytes(linkSecret, pwk)
    try {
        return LinkKeys(deriveSubkey(ikm, Labels.LINK_WRAP), deriveSubkey(ikm, Labels.LINK_AUTH))
    } finally {
        memzero(pwk, ikm)
    }
}

fun wrapLinkNodeKey(kLink: ByteArray, nk: ByteArray, linkId: Id, nodeId: Id): ByteArray {
    require(nk.size == KEY_BYTES) { "NK de 32 bytes requerida" }
    return sealEnvelope(kLink, nk, Aad.linkNk(linkId, nodeId))
}

fun unwrapLinkNodeKey(kLink: ByteArray, wrapped: ByteArray, linkId: Id, nodeId: Id): ByteArray =
    unwrapKey(kLink, wrapped, Aad.linkNk(linkId, nodeId))

/** Copia del dueño: `linkSecret ‖ K_link` con K_owner = HKDF(MK, owner-wrap). Solo la abre la MK. */
class LinkOwnerCopy(val linkSecret: ByteArray, val kLink: ByteArray)

fun wrapLinkOwnerCopy(mk: ByteArray, copy: LinkOwnerCopy, linkId: Id, nodeId: Id, epoch: Long): ByteArray {
    require(copy.linkSecret.size == KEY_BYTES && copy.kLink.size == KEY_BYTES) {
        "linkSecret y K_link de 32 bytes requeridos"
    }
    val plain = concatBytes(copy.linkSecret, copy.kLink)
    try {
        return withSubkey(mk, Labels.OWNER_WRAP) { sealEnvelope(it, plain, Aad.linkOwner(linkId, nodeId, epoch)) }
    } finally {
        memzero(plain)
    }
}

fun unwrapLinkOwnerCopy(mk: ByteArray, wrapped: ByteArray, linkId: Id, nodeId: Id, epoch: Long): LinkOwnerCopy {
    val plain = withSubkey(mk, Labels.OWNER_WRAP) {
        unwrapKey(it, wrapped, Aad.linkOwner(linkId, nodeId, epoch), 2 * KEY_BYTES)
    }
    try {
        return LinkOwnerCopy(plain.copyOf(KEY_BYTES), plain.copyOfRange(KEY_BYTES, 2 * KEY_BYTES))
    } finally {
        memzero(plain)
    }
}

/** base64url sin relleno, para el fragmento `#` de un enlace. */
fun encodeFragment(bytes: ByteArray): String = Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

fun decodeFragment(text: String, expectedLength: Int = KEY_BYTES): ByteArray {
    val out = try {
        Base64.getUrlDecoder().decode(text)
    } catch (_: IllegalArgumentException) {
        throw CryptoError(Code.INVALID_ENVELOPE, "fragmento inválido")
    }
    // Solo la forma canónica: sin «=» y sin bits sobrantes (Java los toleraría).
    if (encodeFragment(out) != text) throw CryptoError(Code.INVALID_ENVELOPE, "fragmento inválido")
    if (out.size != expectedLength) throw CryptoError(Code.INVALID_ENVELOPE, "fragmento de longitud inválida")
    return out
}
