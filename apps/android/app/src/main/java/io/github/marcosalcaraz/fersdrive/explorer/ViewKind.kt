package io.github.marcosalcaraz.fersdrive.explorer

/**
 * Cómo se ve un archivo: `previewKindOf` de la web, más HEIC, que Android sí decodifica. [max] es el
 * tamaño del original hasta el que se abre entero.
 */
enum class ViewKind(val max: Long = Long.MAX_VALUE) {
    IMAGE(32L shl 20),
    TEXT(1L shl 20),
    PDF(64L shl 20),
    VIDEO,
    AUDIO,

    /** Nunca se decodifica el original; solo su vista previa, si la tiene. Un SVG es contenido activo. */
    REDUCED,
    ;

    companion object {
        private val IMAGES = setOf("png", "jpg", "jpeg", "jfif", "gif", "webp", "avif", "bmp", "ico", "heic", "heif")
        private val VIDEOS = setOf("mp4", "m4v", "webm", "mov", "ogv", "mkv", "avi", "wmv", "3gp")
        private val AUDIOS = setOf("mp3", "m4a", "aac", "oga", "ogg", "opus", "wav", "flac")
        private val TABLES = setOf("csv", "tsv")

        /** Manda el nombre; [mime], que lo pone quien sube, solo cuenta si no hay extensión. */
        fun of(name: String, mime: String?): ViewKind {
            val ext = FileKind.extensionOf(name)
            return when {
                ext in IMAGES -> IMAGE
                ext in VIDEOS -> VIDEO
                ext in AUDIOS -> AUDIO
                ext == "pdf" -> PDF
                ext in TABLES || FileKind.of(false, name, null).let { it == FileKind.TEXT || it == FileKind.CODE } -> TEXT
                ext.isNotEmpty() || mime == null || mime == "image/svg+xml" -> REDUCED
                mime.startsWith("image/") -> IMAGE
                mime.startsWith("video/") -> VIDEO
                mime.startsWith("audio/") -> AUDIO
                mime == "application/pdf" -> PDF
                mime.startsWith("text/") -> TEXT
                else -> REDUCED
            }
        }
    }
}
