package io.github.marcosalcaraz.fersdrive.ui

import android.app.Activity
import android.content.ClipData
import android.content.pm.ActivityInfo
import android.view.SurfaceView
import android.view.accessibility.AccessibilityManager
import androidx.activity.compose.LocalActivity
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.gestures.calculateCentroid
import androidx.compose.foundation.gestures.calculatePan
import androidx.compose.foundation.gestures.calculateZoom
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.wrapContentWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Slider
import androidx.compose.material3.SliderDefaults
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.PointerEventPass
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.input.pointer.positionChanged
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.platform.toClipEntry
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.CustomAccessibilityAction
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.customActions
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.semantics.stateDescription
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.LifecycleEventObserver
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.explorer.PdfPages
import io.github.marcosalcaraz.fersdrive.explorer.Picture
import io.github.marcosalcaraz.fersdrive.explorer.Row as FileRow
import io.github.marcosalcaraz.fersdrive.explorer.Shown
import io.github.marcosalcaraz.fersdrive.explorer.TextBlock
import io.github.marcosalcaraz.fersdrive.explorer.TextDoc
import io.github.marcosalcaraz.fersdrive.explorer.TokenKind
import io.github.marcosalcaraz.fersdrive.explorer.Viewer
import io.github.marcosalcaraz.fersdrive.explorer.ViewerUi
import io.github.marcosalcaraz.fersdrive.files.ThumbDecoder
import io.github.marcosalcaraz.fersdrive.viewer.BitmapPicture
import io.github.marcosalcaraz.fersdrive.viewer.MediaPlayback
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.abs

private const val HIDE_MS = 3000L
private const val SPOKEN_MS = 15_000L

/** Siempre oscuro, como los visores de fotos, sea cual sea el tema. */
@Composable
internal fun ViewerScreen(actions: Actions, viewer: Viewer, edit: EditState) = FersDriveColors(dark = true) {
    val ui by viewer.ui.collectAsState()
    val thumbs by actions.explorer.thumbs.collectAsState()
    val pager = rememberPagerState(ui.index) { ui.items.size }
    var zoomed by remember { mutableStateOf(false) }
    LaunchedEffect(pager) { snapshotFlow { pager.settledPage }.collect(viewer::show) }
    // Si desaparece el que se veía, el visor ya pasó a otro.
    LaunchedEffect(ui.items) { if (pager.settledPage != ui.index) pager.scrollToPage(ui.index) }
    LaunchedEffect(ui.row.id) { zoomed = false }
    SystemBars(ui.fullscreen)
    Surface(Modifier.fillMaxSize(), color = Color.Black, contentColor = Color.White) {
        Column(if (ui.fullscreen) Modifier.fillMaxSize() else Modifier.fillMaxSize().safeDrawingPadding()) {
            if (!ui.fullscreen) TopBar(actions, viewer, ui.row, edit)
            HorizontalPager(
                pager,
                Modifier.weight(1f).fillMaxWidth(),
                key = { ui.items.getOrNull(it)?.key ?: it },
                userScrollEnabled = !zoomed,
            ) { page ->
                val row = ui.items.getOrNull(page) ?: return@HorizontalPager
                Box(Modifier.fillMaxSize().clipToBounds(), Alignment.Center) {
                    if (page == ui.index) Content(actions, viewer, ui) { zoomed = it }
                    else Poster(thumbs[row.metaKey]?.image, row)
                }
            }
            if (!ui.fullscreen) {
                ChangeBar(actions)
                SharingBar(actions)
                Transfers(actions)
            }
        }
    }
}

