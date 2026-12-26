package io.github.marcosalcaraz.fersdrive.crypto

/**
 * Error criptográfico con un código estable, los mismos que `packages/crypto` (`errors.ts`). Los
 * mensajes nunca incluyen secretos. Un argumento mal formado por el propio código (longitud de una
 * clave, id que no es UUID…) lanza `IllegalArgumentException`.
 */
class CryptoError(val code: Code, message: String? = null) : Exception(message ?: code.id) {
    enum class Code(val id: String) {
        KDF_BELOW_FLOOR("kdf_below_floor"),
        KDF_ABOVE_LIMIT("kdf_above_limit"),
        KDF_UNSUPPORTED("kdf_unsupported"),
        INVALID_RECOVERY_KEY("invalid_recovery_key"),
        RECOVERY_CHECKSUM("recovery_checksum"),
        INVALID_ENVELOPE("invalid_envelope"),
        UNSUPPORTED_ENVELOPE("unsupported_envelope"),
        DECRYPT_FAILED("decrypt_failed"),
        CONTEXT_MISMATCH("context_mismatch"),
        INVALID_SIGNATURE("invalid_signature"),
        INVALID_HEADER("invalid_header"),
        HEADER_COMMIT("header_commit"),
        CHUNK_FAILED("chunk_failed"),
        TRUNCATED("truncated"),
        TRAILING_DATA("trailing_data"),
        INVALID_RANGE("invalid_range"),
        SIZE_MISMATCH("size_mismatch"),
        INVALID_METADATA("invalid_metadata"),
        INVALID_ARGUMENT("invalid_argument"),
        IMPORT_PENDING("import_pending"),
    }
}
