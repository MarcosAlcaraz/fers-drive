package io.github.marcosalcaraz.fersdrive.explorer

import java.io.Closeable

/** Lo que identifica el contenido de un archivo del teléfono sin leerlo. */
data class SourceInfo(
    val name: String,
    val size: Long,
    /** Última modificación (ms), o null si su proveedor no la da: entonces no se puede reanudar. */
    val mtime: Long?,
)

/** El archivo de origen ya no se puede leer (`source_gone`) o no es el mismo (`source_changed`). */
class SourceError(val code: String) : Exception(code)

/** Un archivo del teléfono que se va a subir. Sus métodos bloquean. */
interface UploadSource {
    /** Con qué volver a encontrarlo si Android cierra la app; null si no se puede. */
    val ref: String?

    /** Cómo está ahora; lanza [SourceError] si ya no se puede leer. */
    fun info(): SourceInfo

    fun open(): SourceReader
}

interface SourceReader : Closeable {
    /** Lee justo [length] bytes desde [at]; lanza [SourceError] si no están. */
    fun read(at: Long, into: ByteArray, length: Int)

    /** ¿Acaba el archivo justo en [size]? */
    fun endsAt(size: Long): Boolean
}

/** Un archivo elegido, con las carpetas desde la que se eligió. */
class Picked(val source: UploadSource, val info: SourceInfo, val mime: String? = null, val dirs: List<String> = emptyList())

/** Lo elegido de una vez; [skipped] no se pudieron leer. */
class Gathered(val files: List<Picked>, val skipped: Int = 0)