@Composable
private fun TopBar(actions: Actions, viewer: Viewer, row: FileRow, edit: EditState) {
    var menu by remember(row.id) { mutableStateOf(false) }
    Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        IconAction(R.drawable.ic_arrow_left, R.string.viewer_back, viewer::close)
        // Al pasar a otro, el lector de pantalla dice cuál es.
        val version = viewer.version
        Text(
            if (version == null) nameText(row.name) else stringResource(R.string.viewer_version_title, nameText(row.name), rememberDates().long(version.at)),
            Modifier.weight(1f).padding(horizontal = 4.dp).semantics {
                heading()
                liveRegion = LiveRegionMode.Polite
            },
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.titleMedium,
        )
        // De una versión concreta, solo lo que es suyo.
        val current by viewer.current.collectAsState()
        if (version == null) More(actions, row, edit, menu, viewing = true) { menu = it }
        else {
            IconAction(R.drawable.ic_download, R.string.details_version_download) { actions.save(row, SaveMode.DOWNLOAD, version.id) }
            if (restorable(row, current)) IconAction(R.drawable.ic_history, R.string.details_version_restore) { edit.version = VersionQuestion(row.id, version, delete = false) }
        }
    }
}

/** Iconos claros sobre el fondo negro, y sin barras a pantalla completa. */
@Composable
private fun SystemBars(hidden: Boolean) {
    val window = LocalActivity.current?.window ?: return
    val bars = remember(window) { WindowCompat.getInsetsController(window, window.decorView) }
    DisposableEffect(bars) {
        val status = bars.isAppearanceLightStatusBars
        val navigation = bars.isAppearanceLightNavigationBars
        bars.isAppearanceLightStatusBars = false
        bars.isAppearanceLightNavigationBars = false
        onDispose {
            bars.isAppearanceLightStatusBars = status
            bars.isAppearanceLightNavigationBars = navigation
        }
    }
    if (hidden) DisposableEffect(bars) {
        bars.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        bars.hide(WindowInsetsCompat.Type.systemBars())
        onDispose { bars.show(WindowInsetsCompat.Type.systemBars()) }
    }
}

@Composable
private fun Content(actions: Actions, viewer: Viewer, ui: ViewerUi, onZoom: (Boolean) -> Unit) = when (val s = ui.shown) {
    Shown.Loading -> {
        val thumbs by actions.explorer.thumbs.collectAsState()
        ui.poster?.let { Still(it) } ?: Poster(thumbs[ui.row.metaKey]?.image, ui.row)
        val text = stringResource(R.string.loading)
        CircularProgressIndicator(Modifier.semantics { contentDescription = text }, color = Color.White)
    }
    is Shown.Image -> Column {
        Box(Modifier.weight(1f)) { Photo(s.picture, nameText(ui.row.name), onZoom) { viewer.setFullscreen(!ui.fullscreen) } }
        if (s.reduced && !ui.fullscreen) Caption(R.string.viewer_reduced)
    }
    is Shown.Pdf -> Pages(viewer, s.pages, onZoom) { viewer.setFullscreen(!ui.fullscreen) }
    is Shown.Text -> TextView(s.doc)
    is Shown.Media -> Player(actions, viewer, s.playback as MediaPlayback, s.video, ui)
    is Shown.None -> None(actions, viewer, ui, s)
}

@Composable
private fun Caption(text: Int) = Text(
    stringResource(text),
    Modifier.fillMaxWidth().padding(16.dp).semantics { liveRegion = LiveRegionMode.Polite },
    textAlign = TextAlign.Center,
    style = MaterialTheme.typography.bodySmall,
)

/** Mientras no hay nada mejor: la miniatura que ya enseñaba la lista, o el icono. */
@Composable
private fun Poster(thumb: ByteArray?, row: FileRow) {
    val image by produceState<ImageBitmap?>(null, thumb) {
        value = thumb?.let { ThumbDecoder.decode(it)?.asImageBitmap() }
    }
    image?.let { Image(it, null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit) } ?: KindIcon(row.kind, 96, dark = true)
}

@Composable
private fun Still(picture: Picture) =
    Image((picture as BitmapPicture).bitmap.asImageBitmap(), null, Modifier.fillMaxSize(), contentScale = ContentScale.Fit)

