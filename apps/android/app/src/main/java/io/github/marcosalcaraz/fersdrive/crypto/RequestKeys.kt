package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code

/*
 * Claves de una solicitud de archivos (docs/criptografia.md §2.9). El dueño guarda `sk_req` envuelta
 * con la MK; el fragmento del enlace lleva `pk_req ‖ reqSecret` y con él se leen el título y se
 * prueba la posesión. Aceptar un archivo recibido (rotar sus claves) aún lo hace la web.
 */
const val REQUEST_TITLE_MAX = 200

/** Secreto del fragmento: HKDF(sk_req); no permite recuperar sk_req. */
fun requestFragmentSecret(skReq: ByteArray): ByteArray {
    require(skReq.size == KEY_BYTES) { "sk_req de 32 bytes requerida" }
    return deriveSubkey(skReq, Labels.REQ_FRAGMENT)
}

/** Prueba de posesión del fragmento; el servidor guarda su SHA-256. */
fun requestAuth(reqSecret: ByteArray): ByteArray {
    require(reqSecret.size == KEY_BYTES) { "secreto de 32 bytes requerido" }
    return deriveSubkey(reqSecret, Labels.REQ_AUTH)
}

class RequestFragment(val pkReq: ByteArray, val reqSecret: ByteArray) {
    fun encode(): String {
        require(pkReq.size == KEY_BYTES && reqSecret.size == KEY_BYTES) { "claves de 32 bytes requeridas" }
        val raw = concatBytes(pkReq, reqSecret)
        try {
            return encodeFragment(raw)
        } finally {
            memzero(raw)
        }
    }

    companion object {
        fun decode(text: String): RequestFragment {
            val raw = decodeFragment(text, 2 * KEY_BYTES)
            try {
                return RequestFragment(raw.copyOf(KEY_BYTES), raw.copyOfRange(KEY_BYTES, raw.size))
            } finally {
                memzero(raw)
            }
        }
    }
}

fun encryptRequestTitle(reqSecret: ByteArray, requestId: Id, title: String): ByteArray {
    require(title.length <= REQUEST_TITLE_MAX) { "título demasiado largo" }
    return withSubkey(reqSecret, Labels.REQ_TITLE) { sealJson(it, mapOf("title" to title), Aad.reqTitle(requestId)) }
}

fun decryptRequestTitle(reqSecret: ByteArray, requestId: Id, encTitle: ByteArray): String {
    val value = withSubkey(reqSecret, Labels.REQ_TITLE) { openJson(it, encTitle, Aad.reqTitle(requestId)) }
    val title = (value as? Map<*, *>)?.get("title") as? String
    if (title == null || title.length > REQUEST_TITLE_MAX) {
        throw CryptoError(Code.INVALID_METADATA, "título ilegible")
    }
    return title
}

/** Copia del dueño de `sk_req` con K_owner = HKDF(MK, owner-wrap). */
fun wrapRequestOwnerKey(mk: ByteArray, skReq: ByteArray, requestId: Id, folderId: Id, epoch: Long): ByteArray =
    withSubkey(mk, Labels.OWNER_WRAP) { wrapKey(it, skReq, Aad.reqOwner(requestId, folderId, epoch)) }

/** Además comprueba que corresponde a `pkReq`: el servidor no puede emparejarla con otra. */
fun unwrapRequestOwnerKey(
    mk: ByteArray,
    wrapped: ByteArray,
    requestId: Id,
    folderId: Id,
    epoch: Long,
    pkReq: ByteArray,
): BoxKeyPair {
    val sk = withSubkey(mk, Labels.OWNER_WRAP) { unwrapKey(it, wrapped, Aad.reqOwner(requestId, folderId, epoch)) }
    val pair = BoxKeyPair.fromSecret(sk)
    if (!constantTimeEqual(pair.publicKey, pkReq)) {
        memzero(sk)
        throw CryptoError(Code.CONTEXT_MISMATCH, "sk_req no corresponde a pk_req")
    }
    return pair
}
