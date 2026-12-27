package io.github.marcosalcaraz.fersdrive.explorer

import io.github.marcosalcaraz.fersdrive.login.DeviceKeys
import io.github.marcosalcaraz.fersdrive.login.KeystoreDeviceKeys
import java.io.File

/** Copia del árbol, actividad y miniaturas de cada cuenta: lo que hay en el teléfono solo para ver más deprisa. */
class LocalCopies(filesDir: File, cacheDir: File, device: DeviceKeys = KeystoreDeviceKeys) {
    val trees = TreeCache(AccountFiles(File(filesDir, "trees")), device)
    val recents = SessionFiles(AccountFiles(File(filesDir, "recents")))
    val thumbs = ThumbFiles(File(cacheDir, "thumbs"))

    /** Desde ya no vale ningún guardado en marcha. */
    fun forget(id: String) {
        trees.forget(id)
        recents.forget(id)
        thumbs.forget(id)
    }

    fun purge(id: String) {
        trees.purge(id)
        recents.purge(id)
        thumbs.purge(id)
    }

    /** Solo las de [ids]; vacío, ninguna. */
    fun retain(ids: Set<String>) {
        trees.retain(ids)
        recents.retain(ids)
        thumbs.retain(ids)
    }
}
