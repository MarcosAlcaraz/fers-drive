package io.github.marcosalcaraz.fersdrive.ui

import androidx.activity.compose.BackHandler
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LocalLifecycleOwner
import androidx.lifecycle.repeatOnLifecycle
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.explorer.Explorer
import io.github.marcosalcaraz.fersdrive.explorer.ExplorerUi
import io.github.marcosalcaraz.fersdrive.explorer.FileKind
import io.github.marcosalcaraz.fersdrive.explorer.FileMeta
import io.github.marcosalcaraz.fersdrive.explorer.FolderState
import io.github.marcosalcaraz.fersdrive.explorer.Gathered
import io.github.marcosalcaraz.fersdrive.explorer.NodeName
import io.github.marcosalcaraz.fersdrive.explorer.Row as FileRow
import io.github.marcosalcaraz.fersdrive.explorer.SortKey
import io.github.marcosalcaraz.fersdrive.explorer.Step
import io.github.marcosalcaraz.fersdrive.explorer.Transfer
import io.github.marcosalcaraz.fersdrive.explorer.Watch
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.launch

private const val REFRESH_MS = 60_000L

/** Lo que hace la pantalla con la app: ir a la web, guardar y recordar la vista. */
internal class Actions(val controller: AppController, val accountId: String, val explorer: Explorer) {
    fun web(path: String) = controller.explorers.openInWeb(accountId, path)

    private fun folderPath(): String {
        val folder = explorer.ui.value.folder
        return if (explorer.isRoot || folder == null) "/" else "/folders/$folder"
    }

    fun webFolder() = web(folderPath())

    /** La web abre el archivo ([select] = false) o solo lo selecciona, con sus acciones. */
    fun webItem(row: FileRow, select: Boolean) = web("${folderPath()}#${if (select) "select" else "item"}=${row.id}")

    /** Un cambio que hay que terminar allí. */
    fun webChange(item: Id?) = if (item == null) webFolder() else web("${folderPath()}#select=$item")

    fun open(row: FileRow) = when {
        // Recibido sin aceptar: solo la web tiene cómo abrirlo.
        row.name == NodeName.Sealed -> webItem(row, select = true)
        row.folder -> explorer.openFolder(row.id)
        else -> webItem(row, select = false)
    }

    fun trash(rows: List<FileRow>) = explorer.changes.trash(rows.map { it.id }, (rows.singleOrNull()?.name as? NodeName.Known)?.name)

    fun pick(folder: Boolean, multiple: Boolean, add: ((Watch) -> Gathered) -> Unit) = controller.pickUploads(accountId, explorer, folder, multiple, add)

    fun save(row: FileRow, mode: SaveMode) {
        (row.name as? NodeName.Known)?.let { explorer.save(row.id, it.name, mode) }
    }
}

@Composable
fun ExplorerScreen(controller: AppController, accountId: String, explorer: Explorer) {
    val ui by explorer.ui.collectAsState()
    val actions = remember(explorer) { Actions(controller, accountId, explorer) }
    val lifecycle = LocalLifecycleOwner.current.lifecycle
    LaunchedEffect(explorer) {
        lifecycle.repeatOnLifecycle(Lifecycle.State.STARTED) {
            while (true) {
                explorer.refresh()
                delay(REFRESH_MS)
            }
        }
    }
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
        when (ui.step) {
            Step.READY -> Drive(actions, ui)
            Step.UNLOCK -> Unlock(actions, ui)
            Step.FAILED -> Failed(actions, ui)
            Step.OPENING -> Box(Modifier.fillMaxSize(), Alignment.Center) { Working(R.string.login_opening) }
            Step.ENDED -> Unit
        }
    }
}

// --- Abrir y desbloquear -------------------------------------------------------------------

