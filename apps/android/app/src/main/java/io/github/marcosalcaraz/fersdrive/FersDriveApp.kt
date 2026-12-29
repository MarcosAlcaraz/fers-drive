package io.github.marcosalcaraz.fersdrive

import android.app.Application
import android.os.Build
import android.os.Process
import io.github.marcosalcaraz.fersdrive.files.SaveTargets
import io.github.marcosalcaraz.fersdrive.upload.UploadService
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch

class FersDriveApp : Application() {
    lateinit var controller: AppController
        private set

    override fun onCreate() {
        super.onCreate()
        // El proceso que decodifica no tiene nada de la app, ni puede: sin archivos, ajustes ni red.
        if (isolated()) return
        UploadService.createChannel(this)
        controller = AppController(this)
        controller.lock.install()
        // Archivos descifrados de una sesión anterior: fuera.
        controller.scope.launch(Dispatchers.IO) { SaveTargets.purgeShared(this@FersDriveApp) }
    }

    private fun isolated() =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) Process.isIsolated() else Process.myUid() % 100_000 >= 99_000
}

val android.content.Context.controller: AppController
    get() = (applicationContext as FersDriveApp).controller