/** Lo que no se puede ver aquí, con lo que sí se puede hacer. */
@Composable
private fun None(actions: Actions, viewer: Viewer, ui: ViewerUi, none: Shown.None) {
    val dates = rememberDates()
    val row = ui.row
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(32.dp),
        Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        Alignment.CenterHorizontally,
    ) {
        KindIcon(row.kind, 96, dark = true)
        Text(nameText(row.name), style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        (ui.size ?: row.size)?.let { Text(dates.bytes(it), style = MaterialTheme.typography.bodyMedium) }
        Text(
            when (none.code) {
                "type" -> stringResource(R.string.viewer_type)
                "size" -> stringResource(R.string.viewer_size)
                "unsupported" -> stringResource(R.string.viewer_unsupported)
                "password" -> stringResource(R.string.viewer_password)
                "undecodable", "gone" -> stringResource(R.string.viewer_undecodable)
                "timeout" -> stringResource(R.string.viewer_timeout)
                "network" -> stringResource(R.string.viewer_offline)
                else -> transferError(none.code)
            },
            Modifier.semantics { liveRegion = LiveRegionMode.Polite },
            textAlign = TextAlign.Center,
        )
        if (none.retry) Button(viewer::retry) { Text(stringResource(R.string.retry)) }
        if (none.code != "network") {
            TextButton({ actions.save(row, SaveMode.DOWNLOAD, viewer.version?.id) }) { Text(stringResource(R.string.explorer_action_download)) }
            TextButton({ actions.save(row, SaveMode.OPEN, viewer.version?.id) }) { Text(stringResource(R.string.explorer_action_open_with)) }
            if (viewer.version == null) TextButton({ actions.webItem(row, select = false) }) { Text(stringResource(R.string.viewer_web)) }
        }
    }
}

// --- Fotos ---------------------------------------------------------------------------------

@Composable
private fun Photo(picture: Picture, name: String, onZoom: (Boolean) -> Unit, onTap: () -> Unit) {
    val p = picture as BitmapPicture
    val zoom = remember { Zoom() }
    val tap by rememberUpdatedState(onTap)
    LaunchedEffect(zoom) { snapshotFlow { zoom.zoomed }.collect { onZoom(it) } }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    if (p.animated) LaunchedEffect(p) { lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) { p.play() } }
    val closer = stringResource(R.string.viewer_zoom_in)
    val farther = stringResource(R.string.viewer_zoom_out)
    val controls = stringResource(R.string.viewer_controls)
    Image(
        p.bitmap.asImageBitmap(),
        name,
        Modifier.fillMaxSize()
            .onSizeChanged { zoom.measure(it.width, it.height, p.width.toFloat() / p.height) }
            .semantics {
                onClick(controls) {
                    tap()
                    true
                }
                customActions = listOf(
                    CustomAccessibilityAction(closer) {
                        zoom.step(true)
                        true
                    },
                    CustomAccessibilityAction(farther) {
                        zoom.step(false)
                        true
                    },
                )
            }
            .pointerInput(zoom) { detectTapGestures(onDoubleTap = { zoom.toggle(it.x, it.y) }, onTap = { tap() }) }
            .pointerInput(zoom) {
                awaitEachGesture {
                    awaitFirstDown(requireUnconsumed = false)
                    var moved = 0f
                    do {
                        val event = awaitPointerEvent()
                        val fingers = event.changes.count { it.pressed }
                        if (fingers > 1 || zoom.zoomed) {
                            val pan = event.calculatePan()
                            val at = event.calculateCentroid(useCurrent = false)
                            moved += pan.getDistance()
                            if (fingers > 1 && at.x.isFinite() && at.y.isFinite()) zoom.by(event.calculateZoom(), at.x, at.y)
                            // Con un dedo, un toque que tiembla sigue siendo un toque.
                            if (fingers > 1 || moved > viewConfiguration.touchSlop) {
                                zoom.move(pan.x, pan.y)
                                event.changes.forEach { if (it.positionChanged()) it.consume() }
                            }
                        }
                    } while (event.changes.any { it.pressed })
                }
            }
            .graphicsLayer {
                scaleX = zoom.scale
                scaleY = zoom.scale
                translationX = zoom.x
                translationY = zoom.y
            },
        contentScale = ContentScale.Fit,
    )
}

// --- PDF -----------------------------------------------------------------------------------

