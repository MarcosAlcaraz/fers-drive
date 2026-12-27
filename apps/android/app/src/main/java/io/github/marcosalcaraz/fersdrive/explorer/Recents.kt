package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import java.time.Instant
import java.time.ZoneId

/** Grupos de «Recientes», como en la web. */
enum class Bucket { TODAY, WEEK, MONTH, EARLIER }

/** Actividad de este teléfono (`activity.ts`): lo abierto y lo subido, un registro por archivo. */
class Recents {
    enum class Kind { OPEN, UPLOAD }
    private class Event(val at: Long, val kind: Kind)

    /** En orden de uso: el primero es el más antiguo. */
    private val events = LinkedHashMap<Id, Event>()

    fun record(id: Id, kind: Kind, now: Long) {
        events.remove(id)
        events[id] = Event(now, kind)
        while (events.size > MAX) events.remove(events.keys.first())
    }

    /** false si no había nada que quitar. */
    fun retain(exists: (Id) -> Boolean): Boolean = events.keys.retainAll { exists(it) }

    fun at(n: DriveNode): Long = maxOf(events[n.id]?.at ?: 0, if (n.foreign) 0 else n.updatedAt)

    /** Los archivos más recientes, fuera de la papelera. */
    fun list(t: DriveTree): List<DriveNode> {
        val memo = HashMap<Id, Boolean>()
        // Por fecha primero: no hace falta mirar la papelera de los que no van a salir.
        return t.all().filter { !it.folder && it.version != null && at(it) > 0 }.sortedByDescending(::at)
            .asSequence().filter { !t.isTrashed(it, memo) }.take(SHOWN).toList()
    }

    fun save(): Map<String, Any?> =
        mapOf("v" to 1L, "events" to events.map { (id, e) -> listOf(id.toString(), e.at, e.kind.name.lowercase()) })

    /** Añade lo guardado; lo ya anotado en esta sesión es más nuevo. */
    fun load(value: Any?) {
        val stored = ((value as? Map<*, *>)?.get("events") as? List<*>)?.mapNotNull { row ->
            try {
                val (id, at, kind) = row as List<*>
                Id.parse(id as String) to Event(at as Long, if (kind == "upload") Kind.UPLOAD else Kind.OPEN)
            } catch (_: RuntimeException) {
                null
            }
        } ?: return
        val now = LinkedHashMap(events)
        events.clear()
        for ((id, e) in stored.takeLast(MAX)) events[id] = e
        for ((id, e) in now) {
            events.remove(id)
            events[id] = e
        }
        while (events.size > MAX) events.remove(events.keys.first())
    }

    companion object {
        const val MAX = 500

        /** Los que se enseñan; la web los pinta según se desplaza, aquí se leen todos sus nombres. */
        const val SHOWN = 1000
        private const val DAY = 86_400_000L

        fun bucket(at: Long, now: Long, zone: ZoneId): Bucket {
            fun day(t: Long) = Instant.ofEpochMilli(t).atZone(zone).toLocalDate()
            return when {
                at >= now || day(at) == day(now) -> Bucket.TODAY
                now - at < 7 * DAY -> Bucket.WEEK
                now - at < 31 * DAY -> Bucket.MONTH
                else -> Bucket.EARLIER
            }
        }
    }
}
