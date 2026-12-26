package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.crypto.Json
import io.github.marcosalcaraz.fersdrive.crypto.MAX_SAFE_INTEGER
import io.github.marcosalcaraz.fersdrive.crypto.decryptPrefs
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
) {
    /** Sube con cada cambio; [dirty] hasta que se confirma esa escritura con [saved]. */
    var revision = 0L
        private set
    private var savedRevision = 0L
    val dirty get() = revision > savedRevision

    fun raise(id: Id, epoch: Long) {
        if (epoch <= 0 || epoch <= (epochs[id] ?: 0)) return
        if (id !in epochs && epochs.size >= MAX) return
        epochs[id] = epoch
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

/**
 * Marcas de cada cuenta en `files/floors/<cuenta>`. Sobreviven al cierre de sesión y se borran al
 * quitar la cuenta. Accesos a disco: fuera del hilo principal.
 */
class FloorStore(private val dir: File) {
    private fun file(accountId: String): File {
        require(ACCOUNT.matches(accountId))
        return File(dir, accountId)
    }

    @Synchronized
    fun load(accountId: String, userId: String): FloorMarks = try {
        FloorMarks.parse(userId, file(accountId).readText())
    } catch (_: IOException) {
        FloorMarks(userId)
    }

    /** false si no se pudo (sin espacio): valen las de memoria y se reintenta en el próximo guardado. */
    @Synchronized
    fun save(accountId: String, text: String): Boolean {
        val tmp = File(dir, "$accountId.tmp")
        return try {
            dir.mkdirs()
            FileOutputStream(tmp).use {
                it.write(text.toByteArray())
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
 * Suelos de epoch de la cuenta (docs/criptografia.md §2.18): los del llavero, que valen para todos los
 * dispositivos, y las marcas de este. Del llavero solo se usan `epochs` y el contador.
 */
class EpochFloors(private val marks: FloorMarks) {
    private var keyring: Map<Id, Long> = emptyMap()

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
        if (encPrefs == null) {
            if (marks.counter > 0) throw KeyringError("keyring_rollback")
            return
        }
        val prefs = decryptPrefs(mk, userId, encPrefs)
        val sha = MessageDigest.getInstance("SHA-256").digest(encPrefs).joinToString("") { "%02x".format(it.toInt() and 0xff) }
        if (prefs.counter < marks.counter) throw KeyringError("keyring_rollback")
        if (prefs.counter == marks.counter && marks.hash != null && marks.hash != sha) throw KeyringError("keyring_fork")
        marks.rememberCounter(prefs.counter, sha)
        keyring = FloorMarks.readEpochs((prefs.value as? Map<*, *>)?.get("epochs"))
    }
}

class KeyringError(val code: String) : Exception(code)
