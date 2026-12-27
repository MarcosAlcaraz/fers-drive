package io.github.marcosalcaraz.fersdrive.explorer

import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/**
 * Un archivo cifrado por cuenta que no sobrevive a su sesión (la cola de subidas, la copia del árbol, la
 * actividad). Cada explorador guarda con la generación en que se abrió:
 * tras [forget] ya no vale ninguna anterior, así que un guardado tardío no recrea lo borrado. Accesos a
 * disco, de uno en uno y fuera del hilo principal, salvo [open] y [forget].
 */
class SessionFiles(private val files: AccountFiles) {
    private val generations = ConcurrentHashMap<String, Int>()

    /** Generación que escribió el archivo que hay; sin anotar, la 0: viene de antes de abrirse la app. */
    private val written = HashMap<String, Int>()

    fun open(id: String): Int = generations[id] ?: 0

    fun forget(id: String) {
        generations.merge(id, 1, Int::plus)
    }

    private fun current(id: String) = written[id] ?: 0

    /** null si no hay; lanza [IOException] si la hay y no se puede leer. */
    @Synchronized
    @Throws(IOException::class)
    fun load(id: String, generation: Int): ByteArray? =
        if (generation != open(id) || current(id) != generation) null else files.read(id)

    /** true cuando ya está en disco; null la borra. */
    @Synchronized
    fun save(id: String, generation: Int, data: ByteArray?): Boolean {
        if (generation != open(id)) return false
        if (data == null) files.delete(id) else if (!files.save(id, data)) return false
        written[id] = generation
        return true
    }

    /** Borra lo que se olvidó, pero no lo que ya guardó una sesión posterior. */
    @Synchronized
    fun purge(id: String) {
        if (current(id) < open(id)) files.delete(id)
    }

    /** Solo las cuentas de [ids]. */
    @Synchronized
    fun retain(ids: Set<String>) = files.retain(ids)

    /** Cuentas con algo guardado. */
    @Synchronized
    fun ids(): Set<String> = files.ids()
}
