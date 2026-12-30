package io.github.marcosalcaraz.fersdrive.ui

import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.SmallFloatingActionButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.produceState
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.Screen
import io.github.marcosalcaraz.fersdrive.explorer.Step
import kotlinx.coroutines.delay

@Composable
fun MainScreen(controller: AppController, onUnlock: () -> Unit) {
    val loaded by controller.loaded.collectAsState()
    val accounts by controller.accounts.collectAsState()
    val activeId by controller.activeId.collectAsState()
    val screen by controller.screen.collectAsState()
    val switcher by controller.switcherOpen.collectAsState()
    val locked by controller.lock.locked.collectAsState()
    val lockEvaluated by controller.lock.evaluated.collectAsState()
    val errors by controller.loadErrors.collectAsState()
    val ready by controller.bridgeReady.collectAsState()
    val logins by controller.logins.collectAsState()
    val poolVersion by controller.poolVersion.collectAsState()
    val fullscreen by controller.fullscreen.content.collectAsState()
    val explorers by controller.explorers.open.collectAsState()
    val visiting by controller.explorers.visiting.collectAsState()
    // Explorador nativo de la cuenta activa, si le toca a él y no a la web.
    val explorer = explorers[activeId]?.takeIf { activeId !in visiting && activeId !in logins }?.let { e ->
        val ui by e.ui.collectAsState()
        e.takeIf { ui.step != Step.ENDED }
    }

    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        if (!loaded) return@Surface
        val showWeb = accounts.isNotEmpty() && activeId != null && screen == Screen.WEB
        Box(Modifier.fillMaxSize()) {
            if (accounts.isNotEmpty() && activeId != null) {
                // El WebView se mantiene montado aunque haya otra pantalla encima (no se recarga).
                AndroidView(
                    factory = { ctx -> FrameLayout(ctx) },
                    update = { container ->
                        // Se vuelve a ejecutar al cambiar de cuenta o al recrear un WebView.
                        container.tag = "$activeId/$poolVersion"
                        val session = controller.activeSession()
                        val wv = session?.webView
                        if (wv != null && wv.parent !== container) {
                            (wv.parent as? android.view.ViewGroup)?.removeView(wv)
                            container.removeAllViews()
                            container.addView(wv)
                        }
                        // Con la pantalla de inicio de sesión encima, el lector de pantalla no llega a la web.
                        container.importantForAccessibility =
                            if (activeId in logins || fullscreen != null) View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
                            else View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
                        container.visibility = if (locked || !showWeb || explorer != null) View.INVISIBLE else View.VISIBLE
                    },
                    modifier = Modifier.fillMaxSize().safeDrawingPadding(),
                )
                val id = activeId!!
                if (showWeb && explorer == null && id in errors) {
                    Column(
                        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).padding(32.dp),
                        verticalArrangement = Arrangement.Center,
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(stringResource(R.string.load_error), textAlign = TextAlign.Center)
                        Button(onClick = { controller.reload(id) }, modifier = Modifier.padding(top = 16.dp)) {
                            Text(stringResource(R.string.retry))
                        }
                        Button(onClick = controller::showSwitcher, modifier = Modifier.padding(top = 8.dp)) {
                            Text(stringResource(R.string.accounts))
                        }
                    }
                }
                // Si la web del servidor no tiene el puente (versión antigua), un acceso nativo al selector.
                val waited by produceState(false, id, poolVersion, id in ready) {
                    value = false
                    delay(4000)
                    value = true
                }
                val showFab = showWeb && explorer == null && id !in ready && waited
                if (showFab && !locked) {
                    SmallFloatingActionButton(
                        onClick = controller::showSwitcher,
                        containerColor = Brand,
                        contentColor = BrandOn,
                        modifier = Modifier.align(Alignment.BottomStart).safeDrawingPadding().padding(12.dp),
                    ) { Text("⇄") }
                }
            }
            val login = activeId?.let(logins::get)
            if (login != null && showWeb && !locked && activeId !in errors) {
                key(activeId) { LoginScreen(controller, activeId!!, login) }
            }
            if (explorer != null && showWeb && !locked) key(explorer) { ExplorerScreen(controller, activeId!!, explorer) }
            fullscreen?.let { if (showWeb && !locked) FullscreenView(it) }
            // Bloqueada, nada de lo nativo queda debajo de la pantalla de bloqueo.
            if (locked) {
                // (sin pantallas)
            } else if (accounts.isEmpty() || screen == Screen.ADD_SERVER || activeId == null) {
                AddServerScreen(controller)
            } else if (screen == Screen.SETTINGS) {
                SettingsScreen(controller)
            } else if (screen == Screen.ACCOUNT) {
                val panels by controller.panels.open.collectAsState()
                val panel = panels[activeId]
                if (panel != null) key(panel) { AccountSettingsScreen(controller, activeId!!, panel) }
                // Se cerró la sesión o el explorador: manda lo que haya debajo.
                else LaunchedEffect(Unit) { controller.show(Screen.WEB) }
            }
            if (switcher && !locked) AccountSwitcher(controller)
            if (!locked) ShareTargetDialog(controller)
            if (locked && lockEvaluated) LockScreen(onUnlock)
            else if (locked) Box(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).consumeTouches())
        }
    }
}

/** Vídeo a pantalla completa, sin barras del sistema y con la pantalla encendida. */
@Composable
private fun FullscreenView(content: View) {
    val window = LocalActivity.current?.window
    DisposableEffect(window) {
        val bars = window?.let { WindowCompat.getInsetsController(it, it.decorView) }
        bars?.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars?.hide(WindowInsetsCompat.Type.systemBars())
        onDispose { bars?.show(WindowInsetsCompat.Type.systemBars()) }
    }
    key(content) {
        AndroidView(
            factory = { ctx ->
                FrameLayout(ctx).apply {
                    setBackgroundColor(android.graphics.Color.BLACK)
                    keepScreenOn = true
                    (content.parent as? ViewGroup)?.removeView(content)
                    addView(content, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
                }
            },
            onRelease = { it.removeAllViews() },
            modifier = Modifier.fillMaxSize(),
        )
    }
}

/** Ningún toque atraviesa la capa (lo que haya debajo no recibe nada). */
fun Modifier.consumeTouches(): Modifier = pointerInput(Unit) {
    awaitPointerEventScope {
        while (true) awaitPointerEvent(PointerEventPass.Main).changes.forEach { it.consume() }
    }
}

@Composable
fun LockScreen(onUnlock: () -> Unit) {
    LaunchedEffect(Unit) { onUnlock() }
    Column(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).consumeTouches().padding(32.dp),
        verticalArrangement = Arrangement.Center,
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        Text("🔒", style = MaterialTheme.typography.displayMedium)
        Text(stringResource(R.string.locked_title), style = MaterialTheme.typography.titleLarge, modifier = Modifier.padding(top = 16.dp))
        Button(onClick = onUnlock, modifier = Modifier.padding(top = 24.dp)) { Text(stringResource(R.string.unlock)) }
    }
}
