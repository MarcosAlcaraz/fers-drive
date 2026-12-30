package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.delay
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import java.io.IOException
import java.time.Instant
import java.time.format.DateTimeFormatter
import java.time.temporal.ChronoUnit

/**
 * Contenido de `enc_prefs`, como `Prefs` de `apps/web/src/drive/keyring.ts`: los mismos campos, en el mismo
 * orden y con los mismos topes. Lo que esta versión no conoce se conserva.
 */
class KeyringPrefs private constructor(
    val contacts: MutableMap<String, Contact>,
    val rotations: MutableMap<Id, Intent>,
    /** Permisos (y enlaces, con `link:<id>` de destinatario) que creó esta cuenta. */
    val grants: MutableMap<Id, GrantRecord>,
    private val _gone: LinkedHashSet<String>,
    val epochs: MutableMap<Id, Long>,
    val grantEpochs: MutableMap<Id, Long>,
    private val rest: Map<String, Any?>,
) {
    data class Contact(
        val username: String,
        val pkSign: String,
        val pkEnc: String,
        val fingerprint: String,
        val verified: Boolean,
        val pinnedAt: String,
    )

    /** Rotación comprometida: se borra al comprobar que se hizo, o si el dueño la descarta. */
    data class Intent(val revoked: List<String>, val reason: String, val at: String)
    data class GrantRecord(val node: Id, val grantee: String)

    /** Enlaces revocados y solicitudes borradas: nunca se vuelven a usar aunque el servidor los traiga. */
    val gone: Set<String> get() = _gone

    /**
     * No caben más que en la web, que olvidaría la más antigua. Aquí solo se olvidan las que ya no hacen falta,
     * según [spent]; si no hay ninguna, no se anota y lanza `gone_full`.
     */
    fun addGone(id: Id, spent: (String) -> Boolean = { false }) {
        val key = id.toString()
        if (key in _gone) return
        if (_gone.size >= GONE_MAX) _gone.removeAll(_gone.filter(spent).take(_gone.size - GONE_MAX + 1).toSet())
        if (_gone.size >= GONE_MAX) throw TreeError("gone_full")
        _gone += key
    }

    /** Permisos, enlaces y solicitudes que nunca reciben una clave nueva. */
    fun excluded(): Set<Id> = (rotations.values.flatMap { it.revoked } + _gone).mapNotNullTo(HashSet(), ::parseId)

    /** El servidor dijo que no la borró: aún hay archivos suyos por aceptar. */
    fun dropGone(id: Id) {
        _gone -= id.toString()
    }

    /** Anota que hay que rotar [node]; si ya constaba, solo añade [revoked]. */
    fun intend(node: Id, reason: String, revoked: Id? = null) {
        val now = rotations[node] ?: Intent(emptyList(), reason, stamp())
        val id = revoked?.toString()
        rotations[node] = if (id == null || id in now.revoked) now else now.copy(revoked = now.revoked + id)
    }

    fun raise(node: Id, epoch: Long) {
        epochs[node] = maxOf(epochs[node] ?: 0, epoch)
    }

    /**
     * Lo de unos nodos que ya no existen, como `purge` de la web: permisos, rotaciones comprometidas y suelos.
     * Los enlaces y solicitudes quitados se quedan: su lista no dice de quién eran.
     */
    fun forget(nodes: Set<Id>) {
        grants.values.removeAll { it.node in nodes }
        rotations.keys.removeAll(nodes)
        epochs.keys.removeAll(nodes)
    }

    /** Fija las claves de una persona. Aceptar a alguien con un nombre ya usado por otro lo sustituye. */
    fun pin(o: Owner, verified: Boolean) {
        val id = o.id.toString()
        val new = o.contact()
        val same = contacts[id]?.takeIf { it.pkSign == new.pkSign && it.pkEnc == new.pkEnc }
        contacts.entries.removeAll { it.key != id && it.value.username == o.username }
        contacts[id] = new.copy(verified = verified || same?.verified == true, pinnedAt = same?.pinnedAt ?: stamp())
    }

    /**
     * Fija las claves que se enseñaron. Si aquí consta otra cosa para esa persona o ese nombre, solo si era lo
     * que se avisó que se sustituía ([replacing], una huella): el aviso y lo aceptado son de lo mismo, aunque
     * otro dispositivo cambie el llavero entre medias.
     */
    fun accept(o: Owner, verified: Boolean, replacing: String?) {
        val now = o.contact()
        val old = contacts[o.id.toString()] ?: contacts.values.firstOrNull { it.username == o.username }
        val same = old != null && o.id.toString() in contacts && old.pkSign == now.pkSign && old.pkEnc == now.pkEnc
        if (old != null && !same && (replacing == null || old.fingerprint != replacing)) throw TreeError("contact_key_changed")
        pin(o, verified)
    }

    fun toJson(): Map<String, Any?> = linkedMapOf<String, Any?>(
        "v" to 3L,
        "contacts" to contacts.mapValues { (_, c) ->
            linkedMapOf(
                "username" to c.username, "pkSign" to c.pkSign, "pkEnc" to c.pkEnc, "fingerprint" to c.fingerprint,
                "verified" to c.verified, "pinnedAt" to c.pinnedAt,
            )
        },
        "rotations" to rotations.entries.associate { (id, r) ->
            id.toString() to linkedMapOf("revoked" to r.revoked, "reason" to r.reason, "at" to r.at)
        },
        "grants" to grants.entries.associate { (id, g) ->
            id.toString() to linkedMapOf("nodeId" to g.node.toString(), "granteeId" to g.grantee)
        },
        "gone" to _gone.toList(),
        "epochs" to epochs.mapKeys { it.key.toString() },
        "grantEpochs" to grantEpochs.mapKeys { it.key.toString() },
    ) + rest

    fun copy() = parse(toJson())

    companion object {
        internal const val GONE_MAX = 5000
        private val KNOWN = setOf("v", "contacts", "rotations", "grants", "gone", "epochs", "grantEpochs")

        /** Como `toISOString()`. */
        fun stamp(): String = DateTimeFormatter.ISO_INSTANT.format(Instant.now().truncatedTo(ChronoUnit.MILLIS))

        fun parse(value: Any?): KeyringPrefs {
            val o = value as? Map<*, *> ?: emptyMap<String, Any?>()
            fun map(key: String) = (o[key] as? Map<*, *>)?.entries.orEmpty().mapNotNull { (k, v) -> (v as? Map<*, *>)?.let { k as String to it } }
            fun text(v: Any?) = v as? String ?: ""
            val contacts = LinkedHashMap<String, Contact>()
            for ((id, c) in map("contacts")) {
                contacts[id] = Contact(
                    text(c["username"]), c["pkSign"] as? String ?: continue, c["pkEnc"] as? String ?: continue,
                    text(c["fingerprint"]), c["verified"] == true, text(c["pinnedAt"]),
                )
            }
            val rotations = LinkedHashMap<Id, Intent>()
            for ((id, r) in map("rotations")) {
                val revoked = (r["revoked"] as? List<*>)?.filterIsInstance<String>().orEmpty()
                rotations[parseId(id) ?: continue] = Intent(revoked, (r["reason"] as? String)?.takeIf { it == "move" || it == "manual" } ?: "revoke", text(r["at"]))
            }
            val grants = LinkedHashMap<Id, GrantRecord>()
            for ((id, g) in map("grants")) {
                grants[parseId(id) ?: continue] = GrantRecord(parseId(g["nodeId"]) ?: continue, g["granteeId"] as? String ?: continue)
            }
            return KeyringPrefs(
                contacts,
                rotations,
                grants,
                (o["gone"] as? List<*>)?.filterIsInstance<String>().orEmpty().toCollection(LinkedHashSet()),
                FloorMarks.readEpochs(o["epochs"]),
                FloorMarks.readEpochs(o["grantEpochs"]),
                o.entries.filter { it.key !in KNOWN }.associate { it.key as String to it.value },
            )
        }
    }
}

