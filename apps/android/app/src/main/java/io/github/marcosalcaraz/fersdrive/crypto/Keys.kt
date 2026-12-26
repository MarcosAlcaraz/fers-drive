package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code

enum class MasterKeyKind(internal val value: Int) { PW(1), REC(2) }

enum class SecretKeyType(internal val value: Int) { ENC(1), SIGN(2) }

/** Usos de K_local: cada uno con su AAD, para que un registro no pase por otro. */
enum class LocalPurpose(internal val id: String) {
    SEARCH_INDEX("search-index"),
    RECENT("recent"),

    /** Cola de subidas de la app; la web no lo usa. */
    UPLOADS("uploads"),
}

enum class DerivativeKind { THUMB, PREVIEW }

/**
 * AAD exacto de cada envoltura (tabla en `packages/crypto/src/keys.ts` y docs/criptografia.md §1).
 * Nunca se guarda: se reconstruye de los ids.
 */
internal object Aad {
    fun mk(user: Id, kind: MasterKeyKind) = contextAad("fd/v1/mk", user.toBytes(), u8(kind.value))
    fun sk(user: Id, keyVersion: Long, type: SecretKeyType) =
        contextAad("fd/v1/sk", user.toBytes(), u32be(keyVersion), u8(type.value))
    fun nkRoot(user: Id, node: Id) = contextAad("fd/v1/nk-root", user.toBytes(), node.toBytes())
    fun nk(child: Id, parent: Id, epoch: Long) =
        contextAad("fd/v1/nk", child.toBytes(), parent.toBytes(), u32be(epoch))
    fun cvk(version: Id, node: Id, epoch: Long) =
        contextAad("fd/v1/cvk", version.toBytes(), node.toBytes(), u32be(epoch))
    fun req(request: Id, folder: Id) = contextAad("fd/v1/req", request.toBytes(), folder.toBytes())
    fun link(link: Id, node: Id) = contextAad("fd/v1/link", link.toBytes(), node.toBytes())
    fun linkNk(link: Id, node: Id) = contextAad("fd/v1/link-nk", link.toBytes(), node.toBytes())
    fun linkOwner(link: Id, node: Id, epoch: Long) =
        contextAad("fd/v1/link-owner", link.toBytes(), node.toBytes(), u32be(epoch))
    fun reqOwner(request: Id, folder: Id, epoch: Long) =
        contextAad("fd/v1/req-owner", request.toBytes(), folder.toBytes(), u32be(epoch))
    fun reqTitle(request: Id) = contextAad("fd/v1/req-title", request.toBytes())
    fun meta(node: Id) = contextAad("fd/v1/meta", node.toBytes())
    fun vmeta(blob: Id) = contextAad("fd/v1/vmeta", blob.toBytes())
    fun prefs(user: Id, counter: Long) = contextAad("fd/v1/prefs", user.toBytes(), u64be(counter))
    fun local(user: Id, purpose: LocalPurpose) =
        contextAad("fd/v1/local", user.toBytes(), utf8(purpose.id))
}

/** Clave aleatoria de 32 bytes (MK, NK, CVK, linkSecret). */
fun generateKey(): ByteArray = randomBytes(KEY_BYTES)

internal fun wrapKey(key: ByteArray, secret: ByteArray, aad: ByteArray): ByteArray {
    require(secret.size == KEY_BYTES) { "clave de 32 bytes requerida" }
    return sealEnvelope(key, secret, aad)
}

internal fun unwrapKey(key: ByteArray, envelope: ByteArray, aad: ByteArray, length: Int = KEY_BYTES): ByteArray {
    val out = openEnvelope(key, envelope, aad)
    if (out.size != length) {
        memzero(out)
        throw CryptoError(Code.INVALID_ENVELOPE, "longitud de clave envuelta inesperada")
    }
    return out
}

// --- MK -----------------------------------------------------------------------------------------

fun wrapMasterKey(kek: ByteArray, mk: ByteArray, userId: Id, kind: MasterKeyKind): ByteArray =
    wrapKey(kek, mk, Aad.mk(userId, kind))

fun unwrapMasterKey(kek: ByteArray, wrapped: ByteArray, userId: Id, kind: MasterKeyKind): ByteArray =
    unwrapKey(kek, wrapped, Aad.mk(userId, kind))

