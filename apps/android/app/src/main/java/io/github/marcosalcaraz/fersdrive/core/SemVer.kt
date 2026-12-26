package io.github.marcosalcaraz.fersdrive.core

/** Versión semántica `x.y.z[-pre][+build]` (lo justo para comparar versiones de la app y el servidor). */
data class SemVer(val major: Int, val minor: Int, val patch: Int, val pre: String? = null) :
    Comparable<SemVer> {

    override fun compareTo(other: SemVer): Int {
        compareValues(major, other.major).let { if (it != 0) return it }
        compareValues(minor, other.minor).let { if (it != 0) return it }
        compareValues(patch, other.patch).let { if (it != 0) return it }
        // Una preversión es menor que la versión final.
        return when {
            pre == other.pre -> 0
            pre == null -> 1
            other.pre == null -> -1
            else -> comparePre(pre, other.pre)
        }
    }

    override fun toString(): String = "$major.$minor.$patch" + (pre?.let { "-$it" } ?: "")

    companion object {
        private val PATTERN =
            Regex("""^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z.-]{1,64}))?(?:\+[0-9A-Za-z.-]{1,64})?$""")

        fun parse(text: String?): SemVer? {
            val m = PATTERN.matchEntire(text?.trim() ?: return null) ?: return null
            val (a, b, c) = m.destructured
            return SemVer(a.toInt(), b.toInt(), c.toInt(), m.groupValues[4].ifEmpty { null })
        }

        /** Versión de una etiqueta de la app (`android-v1.2.3`), o null si es de otra cosa. */
        fun fromAndroidTag(tag: String?): SemVer? {
            if (tag == null || !tag.startsWith("android-v")) return null
            return parse(tag.removePrefix("android-v"))
        }

        private fun comparePre(a: String, b: String): Int {
            val pa = a.split('.')
            val pb = b.split('.')
            for (i in 0 until minOf(pa.size, pb.size)) {
                val na = pa[i].toLongOrNull()
                val nb = pb[i].toLongOrNull()
                val c = when {
                    na != null && nb != null -> na.compareTo(nb)
                    na != null -> -1
                    nb != null -> 1
                    else -> pa[i].compareTo(pb[i])
                }
                if (c != 0) return c
            }
            return pa.size.compareTo(pb.size)
        }
    }
}
