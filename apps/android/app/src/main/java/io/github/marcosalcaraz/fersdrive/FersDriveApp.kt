package io.github.marcosalcaraz.fersdrive

import android.app.Application
import io.github.marcosalcaraz.fersdrive.files.SaveTargets
import io.github.marcosalcaraz.fersdrive.upload.UploadService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class FersDriveApp : Application() {
    lateinit var controller: AppController
        private set

    override fun onCreate() {
        super.onCreate()
        UploadService.createChannel(this)
        controller = AppController(this)
        controller.lock.install()
        // Archivos descifrados de una sesión anterior: fuera.
        controller.scope.launch(Dispatchers.IO) { SaveTargets.purgeShared(this@FersDriveApp) }
    }
}

val android.content.Context.controller: AppController
    get() = (applicationContext as FersDriveApp).controller
