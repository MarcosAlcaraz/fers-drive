package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Json
import io.github.marcosalcaraz.fersdrive.crypto.MAX_SAFE_INTEGER
import io.github.marcosalcaraz.fersdrive.crypto.decryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.verifyEncryptionKey
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest

/** Lo que este teléfono recuerda de una cuenta contra una reversión del servidor: ids y números. */
class FloorMarks(
    val userId: String,
    val epochs: MutableMap<Id, Long> = HashMap(),
    /** Contador y huella del último llavero visto; 0 = ninguno. */
    var counter: Long = 0,
    var hash: String? = null,
    /** Aparte de los nodos: el id de un grant lo elige quien comparte. */
    val grants: MutableMap<Id, Long> = HashMap(),
) {
    /** Sube con cada cambio; [dirty] hasta que se confirma esa escritura con [saved]. */
    var revision = 0L
        private set
    private var savedRevision = 0L
    val dirty get() = revision > savedRevision

    fun raise(id: Id, epoch: Long) = raise(epochs, id, epoch)
    fun raiseGrant(id: Id, epoch: Long) = raise(grants, id, epoch)

    private fun raise(map: MutableMap<Id, Long>, id: Id, epoch: Long) {
        if (epoch <= 0 || epoch <= (map[id] ?: 0)) return
        if (id !in map && map.size >= MAX) return
        map[id] = epoch
        revision++
    }

    fun rememberCounter(value: Long, sha: String) {
        if (value < counter || value == counter && hash != null) return
        counter = value
        hash = sha
        revision++
    }

    /** Ya está en disco lo que había en esa revisión. */
    fun saved(at: Long) {
        savedRevision = maxOf(savedRevision, at)
    }

    internal fun serialize(): String = Json.stringify(
        linkedMapOf(
            "user" to userId,
            "counter" to counter,
            "hash" to hash,
            "epochs" to epochs.entries.associate { it.key.toString() to it.value },
            "grants" to grants.entries.associate { it.key.toString() to it.value },
        ),
    )

    internal companion object {
        /** Como `epochMarks.ts`. */
        const val MAX = 200_000

        fun parse(userId: String, text: String): FloorMarks {
            val o = try {
                Json.parse(text) as? Map<*, *>
            } catch (_: Json.Invalid) {
                null
            }
            // Archivo dañado o de otro usuario: se empieza de cero, como la web sin su localStorage.
            if (o == null || o["user"] != userId) return FloorMarks(userId)
            return FloorMarks(
                userId,
                readEpochs(o["epochs"]),
                (o["counter"] as? Long)?.coerceAtLeast(0) ?: 0,
                o["hash"] as? String,
                readEpochs(o["grants"]),
            )
        }

        fun readEpochs(value: Any?): MutableMap<Id, Long> {
            val out = HashMap<Id, Long>()
            (value as? Map<*, *>)?.forEach { (k, v) ->
                if (v !is Long || v !in 0..MAX_SAFE_INTEGER) return@forEach
                try {
                    out[Id.parse(k as String)] = v
                } catch (_: IllegalArgumentException) {
                }
            }
            return out
        }
    }
}

/** Un archivo pequeño por cuenta, escrito entero o nada. Accesos a disco: fuera del hilo principal. */
class AccountFiles(private val dir: File) {
    private fun file(accountId: String): File {
        require(ACCOUNT.matches(accountId))
        return File(dir, accountId)
    }

    /** null si no hay o no se puede leer. */
    @Synchronized
    fun load(accountId: String): ByteArray? = try {
        read(accountId)
    } catch (_: IOException) {
        null
    }

    /** null si no hay; lanza [IOException] si no se puede leer. */
    @Synchronized
    @Throws(IOException::class)
    fun read(accountId: String): ByteArray? = file(accountId).let { if (it.exists()) it.readBytes() else null }

    /** false si no se pudo (sin espacio): queda lo que hubiera. */
    @Synchronized
    fun save(accountId: String, data: ByteArray): Boolean {
        val tmp = File(dir, "$accountId.tmp")
        return try {
            dir.mkdirs()
            FileOutputStream(tmp).use {
                it.write(data)
                it.fd.sync()
            }
            tmp.renameTo(file(accountId)).also { ok -> if (!ok) tmp.delete() }
        } catch (_: IOException) {
            tmp.delete()
            false
        }
    }

    @Synchronized
    fun delete(accountId: String) {
        file(accountId).delete()
        File(dir, "$accountId.tmp").delete()
    }

    fun ids(): Set<String> = dir.list()?.filterTo(HashSet()) { ACCOUNT.matches(it) } ?: emptySet()

    /** Solo las cuentas de [accountIds]; vacío = olvidarlo todo. */
    fun retain(accountIds: Set<String>) {
        dir.list()?.map { it.removeSuffix(".tmp") }?.distinct()
            ?.filter { it !in accountIds && ACCOUNT.matches(it) }?.forEach(::delete)
    }

    private companion object {
        val ACCOUNT = Regex("^[a-f0-9]{16,64}$")
    }
}

/**
 * Marcas de cada cuenta en `files/floors/<cuenta>`. Sobreviven al cierre de sesión y se borran al
 * quitar la cuenta.
 */
class FloorStore(dir: File) {
    private val files = AccountFiles(dir)

    fun load(accountId: String, userId: String): FloorMarks =
        files.load(accountId)?.let { FloorMarks.parse(userId, String(it)) } ?: FloorMarks(userId)

    /** false si no se pudo: valen las de memoria y se reintenta en el próximo guardado. */
    fun save(accountId: String, text: String): Boolean = files.save(accountId, text.toByteArray())
    fun delete(accountId: String) = files.delete(accountId)
    fun retain(accountIds: Set<String>) = files.retain(accountIds)
}

