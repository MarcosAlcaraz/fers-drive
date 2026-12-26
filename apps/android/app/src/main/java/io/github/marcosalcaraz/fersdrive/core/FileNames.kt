package io.github.marcosalcaraz.fersdrive.core

/** Nombres de archivo seguros para Descargas y la caché. */
object FileNames {
    private const val MAX_BYTES = 200
    private val FORBIDDEN = Regex("""[\u0000-\u001f\u007f/\\:*?"<>|]""")
    private val RESERVED = Regex("""^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$""", RegexOption.IGNORE_CASE)

    /**
     * Sin separadores, caracteres de control ni reservados; sin puntos ni espacios en los extremos;
     * como mucho 200 bytes UTF-8 conservando la extensión; nunca vacío, `.` ni `..`.
     */
    fun sanitize(name: String, fallback: String = "archivo"): String {
        var s = name.replace(FORBIDDEN, "_").replace(Regex("""[\u200b-\u200f\u202a-\u202e\u2066-\u2069]"""), "")
        s = s.trim().trim('.').trim()
        if (s.isEmpty() || RESERVED.matches(s)) s = if (s.isEmpty()) fallback else "_$s"
        if (s.toByteArray(Charsets.UTF_8).size > MAX_BYTES) {
            val dot = s.lastIndexOf('.')
            val ext = if (dot > 0 && s.length - dot <= 16) s.substring(dot) else ""
            val base = if (ext.isEmpty()) s else s.substring(0, dot)
            s = truncateUtf8(base, MAX_BYTES - ext.toByteArray(Charsets.UTF_8).size) + ext
        }
        return s
    }

    private fun truncateUtf8(s: String, maxBytes: Int): String {
        val sb = StringBuilder()
        var used = 0
        var i = 0
        while (i < s.length) {
            val cp = s.codePointAt(i)
            val chars = Character.charCount(cp)
            val bytes = String(Character.toChars(cp)).toByteArray(Charsets.UTF_8).size
            if (used + bytes > maxBytes) break
            sb.appendCodePoint(cp)
            used += bytes
            i += chars
        }
        return sb.toString().trimEnd('.', ' ')
    }
}