@Composable
private fun Pages(viewer: Viewer, pages: PdfPages, onZoom: (Boolean) -> Unit, onTap: () -> Unit) {
    val zoom = remember(pages) { PageZoom() }
    val list = rememberLazyListState()
    val tap by rememberUpdatedState(onTap)
    LaunchedEffect(zoom) { snapshotFlow { zoom.zoomed }.collect { onZoom(it) } }
    val closer = stringResource(R.string.viewer_zoom_in)
    val farther = stringResource(R.string.viewer_zoom_out)
    BoxWithConstraints(Modifier.fillMaxSize()) {
        val width = constraints.maxWidth
        val height = constraints.maxHeight

        /** La página bajo ([x], [y]) se queda ahí. */
        fun scale(by: Float, x: Float, y: Float) {
            val item = list.layoutInfo.visibleItemsInfo.let { all -> all.firstOrNull { it.offset + it.size > y } ?: all.lastOrNull() } ?: return
            val k = zoom.by(by, x, width.toFloat())
            if (k != 1f) list.requestScrollToItem(item.index, ((y - item.offset) * k - y).toInt())
        }
        // Se pinta con el tamaño en el que se queda, no con cada paso del gesto.
        val sharp by produceState(1f, zoom.scale) {
            delay(200)
            value = zoom.scale
        }
        LazyColumn(
            Modifier.fillMaxSize()
                .semantics {
                    customActions = listOf(
                        CustomAccessibilityAction(closer) {
                            scale(2f, width / 2f, height / 2f)
                            true
                        },
                        CustomAccessibilityAction(farther) {
                            scale(0.5f, width / 2f, height / 2f)
                            true
                        },
                    )
                }
                .pointerInput(pages, width, height) {
                    detectTapGestures(
                        onDoubleTap = { scale(if (zoom.zoomed) 1 / zoom.scale else 2.5f, it.x, it.y) },
                        onTap = { tap() },
                    )
                }
                .pointerInput(pages, width, height) {
                    awaitEachGesture {
                        awaitFirstDown(requireUnconsumed = false, pass = PointerEventPass.Initial)
                        var moved = 0f
                        do {
                            // Antes que la lista, que con dos dedos no debe desplazarse por su cuenta.
                            val event = awaitPointerEvent(PointerEventPass.Initial)
                            val pan = event.calculatePan()
                            if (event.changes.count { it.pressed } > 1) {
                                val at = event.calculateCentroid(useCurrent = false)
                                if (at.x.isFinite() && at.y.isFinite()) scale(event.calculateZoom(), at.x, at.y)
                                zoom.move(pan.x, width.toFloat())
                                list.dispatchRawDelta(-pan.y)
                                event.changes.forEach { it.consume() }
                            } else if (zoom.zoomed) {
                                // Lo vertical es de la lista, con su inercia.
                                moved += abs(pan.x)
                                if (moved > viewConfiguration.touchSlop) zoom.move(pan.x, width.toFloat())
                            }
                        } while (event.changes.any { it.pressed })
                    }
                },
            state = list,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            items(pages.count) { i -> Page(viewer, pages, i, zoom, width, sharp) }
        }
    }
}

@Composable
private fun Page(viewer: Viewer, pages: PdfPages, index: Int, zoom: PageZoom, width: Int, sharp: Float) {
    val label = stringResource(R.string.viewer_page, index + 1, pages.count)
    var picture by remember(pages, index) { mutableStateOf<Picture?>(null) }
    LaunchedEffect(pages, index, width, sharp) { viewer.page(pages, index, (width * sharp).toInt())?.let { picture = it } }
    val ratio = picture?.let { it.width.toFloat() / it.height } ?: pages.ratio
    val density = LocalDensity.current
    Box(
        Modifier.fillMaxWidth().wrapContentWidth(Alignment.Start, unbounded = true)
            .offset { IntOffset(-zoom.x.toInt(), 0) }
            .width(with(density) { (width * zoom.scale).toDp() })
            // Una página absurdamente alargada no puede pedir una altura imposible.
            .aspectRatio(ratio.coerceIn(0.05f, 20f))
            .background(Color.White).semantics { contentDescription = label },
        Alignment.Center,
    ) {
        picture?.let { Image((it as BitmapPicture).bitmap.asImageBitmap(), null, Modifier.fillMaxSize()) }
            ?: CircularProgressIndicator(color = Color.Gray)
    }
}