/**
 * Suelos de epoch de la cuenta (docs/criptografia.md §2.18): los del llavero, que valen para todos los
 * dispositivos, y las marcas de este. Del llavero se usan además las rotaciones comprometidas y los
 * grants, que deciden qué se puede escribir, y los contactos, que deciden qué se abre de otros; la app
 * nunca lo cambia.
 */
class EpochFloors(private val marks: FloorMarks) {
    private var keyring: Map<Id, Long> = emptyMap()

    /** Cargado, de fiar y sin otra versión anunciada: sin esto no se escribe nada. */
    var fresh = false
        private set

    /** Nodos que esta cuenta se comprometió a rotar: no se escribe con su clave antigua. */
    var intents: Set<Id> = emptySet()
        private set

    /** Grants que creó esta cuenta: nodo y destinatario. */
    private var grants: List<Pair<Id, String>> = emptyList()

    private class Contact(val username: String?, val pkSign: String, val pkEnc: String)

    /** Personas cuyas claves aceptó esta cuenta, por id. */
    private var contacts: Map<String, Contact> = emptyMap()
    private var grantEpochs: Map<Id, Long> = emptyMap()

    /** `Keyring.check` de la web: las claves de quien comparte, contra las fijadas. */
    fun trust(o: Owner): Trust {
        if (!fresh || !verifyEncryptionKey(o.pkSign, o.id, o.pkEnc, o.pkSig)) return Trust.CHANGED
        val id = o.id.toString()
        // Un nombre ya conocido con otro id: podría ser una suplantación.
        val pinned = contacts[id] ?: return if (contacts.values.any { it.username == o.username }) Trust.CHANGED else Trust.NEW
        return if (pinned.pkSign == encodeB64Url(o.pkSign) && pinned.pkEnc == encodeB64Url(o.pkEnc)) Trust.PINNED else Trust.CHANGED
    }

    fun grantFloor(id: Id): Long = maxOf(grantEpochs[id] ?: 0, marks.grants[id] ?: 0)

    /** Grant firmado por su dueño y abierto de verdad. */
    fun openedGrant(id: Id, epoch: Long) = marks.raiseGrant(id, epoch)

    /** El servidor anuncia otra versión del llavero. */
    fun outdated() {
        fresh = false
    }

    /** Con quién se comparte algo de esa cadena, según el llavero y no el servidor. */
    fun grantees(chain: Set<Id>): Set<String> = grants.filter { it.first in chain }.mapTo(HashSet()) { it.second }

    fun floor(id: Id): Long = maxOf(keyring[id] ?: 0, marks.epochs[id] ?: 0)

    /**
     * Suelo de mi raíz: solo el del llavero. Su sobre (con la MK) no lleva la epoch en el AAD, así que
     * no se anota ni se mira una marca suya: el servidor podría haberla inflado.
     */
    fun rootFloor(id: Id): Long = keyring[id] ?: 0

    /** Se abrió de verdad con esta epoch (va en el AAD): una menor sería una reversión. */
    fun opened(id: Id, epoch: Long) = marks.raise(id, epoch)

    class Pending(val revision: Long, val text: String)

    /** Lo que falta por guardar, o null. Sigue pendiente hasta [saved]. */
    fun pendingSave(): Pending? = if (marks.dirty) Pending(marks.revision, marks.serialize()) else null

    fun saved(p: Pending) = marks.saved(p.revision)

    /** Lee el llavero; lanza [KeyringError] si es más antiguo que el visto o no coincide con él. */
    fun load(mk: ByteArray, userId: Id, encPrefs: ByteArray?) {
        fresh = false
        if (encPrefs == null) {
            if (marks.counter > 0) throw KeyringError("keyring_rollback")
            contacts = emptyMap()
            fresh = true
            return
        }
        val prefs = decryptPrefs(mk, userId, encPrefs)
        val sha = MessageDigest.getInstance("SHA-256").digest(encPrefs).joinToString("") { "%02x".format(it.toInt() and 0xff) }
        if (prefs.counter < marks.counter) throw KeyringError("keyring_rollback")
        if (prefs.counter == marks.counter && marks.hash != null && marks.hash != sha) throw KeyringError("keyring_fork")
        marks.rememberCounter(prefs.counter, sha)
        val value = prefs.value as? Map<*, *>
        keyring = FloorMarks.readEpochs(value?.get("epochs"))
        intents = (value?.get("rotations") as? Map<*, *>)?.keys?.mapNotNullTo(HashSet(), ::id) ?: emptySet()
        grants = (value?.get("grants") as? Map<*, *>)?.values?.mapNotNull { g ->
            val grant = g as? Map<*, *>
            id(grant?.get("nodeId"))?.let { node -> (grant?.get("granteeId") as? String)?.let { node to it } }
        } ?: emptyList()
        grantEpochs = FloorMarks.readEpochs(value?.get("grantEpochs"))
        contacts = (value?.get("contacts") as? Map<*, *>)?.entries?.mapNotNull { (id, c) ->
            val contact = c as? Map<*, *>
            val pkSign = contact?.get("pkSign") as? String ?: return@mapNotNull null
            val pkEnc = contact["pkEnc"] as? String ?: return@mapNotNull null
            (id as String) to Contact(contact["username"] as? String, pkSign, pkEnc)
        }?.toMap() ?: emptyMap()
        fresh = true
    }
}

private fun id(value: Any?): Id? = try {
    (value as? String)?.let(Id::parse)
} catch (_: IllegalArgumentException) {
    null
}

class KeyringError(val code: String) : Exception(code)