internal fun parseId(value: Any?): Id? = try {
    (value as? String)?.let(Id::parse)
} catch (_: IllegalArgumentException) {
    null
}

/** `GET /api/me/prefs`. */
class ServerPrefs(val enc: ByteArray?, val version: Long)

/** Un llavero nuevo, cifrado, para la versión que se leyó. */
class KeyringDraft(val enc: ByteArray, val version: Long)

/**
 * Escrituras del llavero, de una en una y con concurrencia optimista: si otro dispositivo escribió antes, se
 * relee (con las comprobaciones de siempre) y el cambio se aplica otra vez sobre lo suyo. Por eso un cambio
 * tiene que dar lo mismo aunque se repita. Desde el hilo principal.
 */
internal class Keyring(private val link: DriveLink) {
    /** Leer y escribir se excluyen: una respuesta atrasada parecería una reversión del servidor. */
    val lock = Mutex()

    /** Lo que haya ahora en el servidor, aunque no haya anunciado otra versión. */
    suspend fun reread(): Unit = lock.withLock { link.readKeyring() }

    suspend fun update(change: KeyringPrefs.() -> Unit): Unit = lock.withLock {
        var failed: Exception? = null
        for (attempt in 0 until MAX_ATTEMPTS) {
            if (attempt > 0 || !work { floors.fresh }) link.readKeyring()
            // Si la respuesta que se perdió era un sí, aquí ya no hay nada que cambiar.
            val draft = work { draftKeyring(change) } ?: return
            try {
                val version = withContext(link.io) { link.api.putPrefs(draft) }
                work { loadKeyring(draft.enc, version) }
                link.keyringSaved(version)
                return
            } catch (e: IOException) {
                failed = e
            } catch (e: LoginError) {
                if (e.code != "conflict" && e.code != "bad_response" && e.status < 500) throw e
                failed = e
            }
            // No se sabe qué hay ahora en el servidor: hasta releerlo no se escribe nada con él.
            work { floors.outdated() }
            if (failed is IOException) delay(500L shl attempt)
        }
        throw failed!!
    }

    private suspend fun <T> work(block: DriveTree.() -> T): T = withContext(link.work) { link.tree.block() }

    private companion object {
        const val MAX_ATTEMPTS = 5
    }
}