// --- Texto ---------------------------------------------------------------------------------

private const val COPY_MAX = 250_000

@Composable
private fun TextView(doc: TextDoc) {
    if (doc.blocks.isEmpty()) return Text(stringResource(R.string.viewer_empty))
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    val style = MaterialTheme.typography.bodyMedium.let { if (doc.code) it.copy(fontFamily = FontFamily.Monospace) else it }
    Column(Modifier.fillMaxSize()) {
        // Más no cabe en el portapapeles, que pasa por Binder.
        if (doc.length <= COPY_MAX) TextButton(
            { scope.launch { clipboard.setClipEntry(ClipData.newPlainText("", doc.all()).toClipEntry()) } },
            Modifier.align(Alignment.End).heightIn(min = 48.dp),
        ) { Text(stringResource(R.string.viewer_copy_all)) }
        SelectionContainer(Modifier.weight(1f)) {
            LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp)) {
                items(doc.blocks) { block -> Text(remember(block) { colored(block) }, Modifier.fillMaxWidth(), style = style) }
            }
        }
    }
}

private fun colored(b: TextBlock): AnnotatedString {
    // El salto entre bloques ya lo pone la lista.
    val text = b.text.removeSuffix("\n")
    return AnnotatedString(
        text,
        b.tokens.filter { it.from < text.length }.map {
            val color = when (it.kind) {
                TokenKind.COMMENT -> Color(0xFF94A3B8)
                TokenKind.STRING -> Color(0xFF86EFAC)
                TokenKind.NUMBER -> Color(0xFFFDBA74)
                TokenKind.KEYWORD -> Color(0xFFC4B5FD)
            }
            AnnotatedString.Range(SpanStyle(color = color), it.from, minOf(it.to, text.length))
        },
    )
}

// --- Vídeo y audio -------------------------------------------------------------------------

@Composable
private fun Player(actions: Actions, viewer: Viewer, playback: MediaPlayback, video: Boolean, ui: ViewerUi) {
    val media by playback.ui.collectAsState()
    val settings by actions.controller.settingsState.collectAsState()
    val activity = LocalActivity.current
    val context = LocalContext.current
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    DisposableEffect(playback, lifecycle) {
        val observer = LifecycleEventObserver { _, e ->
            if (e == Lifecycle.Event.ON_START) playback.shown()
            // Al girar vuelve enseguida.
            else if (e == Lifecycle.Event.ON_STOP && activity?.isChangingConfigurations != true) playback.pause()
        }
        lifecycle.addObserver(observer)
        onDispose {
            lifecycle.removeObserver(observer)
            if (activity?.isChangingConfigurations != true) playback.pause()
        }
    }
    val details by actions.explorer.details.collectAsState()
    // Tapado por los detalles no sigue sonando.
    if (viewer.version == null) LaunchedEffect(details) { if (details != null) playback.pause() }
    if (media.playing && video) KeepScreenOn()
    val picture = video && !media.soundOnly
    if (ui.fullscreen && picture && media.ratio > 1.2f && activity != null) Landscape(activity)

    var controls by remember { mutableStateOf(true) }
    var touched by remember { mutableIntStateOf(0) }
    val reader = remember(context) { context.getSystemService(AccessibilityManager::class.java) }
    LaunchedEffect(controls, touched, media.playing, picture) {
        if (!controls || !media.playing || !picture || reader.isTouchExplorationEnabled) return@LaunchedEffect
        delay(HIDE_MS)
        controls = false
    }
    val toggle = stringResource(R.string.viewer_controls)
    Box(
        Modifier.fillMaxSize()
            .semantics {
                onClick(toggle) {
                    controls = !controls
                    true
                }
            }
            .pointerInput(Unit) { detectTapGestures { controls = !controls } },
        Alignment.Center,
    ) {
        if (picture) {
            // La superficie del vídeo va aparte de la ventana: también ella rechaza capturas.
            key(actions.controller.secureWindow(settings)) {
                val secure = actions.controller.secureWindow(settings)
                AndroidView(
                    factory = { SurfaceView(it).apply { setSecure(secure) }.also(playback::attach) },
                    onRelease = playback::detach,
                    modifier = if (media.ratio > 0) Modifier.aspectRatio(media.ratio.coerceIn(0.05f, 20f)) else Modifier.fillMaxSize(),
                )
            }
            if (!media.ready) ui.poster?.let { Still(it) }
        } else {
            ui.poster?.let { Still(it) } ?: KindIcon(ui.row.kind, 96, dark = true)
        }
        if (media.waiting) {
            val text = stringResource(R.string.loading)
            CircularProgressIndicator(Modifier.semantics { contentDescription = text }, color = Color.White)
        }
        if (controls || !picture) Column(Modifier.align(Alignment.BottomCenter).fillMaxWidth().background(Color.Black.copy(alpha = 0.6f))) {
            if (media.soundOnly) Caption(R.string.viewer_sound_only)
            Controls(playback, picture, ui.fullscreen, { touched++ }) { viewer.setFullscreen(!ui.fullscreen) }
        }
    }
}

