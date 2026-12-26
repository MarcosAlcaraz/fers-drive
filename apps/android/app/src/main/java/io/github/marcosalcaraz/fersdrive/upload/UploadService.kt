package io.github.marcosalcaraz.fersdrive.upload

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import io.github.marcosalcaraz.fersdrive.MainActivity
import io.github.marcosalcaraz.fersdrive.R

/**
 * Servicio en primer plano (dataSync) mientras la web sube archivos: mantiene vivo el proceso
 * con la pantalla apagada y muestra el progreso. La subida la hace la web; esto solo la acompaña.
 * Nunca se queda colgado: se para al acabar, al pulsar «Detener», o tras 2 minutos sin progreso.
 */
class UploadService : Service() {
    companion object {
        const val CHANNEL = "uploads"
        private const val NOTIFICATION_ID = 1
        private const val ACTION_UPDATE = "update"
        private const val ACTION_STOP = "stop"
        private const val ACTION_USER_STOP = "user_stop"
        private const val EXTRA_DONE = "done"
        private const val EXTRA_TOTAL = "total"
        private const val WATCHDOG_MS = 30_000L
        val gate = UploadGate()
        @Volatile private var running = false

        fun createChannel(context: Context) {
            val nm = context.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL, context.getString(R.string.uploads_channel), NotificationManager.IMPORTANCE_LOW),
            )
        }

        fun update(context: Context, done: Long, total: Long) {
            if (!gate.onProgress(SystemClock.elapsedRealtime())) return
            val intent = Intent(context, UploadService::class.java).setAction(ACTION_UPDATE)
                .putExtra(EXTRA_DONE, done).putExtra(EXTRA_TOTAL, total)
            try {
                if (running) context.startService(intent) else ContextCompat.startForegroundService(context, intent)
            } catch (_: Exception) {
                // Android 12+ no deja iniciarlo desde segundo plano: la subida sigue sin notificación.
            }
        }

        /** Siempre entrega la parada (aunque el servicio crea que no está en marcha). */
        fun stop(context: Context) {
            gate.onIdle()
            try {
                context.startService(Intent(context, UploadService::class.java).setAction(ACTION_STOP))
            } catch (_: Exception) {
                // Sin servicio vivo y en segundo plano: no hay nada que parar.
            }
        }
    }

    private val handler = Handler(Looper.getMainLooper())
    private val watchdog = object : Runnable {
        override fun run() {
            if (gate.stalled(SystemClock.elapsedRealtime())) {
                gate.onStalled()
                finish()
            } else if (running) {
                handler.postDelayed(this, WATCHDOG_MS)
            }
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_USER_STOP -> gate.onUserStop()
        }
        // Una parada, un «Detener» o un arranque que ya nadie quiere: fuera de primer plano.
        if (intent?.action != ACTION_UPDATE || !gate.wanted) {
            if (!running) {
                // startForegroundService exige llamar a startForeground aunque sea para parar.
                if (intent?.action == ACTION_UPDATE) startInForeground(build(0, 0))
            }
            finish()
            return START_NOT_STICKY
        }
        val notification = build(intent.getLongExtra(EXTRA_DONE, 0), intent.getLongExtra(EXTRA_TOTAL, 0))
        if (!running) {
            startInForeground(notification)
            handler.postDelayed(watchdog, WATCHDOG_MS)
        } else {
            getSystemService(NotificationManager::class.java).notify(NOTIFICATION_ID, notification)
        }
        return START_NOT_STICKY
    }

    private fun startInForeground(notification: Notification) {
        ServiceCompat.startForeground(
            this,
            NOTIFICATION_ID,
            notification,
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0,
        )
        running = true
    }

    private fun build(done: Long, total: Long): Notification {
        val open = PendingIntent.getActivity(
            this,
            0,
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val stop = PendingIntent.getService(
            this,
            1,
            Intent(this, UploadService::class.java).setAction(ACTION_USER_STOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
        )
        val max = total.coerceAtLeast(0)
        val progress = done.coerceIn(0, max)
        // El progreso se escala a int (número de archivos o bytes, según lo que mande la web).
        val scale = if (max > Int.MAX_VALUE) max / Int.MAX_VALUE + 1 else 1
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.uploading))
            .setContentText(if (max > 0) getString(R.string.upload_progress, progress, max) else null)
            .setProgress((max / scale).toInt(), (progress / scale).toInt(), max == 0L)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setContentIntent(open)
            .addAction(0, getString(R.string.upload_stop), stop)
            .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
            .build()
    }

    private fun finish() {
        handler.removeCallbacks(watchdog)
        running = false
        ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
        stopSelf()
    }

    /** Android 15+: tope diario de dataSync alcanzado; se para (la web sigue si el proceso vive). */
    override fun onTimeout(startId: Int, fgsType: Int) {
        gate.onStalled()
        finish()
    }

    override fun onDestroy() {
        handler.removeCallbacks(watchdog)
        running = false
        super.onDestroy()
    }
}
