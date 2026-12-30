package io.github.marcosalcaraz.fersdrive

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.webkit.MimeTypeMap
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import androidx.activity.OnBackPressedCallback
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.biometric.BiometricPrompt
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.core.content.ContextCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.lifecycleScope
import androidx.lifecycle.repeatOnLifecycle
import io.github.marcosalcaraz.fersdrive.files.SaveTargets
import io.github.marcosalcaraz.fersdrive.lock.AppLock
import io.github.marcosalcaraz.fersdrive.login.LoginMode
import io.github.marcosalcaraz.fersdrive.upload.UploadService
import io.github.marcosalcaraz.fersdrive.ui.FersDriveTheme
import io.github.marcosalcaraz.fersdrive.ui.MainScreen
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

class MainActivity : AppCompatActivity(), ActivityHost {
    private val app get() = controller

    private var fileCallback: ValueCallback<Array<Uri>>? = null
    private val pickFiles = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { result ->
        val cb = fileCallback ?: return@registerForActivityResult
        fileCallback = null
        val data = result.data
        val uris = if (result.resultCode == RESULT_OK && data != null) {
            val clip = data.clipData
            if (clip != null) (0 until clip.itemCount).mapNotNull { clip.getItemAt(it).uri }
            else listOfNotNull(data.data)
        } else {
            emptyList()
        }
        cb.onReceiveValue(if (uris.isEmpty()) null else uris.toTypedArray())
    }

    private val uploadOne = registerForActivityResult(ActivityResultContracts.OpenDocument()) { app.onUploadsPicked(listOfNotNull(it)) }
    private val uploadMany = registerForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { app.onUploadsPicked(it) }
    private val uploadFolder = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { app.onUploadsPicked(listOfNotNull(it)) }

    private val createKit = registerForActivityResult(ActivityResultContracts.CreateDocument("text/plain")) {
        app.onKitDestination(it)
    }