@Suppress("DEPRECATION") // Slider sin SliderState: la posición ya la lleva el reproductor.
@Composable
private fun Controls(playback: MediaPlayback, picture: Boolean, fullscreen: Boolean, onTouch: () -> Unit, onFullscreen: () -> Unit) {
    val media by playback.ui.collectAsState()
    var position by remember { mutableLongStateOf(playback.position) }
    var dragged by remember { mutableStateOf<Float?>(null) }
    LaunchedEffect(playback) {
        while (true) {
            position = playback.position
            delay(250)
        }
    }
    val now = dragged?.toLong() ?: position
    // El lector de pantalla dice cada cambio: mientras suena, solo de vez en cuando.
    val spoken = remember(media.playing, dragged, position / SPOKEN_MS) { now }
    val time = stringResource(R.string.viewer_time, clock(spoken), clock(media.duration))
    val label = stringResource(R.string.viewer_position)
    Row(Modifier.fillMaxWidth().padding(horizontal = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        IconAction(if (media.playing) R.drawable.ic_pause else R.drawable.ic_play, if (media.playing) R.string.viewer_pause else R.string.viewer_play) {
            onTouch()
            if (media.playing) playback.pause() else playback.play()
        }
        Slider(
            value = now.toFloat().coerceIn(0f, maxOf(1f, media.duration.toFloat())),
            onValueChange = {
                onTouch()
                dragged = it
            },
            onValueChangeFinished = {
                dragged?.let { playback.seek(it.toLong()) }
                position = playback.position
                dragged = null
            },
            valueRange = 0f..maxOf(1f, media.duration.toFloat()),
            enabled = media.duration > 0,
            colors = SliderDefaults.colors(thumbColor = Color.White, activeTrackColor = Color.White, inactiveTrackColor = Color.Gray),
            modifier = Modifier.weight(1f).height(48.dp).semantics {
                contentDescription = label
                stateDescription = time
            },
        )
        Text(if (media.duration > 0) "${clock(now)} / ${clock(media.duration)}" else clock(now), Modifier.padding(horizontal = 8.dp), style = MaterialTheme.typography.bodySmall)
        if (picture) IconAction(
            if (fullscreen) R.drawable.ic_minimize else R.drawable.ic_maximize,
            if (fullscreen) R.string.viewer_fullscreen_exit else R.string.viewer_fullscreen,
            onFullscreen,
        )
    }
}

/** 1:02:03, o 2:03. */
internal fun clock(ms: Long): String {
    val s = maxOf(0, ms) / 1000
    fun two(v: Long) = v.toString().padStart(2, '0')
    return if (s >= 3600) "${s / 3600}:${two(s / 60 % 60)}:${two(s % 60)}" else "${s / 60}:${two(s % 60)}"
}

@Composable
private fun KeepScreenOn() {
    val view = LocalView.current
    DisposableEffect(view) {
        view.keepScreenOn = true
        onDispose { view.keepScreenOn = false }
    }
}

@Composable
private fun Landscape(activity: Activity) = DisposableEffect(activity) {
    activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
    onDispose { if (!activity.isChangingConfigurations) activity.requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED }
}
