package io.github.marcosalcaraz.fersdrive.files

/** Permisos de lectura que Android conserva aunque se cierre la app, por URI. */
interface GrantStore {
    fun held(): Set<String>

    /** false si no se puede conservar. */
    fun take(uri: String): Boolean
    fun drop(uri: String)
}

/**
 * Qué permisos se conservan. Un permiso es de toda la app: solo se suelta si se conocen los archivos de
 * todas las colas, de cuentas abiertas o cerradas, y ninguna lo usa.
 */
class Grants(private val store: GrantStore, private val grantOf: (String) -> String) {
    @Volatile private var taken = 0L

    /** Cambia con cada [keep]: lo que se decidió antes ya no vale. */
    val epoch get() = taken

    /** Conserva el permiso. Android retira los más antiguos si hay demasiados: se deja margen. */
    @Synchronized
    fun keep(uri: String): Boolean {
        taken++
        val held = store.held()
        return uri in held || held.size < MAX && store.take(uri)
    }

    /** Suelta lo que ninguna cola usa. En [queues], null es una que no se pudo leer: no se suelta nada. */
    @Synchronized
    fun sweep(epoch: Long, queues: Collection<Set<String>?>) {
        if (epoch != taken || queues.any { it == null }) return
        val held = store.held()
        if (held.isEmpty()) return
        val used = queues.flatMapTo(HashSet()) { q -> q!!.map(grantOf) }
        held.filter { it !in used }.forEach(store::drop)
    }

    companion object {
        /** Android 8-10 guarda 128 por app. */
        const val MAX = 100
    }
}