    private var permissionResult: CompletableDeferred<Boolean>? = null
    private val askPermission = registerForActivityResult(ActivityResultContracts.RequestPermission()) {
        permissionResult?.complete(it)
        permissionResult = null
    }
    private val asked = HashSet<String>()
    private var authenticating = false

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        app.attachHost(this)
        app.pool.attach(this)
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                if (!app.handleBack()) finish()
            }
        })
        lifecycleScope.launch {
            repeatOnLifecycle(Lifecycle.State.STARTED) {
                combine(app.settingsState, app.logins, app.screen, app.secrets.shown) { s, logins, screen, _ ->
                    // Alta, configuración, recuperación y ajustes de la cuenta: claves y secretos a la vista.
                    s to (screen == Screen.ACCOUNT || logins.values.any { it.mode != LoginMode.LOGIN })
                }.collect { (s, secrets) ->
                    // Antes de Android 13 no hay forma de quitar solo la miniatura de Recientes:
                    // con el bloqueo activo se usa FLAG_SECURE (también impide capturas).
                    // `shown`, el de ahora: el que llega aquí puede ser anterior a abrirse la pantalla.
                    val secure = secrets || app.secrets.shown.value > 0 || app.secureWindow(s)
                    if (secure) window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
                    else window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
                    // Con el bloqueo activo, la miniatura de Recientes no enseña contenido.
                    if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(!s.flagSecure && !app.lock.enabled())
                }
            }
        }
        setContent {
            val settings by app.settingsState.collectAsState()
            FersDriveTheme(settings.theme) { MainScreen(app, ::authenticate) }
        }
        // Un intent de compartir solo se procesa una vez (no al recrear la actividad).
        // Desde Recientes, Android repite el intent original: no se vuelve a subir.
        val fromHistory = (intent?.flags ?: 0) and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0
        if (savedInstanceState == null && !fromHistory) intent?.let(app::handleShareIntent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        app.handleShareIntent(intent)
    }

    override fun onStart() {
        super.onStart()
        app.checkForUpdate()
        // En segundo plano pudo cambiar la sesión.
        app.explorers.ensure()
        UploadService.visible()
        app.explorers.resumed()
    }

    override fun onStop() {
        super.onStop()
        // Al girar la pantalla vuelve enseguida.
        if (!isChangingConfigurations) UploadService.hidden(this)
    }

    override fun onResume() {
        super.onResume()
        app.attachHost(this)
        // Archivos temporales de «Abrir con»/«Compartir» de hace más de 10 minutos.
        lifecycleScope.launch(Dispatchers.IO) { SaveTargets.purgeShared(this@MainActivity, 10 * 60_000L) }
    }

    override fun onDestroy() {
        app.pool.detach(this)
        app.detachHost(this)
        if (fileCallback != null) {
            fileCallback?.onReceiveValue(null)
            fileCallback = null
        }
        super.onDestroy()
    }

    private fun authenticate() {
        if (authenticating || !app.lock.locked.value || !app.lock.evaluated.value) return
        if (!AppLock.isAvailable(this)) {
            // Sin bloqueo en el dispositivo (p. ej. se quitó el PIN): no hay con qué bloquear.
            app.lock.unlock()
            return
        }
        authenticating = true
        val prompt = BiometricPrompt(
            this,
            ContextCompat.getMainExecutor(this),
            object : BiometricPrompt.AuthenticationCallback() {
                override fun onAuthenticationSucceeded(result: BiometricPrompt.AuthenticationResult) {
                    authenticating = false
                    app.lock.unlock()
                }

                override fun onAuthenticationError(errorCode: Int, errString: CharSequence) {
                    authenticating = false
                }
            },
        )
        val info = BiometricPrompt.PromptInfo.Builder()
            .setTitle(getString(R.string.unlock_title))
            .setSubtitle(getString(R.string.app_name))
            .setAllowedAuthenticators(AppLock.AUTHENTICATORS)
            .build()
        prompt.authenticate(info)
    }

    // --- ActivityHost ----------------------------------------------------------------------

    override fun launchFileChooser(
        callback: ValueCallback<Array<Uri>>,
        params: WebChromeClient.FileChooserParams,
    ): Boolean {
        fileCallback?.onReceiveValue(null)
        fileCallback = callback
        val mimes = params.acceptTypes.orEmpty().flatMap { it.split(',') }.map { it.trim().lowercase() }
            .mapNotNull { t ->
                when {
                    t.isEmpty() -> null
                    t.startsWith(".") -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(t.drop(1))
                    '/' in t -> t
                    else -> null
                }
            }.distinct()
        val intent = Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).apply {
            type = if (mimes.size == 1) mimes[0] else "*/*"
            if (mimes.size > 1) putExtra(Intent.EXTRA_MIME_TYPES, mimes.toTypedArray())
            putExtra(Intent.EXTRA_ALLOW_MULTIPLE, params.mode == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE)
        }
        return try {
            pickFiles.launch(intent)
            true
        } catch (_: ActivityNotFoundException) {
            fileCallback = null
            false
        } catch (_: IllegalStateException) {
            fileCallback = null
            false
        }
    }

    override fun pickUploads(folder: Boolean, multiple: Boolean): Boolean = try {
        if (folder) uploadFolder.launch(null)
        else (if (multiple) uploadMany else uploadOne).launch(arrayOf("*/*"))
        true
    } catch (_: ActivityNotFoundException) {
        false
    } catch (_: IllegalStateException) {
        false
    }

    override fun createTextDocument(name: String): Boolean = try {
        createKit.launch(name)
        true
    } catch (_: ActivityNotFoundException) {
        false
    } catch (_: IllegalStateException) {
        false
    }

    override suspend fun requestPermission(permission: String): Boolean {
        if (permission == Manifest.permission.POST_NOTIFICATIONS && Build.VERSION.SDK_INT < 33) return true
        if (permission == Manifest.permission.WRITE_EXTERNAL_STORAGE && Build.VERSION.SDK_INT >= 29) return true
        if (ContextCompat.checkSelfPermission(this, permission) == PackageManager.PERMISSION_GRANTED) return true
        if (!lifecycle.currentState.isAtLeast(Lifecycle.State.RESUMED)) return false
        // Las notificaciones se piden una vez por proceso; el resto, cada vez que hace falta.
        if (permission == Manifest.permission.POST_NOTIFICATIONS && !asked.add(permission)) return false
        permissionResult?.complete(false)
        val deferred = CompletableDeferred<Boolean>()
        permissionResult = deferred
        askPermission.launch(permission)
        return deferred.await()
    }

    override fun protectWindow() = window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)

    /** Sin el foco, Android no deja mirar el portapapeles. */
    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) app.clipboard.onFocus()
    }

    override fun startActivitySafely(intent: Intent): Boolean = try {
        startActivity(intent)
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}
