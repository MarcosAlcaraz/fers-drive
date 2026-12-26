package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code

/**
 * Sobre de objetos pequeños: `[ver = 1][alg][nonce 24 B][ct ‖ tag 16 B]`.
 * - alg 1: XChaCha20-Poly1305-IETF; el AAD efectivo es `[ver][alg] ‖ aad_contexto`.
 * - alg 2: sealed box X25519, `[1][2][sealed]` (el contexto va dentro del texto en claro).
 */
private const val VERSION: Byte = 1
private const val ALG_XCHACHA: Byte = 1
private const val ALG_SEALED_BOX: Byte = 2
private const val HEADER = 2
private const val NONCE = 24
private const val TAG = 16
private const val SEAL_OVERHEAD = 48
internal const val KEY_BYTES = 32

/** AAD de contexto: `etiqueta ‖ 0x00 ‖ campos de longitud fija`. */
internal fun contextAad(label: String, vararg fields: ByteArray): ByteArray =
    concatBytes(utf8(label), byteArrayOf(0), *fields)

internal fun sealEnvelope(key: ByteArray, plaintext: ByteArray, aad: ByteArray): ByteArray {
    require(key.size == KEY_BYTES) { "clave de 32 bytes requerida" }
    val header = byteArrayOf(VERSION, ALG_XCHACHA)
    val nonce = randomBytes(NONCE)
    val ct = ByteArray(plaintext.size + TAG)
    val fullAad = concatBytes(header, aad)
    val rc = SodiumProvider.sodium.crypto_aead_xchacha20poly1305_ietf_encrypt(
        ct, null, plaintext, plaintext.size.toLong(), fullAad, fullAad.size.toLong(), null, nonce, key,
    )
    check(rc == 0) { "no se pudo cifrar el sobre" }
    return concatBytes(header, nonce, ct)
}

private fun assertHeader(envelope: ByteArray, alg: Byte, minimum: Int) {
    if (envelope.size < minimum) throw CryptoError(Code.INVALID_ENVELOPE, "sobre demasiado corto")
    if (envelope[0] != VERSION || envelope[1] != alg) {
        throw CryptoError(Code.UNSUPPORTED_ENVELOPE, "versión o algoritmo de sobre no soportado")
    }
}

internal fun openEnvelope(key: ByteArray, envelope: ByteArray, aad: ByteArray): ByteArray {
    require(key.size == KEY_BYTES) { "clave de 32 bytes requerida" }
    assertHeader(envelope, ALG_XCHACHA, HEADER + NONCE + TAG)
    val nonce = envelope.copyOfRange(HEADER, HEADER + NONCE)
    val ct = envelope.copyOfRange(HEADER + NONCE, envelope.size)
    val fullAad = concatBytes(envelope.copyOf(HEADER), aad)
    val out = ByteArray(ct.size - TAG)
    val rc = SodiumProvider.sodium.crypto_aead_xchacha20poly1305_ietf_decrypt(
        out, null, null, ct, ct.size.toLong(), fullAad, fullAad.size.toLong(), nonce, key,
    )
    if (rc != 0) throw CryptoError(Code.DECRYPT_FAILED, "no se pudo descifrar el sobre")
    return out
}

/** Sealed box hacia una clave pública X25519. */
internal fun sealToPublicKey(recipientPk: ByteArray, plaintext: ByteArray): ByteArray {
    require(recipientPk.size == KEY_BYTES) { "clave pública de 32 bytes requerida" }
    val sealed = ByteArray(plaintext.size + SEAL_OVERHEAD)
    val rc = SodiumProvider.sodium.crypto_box_seal(sealed, plaintext, plaintext.size.toLong(), recipientPk)
    require(rc == 0) { "clave pública X25519 inválida" }
    return concatBytes(byteArrayOf(VERSION, ALG_SEALED_BOX), sealed)
}

internal fun openSealed(keys: BoxKeyPair, envelope: ByteArray): ByteArray {
    assertHeader(envelope, ALG_SEALED_BOX, HEADER + SEAL_OVERHEAD)
    val sealed = envelope.copyOfRange(HEADER, envelope.size)
    val out = ByteArray(sealed.size - SEAL_OVERHEAD)
    val rc = SodiumProvider.sodium.crypto_box_seal_open(
        out, sealed, sealed.size.toLong(), keys.publicKey, keys.secretKey,
    )
    if (rc != 0) throw CryptoError(Code.DECRYPT_FAILED, "no se pudo abrir el sobre sellado")
    return out
}
