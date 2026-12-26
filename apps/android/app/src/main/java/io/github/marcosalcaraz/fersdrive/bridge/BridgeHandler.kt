package io.github.marcosalcaraz.fersdrive.bridge

import android.annotation.SuppressLint
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.SystemClock
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.BuildConfig
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.Request
import io.github.marcosalcaraz.fersdrive.core.RateLimiter
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.files.IncomingShares
import io.github.marcosalcaraz.fersdrive.files.SaveTarget
import io.github.marcosalcaraz.fersdrive.files.SaveTargets
import io.github.marcosalcaraz.fersdrive.login.NativeLogin
import io.github.marcosalcaraz.fersdrive.login.encodeB64Url
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import org.json.JSONObject
import java.io.IOException
import java.security.SecureRandom

/**
 * Lado nativo del puente de una cuenta. Solo atiende mensajes del documento de nivel superior y
 * del origen exacto de la cuenta (el objeto `fersDriveNative` tampoco se inyecta en otros
 * orígenes). Las peticiones de archivos se atienden en serie en un hilo de E/S; nada de lo que
 * llega (nombres, usuario, contenidos) se registra.
 */
// Solo existe si el WebView admite WEB_MESSAGE_LISTENER (ver AccountSession).
@SuppressLint("RequiresFeature")
@OptIn(ExperimentalCoroutinesApi::class)
class BridgeHandler(
    private val controller: AppController,
    private val accountId: String,
    private val origin: String,
) : WebViewCompat.WebMessageListener {

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main.immediate)
    private val io = Dispatchers.IO.limitedParallelism(1)
    private val random = SecureRandom()

    private class Save(
        val session: SaveSession,
        val target: SaveTarget,
        val mode: BridgeProtocol.SaveMode,
        val mime: String,
        /** La que lo empezó: si cambia mientras se guarda, el archivo no es de la nueva. */
        val owner: String?,
    ) {
        var lastActivity = SystemClock.elapsedRealtime()
    }

    private val saves = HashMap<String, Save>()
    private val limiter = RateLimiter()
    /** Peticiones de E/S en cola o en curso (solo hilo principal). */
    private var inFlight = 0
    /** Documento actual: un guardado empezado en otro documento no se registra. */
    @Volatile var generation = 0
        private set
    /** Inicio de sesión nativo de la cuenta (lo pone AccountSession). */
    var login: NativeLogin? = null

    init {
        // Guardados parados más de 5 minutos: fuera (sin esperar al siguiente save.begin).
        scope.launch(io) {
            while (true) {
                kotlinx.coroutines.delay(60_000)
                purgeIdle()
            }
        }
    }

    /** Proxy del documento actual tras `hello` (para eventos); null hasta entonces. */
    var proxy: JavaScriptReplyProxy? = null
        private set
    val ready: Boolean get() = proxy != null

    companion object {
        const val MAX_SAVES = 4
        const val SAVE_IDLE_MS = 5 * 60_000L
        const val MAX_IN_FLIGHT = 8
        const val SAVE_BEGIN_TIMEOUT_MS = 25_000L
        val FEATURES = listOf("save", "accounts", "session", "upload-activity", "incoming", "external-open", "update", "native-login", "native-account")
    }

    /** El documento cambió (navegación o recarga): el proxy anterior y las descargas ya no sirven. */
    fun onNewDocument() {
        generation++
        proxy = null
        controller.onBridgeLost(accountId)
        login?.onNewDocument()
        scope.launch(io) { abortAll() }
    }

    fun dispose() {
        proxy = null
        controller.onBridgeLost(accountId)
        scope.launch(io) { abortAll() }.invokeOnCompletion { scope.cancel() }
    }

    override fun onPostMessage(
        view: WebView,
        message: WebMessageCompat,
        sourceOrigin: Uri,
        isMainFrame: Boolean,
        replyProxy: JavaScriptReplyProxy,
    ) {
        if (!isMainFrame) return
        if (ServerUrl.originOf(sourceOrigin.toString()) != origin) return
        if (message.type != WebMessageCompat.TYPE_STRING) return
        val raw = message.data ?: return
        // Cola acotada: lo que pase del tope se rechaza sin leerlo entero.
        if (inFlight >= MAX_IN_FLIGHT) {
            BridgeProtocol.peekId(raw)?.let { replyProxy.postMessage(BridgeProtocol.error(it, "too_many_requests")) }
            return
        }
        inFlight++
        // Leer el JSON y decodificar el base64 fuera del hilo principal, en orden.
        scope.launch(io) {
            try {
                val response = when (val parsed = BridgeProtocol.parse(raw)) {
                    BridgeProtocol.Parsed.Drop -> null
                    is BridgeProtocol.Parsed.Error -> BridgeProtocol.error(parsed.id, parsed.code)
                    is BridgeProtocol.Parsed.Ok -> handle(parsed.request, replyProxy)
                }
                if (response != null) withContext(Dispatchers.Main) { replyProxy.postMessage(response) }
            } finally {
                withContext(Dispatchers.Main + kotlinx.coroutines.NonCancellable) { inFlight-- }
            }
        }
    }

    /** Atiende una petición (en el hilo de E/S en serie); devuelve la respuesta. */
    private suspend fun handle(req: Request, reply: JavaScriptReplyProxy): String = try {
        when (req) {
            is Request.Hello -> withContext(Dispatchers.Main) {
                proxy = reply
                controller.onBridgeReady(accountId)
                BridgeProtocol.ok(req.id, BridgeProtocol.helloResult(BuildConfig.VERSION_NAME, FEATURES))
            }
            is Request.AccountsOpen -> withContext(Dispatchers.Main) {
                if (!limiter.tryAcquire("accounts.open")) throw Rejected("rate_limited")
                controller.showSwitcher()
                BridgeProtocol.ok(req.id)
            }
            is Request.UpdateOpen -> withContext(Dispatchers.Main) {
                if (!limiter.tryAcquire("update.open")) throw Rejected("rate_limited")
                if (!controller.openUpdate()) throw Rejected("no_update")
                BridgeProtocol.ok(req.id)
            }
            is Request.SessionChanged -> withContext(Dispatchers.Main) {
                controller.onSessionChanged(accountId, req.signedIn, req.username, req.serverName)
                if (req.signedIn) login?.onSignedIn()
                BridgeProtocol.ok(req.id)
            }
            is Request.UploadActivity -> withContext(Dispatchers.Main) {
                controller.onUploadActivity(accountId, req.active, req.done, req.total)
                BridgeProtocol.ok(req.id)
            }
            is Request.ExternalOpen -> withContext(Dispatchers.Main) {
                if (!limiter.tryAcquire("external.open")) throw Rejected("rate_limited")
                if (!controller.openExternal(req.url)) throw Rejected("url_not_allowed")
                BridgeProtocol.ok(req.id)
            }
            is Request.LoginOpen -> withContext(Dispatchers.Main) {
                (login ?: throw Rejected("not_available")).open(req.expired)
                BridgeProtocol.ok(req.id)
            }
            is Request.AccountOpen -> withContext(Dispatchers.Main) {
                if (login?.openAccount(req.mode, req.token) != true) throw Rejected("not_available")
                BridgeProtocol.ok(req.id)
            }
            is Request.LoginClaim -> withContext(Dispatchers.Main) {
                val sealed = login?.claim(req.nonce, req.pk) ?: throw Rejected("no_handoff")
                BridgeProtocol.ok(req.id, JSONObject().put("sealed", encodeB64Url(sealed)))
            }
            is Request.LoginFinish -> withContext(Dispatchers.Main) {
                val done = login?.finish(req.nonce, req.ok) ?: false
                if (req.ok && !done) throw Rejected("no_handoff")
                BridgeProtocol.ok(req.id)
            }
            is Request.SaveBegin -> try {
                // Nada de diálogos aquí: si algo se atasca, se aborta antes de la caducidad de la web.
                kotlinx.coroutines.withTimeout(SAVE_BEGIN_TIMEOUT_MS) { saveBegin(req) }
            } catch (_: kotlinx.coroutines.TimeoutCancellationException) {
                throw Rejected("timeout")
            }
            else -> handleIo(req)
        }
    } catch (e: Rejected) {
        BridgeProtocol.error(req.id, e.code)
    } catch (e: kotlinx.coroutines.CancellationException) {
        throw e
    } catch (_: Exception) {
        BridgeProtocol.error(req.id, "internal_error")
    }

    private class Rejected(val code: String) : Exception(code)

    private suspend fun handleIo(req: Request): String = when (req) {
        is Request.SaveChunk -> {
            val s = saves[req.handle] ?: throw Rejected("unknown_handle")
            try {
                s.session.accept(req.seq, req.data)
            } catch (e: SaveSession.Rejected) {
                discard(req.handle)
                throw Rejected(e.code)
            } catch (_: IOException) {
                discard(req.handle)
                throw Rejected("write_failed")
            }
            s.lastActivity = SystemClock.elapsedRealtime()
            BridgeProtocol.ok(req.id)
        }
        is Request.SaveEnd -> saveEnd(req)
        is Request.SaveAbort -> {
            discard(req.handle)
            BridgeProtocol.ok(req.id)
        }
        is Request.IncomingDone -> {
            controller.incoming.releaseFor(accountId, req.batch)
            BridgeProtocol.ok(req.id)
        }
        is Request.IncomingRead -> try {
            val (bytes, eof) = controller.incoming.read(accountId, req.token, req.offset, req.length)
            BridgeProtocol.ok(req.id, JSONObject().put("dataB64", BridgeProtocol.encodeChunk(bytes)).put("eof", eof))
        } catch (e: IncomingShares.ReadError) {
            throw Rejected(e.code)
        }
        else -> throw Rejected("unknown_type")
    }

    @SuppressLint("NewApi")
    private suspend fun saveBegin(req: Request.SaveBegin): String {
        purgeIdle()
        if (controller.lock.locked.value) throw Rejected("locked")
        val gen = generation
        val owner = withContext(Dispatchers.Main) { controller.sessionOf(accountId) }
        if (saves.size >= MAX_SAVES) throw Rejected("too_many_saves")
        // Lo que ya tienen reservado los guardados en curso cuenta como ocupado.
        val reserved = saves.values.sumOf { it.session.declaredSize - it.session.written }
        val needed = req.size + reserved
        val ctx = controller.app
        val handle = ByteArray(16).also(random::nextBytes).joinToString("") { "%02x".format(it) }
        val target = when (req.mode) {
            BridgeProtocol.SaveMode.DOWNLOAD -> {
                if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q && !controller.hasLegacyStoragePermission()) {
                    // Android 8-9: el permiso se pide aparte (sin bloquear esta petición).
                    withContext(Dispatchers.Main) { controller.askLegacyStoragePermission() }
                    throw Rejected("permission_required")
                }
                @Suppress("DEPRECATION")
                if (!SaveTargets.hasSpace(Environment.getExternalStorageDirectory(), needed)) {
                    throw Rejected("insufficient_storage")
                }
                SaveTargets.download(ctx, req.name, req.mime)
            }
            else -> {
                if (!SaveTargets.hasSpace(ctx.cacheDir, needed)) throw Rejected("insufficient_storage")
                SaveTargets.cache(ctx, handle, req.name)
            }
        }
        val out = try {
            target.open()
        } catch (_: Exception) {
            target.abort()
            throw Rejected("write_failed")
        }
        if (gen != generation || saves.size >= MAX_SAVES) {
            try {
                out.close()
            } catch (_: Exception) {
            }
            target.abort()
            throw Rejected(if (gen != generation) "document_changed" else "too_many_saves")
        }
        saves[handle] = Save(SaveSession(handle, req.size, out), target, req.mode, req.mime, owner)
        return BridgeProtocol.ok(req.id, JSONObject().put("handle", handle))
    }

    private suspend fun saveEnd(req: Request.SaveEnd): String {
        val s = saves[req.handle] ?: throw Rejected("unknown_handle")
        val uri = try {
            s.session.finish()
            s.target.commit()
        } catch (e: SaveSession.Rejected) {
            discard(req.handle)
            throw Rejected(e.code)
        } catch (_: Exception) {
            discard(req.handle)
            throw Rejected("write_failed")
        }
        saves.remove(req.handle)
        val name = s.target.displayName
        withContext(Dispatchers.Main) { controller.onSaved(accountId, s.owner, s.mode, uri, name, s.mime, s.target::abort) }
        return BridgeProtocol.ok(req.id, JSONObject().put("ok", true))
    }

    private fun discard(handle: String) {
        val s = saves.remove(handle) ?: return
        s.session.close()
        s.target.abort()
    }

    private fun purgeIdle() {
        val now = SystemClock.elapsedRealtime()
        saves.filterValues { now - it.lastActivity > SAVE_IDLE_MS }.keys.toList().forEach(::discard)
    }

    private fun abortAll() {
        saves.keys.toList().forEach(::discard)
    }

    /** Envía un evento al documento actual (tras `hello`). */
    fun sendEvent(name: String, payload: JSONObject): Boolean {
        val p = proxy ?: return false
        p.postMessage(BridgeProtocol.event(name, payload))
        return true
    }
}
