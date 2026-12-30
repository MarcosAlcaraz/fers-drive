package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import java.util.Locale

/** Tipos y extensiones de `apps/web/src/drive/fileTypes.ts`. */
enum class FileKind(extensions: String = "") {
    FOLDER,
    IMAGE("png jpg jpeg gif webp avif bmp svg ico heic heif tif tiff"),
    VIDEO("mp4 m4v webm mov mkv avi ogv wmv 3gp"),
    AUDIO("mp3 m4a aac oga ogg opus wav flac wma mid midi"),
    PDF("pdf"),
    DOCUMENT("doc docx odt rtf pages epub"),
    SPREADSHEET("xls xlsx ods csv tsv numbers"),
    PRESENTATION("ppt pptx odp key"),
    ARCHIVE("zip rar 7z tar gz tgz bz2 xz zst iso dmg"),
    CODE(
        "js mjs cjs ts tsx jsx json html htm css scss py rb go rs java kt c h cpp hpp cs php sh bash zsh sql " +
            "yml yaml toml xml swift lua dart vue svelte ini env dockerfile",
    ),
    TEXT("txt md markdown log rst nfo srt vtt"),
    GENERIC,
    ;

    private val extensions = extensions.split(' ').filter(String::isNotEmpty)

    companion object {
        private val byExtension = entries.flatMap { k -> k.extensions.map { it to k } }.toMap()

        fun extensionOf(name: String): String {
            val dot = name.lastIndexOf('.')
            return if (dot > 0 && dot < name.length - 1) name.substring(dot + 1).lowercase(Locale.ROOT) else ""
        }

        fun of(folder: Boolean, name: String?, mime: String?): FileKind {
            if (folder) return FOLDER
            name?.let { byExtension[extensionOf(it)] }?.let { return it }
            return when {
                mime == null -> GENERIC
                mime.startsWith("image/") -> IMAGE
                mime.startsWith("video/") -> VIDEO
                mime.startsWith("audio/") -> AUDIO
                mime == "application/pdf" -> PDF
                mime.startsWith("text/") -> TEXT
                else -> GENERIC
            }
        }
    }
}

/** Una fila ya lista para pintar; inmutable. */
data class MetaKey(private val path: Any, private val version: Id)

class Row(
    val id: Id,
    val folder: Boolean,
    val name: NodeName,
    val kind: FileKind,
    /** Aproximado (el exacto llega con [FileMeta]); null en carpetas. */
    val size: Long?,
    val updatedAt: Long,
    val starred: Boolean,
    val shared: Boolean,
    val parent: Id?,
    /** De otra persona. */
    val foreign: Boolean,
    /** Quién la comparte, si es de otra persona. */
    val owner: String?,
    /** Se puede renombrar y subirle una versión. */
    val canWrite: Boolean,
    /** Se puede mover, tirar y copiar en su misma carpeta. */
    val canStructure: Boolean,
    val trashed: Boolean,
    /** Carpetas hasta ella, en los resultados de una búsqueda. */
    val where: List<String>?,
    val bucket: Bucket?,
    internal val version: Id?,
    internal val sortKey: Comparable<Any>?,
    /** Ver `DriveTree.pathOf`. */
    internal val path: Any?,
    /** Se puede compartir: es mío y está aceptado. */
    val canShare: Boolean = false,
    /** Llegó por una solicitud y aún no se ha aceptado. */
    val received: Boolean = false,
    /** Cuándo se tiró, si se sabe. */
    val trashedAt: Long? = null,
) {
    /** La fecha que se enseña y por la que se ordena: en la papelera, la de borrado. */
    val date get() = trashedAt ?: updatedAt

    /** La misma fila para otra versión del archivo. */
    internal fun of(v: DriveVersion) = Row(
        id, folder, name, kind, DriveApi.estimatePlainSize(v.cipherSize), updatedAt, starred, shared, parent, foreign, owner, canWrite,
        canStructure, trashed, where, bucket, v.id, sortKey, path, canShare, received, trashedAt,
    )

    /** Importado desde el servidor y sin aceptar: solo la web tiene cómo aceptarlo y abrirlo. */
    val inWeb get() = name == NodeName.Sealed && !received && !trashed

    /** De qué son sus metadatos exactos: nodo, camino de claves y versión. */
    val metaKey: MetaKey? = if (path != null && version != null) MetaKey(path, version) else null

    /** Clave de la fila en la lista (se guarda en un Bundle). */
    val key = id.toString()
}

enum class SortKey { NAME, MODIFIED, SIZE }

data class Sort(val key: SortKey = SortKey.NAME, val ascending: Boolean = true) {
    /** Pulsar la columna activa invierte; otra empieza por lo natural (`nextSort` de la web). */
    override fun toString() = "$key:$ascending"

    fun next(k: SortKey) = if (k == key) copy(ascending = !ascending) else Sort(k, k == SortKey.NAME)

    /** Carpetas primero; empates por nombre y por id. Sin nombre cuenta como vacío, como en la web. */
    fun comparator(): Comparator<Row> {
        val byName = Comparator<Row> { a, b ->
            val x = a.sortKey
            val y = b.sortKey
            when {
                x == null && y == null -> 0
                x == null -> -1
                y == null -> 1
                else -> x.compareTo(y)
            }
        }
        val main = when (key) {
            SortKey.NAME -> byName
            SortKey.MODIFIED -> compareBy<Row> { it.date }.then(byName)
            SortKey.SIZE -> compareBy<Row> { it.size ?: 0 }.then(byName)
        }.thenBy { it.key }
        return compareByDescending<Row> { it.folder }.then(if (ascending) main else main.reversed())
    }

    companion object {
        /** Lo que escribe [toString]; cualquier otra cosa, el orden por defecto. */
        fun parse(text: String?): Sort {
            val key = SortKey.entries.firstOrNull { it.name == text?.substringBefore(':') } ?: return Sort()
            return Sort(key, text?.substringAfter(':') != "false")
        }
    }
}

private const val DAY_MS = 86_400_000.0

/** Días que le quedan en la papelera a lo que se tiró en [at], como la web. */
internal fun trashDaysLeft(at: Long, days: Int, now: Long): Int = kotlin.math.ceil((at - now) / DAY_MS + days).coerceIn(0.0, days.toDouble()).toInt()
