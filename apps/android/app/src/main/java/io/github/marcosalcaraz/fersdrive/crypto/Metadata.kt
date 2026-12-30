package io.github.marcosalcaraz.fersdrive.crypto

import io.github.marcosalcaraz.fersdrive.crypto.CryptoError.Code
import java.nio.charset.CharacterCodingException

/** Longitud con relleno: `len + 1` a múltiplo de 64 B hasta 1 KiB; por encima, Padmé. */
internal fun paddedLength(length: Int): Int {
    val min = length + 1
    return if (min <= 1024) (min + 63) / 64 * 64 else Math.toIntExact(padme(min.toLong()))
}

/** Padmé (Nikitin et al., PETS 2019): deja como mucho ⌊log2 E⌋+1 bits significativos. */
internal fun padme(length: Long): Long {
    if (length < 2 || length > MAX_SAFE_INTEGER) return length
    val e = 63 - length.countLeadingZeroBits()
    val s = 32 - e.countLeadingZeroBits()
    val block = 1L shl (e - s)
    return (length + block - 1) / block * block
}

/** Relleno ISO/IEC 7816-4: datos ‖ 0x80 ‖ 0x00… */
internal fun pad(data: ByteArray): ByteArray =
    data.copyOf(paddedLength(data.size)).also { it[data.size] = 0x80.toByte() }

internal fun unpad(padded: ByteArray): ByteArray {
    val i = padded.indexOfLast { it != 0.toByte() }
    if (i < 0 || padded[i] != 0x80.toByte()) throw CryptoError(Code.INVALID_METADATA, "relleno inválido")
    return padded.copyOf(i)
}

/**
 * Metadatos de un nodo (`enc_meta`). `fields` conserva también lo que esta versión no conoce, para
 * no perderlo al volver a cifrar.
 */
class NodeMeta(val fields: Map<String, Any?>) {
    val name: String = fields["name"] as? String ?: throw CryptoError(Code.INVALID_METADATA, "falta el nombre")
}

/** Metadatos de una versión (`enc_vmeta`): tamaño real y datos opcionales (`mtime`, `mime`…). */
class VersionMeta(val fields: Map<String, Any?>) {
    val size: Long = when (val v = fields["size"]) {
        is Long -> v
        is Int -> v.toLong()
        else -> -1
    }.also { if (it !in 0..MAX_SAFE_INTEGER) throw CryptoError(Code.INVALID_METADATA, "tamaño inválido") }
}

internal fun sealJson(key: ByteArray, value: Any?, aad: ByteArray): ByteArray {
    val raw = utf8(Json.stringify(value))
    val padded = pad(raw)
    try {
        return sealEnvelope(key, padded, aad)
    } finally {
        memzero(raw, padded)
    }
}

internal fun openJson(key: ByteArray, envelope: ByteArray, aad: ByteArray): Any? {
    val padded = openEnvelope(key, envelope, aad)
    var raw: ByteArray? = null
    try {
        raw = unpad(padded)
        return Json.parse(fromUtf8(raw))
    } catch (_: Json.Invalid) {
        throw CryptoError(Code.INVALID_METADATA, "metadatos ilegibles")
    } catch (_: CharacterCodingException) {
        throw CryptoError(Code.INVALID_METADATA, "metadatos ilegibles")
    } finally {
        memzero(padded, raw)
    }
}

private fun openObject(key: ByteArray, envelope: ByteArray, aad: ByteArray): Map<String, Any?> {
    val value = openJson(key, envelope, aad)
    if (value !is Map<*, *>) throw CryptoError(Code.INVALID_METADATA, "metadatos inválidos")
    @Suppress("UNCHECKED_CAST") // Json solo crea mapas con claves String.
    return value as Map<String, Any?>
}

fun encryptNodeMeta(nk: ByteArray, nodeId: Id, meta: NodeMeta): ByteArray =
    withSubkey(nk, Labels.META) { sealJson(it, meta.fields, Aad.meta(nodeId)) }

fun decryptNodeMeta(nk: ByteArray, nodeId: Id, encMeta: ByteArray): NodeMeta =
    withSubkey(nk, Labels.META) { NodeMeta(openObject(it, encMeta, Aad.meta(nodeId))) }

/** Lo que se pueda rescatar de unos metadatos sin nombre válido, como el remitente declarado; si el sobre no abre, nada. */
fun salvageNodeMeta(nk: ByteArray, nodeId: Id, encMeta: ByteArray): Map<String, Any?> = try {
    withSubkey(nk, Labels.META) { openObject(it, encMeta, Aad.meta(nodeId)) }
} catch (_: CryptoError) {
    emptyMap()
} catch (_: IllegalArgumentException) {
    emptyMap()
}

fun encryptVersionMeta(cvk: ByteArray, blobId: Id, meta: VersionMeta): ByteArray =
    withSubkey(cvk, Labels.VMETA) { sealJson(it, meta.fields, Aad.vmeta(blobId)) }

fun decryptVersionMeta(cvk: ByteArray, blobId: Id, encVmeta: ByteArray): VersionMeta =
    withSubkey(cvk, Labels.VMETA) { VersionMeta(openObject(it, encVmeta, Aad.vmeta(blobId))) }

/** `enc_prefs` abierto: contador monótono (contra retrocesos) y contenido. */
class Prefs(val counter: Long, val value: Any?)

/** `u64 counter ‖ sobre`, con el contador también en el AAD y dentro del JSON. */
fun encryptPrefs(mk: ByteArray, userId: Id, prefs: Prefs): ByteArray {
    require(prefs.counter in 1..MAX_SAFE_INTEGER) { "contador no válido" }
    val body = linkedMapOf("counter" to prefs.counter, "prefs" to prefs.value)
    return withSubkey(mk, Labels.PREFS) {
        concatBytes(u64be(prefs.counter), sealJson(it, body, Aad.prefs(userId, prefs.counter)))
    }
}

fun decryptPrefs(mk: ByteArray, userId: Id, encPrefs: ByteArray): Prefs {
    if (encPrefs.size < 9) throw CryptoError(Code.INVALID_ENVELOPE, "enc_prefs demasiado corto")
    var counter = 0L
    for (i in 0 until 8) counter = (counter shl 8) or (encPrefs[i].toLong() and 0xff)
    if (counter !in 1..MAX_SAFE_INTEGER) {
        throw CryptoError(Code.INVALID_ENVELOPE, "contador de enc_prefs no válido")
    }
    val body = withSubkey(mk, Labels.PREFS) {
        openJson(it, encPrefs.copyOfRange(8, encPrefs.size), Aad.prefs(userId, counter))
    } as? Map<*, *>
    if (body == null || body["counter"] != counter) {
        throw CryptoError(Code.CONTEXT_MISMATCH, "contador de enc_prefs incoherente")
    }
    return Prefs(counter, body["prefs"])
}

/** Datos locales del dispositivo (índice de búsqueda, recientes): nunca salen del teléfono. */
fun encryptLocal(mk: ByteArray, userId: Id, purpose: LocalPurpose, value: Any?): ByteArray =
    withSubkey(mk, Labels.LOCAL) { sealJson(it, value, Aad.local(userId, purpose)) }

fun decryptLocal(mk: ByteArray, userId: Id, purpose: LocalPurpose, envelope: ByteArray): Any? =
    withSubkey(mk, Labels.LOCAL) { openJson(it, envelope, Aad.local(userId, purpose)) }
