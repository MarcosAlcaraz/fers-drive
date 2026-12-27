package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.crypto.Id
import java.io.File
import java.io.IOException
import java.util.concurrent.ConcurrentHashMap

/**
 * Miniaturas en disco tal como llegan del servidor, cifradas: una carpeta por cuenta, con un tope. Como
 * en [SessionFiles], tras [forget] no vale lo que guarde un explorador anterior. Bloquea.
 */
class ThumbFiles(private val dir: File, private val maxBytes: Long = 64L * 1024 * 1024) {
    private val generations = ConcurrentHashMap<String, Int>()

    /** Lo que ocupa cada cuenta, una vez contado. */
    private val sizes = HashMap<String, Long>()

    private fun folder(id: String): File {
        require(ACCOUNT.matches(id))
        return File(dir, id)
    }

    fun open(id: String): Int = generations[id] ?: 0

    @Synchronized
    fun get(id: String, generation: Int, version: Id): ByteArray? {
        if (generation != open(id)) return null
        val f = File(folder(id), version.toString())
        return try {
            if (!f.exists()) null else f.readBytes().also { f.setLastModified(System.currentTimeMillis()) }
        } catch (_: IOException) {
            null
        }
    }

    @Synchronized
    fun put(id: String, generation: Int, version: Id, data: ByteArray) {
        if (generation != open(id)) return
        val folder = folder(id)
        val f = File(folder, version.toString())
        try {
            folder.mkdirs()
            val before = f.length()
            f.writeBytes(data)
            val size = (sizes[id]?.plus(data.size - before) ?: used(folder))
            sizes[id] = if (size <= maxBytes) size else trim(folder)
        } catch (_: IOException) {
            // Sin espacio: se vuelve a bajar.
            f.delete()
            sizes.remove(id)
        }
    }

    private fun used(folder: File) = folder.listFiles()?.sumOf { it.length() } ?: 0

    /** Fuera las que hace más que no se ven, hasta dejar tres cuartos. */
    private fun trim(folder: File): Long {
        val files = folder.listFiles()?.sortedBy { it.lastModified() } ?: return 0
        var size = files.sumOf { it.length() }
        for (f in files) {
            if (size <= maxBytes / 4 * 3) break
            size -= f.length()
            f.delete()
        }
        return size
    }

    fun forget(id: String) {
        generations.merge(id, 1, Int::plus)
    }

    /** Borra las de una cuenta; no importa si otra sesión ya guardó alguna: se vuelven a bajar. */
    @Synchronized
    fun purge(id: String) {
        folder(id).deleteRecursively()
        sizes.remove(id)
    }

    fun retain(ids: Set<String>) {
        dir.list()?.filter { it !in ids && ACCOUNT.matches(it) }?.forEach(::purge)
    }

    private companion object {
        val ACCOUNT = Regex("^[a-f0-9]{16,64}$")
    }
}