@Composable
private fun Unlock(actions: Actions, ui: ExplorerUi) {
    // Solo vive aquí: no se guarda con el estado de la actividad.
    var password by remember { mutableStateOf("") }
    val submit = { actions.explorer.unlock(password) }
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(stringResource(R.string.explorer_unlock_title), Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
        actions.controller.account(actions.accountId)?.let {
            Text(listOfNotNull(it.username, accountTitle(it)).distinct().joinToString(" · "), style = MaterialTheme.typography.bodyMedium)
        }
        Text(stringResource(R.string.explorer_unlock_help))
        OutlinedTextField(
            value = password,
            onValueChange = { password = it },
            label = { Text(stringResource(R.string.login_password)) },
            singleLine = true,
            enabled = !ui.busy,
            visualTransformation = PasswordVisualTransformation(),
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { submit() }),
            modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.Password },
        )
        if (ui.busy) Working(R.string.login_working)
        else Button(onClick = submit, enabled = password.isNotEmpty()) { Text(stringResource(R.string.explorer_unlock)) }
        ui.error?.let { OpenError(it) }
        if (!ui.busy) TextButton(onClick = { actions.web("/") }) { Text(stringResource(R.string.explorer_use_web)) }
    }
}

@Composable
private fun Failed(actions: Actions, ui: ExplorerUi) {
    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        ui.error?.let { OpenError(it) }
        if (ui.error?.code != "too_many_nodes") {
            Button(onClick = actions.explorer::refresh) { Text(stringResource(R.string.retry)) }
        }
        TextButton(onClick = { actions.web("/") }) { Text(stringResource(R.string.explorer_use_web)) }
        TextButton(onClick = actions.controller::showSwitcher) { Text(stringResource(R.string.accounts)) }
    }
}

