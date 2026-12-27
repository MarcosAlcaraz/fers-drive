package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import java.text.Normalizer
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.util.Locale

/** Reglas de `apps/web/src/drive/searchIndex.ts`. */

private val MARKS = Regex("\\p{M}+")

/** Sin acentos ni mayúsculas. */
fun normalize(s: String): String {
    if (s.all { it.code < 0x80 }) return s.lowercase(Locale.ROOT)
    return MARKS.replace(Normalizer.normalize(s, Normalizer.Form.NFD), "").lowercase(Locale.ROOT)
}

/** Palabras normalizadas de la consulta, sin repetir. */
fun tokenize(query: String): List<String> =
    normalize(query.take(MAX_QUERY)).split(SPACES).filter(String::isNotEmpty).distinct()

const val MAX_QUERY = 200

/** Los espacios de JavaScript: también los que no son ASCII. */
private val SPACES = Regex("[\\s\\p{Z}\\uFEFF]+")

/** Relevancia de un nombre normalizado, o -1 si le falta alguna palabra. */
fun score(norm: String, tokens: List<String>): Int {
    var total = 0
    for (t in tokens) {
        // Como la web: cuenta la primera aparición.
        val at = norm.indexOf(t)
        if (at < 0) return -1
        total += if (at == 0) 3 else if (isWord(norm.codePointBefore(at))) 1 else 2
    }
    return total
}

private fun isWord(c: Int) = Character.isLetter(c) || when (Character.getType(c).toByte()) {
    Character.DECIMAL_DIGIT_NUMBER, Character.LETTER_NUMBER, Character.OTHER_NUMBER -> true
    else -> false
}

/** Tramos `[inicio, fin)` del nombre original que coinciden, sin solaparse. */
fun highlights(name: String, tokens: List<String>): List<IntRange> {
    if (tokens.isEmpty()) return emptyList()
    val norm = StringBuilder()
    val map = ArrayList<Int>()
    var i = 0
    while (i < name.length) {
        val length = Character.charCount(name.codePointAt(i))
        val n = normalize(name.substring(i, i + length))
        repeat(n.length) { map += i }
        norm.append(n)
        i += length
    }
    map += name.length
    val marked = BooleanArray(name.length)
    for (t in tokens) {
        var at = norm.indexOf(t)
        while (at >= 0) {
            for (k in map[at] until map[at + t.length]) marked[k] = true
            at = norm.indexOf(t, at + t.length)
        }
    }
    val out = ArrayList<IntRange>()
    var start = -1
    for (k in 0..name.length) {
        val on = k < name.length && marked[k]
        if (on && start < 0) start = k
        if (!on && start >= 0) {
            out += start until k
            start = -1
        }
    }
    return out
}

enum class OwnerFilter { ANY, ME, OTHERS }
enum class ModifiedFilter { ANY, TODAY, WEEK, MONTH, YEAR, CUSTOM }
enum class PlaceFilter { ANY, DRIVE, SHARED, TRASH }

data class SearchQuery(
    val text: String = "",
    /** null: cualquiera. */
    val kind: FileKind? = null,
    val owner: OwnerFilter = OwnerFilter.ANY,
    val modified: ModifiedFilter = ModifiedFilter.ANY,
    /** Con [ModifiedFilter.CUSTOM], ambos días incluidos. */
    val from: LocalDate? = null,
    val to: LocalDate? = null,
    val place: PlaceFilter = PlaceFilter.ANY,
) {
    val filtered get() = kind != null || owner != OwnerFilter.ANY || modified != ModifiedFilter.ANY || place != PlaceFilter.ANY
    val empty get() = !filtered && tokenize(text).isEmpty()

    /** Intervalo `[desde, hasta)` en milisegundos. */
    internal fun range(now: Long, zone: ZoneId): LongRange {
        fun day(d: LocalDate) = d.atStartOfDay(zone).toInstant().toEpochMilli()
        val today = Instant.ofEpochMilli(now).atZone(zone).toLocalDate()
        val start = when (modified) {
            ModifiedFilter.ANY -> Long.MIN_VALUE
            ModifiedFilter.TODAY -> day(today)
            ModifiedFilter.WEEK -> now - 7 * DAY
            ModifiedFilter.MONTH -> now - 30 * DAY
            ModifiedFilter.YEAR -> day(today.withDayOfYear(1))
            ModifiedFilter.CUSTOM -> from?.let(::day) ?: Long.MIN_VALUE
        }
        val end = if (modified == ModifiedFilter.CUSTOM) to?.let { day(it.plusDays(1)) - 1 } ?: Long.MAX_VALUE else Long.MAX_VALUE
        return start..end
    }

    private companion object {
        const val DAY = 86_400_000L
    }
}

/** Una pasada de la búsqueda sobre el árbol; se llama por trozos desde su hilo. */
internal class SearchPass(private val t: DriveTree, private val q: SearchQuery, now: Long, zone: ZoneId, private val metas: Map<MetaKey, FileMeta>) {
    private class Hit(val node: DriveNode, val score: Int)

    val tokens = tokenize(q.text)
    private val range = q.range(now, zone)
    private val trashed = HashMap<Id, Boolean>()
    private val hits = ArrayList<Hit>()

    /** Elementos cuyo nombre aún no se ha descifrado. */
    var unread = 0
        private set
    val total get() = hits.size

    fun scan(nodes: List<DriveNode>) {
        for (n in nodes) {
            if (n.id == t.rootId || !n.folder && n.version == null || t.node(n.id) !== n) continue
            if (q.owner == OwnerFilter.ME && n.foreign || q.owner == OwnerFilter.OTHERS && !n.foreign) continue
            if (q.modified != ModifiedFilter.ANY && n.updatedAt !in range) continue
            // Lo de la papelera de otro no se ve; de la propia, solo lo que se tiró, no su contenido.
            when (q.place) {
                PlaceFilter.TRASH -> if (!n.trashed || n.foreign) continue
                PlaceFilter.DRIVE -> if (n.foreign) continue
                PlaceFilter.SHARED -> if (!n.foreign) continue
                PlaceFilter.ANY -> Unit
            }
            if (q.place != PlaceFilter.TRASH && t.isTrashed(n, trashed)) continue
            val norm = t.searchName(n)
            if (norm == null) {
                if (t.peekName(n) == NodeName.Pending) unread++
                continue
            }
            // Las extensiones no llevan acentos: vale el nombre normalizado.
            if (q.kind != null && kindOf(n, norm) != q.kind) continue
            val s = score(norm, tokens)
            if (s >= 0) hits += Hit(n, s)
        }
    }

    private fun kindOf(n: DriveNode, name: String): FileKind {
        val kind = FileKind.of(n.folder, name, null)
        return if (kind != FileKind.GENERIC) kind else FileKind.of(n.folder, null, n.version?.let { v -> t.pathOf(n)?.let { metas[MetaKey(it, v)]?.mime } })
    }

    /** Los mejores, los de más relevancia y más nuevos primero. */
    fun best(): List<DriveNode> =
        hits.sortedWith(compareByDescending<Hit> { it.score }.thenByDescending { it.node.updatedAt }).take(LIMIT).map { it.node }

    companion object {
        const val LIMIT = 2000
    }
}