// --- sk_enc y sk_sign (semilla Ed25519 de 32 bytes) ---------------------------------------------

fun wrapSecretKey(mk: ByteArray, sk: ByteArray, userId: Id, keyVersion: Long, type: SecretKeyType): ByteArray =
    withSubkey(mk, Labels.MK_WRAP) { wrapKey(it, sk, Aad.sk(userId, keyVersion, type)) }

fun unwrapSecretKey(mk: ByteArray, wrapped: ByteArray, userId: Id, keyVersion: Long, type: SecretKeyType): ByteArray =
    withSubkey(mk, Labels.MK_WRAP) { unwrapKey(it, wrapped, Aad.sk(userId, keyVersion, type)) }

// --- NK -----------------------------------------------------------------------------------------

fun wrapRootNodeKey(mk: ByteArray, nk: ByteArray, userId: Id, nodeId: Id): ByteArray =
    withSubkey(mk, Labels.MK_WRAP) { wrapKey(it, nk, Aad.nkRoot(userId, nodeId)) }

fun unwrapRootNodeKey(mk: ByteArray, wrapped: ByteArray, userId: Id, nodeId: Id): ByteArray =
    withSubkey(mk, Labels.MK_WRAP) { unwrapKey(it, wrapped, Aad.nkRoot(userId, nodeId)) }

fun wrapNodeKey(parentNk: ByteArray, childNk: ByteArray, childId: Id, parentId: Id, epoch: Long): ByteArray =
    withSubkey(parentNk, Labels.WRAP) { wrapKey(it, childNk, Aad.nk(childId, parentId, epoch)) }

fun unwrapNodeKey(parentNk: ByteArray, wrapped: ByteArray, childId: Id, parentId: Id, epoch: Long): ByteArray =
    withSubkey(parentNk, Labels.WRAP) { unwrapKey(it, wrapped, Aad.nk(childId, parentId, epoch)) }

// --- CVK ----------------------------------------------------------------------------------------

fun wrapContentKey(nk: ByteArray, cvk: ByteArray, versionId: Id, nodeId: Id, epoch: Long): ByteArray =
    withSubkey(nk, Labels.WRAP) { wrapKey(it, cvk, Aad.cvk(versionId, nodeId, epoch)) }

fun unwrapContentKey(nk: ByteArray, wrapped: ByteArray, versionId: Id, nodeId: Id, epoch: Long): ByteArray =
    withSubkey(nk, Labels.WRAP) { unwrapKey(it, wrapped, Aad.cvk(versionId, nodeId, epoch)) }

/** CVK de un derivado (miniatura o vista previa): mismo formato de archivo, otra clave. */
fun deriveDerivativeKey(cvk: ByteArray, kind: DerivativeKind): ByteArray =
    deriveSubkey(cvk, if (kind == DerivativeKind.THUMB) Labels.DERIV_THUMB else Labels.DERIV_PREVIEW)

// --- sk_req y linkSecret bajo la NK (vectores v1; la app usa las copias del dueño con la MK) ------

internal fun wrapRequestSecretKey(folderNk: ByteArray, skReq: ByteArray, requestId: Id, folderId: Id): ByteArray =
    withSubkey(folderNk, Labels.WRAP) { wrapKey(it, skReq, Aad.req(requestId, folderId)) }

internal fun unwrapRequestSecretKey(folderNk: ByteArray, wrapped: ByteArray, requestId: Id, folderId: Id): ByteArray =
    withSubkey(folderNk, Labels.WRAP) { unwrapKey(it, wrapped, Aad.req(requestId, folderId)) }

internal fun wrapLinkSecret(nk: ByteArray, linkSecret: ByteArray, linkId: Id, nodeId: Id): ByteArray =
    withSubkey(nk, Labels.WRAP) { wrapKey(it, linkSecret, Aad.link(linkId, nodeId)) }

internal fun unwrapLinkSecret(nk: ByteArray, wrapped: ByteArray, linkId: Id, nodeId: Id): ByteArray =
    withSubkey(nk, Labels.WRAP) { unwrapKey(it, wrapped, Aad.link(linkId, nodeId)) }
