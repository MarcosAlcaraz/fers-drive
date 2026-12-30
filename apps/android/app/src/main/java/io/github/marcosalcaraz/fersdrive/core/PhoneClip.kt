package io.github.marcosalcaraz.fersdrive.core

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import android.os.Build
import android.os.PersistableBundle

class PhoneClip(context: Context) : Clip {
    private val manager = context.getSystemService(ClipboardManager::class.java)

    override fun put(text: String, ours: Boolean) {
        val clip = ClipData.newPlainText("", text)
        clip.description.extras = PersistableBundle().apply {
            // Android 13+ no lo enseña en la vista previa.
            putBoolean("android.content.extra.IS_SENSITIVE", true)
            if (ours) putBoolean(OURS, true)
        }
        manager.setPrimaryClip(clip)
    }

    /** Solo la descripción: leer el contenido haría que Android avisara de que la app lo pegó. */
    override fun ours(): Boolean? {
        val description: ClipDescription = manager.primaryClipDescription ?: return null
        return description.extras?.getBoolean(OURS) == true
    }

    override fun clear() {
        if (Build.VERSION.SDK_INT >= 28) manager.clearPrimaryClip() else manager.setPrimaryClip(ClipData.newPlainText("", ""))
    }

    private companion object {
        const val OURS = "io.github.marcosalcaraz.fersdrive.SECRET"
    }
}
