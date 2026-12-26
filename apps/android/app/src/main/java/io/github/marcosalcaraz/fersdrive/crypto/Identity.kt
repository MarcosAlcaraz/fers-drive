package io.github.marcosalcaraz.fersdrive.crypto

import androidx.annotation.VisibleForTesting
import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code
import java.util.Locale

/** Par X25519. */
class BoxKeyPair(val publicKey: ByteArray, val secretKey: ByteArray) {
    init {
        require(publicKey.size == KEY_BYTES && secretKey.size == KEY_BYTES) { "claves X25519 de 32 bytes requeridas" }
    }

    companion object {
        fun generate(): BoxKeyPair {
            val seed = randomBytes(KEY_BYTES)
            val pk = ByteArray(KEY_BYTES)
            val sk = ByteArray(KEY_BYTES)
            check(SodiumProvider.sodium.crypto_box_seed_keypair(pk, sk, seed) == 0)
            memzero(seed)
            return BoxKeyPair(pk, sk)
        }

        fun fromSecret(secretKey: ByteArray): BoxKeyPair {
            require(secretKey.size == KEY_BYTES) { "clave secreta de 32 bytes requerida" }
            val pk = ByteArray(KEY_BYTES)
            check(SodiumProvider.sodium.crypto_scalarmult_base(pk, secretKey) == 0)
            return BoxKeyPair(pk, secretKey)
        }
    }
}

/** Identidad: X25519 para recibir NK selladas y Ed25519 (semilla de 32 bytes) para firmar. */
class Identity(val enc: BoxKeyPair, val signPublicKey: ByteArray, val signSeed: ByteArray) {
    companion object {
        fun generate(): Identity {
            val enc = BoxKeyPair.generate()
            val seed = randomBytes(KEY_BYTES)
            return Identity(enc, signPublicKeyFromSeed(seed), seed)
        }
    }
}

private inline fun <T> withSignKeyPair(seed: ByteArray, block: (pk: ByteArray, sk: ByteArray) -> T): T {
    require(seed.size == KEY_BYTES) { "semilla de 32 bytes requerida" }
    val pk = ByteArray(KEY_BYTES)
    val sk = ByteArray(64)
    try {
        check(SodiumProvider.sodium.crypto_sign_seed_keypair(pk, sk, seed) == 0)
        return block(pk, sk)
    } finally {
        memzero(sk)
    }
}

fun signPublicKeyFromSeed(seed: ByteArray): ByteArray = withSignKeyPair(seed) { pk, _ -> pk }

internal fun signDetached(seed: ByteArray, message: ByteArray): ByteArray = withSignKeyPair(seed) { _, sk ->
    val sig = ByteArray(64)
    check(SodiumProvider.sodium.crypto_sign_detached(sig, null, message, message.size.toLong(), sk) == 0)
    sig
}

internal fun verifyDetached(signPk: ByteArray, message: ByteArray, signature: ByteArray): Boolean =
    signPk.size == KEY_BYTES && signature.size == 64 &&
        SodiumProvider.sodium.crypto_sign_verify_detached(signature, message, message.size.toLong(), signPk) == 0

// --- Firma de pk_enc: Ed25519(sk_sign, "fd/v1/pk" ‖ 0 ‖ userId ‖ pk_enc) ---------------------------

private fun pkMessage(userId: Id, encPk: ByteArray): ByteArray {
    require(encPk.size == KEY_BYTES) { "pk_enc de 32 bytes requerida" }
    return contextAad("fd/v1/pk", userId.toBytes(), encPk)
}

fun signEncryptionKey(signSeed: ByteArray, userId: Id, encPk: ByteArray): ByteArray =
    signDetached(signSeed, pkMessage(userId, encPk))

fun verifyEncryptionKey(signPk: ByteArray, userId: Id, encPk: ByteArray, sig: ByteArray): Boolean =
    verifyDetached(signPk, pkMessage(userId, encPk), sig)

/** Huella para comparar fuera de banda: BLAKE2b-256 de `fd/v1/fp ‖ 0 ‖ pk_sign ‖ pk_enc`, 12 grupos hex. */
fun identityFingerprint(signPk: ByteArray, encPk: ByteArray): String =
    blake2b(32, contextAad("fd/v1/fp", signPk, encPk))
        .joinToString("") { "%02x".format(it.toInt() and 0xff) }
        .uppercase(Locale.ROOT).chunked(4).take(12).joinToString(" ")

// --- Grants --------------------------------------------------------------------------------------

enum class GrantRole(internal val value: Int) { READER(1), EDITOR(2) }

class Grant(
    val grantId: Id,
    val nodeId: Id,
    val granteeId: Id,
    val role: GrantRole,
    val epoch: Long,
    /** Versión de las claves del destinatario para la que se selló. */
    val granteeKeyVersion: Long,
    /** `sealed_key` tal como se guarda (sobre `[1][2][sealed]`). */
    val sealed: ByteArray,
)

