package io.github.marcosalcaraz.fersdrive.explorer

/** «nombre (1).ext», «nombre (2).ext»… el primero libre (`keepBothName` de la web). */
fun keepBothName(name: String, taken: Set<String>): String {
    val dot = name.lastIndexOf('.')
    val base = if (dot > 0 && dot < name.length - 1) name.substring(0, dot) else name
    val ext = name.substring(base.length)
    var n = 1
    while ("$base ($n)$ext" in taken) n++
    return "$base ($n)$ext"
}

/** Cuánto seleccionar al renombrar: el nombre sin la extensión. */
fun baseNameLength(name: String, folder: Boolean): Int {
    val dot = name.lastIndexOf('.')
    return if (folder || dot <= 0) name.length else dot
}