@Composable
private fun OpenError(e: LoginError) {
    val own = when (e.code) {
        "wrong_password" -> R.string.explorer_wrong_password
        "too_many_nodes" -> R.string.explorer_too_many
        else -> return ErrorLine(e)
    }
    Text(
        stringResource(own),
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

// --- Mi unidad -----------------------------------------------------------------------------

@Composable
private fun Drive(actions: Actions, ui: ExplorerUi) {
    val drawer = rememberDrawerState(DrawerValue.Closed)
    val scope = rememberCoroutineScope()
    val close = { scope.launch { drawer.close() } }
    val selection by actions.explorer.selection.collectAsState()
    val selected = remember(ui.rows, selection) { ui.rows.filter { it.id in selection } }
    val edit = remember(actions) { EditState() }
    BackHandler(selection.isNotEmpty()) { actions.explorer.select(emptySet()) }
    BackHandler(drawer.isOpen) { close() }
    ModalNavigationDrawer(
        drawerState = drawer,
        gesturesEnabled = drawer.isOpen,
        drawerContent = {
            ModalDrawerSheet {
                Column(Modifier.verticalScroll(rememberScrollState()).padding(12.dp)) {
                    DrawerItem(R.drawable.ic_hard_drive, R.string.root_name, selected = true) {
                        close()
                        actions.explorer.openRoot()
                    }
                    listOf(
                        Triple(R.drawable.ic_users, R.string.explorer_shared_with_me, "/shared"),
                        Triple(R.drawable.ic_clock, R.string.explorer_recent, "/recent"),
                        Triple(R.drawable.ic_star, R.string.explorer_starred, "/starred"),
                        Triple(R.drawable.ic_trash_2, R.string.explorer_trash, "/trash"),
                        Triple(R.drawable.ic_settings, R.string.explorer_account_settings, "/settings"),
                    ).forEach { (icon, label, path) ->
                        DrawerItem(icon, label, web = true) {
                            close()
                            actions.web(path)
                        }
                    }
                }
            }
        },
    ) {
        Box(Modifier.fillMaxSize().safeDrawingPadding()) {
            Column(Modifier.fillMaxSize()) {
                if (selected.isEmpty()) Header(actions, ui) { scope.launch { drawer.open() } }
                else SelectionBar(actions, selected, edit)
                Banners(actions, ui)
                Box(Modifier.weight(1f)) {
                    Folder(actions, ui, selection, edit)
                    if (selected.isEmpty() && ui.state == FolderState.READY) New(actions, ui, edit, Modifier.align(Alignment.BottomEnd).padding(16.dp))
                }
                ChangeBar(actions)
                UploadsPanel(actions)
                Transfers(actions)
            }
        }
        EditDialogs(actions, ui, edit)
    }
}

@Composable
private fun DrawerItem(icon: Int, label: Int, selected: Boolean = false, web: Boolean = false, onClick: () -> Unit) {
    NavigationDrawerItem(
        label = { Text(stringResource(label)) },
        icon = { Icon(painterResource(icon), null) },
        badge = {
            if (web) Icon(painterResource(R.drawable.ic_external_link), stringResource(R.string.explorer_in_web), Modifier.size(16.dp))
        },
        selected = selected,
        onClick = onClick,
    )
}

@Composable
private fun Header(actions: Actions, ui: ExplorerUi, onMenu: () -> Unit) {
    val settings by actions.controller.settingsState.collectAsState()
    Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        IconAction(R.drawable.ic_menu, R.string.explorer_menu, onMenu)
        Crumbs(actions, ui, Modifier.weight(1f))
        IconAction(R.drawable.ic_search, R.string.explorer_search) { actions.web("/search") }
        IconAction(R.drawable.ic_circle_user_round, R.string.accounts, actions.controller::showSwitcher)
    }
    Row(Modifier.fillMaxWidth().padding(start = 12.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        var open by remember { mutableStateOf(false) }
        val direction = stringResource(if (ui.sort.ascending) R.string.explorer_asc else R.string.explorer_desc)
        val label = stringResource(sortLabel(ui.sort.key))
        val description = "${stringResource(R.string.explorer_sort)}: $label, $direction"
        Box {
            TextButton(onClick = { open = true }, Modifier.heightIn(min = 48.dp).semantics { contentDescription = description }) {
                Text(label)
                Icon(painterResource(if (ui.sort.ascending) R.drawable.ic_arrow_up else R.drawable.ic_arrow_down), null, Modifier.padding(start = 4.dp).size(16.dp))
            }
            DropdownMenu(open, onDismissRequest = { open = false }) {
                SortKey.entries.forEach { k ->
                    DropdownMenuItem(
                        text = { Text(stringResource(sortLabel(k))) },
                        trailingIcon = {
                            if (k == ui.sort.key) {
                                Icon(painterResource(if (ui.sort.ascending) R.drawable.ic_arrow_up else R.drawable.ic_arrow_down), direction, Modifier.size(16.dp))
                            }
                        },
                        onClick = {
                            open = false
                            val next = ui.sort.next(k)
                            actions.explorer.setSort(next)
                            actions.controller.scope.launch { actions.controller.settings.setExplorerSort(next) }
                        },
                    )
                }
            }
        }
        Spacer(Modifier.weight(1f))
        val grid = settings.explorerGrid
        IconAction(
            if (grid) R.drawable.ic_list else R.drawable.ic_layout_grid,
            if (grid) R.string.explorer_layout_list else R.string.explorer_layout_grid,
        ) { actions.controller.scope.launch { actions.controller.settings.setExplorerGrid(!grid) } }
    }
}

private fun sortLabel(k: SortKey) = when (k) {
    SortKey.NAME -> R.string.explorer_sort_name
    SortKey.MODIFIED -> R.string.explorer_sort_modified
    SortKey.SIZE -> R.string.explorer_sort_size
}

@Composable
internal fun IconAction(icon: Int, label: Int, onClick: () -> Unit) {
    IconButton(onClick, Modifier.size(48.dp)) { Icon(painterResource(icon), stringResource(label)) }
}

/** Como la web en el móvil: la carpeta actual y la de arriba. */
@Composable
private fun Crumbs(actions: Actions, ui: ExplorerUi, modifier: Modifier) {
    val root = stringResource(R.string.root_name)
    val current = ui.crumbs.lastOrNull()?.name?.let { nameText(it) } ?: if (actions.explorer.isRoot) root else ""
    Row(modifier, verticalAlignment = Alignment.CenterVertically) {
        if (!actions.explorer.isRoot && ui.crumbs.isNotEmpty()) {
            val parent = ui.crumbs.getOrNull(ui.crumbs.size - 2)
            Box(
                Modifier.weight(1f, fill = false).heightIn(min = 48.dp).clip(RoundedCornerShape(8.dp))
                    .clickable { if (parent == null) actions.explorer.openRoot() else actions.explorer.openFolder(parent.id) }
                    .padding(horizontal = 4.dp),
                Alignment.CenterStart,
            ) {
                Text(
                    parent?.let { nameText(it.name) } ?: root,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Icon(painterResource(R.drawable.ic_chevron_right), null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Text(
            current,
            Modifier.weight(1f, fill = false).padding(horizontal = 4.dp).semantics { heading() },
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.titleMedium,
        )
    }
}

@Composable
internal fun nameText(name: NodeName): String = when (name) {
    is NodeName.Known -> name.name
    NodeName.Pending -> "…"
    NodeName.Sealed -> stringResource(R.string.explorer_pending)
    NodeName.Unreadable, NodeName.Rollback -> stringResource(R.string.explorer_unreadable)
}

@Composable
private fun Banners(actions: Actions, ui: ExplorerUi) {
    val keyring = when (ui.keyringError) {
        null -> null
        "keyring_rollback" -> R.string.explorer_keyring_rollback
        "keyring_fork" -> R.string.explorer_keyring_fork
        else -> R.string.explorer_keyring_unreadable
    }
    keyring?.let { Banner(stringResource(it)) }
    if (ui.state == FolderState.READY && ui.rows.any { it.name == NodeName.Rollback }) Banner(stringResource(R.string.explorer_rollback))
    ui.error?.let {
        Row(Modifier.padding(horizontal = 16.dp), verticalAlignment = Alignment.CenterVertically) {
            Box(Modifier.weight(1f)) { ErrorLine(it) }
            TextButton(onClick = actions.explorer::refresh, enabled = !ui.refreshing) { Text(stringResource(R.string.retry)) }
        }
    }
}

@Composable
private fun Banner(text: String) = Text(
    text,
    Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp).clip(RoundedCornerShape(12.dp))
        .background(MaterialTheme.colorScheme.errorContainer).padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite },
    color = MaterialTheme.colorScheme.onErrorContainer,
    style = MaterialTheme.typography.bodySmall,
)

// --- Contenido de la carpeta ---------------------------------------------------------------

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Folder(actions: Actions, ui: ExplorerUi, selection: Set<Id>, edit: EditState) {
    var pulled by remember { mutableStateOf(false) }
    LaunchedEffect(ui.refreshing) { if (!ui.refreshing) pulled = false }
    // La sincronización de cada minuto no enseña el indicador: solo la que se pide con el gesto.
    PullToRefreshBox(
        isRefreshing = pulled && ui.refreshing,
        onRefresh = {
            pulled = true
            actions.explorer.refresh()
        },
        modifier = Modifier.fillMaxSize(),
    ) {
        when (ui.state) {
            FolderState.LOADING ->
                if (ui.error == null) Box(Modifier.fillMaxSize(), Alignment.Center) { Loading() } else Message(null, null, null)
            FolderState.MISSING -> Message(R.string.explorer_missing_title, R.string.explorer_missing_text, actions)
            FolderState.ROLLBACK -> Message(R.string.explorer_unreadable_title, R.string.explorer_rollback, actions)
            FolderState.UNREADABLE -> Message(R.string.explorer_unreadable_title, null, actions)
            FolderState.READY ->
                if (ui.rows.isEmpty()) Message(R.string.explorer_empty_title, R.string.explorer_empty_text, null)
                else key(ui.folder) { Items(actions, ui, selection, edit) }
        }
    }
}

@Composable
private fun Loading() {
    val text = stringResource(R.string.loading)
    CircularProgressIndicator(Modifier.semantics { contentDescription = text })
}

/** Desplazable aunque quepa, para que funcione el gesto de actualizar. */
@Composable
private fun Message(title: Int?, text: Int?, goRoot: Actions?) {
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        title?.let { Text(stringResource(it), style = MaterialTheme.typography.titleLarge, textAlign = TextAlign.Center) }
        text?.let { Text(stringResource(it), color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center) }
        if (goRoot != null && !goRoot.explorer.isRoot) {
            Button(onClick = goRoot.explorer::openRoot) { Text(stringResource(R.string.explorer_go_root)) }
        }
    }
}

@Composable
private fun Items(actions: Actions, ui: ExplorerUi, selection: Set<Id>, edit: EditState) {
    val explorer = actions.explorer
    val folder = ui.folder!!
    val settings by actions.controller.settingsState.collectAsState()
    val metas by explorer.metas.collectAsState()
    val state = remember { explorer.scrollOf(folder).let { (index, offset) -> LazyGridState(index, offset) } }
    DisposableEffect(state) {
        onDispose { explorer.keepScroll(folder, state.firstVisibleItemIndex, state.firstVisibleItemScrollOffset) }
    }
    // La lista seguiría a la primera fila visible mientras se ordenan los nombres recién descifrados:
    // se queda donde está, y con otro orden vuelve arriba.
    val previous = remember { arrayOf(ui.rows, ui.sort) }
    // Antes de medir, y sin que cada desplazamiento vuelva a componer.
    SideEffect {
        if (previous[0] !== ui.rows) {
            if (previous[1] != ui.sort) state.requestScrollToItem(0)
            else state.requestScrollToItem(state.firstVisibleItemIndex, state.firstVisibleItemScrollOffset)
            previous[0] = ui.rows
            previous[1] = ui.sort
        }
    }
    val rows by rememberUpdatedState(ui.rows)
    LaunchedEffect(state) {
        snapshotFlow { rows to state.layoutInfo.visibleItemsInfo.mapTo(HashSet()) { it.key } }.collectLatest { (all, keys) ->
            // Mientras se desplaza deprisa no se pide nada.
            delay(150)
            explorer.visible(all.filter { it.key in keys })
        }
    }
    val dates = rememberDates()
    val grid = settings.explorerGrid
    LazyVerticalGrid(
        columns = if (grid) GridCells.Adaptive(160.dp) else GridCells.Fixed(1),
        state = state,
        modifier = Modifier.fillMaxSize(),
        contentPadding = if (grid) PaddingValues(16.dp, 0.dp, 16.dp, 88.dp) else PaddingValues(bottom = 88.dp),
        horizontalArrangement = Arrangement.spacedBy(12.dp),
        verticalArrangement = Arrangement.spacedBy(if (grid) 12.dp else 0.dp),
    ) {
        if (!grid) {
            items(ui.rows, key = { it.key }, contentType = { 0 }) { row -> ListRow(actions, row, metas[row.metaKey], dates, selection, edit) }
        } else {
            val (folders, files) = ui.rows.partition { it.folder }
            if (folders.isNotEmpty()) item("folders", { GridItemSpan(maxLineSpan) }) { SectionTitle(R.string.explorer_folders) }
            items(folders, key = { it.key }, contentType = { 1 }) { row -> Card(actions, row, null, dates, selection, edit) }
            if (files.isNotEmpty()) item("files", { GridItemSpan(maxLineSpan) }) { SectionTitle(R.string.explorer_files) }
            items(files, key = { it.key }, contentType = { 2 }) { row -> Card(actions, row, metas[row.metaKey], dates, selection, edit) }
        }
    }
}

@Composable
internal fun rememberDates(): FileDates {
    val locale = LocalConfiguration.current.locales[0]
    return remember(locale) { FileDates(locale) }
}

@Composable
private fun SectionTitle(text: Int) =
    Text(stringResource(text), Modifier.padding(top = 8.dp).semantics { heading() }, style = MaterialTheme.typography.titleSmall)

/** Todo lo que un lector de pantalla necesita de una fila. */
@Composable
private fun describe(row: FileRow, kind: FileKind, meta: FileMeta?, dates: FileDates): String = listOfNotNull(
    nameText(row.name),
    stringResource(kindLabel(kind)),
    if (row.starred) stringResource(R.string.explorer_is_starred) else null,
    if (row.shared) stringResource(R.string.explorer_is_shared) else null,
    dates.format(row.updatedAt),
    (meta?.size ?: row.size)?.let(dates::bytes),
).joinToString(", ")

@Composable
private fun ListRow(actions: Actions, row: FileRow, meta: FileMeta?, dates: FileDates, selection: Set<Id>, edit: EditState) {
    var menu by remember { mutableStateOf(false) }
    val kind = kindOf(row, meta)
    val description = describe(row, kind, meta, dates)
    Row(
        Modifier.fillMaxWidth().height(56.dp).background(if (row.id in selection) MaterialTheme.colorScheme.secondaryContainer else Color.Transparent)
            .pickable(actions, row, selection)
            .padding(start = 16.dp, end = 4.dp).semantics { contentDescription = description },
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Row(Modifier.weight(1f).clearAndSetSemantics {}, verticalAlignment = Alignment.CenterVertically) {
            KindIcon(kind)
            Name(row, Modifier.weight(1f, fill = false).padding(start = 16.dp))
            Marks(row)
            Spacer(Modifier.weight(0.01f))
            Text(
                dates.format(row.updatedAt),
                Modifier.padding(start = 8.dp),
                maxLines = 1,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (selection.isEmpty()) More(actions, row, edit, menu) { menu = it }
    }
}

@Composable
private fun Card(actions: Actions, row: FileRow, meta: FileMeta?, dates: FileDates, selection: Set<Id>, edit: EditState) {
    var menu by remember { mutableStateOf(false) }
    val kind = kindOf(row, meta)
    val description = describe(row, kind, meta, dates)
    Column(
        Modifier.fillMaxWidth().height(if (row.folder) 56.dp else 196.dp).clip(RoundedCornerShape(12.dp))
            
            .background(if (row.id in selection) MaterialTheme.colorScheme.secondaryContainer else MaterialTheme.colorScheme.surfaceContainer)
            .pickable(actions, row, selection)
            .semantics { contentDescription = description },
    ) {
        Row(Modifier.fillMaxWidth().height(if (row.folder) 56.dp else 48.dp).padding(start = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            Row(Modifier.weight(1f).clearAndSetSemantics {}, verticalAlignment = Alignment.CenterVertically) {
                KindIcon(kind)
                Name(row, Modifier.weight(1f, fill = false).padding(start = 12.dp))
                if (row.folder) Marks(row)
            }
            if (selection.isEmpty()) More(actions, row, edit, menu) { menu = it }
        }
        if (!row.folder) {
            Box(
                Modifier.weight(1f).fillMaxWidth().padding(horizontal = 8.dp).clip(RoundedCornerShape(8.dp)).background(MaterialTheme.colorScheme.surface),
                Alignment.Center,
            ) { KindIcon(kind, 56) }
            Row(Modifier.height(32.dp).padding(horizontal = 12.dp).clearAndSetSemantics {}, verticalAlignment = Alignment.CenterVertically) {
                Text(
                    listOfNotNull(dates.format(row.updatedAt), (meta?.size ?: row.size)?.let(dates::bytes)).joinToString(" · "),
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                Marks(row)
            }
        }
    }
}

@Composable
private fun Name(row: FileRow, modifier: Modifier) = Text(
    nameText(row.name),
    modifier,
    maxLines = 1,
    overflow = TextOverflow.Ellipsis,
    color = if (row.name is NodeName.Known) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
)

@Composable
private fun Marks(row: FileRow) {
    val tint = MaterialTheme.colorScheme.onSurfaceVariant
    if (row.starred) Icon(painterResource(R.drawable.ic_star), null, Modifier.padding(start = 6.dp).size(14.dp), tint)
    if (row.shared) Icon(painterResource(R.drawable.ic_users), null, Modifier.padding(start = 6.dp).size(14.dp), tint)
    if (row.name == NodeName.Sealed) Icon(painterResource(R.drawable.ic_inbox), null, Modifier.padding(start = 6.dp).size(14.dp), tint)
}

@Composable
private fun More(actions: Actions, row: FileRow, edit: EditState, open: Boolean, setOpen: (Boolean) -> Unit) {
    val label = stringResource(R.string.explorer_more, nameText(row.name))
    Box {
        IconButton({ setOpen(true) }, Modifier.size(48.dp)) { Icon(painterResource(R.drawable.ic_ellipsis_vertical), label) }
        DropdownMenu(open, onDismissRequest = { setOpen(false) }) {
            @Composable
            fun item(icon: Int, text: Int, web: Boolean = false, run: () -> Unit) = DropdownMenuItem(
                text = { Text(stringResource(text)) },
                leadingIcon = { Icon(painterResource(icon), null) },
                trailingIcon = if (web) {
                    { Icon(painterResource(R.drawable.ic_external_link), stringResource(R.string.explorer_in_web), Modifier.size(16.dp)) }
                } else null,
                onClick = {
                    setOpen(false)
                    run()
                },
            )
            val readable = row.name is NodeName.Known
            if (readable) {
                if (row.folder) item(R.drawable.ic_folder, R.string.explorer_action_open) { actions.open(row) }
                else {
                    item(R.drawable.ic_file, R.string.explorer_action_preview, web = true) { actions.open(row) }
                    item(R.drawable.ic_download, R.string.explorer_action_download) { actions.save(row, SaveMode.DOWNLOAD) }
                    item(R.drawable.ic_external_link, R.string.explorer_action_open_with) { actions.save(row, SaveMode.OPEN) }
                    item(R.drawable.ic_send, R.string.explorer_action_send) { actions.save(row, SaveMode.SHARE) }
                }
                HorizontalDivider()
                item(R.drawable.ic_pencil, R.string.explorer_rename) { edit.renaming = row }
                item(R.drawable.ic_folder_input, R.string.explorer_move) { edit.moving = listOf(row) }
                item(R.drawable.ic_copy, R.string.explorer_copy) { actions.explorer.changes.copy(listOf(row.id)) }
            }
            if (row.starred) item(R.drawable.ic_star_off, R.string.explorer_unstar) { actions.explorer.changes.star(listOf(row.id), false) }
            else item(R.drawable.ic_star, R.string.explorer_star) { actions.explorer.changes.star(listOf(row.id), true) }
            item(R.drawable.ic_trash_2, R.string.explorer_to_trash) { actions.trash(listOf(row)) }
            item(R.drawable.ic_share_2, R.string.explorer_action_web, web = true) { actions.webItem(row, select = true) }
        }
    }
}

// --- Descargas -----------------------------------------------------------------------------

@Composable
private fun Transfers(actions: Actions) {
    val transfers by actions.explorer.transfers.collectAsState()
    if (transfers.isEmpty()) return
    val dates = rememberDates()
    Surface(tonalElevation = 3.dp, shape = RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp)) {
        Column(Modifier.fillMaxWidth().heightIn(max = 240.dp).verticalScroll(rememberScrollState()).padding(vertical = 4.dp)) {
            transfers.forEach { t -> key(t.id) { TransferRow(actions, t, dates) } }
        }
    }
}

@Composable
private fun TransferRow(actions: Actions, t: Transfer, dates: FileDates) {
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(vertical = 8.dp), Arrangement.spacedBy(4.dp)) {
            Text(t.name, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium)
            val size = t.size
            if (t.error == null) {
                if (size == null || size == 0L) LinearProgressIndicator(Modifier.fillMaxWidth())
                else LinearProgressIndicator(progress = { t.done.toFloat() / size }, modifier = Modifier.fillMaxWidth())
            }
            Text(
                when {
                    t.error != null -> transferError(t.error)
                    size == null -> stringResource(R.string.explorer_transfer_waiting)
                    else -> stringResource(R.string.explorer_transfer_progress, dates.bytes(t.done), dates.bytes(size))
                },
                if (t.error != null) Modifier.semantics { liveRegion = LiveRegionMode.Polite } else Modifier,
                color = if (t.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (t.error != null) TextButton(onClick = { actions.explorer.retry(t.id) }) { Text(stringResource(R.string.retry)) }
        IconButton({ actions.explorer.cancel(t.id) }, Modifier.size(48.dp)) {
            Icon(
                painterResource(R.drawable.ic_x),
                if (t.error != null) stringResource(R.string.explorer_transfer_dismiss) else stringResource(R.string.explorer_transfer_cancel, t.name),
            )
        }
    }
}

@Composable
private fun transferError(code: String) = stringResource(
    when (code) {
        "network" -> R.string.login_error_network
        "damaged", "no_key_path" -> R.string.explorer_transfer_damaged
        "key_rollback" -> R.string.explorer_rollback
        "not_found" -> R.string.explorer_transfer_missing
        "version_mismatch" -> R.string.explorer_transfer_changed
        "insufficient_storage" -> R.string.explorer_transfer_space
        "write_failed" -> R.string.explorer_transfer_write
        "stopped" -> R.string.explorer_error_stopped
        "time_limit" -> R.string.explorer_error_time_limit
        "no_service" -> R.string.explorer_error_no_service
        else -> R.string.login_error_generic
    },
)

// --- Tipos ---------------------------------------------------------------------------------

/** El tipo sale del nombre; si no lo dice, del que se guardó al subirlo. */
internal fun kindOf(row: FileRow, meta: FileMeta?): FileKind =
    if (row.kind != FileKind.GENERIC || meta?.mime == null) row.kind else FileKind.of(false, null, meta.mime)

@Composable
internal fun KindIcon(kind: FileKind, size: Int = 24) {
    val style = STYLES.getValue(kind)
    Icon(painterResource(style.icon), null, Modifier.size(size.dp), tint = if (isSystemInDarkTheme()) style.dark else style.light)
}

private fun kindLabel(kind: FileKind) = STYLES.getValue(kind).label

private class Style(val icon: Int, val label: Int, val light: Color, val dark: Color)

/** Iconos y colores de la web (`FileKind` en `apps/web/src/styles`). */
private val STYLES = mapOf(
    FileKind.FOLDER to Style(R.drawable.ic_folder, R.string.explorer_kind_folder, Color(0xFF5F6B6A), Color(0xFFB6C2C1)),
    FileKind.IMAGE to Style(R.drawable.ic_file_image, R.string.explorer_kind_image, Color(0xFFC2410C), Color(0xFFFB923C)),
    FileKind.VIDEO to Style(R.drawable.ic_file_video_camera, R.string.explorer_kind_video, Color(0xFFB91C1C), Color(0xFFF87171)),
    FileKind.AUDIO to Style(R.drawable.ic_file_music, R.string.explorer_kind_audio, Color(0xFF7C3AED), Color(0xFFC4B5FD)),
    FileKind.PDF to Style(R.drawable.ic_file_text, R.string.explorer_kind_pdf, Color(0xFFC81E1E), Color(0xFFFCA5A5)),
    FileKind.DOCUMENT to Style(R.drawable.ic_file_text, R.string.explorer_kind_document, Color(0xFF1D4ED8), Color(0xFF93C5FD)),
    FileKind.SPREADSHEET to Style(R.drawable.ic_file_spreadsheet, R.string.explorer_kind_spreadsheet, Color(0xFF15803D), Color(0xFF86EFAC)),
    FileKind.PRESENTATION to Style(R.drawable.ic_presentation, R.string.explorer_kind_presentation, Color(0xFFB45309), Color(0xFFFCD34D)),
    FileKind.ARCHIVE to Style(R.drawable.ic_file_archive, R.string.explorer_kind_archive, Color(0xFF4B5563), Color(0xFFD1D5DB)),
    FileKind.CODE to Style(R.drawable.ic_file_code, R.string.explorer_kind_code, Color(0xFF0F766E), Color(0xFF5EEAD4)),
    FileKind.TEXT to Style(R.drawable.ic_file_type, R.string.explorer_kind_text, Color(0xFF475569), Color(0xFFCBD5E1)),
    FileKind.GENERIC to Style(R.drawable.ic_file, R.string.explorer_kind_generic, Color(0xFF64748B), Color(0xFFCBD5E1)),
)
