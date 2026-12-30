package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.KdfParams
import io.github.marcosalcaraz.fersdrive.explorer.DriveApi.Companion.MAX_KEY
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import io.github.marcosalcaraz.fersdrive.login.optStringOrNull
import org.json.JSONObject
import java.time.Instant

/* Enlaces públicos y solicitudes de archivos de su dueño. Ni el fragmento ni la contraseña pasan por aquí. */

/** Los topes de `packages/shared/src/links.ts`. */
const val LINK_MAX_DOWNLOADS = 1_000_000L

/** Muy por encima de lo que el servidor deja crear. */
private const val MAX_ITEMS = 5000

/** Un enlace, como lo ve su dueño. [ownerCopy]: su secreto, cifrado con la clave maestra. */
class OwnerLink(
    val id: Id,
    val node: Id,
    val epoch: Long,
    val ownerCopy: ByteArray,
    val hasPassword: Boolean,
    val expiresAt: Instant?,
    val maxDownloads: Long?,
    val downloads: Long,
) {
    enum class Ended { EXPIRED, EXHAUSTED }

    /** Ya no da acceso, pero quien tuvo la dirección conoce la clave. */
    fun ended(now: Instant): Ended? = when {
        expiresAt != null && expiresAt <= now -> Ended.EXPIRED
        maxDownloads != null && downloads >= maxDownloads -> Ended.EXHAUSTED
        else -> null
    }
}

/** Lo que cambia al crear un enlace o al cambiarle la contraseña. El servidor solo guarda la huella de [linkAuth]. */
internal class LinkCredentials(val epoch: Long, val wrappedNk: ByteArray, val ownerCopy: ByteArray, val linkAuth: ByteArray, val kdf: KdfParams?)

private fun link(o: JSONObject) = OwnerLink(
    Id.parse(o.getString("id")),
    Id.parse(o.getString("nodeId")),
    o.count("keyEpoch"),
    o.bounded("ownerCopy", MAX_KEY),
    o.getBoolean("hasPassword"),
    o.optStringOrNull("expiresAt")?.let(::instant),
    if (o.isNull("maxDownloads")) null else o.count("maxDownloads"),
    o.count("downloadCount"),
)

private fun instant(text: String): Instant = try {
    Instant.parse(text)
} catch (_: java.time.format.DateTimeParseException) {
    throw IllegalArgumentException("fecha")
}

private fun LinkCredentials.put(o: JSONObject) = o.put("keyEpoch", epoch).put("wrappedNk", encodeB64Url(wrappedNk))
    .put("ownerCopy", encodeB64Url(ownerCopy)).put("linkAuth", encodeB64Url(linkAuth))
    .put(
        "password",
        kdf?.let {
            JSONObject().put("alg", "argon2id13").put("memKiB", it.memKiB).put("iterations", it.iterations).put("parallelism", 1).put("salt", encodeB64Url(it.salt))
        } ?: JSONObject.NULL,
    )

internal fun DriveApi.links(node: Id): List<OwnerLink> = list("/api/nodes/$node/links").also { if (it.size > MAX_ITEMS) throw LoginError("bad_response") }
    .map { read { link(it) } }

internal fun DriveApi.createLink(node: Id, id: Id, c: LinkCredentials, expiresAt: Instant?, maxDownloads: Long?): OwnerLink = account.call(
    "POST",
    "/api/nodes/$node/links",
    c.put(JSONObject().put("id", id.toString())).put("expiresAt", expiresAt?.toString() ?: JSONObject.NULL).put("maxDownloads", maxDownloads ?: JSONObject.NULL),
    ::link,
)

/** Un valor nuevo, que puede ser «ninguno»; sin él (null), queda el que hubiera. */
class To<T>(val value: T)

internal fun DriveApi.updateLink(id: Id, expiresAt: To<Instant?>?, maxDownloads: To<Long?>?, c: LinkCredentials?): OwnerLink = account.call(
    "PATCH",
    "/api/links/$id",
    JSONObject().also { o ->
        expiresAt?.let { o.put("expiresAt", it.value?.toString() ?: JSONObject.NULL) }
        maxDownloads?.let { o.put("maxDownloads", it.value ?: JSONObject.NULL) }
        c?.let { o.put("credentials", it.put(JSONObject())) }
    },
    ::link,
)

internal fun DriveApi.removeLink(id: Id) = account.read(transport.send("DELETE", "/api/links/$id", null)) { }