/** La firma cubre el BLAKE2b de la `pk_enc` del destinatario y el del sobre. */
private fun grantMessage(g: Grant, granteePkEnc: ByteArray): ByteArray {
    require(granteePkEnc.size == KEY_BYTES) { "pk_enc de 32 bytes requerida" }
    return contextAad(
        "fd/v1/grant",
        g.grantId.toBytes(),
        g.nodeId.toBytes(),
        g.granteeId.toBytes(),
        u8(g.role.value),
        u32be(g.epoch),
        u32be(g.granteeKeyVersion),
        blake2b(32, granteePkEnc),
        blake2b(32, g.sealed),
    )
}

fun signGrant(signSeed: ByteArray, grant: Grant, granteePkEnc: ByteArray): ByteArray =
    signDetached(signSeed, grantMessage(grant, granteePkEnc))

fun verifyGrant(signPk: ByteArray, grant: Grant, granteePkEnc: ByteArray, sig: ByteArray): Boolean =
    verifyDetached(signPk, grantMessage(grant, granteePkEnc), sig)

/**
 * Abre un grant recibido: primero comprueba la firma del que comparte (`grantorSignPk`, ya
 * contrastada con el llavero) sobre todos los campos y MI `pk_enc`, y después abre la NK
 * comprobando nodeId y epoch. Lanza `invalid_signature` o `context_mismatch`.
 */
fun openGrant(keys: BoxKeyPair, grant: Grant, signature: ByteArray, grantorSignPk: ByteArray): ByteArray {
    if (!verifyGrant(grantorSignPk, grant, keys.publicKey, signature)) {
        throw CryptoError(Code.INVALID_SIGNATURE, "firma del grant inválida")
    }
    return openSealedNodeKeyForUserUnverified(keys, grant.sealed, grant.nodeId, grant.epoch)
}

// --- NK selladas: carga = etiqueta ‖ 0 ‖ campos ‖ NK, con una etiqueta por uso ----------------------

private fun userPrefix(nodeId: Id, epoch: Long) = contextAad("fd/v1/seal-user", nodeId.toBytes(), u32be(epoch))
private fun requestPrefix(nodeId: Id, requestId: Id) =
    contextAad("fd/v1/seal-req", nodeId.toBytes(), requestId.toBytes())
private fun importPrefix(nodeId: Id, importId: Id) =
    contextAad("fd/v1/seal-import", nodeId.toBytes(), importId.toBytes())

private fun sealWithPrefix(pk: ByteArray, prefix: ByteArray, nk: ByteArray): ByteArray {
    require(nk.size == KEY_BYTES) { "NK de 32 bytes requerida" }
    val plain = concatBytes(prefix, nk)
    try {
        return sealToPublicKey(pk, plain)
    } finally {
        memzero(plain)
    }
}

internal fun openWithPrefix(keys: BoxKeyPair, sealed: ByteArray, prefix: ByteArray): ByteArray {
    val plain = openSealed(keys, sealed)
    try {
        if (plain.size != prefix.size + KEY_BYTES || !constantTimeEqual(plain.copyOf(prefix.size), prefix)) {
            throw CryptoError(Code.CONTEXT_MISMATCH, "la clave sellada no corresponde al contexto esperado")
        }
        return plain.copyOfRange(prefix.size, plain.size)
    } finally {
        memzero(plain)
    }
}

/** NK de un nodo compartido, sellada hacia el destinatario. Va siempre con `signGrant`. */
fun sealNodeKeyForUser(recipientEncPk: ByteArray, nodeId: Id, epoch: Long, nk: ByteArray): ByteArray =
    sealWithPrefix(recipientEncPk, userPrefix(nodeId, epoch), nk)

/** Apertura SIN comprobar la firma del grant: en la app, siempre `openGrant`. */
@VisibleForTesting(otherwise = VisibleForTesting.PRIVATE)
internal fun openSealedNodeKeyForUserUnverified(
    keys: BoxKeyPair,
    sealed: ByteArray,
    nodeId: Id,
    epoch: Long,
): ByteArray = openWithPrefix(keys, sealed, userPrefix(nodeId, epoch))

fun sealNodeKeyForRequest(pkReq: ByteArray, nodeId: Id, requestId: Id, nk: ByteArray): ByteArray =
    sealWithPrefix(pkReq, requestPrefix(nodeId, requestId), nk)

fun openSealedNodeKeyForRequest(keys: BoxKeyPair, sealed: ByteArray, nodeId: Id, requestId: Id): ByteArray =
    openWithPrefix(keys, sealed, requestPrefix(nodeId, requestId))

fun openSealedNodeKeyForImport(keys: BoxKeyPair, sealed: ByteArray, nodeId: Id, importId: Id): ByteArray =
    openWithPrefix(keys, sealed, importPrefix(nodeId, importId))
