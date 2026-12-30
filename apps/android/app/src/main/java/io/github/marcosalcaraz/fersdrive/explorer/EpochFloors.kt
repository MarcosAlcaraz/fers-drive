package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Json
import io.github.marcosalcaraz.fersdrive.crypto.KEY_BYTES
import io.github.marcosalcaraz.fersdrive.crypto.MAX_SAFE_INTEGER
import io.github.marcosalcaraz.fersdrive.crypto.Prefs
import io.github.marcosalcaraz.fersdrive.crypto.decryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.encryptPrefs
import io.github.marcosalcaraz.fersdrive.crypto.identityFingerprint
import io.github.marcosalcaraz.fersdrive.crypto.verifyEncryptionKey
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap

/** Lo que este teléfono recuerda de una cuenta contra una reversión del servidor: ids y números. */
class FloorMarks(
    val userId: String,
    val epochs: MutableMap<Id, Long> = HashMap(),
    /** Contador y huella del último llavero visto; 0 = ninguno. */
    var counter: Long = 0,
    var hash: String? = null,
    /** Aparte de los nodos: el id de un grant lo elige quien comparte. */
    val grants: MutableMap<Id, Long> = HashMap(),
    /**
     * De qué carpeta y epoch eran los enlaces y solicitudes que se quitaron desde aquí: su copia va atada a esa
     * epoch, así que con una mayor ya no abren. El llavero solo guarda sus ids. [PURGED]: la eliminé yo.
     */
    val gone: MutableMap<Id, Pair<Id, Long>> = LinkedHashMap(),
    /**
     * Lo que se pidió eliminar para siempre y qué se olvidará cuando se vea que ya no está. Sin respuesta se queda:
     * la petición puede llegar más tarde.
     */
    val purging: MutableMap<Id, Set<Id>> = LinkedHashMap(),
    /** De [purging], lo que después se vio fuera de la papelera: si deja de verse, no fue por aquella petición. */
    val restored: MutableSet<Id> = HashSet(),
) {
    /** Sube con cada cambio; [dirty] hasta que se confirma esa escritura con [saved]. */
    var revision = 0L
        private set
    private var savedRevision = 0L
    val dirty get() = revision > savedRevision

    /** Nodos y grants que aún no están en disco, con la revisión de cada uno; aparte, el llavero visto. */
    private val unsaved = HashMap<Id, Long>()
    private var unsavedCounter = 0L

    /** El último guardado falló: hasta que salga bien, si la app se cierra se pierde [unsaved]. */
    var failing = false

    /** ¿Se perdería la protección de alguno de [ids]? Sin la del llavero, la de todos. */
    fun exposed(ids: Collection<Id>) = failing && (unsavedCounter > 0 || ids.any(unsaved::containsKey))

    fun raise(id: Id, epoch: Long) = raise(epochs, id, epoch)
    fun raiseGrant(id: Id, epoch: Long) = raise(grants, id, epoch)

    private fun raise(map: MutableMap<Id, Long>, id: Id, epoch: Long) {
        if (epoch <= 0 || epoch <= (map[id] ?: 0)) return
        if (id !in map && map.size >= MAX) return
        map[id] = epoch
        unsaved[id] = ++revision
    }

    fun rememberGone(id: Id, node: Id, epoch: Long) {
        gone[id] = node to epoch
        while (gone.size > KeyringPrefs.GONE_MAX) gone.remove(gone.keys.first())
        revision++
    }

    fun purge(root: Id, ids: Set<Id>) {
        if (purging[root] == ids && root !in restored) return
        purging[root] = ids
        restored -= root
        revision++
    }

    /** Lo pedido que sigue ahí: [out], si está fuera de la papelera. */
    fun seen(root: Id, out: Boolean) {
        if (if (out) restored.add(root) else restored.remove(root)) revision++
    }

    /** Se eliminó de verdad y el llavero ya no lo tiene, o consta que no se eliminó ([gone] vacío). */
    fun purged(root: Id, gone: Set<Id>) {
        purging -= root
        restored -= root
        epochs -= gone
        unsaved -= gone
        for ((id, at) in this.gone.entries.toList()) if (at.first in gone) this.gone[id] = at.first to PURGED
        revision++
    }

    fun rememberCounter(value: Long, sha: String) {
        if (value < counter || value == counter && hash != null) return
        counter = value
        hash = sha
        unsavedCounter = ++revision
    }

    /** Ya está en disco lo que había en esa revisión. */
    fun saved(at: Long) {
        savedRevision = maxOf(savedRevision, at)
        unsaved.values.removeAll { it <= at }
        if (unsavedCounter <= at) unsavedCounter = 0
    }

    internal fun serialize(): String = Json.stringify(
        linkedMapOf(
            "user" to userId,
            "counter" to counter,
            "hash" to hash,
            "epochs" to epochs.entries.associate { it.key.toString() to it.value },
            "grants" to grants.entries.associate { it.key.toString() to it.value },
            "gone" to gone.entries.associate { (id, at) -> id.toString() to linkedMapOf("node" to at.first.toString(), "epoch" to at.second) },
            "purging" to purging.entries.associate { (id, ids) -> id.toString() to ids.map(Id::toString) },
            "restored" to restored.map(Id::toString),
        ),
    )

    internal companion object {
        /** Como `epochMarks.ts`. */
        const val MAX = 200_000

        /** Por debajo de cualquier epoch. */
        const val PURGED = -1L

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
                (o["gone"] as? Map<*, *>).orEmpty().entries.mapNotNull { (id, at) ->
                    val m = at as? Map<*, *>
                    val epoch = (m?.get("epoch") as? Long)?.takeIf { it >= PURGED } ?: return@mapNotNull null
                    (parseId(id) ?: return@mapNotNull null) to ((parseId(m["node"]) ?: return@mapNotNull null) to epoch)
                }.toMap(LinkedHashMap()),
                (o["purging"] as? Map<*, *>).orEmpty().entries.mapNotNull { (id, ids) ->
                    (parseId(id) ?: return@mapNotNull null) to (ids as? List<*>).orEmpty().mapNotNullTo(HashSet<Id>(), ::parseId)
                }.toMap(LinkedHashMap()),
                (o["restored"] as? List<*>).orEmpty().mapNotNullTo(HashSet(), ::parseId),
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
 * dispositivos, y las marcas de este. Guarda también el llavero abierto: las rotaciones comprometidas y los
 * permisos creados deciden qué se puede escribir, y los contactos, qué se abre de otros y para quién se
 * sella. Cambiarlo es cosa de [Keyring].
 */
class EpochFloors(private val marks: FloorMarks) {
    /** Lo último leído y comprobado; con [fresh] a false sus suelos siguen valiendo. */
    internal var prefs = KeyringPrefs.parse(null)
        private set

    /** Los del llavero cargado: contador del sobre y versión en el servidor. */
    private var counter = 0L
    private var version = 0L

    /** Cargado, de fiar y sin otra versión anunciada: sin esto no se escribe nada. */
    var fresh = false
        private set

    /** Nodos que esta cuenta se comprometió a rotar: no se escribe con su clave antigua. */
    val intents: Set<Id> get() = prefs.rotations.keys

    /** `Keyring.check` de la web: las claves de una persona, contra las fijadas. */
    fun check(o: Owner): Identified {
        if (!fresh || o.pkSign.size != KEY_BYTES || !verifyEncryptionKey(o.pkSign, o.id, o.pkEnc, o.pkSig)) return Identified(Trust.CHANGED, null, valid = false)
        val id = o.id.toString()
        val now = o.contact()
        val pinned = prefs.contacts[id]
        // Un nombre ya conocido con otro id: podría ser una suplantación.
        val known = pinned ?: prefs.contacts.values.firstOrNull { it.username == o.username } ?: return Identified(Trust.NEW, null)
        if (pinned == null || pinned.pkSign != now.pkSign || pinned.pkEnc != now.pkEnc) return Identified(Trust.CHANGED, known.fingerprint)
        return Identified(Trust.PINNED, null, verified = pinned.verified)
    }

    fun trust(o: Owner): Trust = check(o).trust

    fun grantFloor(id: Id): Long = maxOf(prefs.grantEpochs[id] ?: 0, marks.grants[id] ?: 0)

    /** Grant firmado por su dueño y abierto de verdad. */
    fun openedGrant(id: Id, epoch: Long) = marks.raiseGrant(id, epoch)

    /** Salí de él: el llavero lo olvida, como en la web, pero este teléfono no; el mismo con una epoch menor es una reversión. */
    fun keepGrant(id: Id) = marks.raiseGrant(id, grantFloor(id))

    /** Se quitó desde aquí un enlace o una solicitud de [node], de la epoch [epoch]. */
    fun removed(id: Id, node: Id, epoch: Long) = marks.rememberGone(id, node, epoch)

    /**
     * Lo quitado ya no abre: consta que su carpeta tiene claves posteriores, o que la eliminé yo para siempre desde
     * aquí. Que el servidor diga que no existe no basta, y sin saber de cuál era, sí protege.
     */
    fun spent(id: String): Boolean {
        val (node, epoch) = parseId(id)?.let(marks.gone::get) ?: return false
        return floor(node) > epoch
    }

    /**
     * Solicitudes que se están borrando: ya constan en `gone`, pero hasta que se acepta lo recibido aún se abren y
     * se conservan al rotar. Solo en memoria: si se corta, cuentan como borradas y el servidor dirá si lo están.
     */
    val deleting: MutableSet<Id> = ConcurrentHashMap.newKeySet()

    /** Enlace revocado o solicitud borrada, que no se abre nunca más. */
    fun isGone(id: Id) = id.toString() in prefs.gone && id !in deleting

    /** [KeyringPrefs.excluded], salvo lo que se está borrando. */
    fun excluded(): Set<Id> = prefs.excluded() - deleting

    /** Lo pedido que aún no consta que se eliminara. */
    val purging: Map<Id, Set<Id>> get() = marks.purging
    val restored: Set<Id> get() = marks.restored

    fun seen(root: Id, out: Boolean) = marks.seen(root, out)

    /** Se va a pedir que se elimine [root] con todo lo suyo, [ids]: se anota lo que conste de ello en algún sitio. */
    fun purging(root: Id, ids: Set<Id>) {
        val known = prefs.grants.values.mapTo(HashSet()) { it.node } + prefs.rotations.keys + prefs.epochs.keys + marks.epochs.keys +
            marks.gone.values.map { it.first }
        val left = ids.filterTo(HashSet()) { it in known }
        if (left.isNotEmpty()) marks.purge(root, left)
    }

    fun purged(root: Id, gone: Set<Id>) = marks.purged(root, gone)

    fun exposed(ids: Collection<Id>) = marks.exposed(ids)

    /** El servidor anuncia otra versión del llavero. */
    fun outdated() {
        fresh = false
    }

    /** Con quién se comparte algo de esa cadena, según el llavero y no el servidor. */
    fun grantees(chain: Set<Id>): Set<String> = prefs.grants.values.filter { it.node in chain }.mapTo(HashSet()) { it.grantee }

    fun floor(id: Id): Long = maxOf(prefs.epochs[id] ?: 0, marks.epochs[id] ?: 0)

    /**
     * Suelo de mi raíz: solo el del llavero. Su sobre (con la MK) no lleva la epoch en el AAD, así que
     * no se anota ni se mira una marca suya: el servidor podría haberla inflado.
     */
    fun rootFloor(id: Id): Long = prefs.epochs[id] ?: 0

    /** Se abrió de verdad con esta epoch (va en el AAD): una menor sería una reversión. */
    fun opened(id: Id, epoch: Long) = marks.raise(id, epoch)

    class Pending(val revision: Long, val text: String)

    /** Lo que falta por guardar, o null. Sigue pendiente hasta [saved]. */
    fun pendingSave(): Pending? = if (marks.dirty) Pending(marks.revision, marks.serialize()) else null

    fun saved(p: Pending) {
        marks.saved(p.revision)
        marks.failing = false
    }

    fun notSaved() {
        marks.failing = true
    }

    /** Lee el llavero; lanza [KeyringError] si es más antiguo que el visto o no coincide con él. */
    fun load(mk: ByteArray, userId: Id, encPrefs: ByteArray?, version: Long = 0) {
        fresh = false
        if (encPrefs == null) {
            if (marks.counter > 0) throw KeyringError("keyring_rollback")
            prefs = KeyringPrefs.parse(null)
            counter = 0
        } else {
            val open = decryptPrefs(mk, userId, encPrefs)
            val sha = MessageDigest.getInstance("SHA-256").digest(encPrefs).joinToString("") { "%02x".format(it.toInt() and 0xff) }
            if (open.counter < marks.counter) throw KeyringError("keyring_rollback")
            if (open.counter == marks.counter && marks.hash != null && marks.hash != sha) throw KeyringError("keyring_fork")
            marks.rememberCounter(open.counter, sha)
            prefs = KeyringPrefs.parse(open.value)
            counter = open.counter
        }
        this.version = version
        fresh = true
    }

    /** El llavero con [change] aplicado, para guardarlo; null si no cambia nada. */
    internal fun draft(mk: ByteArray, userId: Id, change: KeyringPrefs.() -> Unit): KeyringDraft? {
        if (!fresh) throw TreeError("keyring_stale")
        val next = prefs.copy().apply(change).toJson()
        if (next == prefs.toJson()) return null
        val enc = encryptPrefs(mk, userId, Prefs(counter + 1, next))
        if (enc.size > MAX_BYTES) throw TreeError("keyring_full")
        return KeyringDraft(enc, version)
    }

    private companion object {
        /** `PREFS_MAX_BYTES`. */
        const val MAX_BYTES = 256 * 1024
    }
}

/** Qué se sabe de unas claves. [previous]: la huella que estaba fijada, si han cambiado. */
class Identified(val trust: Trust, val previous: String?, val verified: Boolean = false, /** La firma de sus claves cuadra. */ val valid: Boolean = true)

internal fun Owner.contact() = KeyringPrefs.Contact(username, encodeB64Url(pkSign), encodeB64Url(pkEnc), fingerprint, false, "")

val Owner.fingerprint: String get() = identityFingerprint(pkSign, pkEnc)

class KeyringError(val code: String) : Exception(code)
