package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Grant
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.KEY_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.RotationLink
import io.github.marcosalcaraz.fersdrive.crypto.RotationNode
import io.github.marcosalcaraz.fersdrive.crypto.RotationRequest
import io.github.marcosalcaraz.fersdrive.crypto.RotationVersion
import io.github.marcosalcaraz.fersdrive.explorer.DriveApi.Companion.MAX_KEY
import io.github.marcosalcaraz.fersdrive.explorer.DriveApi.Companion.MAX_META
import io.github.marcosalcaraz.fersdrive.explorer.DriveApi.Companion.MAX_USERNAME
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException

/*
 * Peticiones de rotación, permisos, enlaces y solicitudes. Como en `DriveApi`: aquí solo se validan formas,
 * tamaños y cantidades; en qué se confía lo decide quien llama.
 */

internal fun person(o: JSONObject) = Owner(
    Id.parse(o.getString("id")),
    o.getString("username").also { require(it.length <= MAX_USERNAME) },
    o.bounded("pkEnc", MAX_KEY),
    o.bounded("pkSign", MAX_KEY),
    o.bounded("pkSig", MAX_KEY),
    if (o.has("keyVersion")) o.count("keyVersion") else 0,
).also { require(it.pkEnc.size == KEY_BYTES) }

private fun JSONObject.id(key: String) = Id.parse(getString(key))

private fun JSONObject.epoch() = count("keyEpoch").also { require(it <= 0xffffffffL) }

private fun JSONObject.rows(key: String, max: Int): List<JSONObject> =
    (optJSONArray(key) ?: JSONArray()).also { if (it.length() > max) throw LoginError("bad_response") }.objects()

internal fun DriveApi.putPrefs(d: KeyringDraft): Long =
    account.call("PUT", "/api/me/prefs", JSONObject().put("encPrefs", encodeB64Url(d.enc)).put("expectedVersion", d.version)) { it.count("version") }

// --- Rotación ------------------------------------------------------------------------------

/** Un permiso tal como lo ve su dueño. */
class OutShare(val grant: Grant, val grantee: Owner, val signature: ByteArray?) {
    val id get() = grant.grantId
    val node get() = grant.nodeId
    val role get() = grant.role
}

private fun share(o: JSONObject): OutShare {
    val grantee = person(o.getJSONObject("grantee"))
    val grant = Grant(o.id("id"), o.id("nodeId"), grantee.id, role(o), o.epoch(), o.count("granteeKeyVersion"), o.bounded("sealedKey", MAX_KEY))
    return OutShare(grant, grantee, if (o.has("signature")) o.bounded("signature", MAX_KEY) else null)
}

internal class RotationPlan(
    val root: Id,
    val parent: Id,
    val nodes: List<RotationNode>,
    val versions: List<RotationVersion>,
    val shares: List<OutShare>,
    val links: List<RotationLink>,
    val requests: List<RotationRequest>,
)

/** `ROTATION_MAX_NODES` y `ROTATION_MAX_VERSIONS`. */
private const val MAX_NODES = 20_000
private const val MAX_VERSIONS = 100_000

internal fun DriveApi.rotationPlan(id: Id): RotationPlan = try {
    account.call("GET", "/api/nodes/$id/rotation", read = ::rotationPlan)
} catch (e: IOException) {
    throw if (e.message == "too_large") LoginError("too_large") else e
}

private fun rotationPlan(o: JSONObject): RotationPlan {
    return RotationPlan(
        o.id("rootId"),
        o.id("parentId"),
        o.rows("nodes", MAX_NODES).map {
            val ref = if (it.isNull("wrapRef")) null else it.id("wrapRef")
            RotationNode(it.id("id"), it.id("parentId"), it.epoch(), it.bounded("wrappedKey", MAX_KEY), it.bounded("encMeta", MAX_META), wrapKind(it), ref)
        },
        o.rows("versions", MAX_VERSIONS).map { RotationVersion(it.id("id"), it.id("nodeId"), it.bounded("wrappedCvk", MAX_KEY)) },
        o.rows("shares", MAX_NODES).map(::share),
        o.rows("links", MAX_NODES).map { RotationLink(it.id("id"), it.id("nodeId"), it.epoch(), it.bounded("ownerCopy", MAX_KEY)) },
        o.rows("requests", MAX_NODES).map {
            RotationRequest(it.id("id"), it.id("folderId"), it.epoch(), it.bounded("pkReq", MAX_KEY), it.bounded("ownerKey", MAX_KEY))
        },
    )
}

/** Atómico: el servidor lo guarda entero o responde con un error. */
internal fun DriveApi.rotate(id: Id, body: String) = account.read(transport.send("POST", "/api/nodes/$id/rotation", body)) { }

// --- Personas ------------------------------------------------------------------------------

/** Nombre exacto: el servidor no da listas ni parecidos. */
internal fun DriveApi.lookup(username: String): Owner = account.call("GET", "/api/users/lookup?username=$username") { person(it) }

class NodeShares(val direct: List<OutShare>, val inherited: List<OutShare>, val rotationPending: Boolean)

internal fun DriveApi.shares(node: Id): NodeShares = account.call("GET", "/api/nodes/$node/shares") { o ->
    NodeShares(o.rows("direct", MAX_NODES).map(::share), o.rows("inherited", MAX_NODES).map(::share), o.getBoolean("rotationPending"))
}

internal val GrantRole.wire get() = if (this == GrantRole.EDITOR) "editor" else "reader"

internal fun DriveApi.share(g: Grant, signature: ByteArray): OutShare = account.call(
    "POST",
    "/api/nodes/${g.nodeId}/shares",
    JSONObject().put("id", g.grantId.toString()).put("granteeId", g.granteeId.toString()).put("role", g.role.wire).put("keyEpoch", g.epoch)
        .put("granteeKeyVersion", g.granteeKeyVersion).put("sealedKey", encodeB64Url(g.sealed)).put("signature", encodeB64Url(signature)),
    ::share,
)

internal fun DriveApi.changeRole(g: Grant, signature: ByteArray) = account.call(
    "PATCH",
    "/api/shares/${g.grantId}",
    JSONObject().put("role", g.role.wire).put("keyEpoch", g.epoch).put("signature", encodeB64Url(signature)),
) { }

/** Lo quita su dueño, o sale de él quien lo recibió. */
internal fun DriveApi.removeShare(id: Id) = account.read(transport.send("DELETE", "/api/shares/$id", null)) { }
