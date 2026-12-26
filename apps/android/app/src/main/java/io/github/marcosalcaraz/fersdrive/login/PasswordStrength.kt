package io.github.marcosalcaraz.fersdrive.login

import android.content.Context
import androidx.javascriptengine.JavaScriptIsolate
import androidx.javascriptengine.JavaScriptSandbox
import com.google.common.util.concurrent.ListenableFuture
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.NonCancellable
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.ExecutionException
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

/**
 * El medidor de contraseñas de la web (zxcvbn-ts con sus diccionarios), tal cual, para aplicar la
 * misma regla. El script va en la APK y corre en un proceso aislado del WebView, sin red, DOM ni
 * acceso a la app. Si el WebView no lo admite, la cuenta se crea en el formulario web.
 */
class PasswordStrength(private val app: Context, private val io: CoroutineDispatcher) {
    private val mutex = Mutex()
    private var sandbox: JavaScriptSandbox? = null
    private var isolate: JavaScriptIsolate? = null

    val supported: Boolean get() = JavaScriptSandbox.isSupported()

    /** 0–4, o null si no se pudo calcular. */
    suspend fun score(password: String, inputs: List<String>): Int? = mutex.withLock {
        // El sistema puede matar el proceso aislado en cualquier momento: se intenta una vez más.
        repeat(2) {
            try {
                val score = withTimeoutOrNull(TIMEOUT_MS) {
                    // Arrancar no se corta a medias: solo puede haber un proceso aislado por app.
                    val js = isolate ?: withContext(NonCancellable) { start() } ?: return@withTimeoutOrNull UNSUPPORTED
                    js.evaluateJavaScriptAsync("fdStrength(${JSONObject.quote(password)},${JSONArray(inputs)})").await().toIntOrNull()
                }
                if (score == UNSUPPORTED) return@withLock null
                if (score in 0..4) return@withLock score
            } catch (e: CancellationException) {
                throw e
            } catch (_: Exception) {
                // Proceso aislado caído (sin detalles: podrían llevar la contraseña).
            }
            stop()
        }
        null
    }

    private suspend fun start(): JavaScriptIsolate? {
        if (!supported) return null
        val box = JavaScriptSandbox.createConnectedInstanceAsync(app).await()
        sandbox = box
        // El script pasa del megabyte que admite una llamada normal entre procesos.
        if (!box.isFeatureSupported(JavaScriptSandbox.JS_FEATURE_EVALUATE_WITHOUT_TRANSACTION_LIMIT)) {
            stop()
            return null
        }
        val script = withContext(io) { app.assets.open("strength.js").use { it.readBytes().toString(Charsets.UTF_8) } }
        val js = box.createIsolate()
        js.evaluateJavaScriptAsync(script).await()
        isolate = js
        return js
    }

    private fun stop() {
        isolate = null
        sandbox?.close()
        sandbox = null
    }

    /** Cierra el proceso aislado, con lo que hubiera en su memoria. */
    suspend fun close() = mutex.withLock { stop() }

    private companion object {
        const val TIMEOUT_MS = 15_000L
        const val UNSUPPORTED = -1

        suspend fun <T> ListenableFuture<T>.await(): T = suspendCancellableCoroutine { c ->
            addListener({
                try {
                    c.resume(get())
                } catch (e: ExecutionException) {
                    c.resumeWithException(e.cause ?: e)
                } catch (e: Exception) {
                    c.resumeWithException(e)
                }
            }, Runnable::run)
        }
    }
}
