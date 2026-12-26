package io.github.marcosalcaraz.fersdrive.lock

import android.content.Context
import android.os.SystemClock
import androidx.biometric.BiometricManager
import androidx.biometric.BiometricManager.Authenticators.BIOMETRIC_WEAK
import androidx.biometric.BiometricManager.Authenticators.DEVICE_CREDENTIAL
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.settings.Settings
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch

/**
 * Bloqueo de acceso con huella o credencial del dispositivo. Bloquea al abrir la app y tras N
 * minutos en segundo plano. Mientras está bloqueada, los WebViews no se muestran; su contenido
 * sigue en memoria (es un control de acceso, no cifrado).
 */
class AppLock(private val controller: AppController) : DefaultLifecycleObserver {
    companion object {
        const val AUTHENTICATORS = BIOMETRIC_WEAK or DEVICE_CREDENTIAL

        fun isAvailable(context: Context): Boolean =
            BiometricManager.from(context).canAuthenticate(AUTHENTICATORS) == BiometricManager.BIOMETRIC_SUCCESS

        /** Lógica pura del bloqueo tras segundo plano. */
        fun shouldLockAfter(backgroundMs: Long, timeoutMinutes: Int): Boolean =
            timeoutMinutes != Settings.NEVER && backgroundMs >= timeoutMinutes * 60_000L
    }

    // Empieza bloqueada hasta saber si el bloqueo está activo (evita ver contenido un instante).
    private val _locked = MutableStateFlow(true)
    val locked = _locked.asStateFlow()
    private var backgroundAt = 0L
    private val _evaluated = MutableStateFlow(false)
    /** Ya se sabe si el bloqueo está activo (hasta entonces no se muestra ni se pide nada). */
    val evaluated = _evaluated.asStateFlow()

    fun install() {
        ProcessLifecycleOwner.get().lifecycle.addObserver(this)
    }

    fun enabled(): Boolean {
        val pref = controller.settingsState.value.lockEnabled
        val available = isAvailable(controller.app)
        return available && (pref ?: true)
    }

    override fun onStart(owner: LifecycleOwner) {
        if (_evaluated.value) {
            // Decisión síncrona con el estado ya cargado: nada de contenido visible un instante.
            val s = controller.settingsState.value
            val on = isAvailable(controller.app) && (s.lockEnabled ?: true) && controller.accounts.value.isNotEmpty()
            if (on && backgroundAt > 0 &&
                shouldLockAfter(SystemClock.elapsedRealtime() - backgroundAt, s.lockTimeoutMinutes)
            ) {
                _locked.value = true
            }
            return
        }
        controller.scope.launch {
            val s = controller.settings.snapshot()
            val available = isAvailable(controller.app)
            // Sin cuentas no hay nada que proteger.
            val on = available && (s.lockEnabled ?: true) && controller.settings.accountsNow().isNotEmpty()
            if (!_evaluated.value) {
                _locked.value = on
                _evaluated.value = true
            } else if (on && backgroundAt > 0 &&
                shouldLockAfter(SystemClock.elapsedRealtime() - backgroundAt, s.lockTimeoutMinutes)
            ) {
                _locked.value = true
            }
        }
    }

    override fun onStop(owner: LifecycleOwner) {
        backgroundAt = SystemClock.elapsedRealtime()
    }

    fun unlock() {
        _locked.value = false
    }

    /** Al desactivar el bloqueo en ajustes. */
    fun disable() {
        _locked.value = false
    }
}
