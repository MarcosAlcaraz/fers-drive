package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.FloatingActionButton
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.explorer.Browsed
import io.github.marcosalcaraz.fersdrive.explorer.ChangeKind
import io.github.marcosalcaraz.fersdrive.explorer.ChangeUi
import io.github.marcosalcaraz.fersdrive.explorer.Rotation
import io.github.marcosalcaraz.fersdrive.explorer.Duplicate
import io.github.marcosalcaraz.fersdrive.explorer.ExplorerUi
import io.github.marcosalcaraz.fersdrive.explorer.FileKind
import io.github.marcosalcaraz.fersdrive.explorer.FolderState
import io.github.marcosalcaraz.fersdrive.explorer.NodeName
import io.github.marcosalcaraz.fersdrive.explorer.Row as FileRow
import io.github.marcosalcaraz.fersdrive.explorer.UploadStatus
import io.github.marcosalcaraz.fersdrive.explorer.UploadUi
import io.github.marcosalcaraz.fersdrive.explorer.UploadWait
import io.github.marcosalcaraz.fersdrive.explorer.baseNameLength
import io.github.marcosalcaraz.fersdrive.login.LoginError
import kotlinx.coroutines.delay

/** Como la web. */
private const val MAX_NAME = 255
private const val NOTICE_MS = 10_000L

/** Diálogo abierto. */
internal class EditState {
    /** Carpeta donde crear otra. */
    var creatingIn by mutableStateOf<Id?>(null)
    var renaming by mutableStateOf<FileRow?>(null)
    var moving by mutableStateOf<List<FileRow>?>(null)
    var leaving by mutableStateOf<FileRow?>(null)
    var purging by mutableStateOf<Purge?>(null)
    var version by mutableStateOf<VersionQuestion?>(null)
}

// --- Selección -----------------------------------------------------------------------------

/** Pulsación larga marca; con algo marcado, tocar marca y desmarca. */
@OptIn(ExperimentalFoundationApi::class)
internal fun Modifier.pickable(actions: Actions, row: FileRow, selection: Set<Id>): Modifier {
    val toggle = { actions.explorer.select(if (row.id in selection) selection - row.id else selection + row.id) }
    // Sin conexión no hay nada que hacer con lo marcado.
    val mark = { if (actions.explorer.ui.value.synced) toggle() }
    return combinedClickable(onLongClick = mark.takeIf { !row.trashed || !row.foreign }) { if (selection.isEmpty()) actions.open(row) else toggle() }
        .semantics { if (selection.isNotEmpty()) selected = row.id in selection }
}

@Composable
internal fun SelectionBar(actions: Actions, rows: List<FileRow>, edit: EditState) {
    val changes = actions.explorer.changes
    val clear = { actions.explorer.select(emptySet()) }
    val ids = rows.map { it.id }
    val readable = rows.all { it.name is NodeName.Known }
    Row(Modifier.fillMaxWidth().height(56.dp).padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        IconAction(R.drawable.ic_x, R.string.explorer_clear_selection, clear)
        Text(
            pluralStringResource(R.plurals.explorer_selected, rows.size, rows.size),
            Modifier.weight(1f).padding(horizontal = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            style = MaterialTheme.typography.titleMedium,
        )
        if (rows.any { it.trashed }) {
            if (rows.all { it.trashed && !it.foreign }) {
                IconAction(R.drawable.ic_rotate_ccw, R.string.explorer_restore) {
                    clear()
                    changes.restore(ids)
                }
                IconAction(R.drawable.ic_trash_2, R.string.explorer_purge) { edit.purging = Purge(rows) }
            }
            IconAction(R.drawable.ic_info, R.string.details_title) { actions.details(ids) }
            return@Row
        }
        val structural = rows.all { it.canStructure }
        // Lo mío y lo de otro no van juntos a ninguna carpeta.
        if (readable && structural && rows.none { it.foreign != rows[0].foreign }) {
            IconAction(R.drawable.ic_folder_input, R.string.explorer_move) { edit.moving = rows }
        }
        if (readable && rows.all { it.foreign }) {
            IconAction(R.drawable.ic_copy, R.string.explorer_copy_to_mine) {
                clear()
                actions.copyToMine(rows)
            }
        } else if (readable && structural) {
            IconAction(R.drawable.ic_copy, R.string.explorer_copy) {
                clear()
                changes.copy(ids)
            }
        }
        if (structural) IconAction(R.drawable.ic_trash_2, R.string.explorer_to_trash) {
            clear()
            actions.trash(rows)
        }
        // En un teléfono estrecho no caben más botones.
        var more by remember { mutableStateOf(false) }
        Box {
            IconAction(R.drawable.ic_ellipsis_vertical, R.string.explorer_more_actions) { more = true }
            DropdownMenu(more, onDismissRequest = { more = false }) {
                @Composable
                fun item(icon: Int, text: Int, run: () -> Unit) = DropdownMenuItem(
                    text = { Text(stringResource(text)) },
                    leadingIcon = { Icon(painterResource(icon), null) },
                    onClick = {
                        more = false
                        run()
                    },
                )
                val star = rows.any { !it.starred }
                item(if (star) R.drawable.ic_star else R.drawable.ic_star_off, if (star) R.string.explorer_star else R.string.explorer_unstar) {
                    clear()
                    changes.star(ids, star)
                }
                item(R.drawable.ic_info, R.string.details_title) { actions.details(ids) }
            }
        }
    }
}

@Composable
internal fun New(actions: Actions, ui: ExplorerUi, edit: EditState, modifier: Modifier) {
    var open by remember { mutableStateOf(false) }
    val folder = ui.folder ?: return
    Box(modifier) {
        FloatingActionButton(onClick = { open = true }) { Icon(painterResource(R.drawable.ic_plus), stringResource(R.string.explorer_new)) }
        DropdownMenu(open, onDismissRequest = { open = false }) {
            @Composable
            fun item(icon: Int, text: Int, run: () -> Unit) = DropdownMenuItem(
                text = { Text(stringResource(text)) },
                leadingIcon = { Icon(painterResource(icon), null) },
                onClick = {
                    open = false
                    run()
                },
            )
            item(R.drawable.ic_folder_plus, R.string.explorer_new_folder) { edit.creatingIn = folder }
            item(R.drawable.ic_file_up, R.string.explorer_upload_file) {
                actions.pick(folder = false, multiple = true) { actions.explorer.uploads.add(folder, it) }
            }
            item(R.drawable.ic_folder_up, R.string.explorer_upload_folder) {
                actions.pick(folder = true, multiple = false) { actions.explorer.uploads.add(folder, it) }
            }
        }
    }
}

// --- Diálogos ------------------------------------------------------------------------------

@Composable
internal fun EditDialogs(actions: Actions, ui: ExplorerUi, edit: EditState) {
    val explorer = actions.explorer
    ShareScreen(actions)
    LeaveDialog(actions, edit)
    edit.creatingIn?.let { parent ->
        val untitled = stringResource(R.string.explorer_untitled)
        NameDialog(R.string.explorer_new_folder, R.string.explorer_folder_name, R.string.explorer_create, untitled, untitled.length, { edit.creatingIn = null }) {
            explorer.changes.createFolder(parent, it)
        }
    }
    edit.renaming?.let { row ->
        val name = (row.name as? NodeName.Known)?.name ?: ""
        NameDialog(R.string.explorer_rename, R.string.explorer_new_name, R.string.explorer_save, name, baseNameLength(name, row.folder), { edit.renaming = null }) {
            if (it != name) explorer.changes.rename(row.id, it)
        }
    }
    edit.moving?.let { rows ->
        val ids = rows.map { it.id }
        val name = (rows.singleOrNull()?.name as? NodeName.Known)?.name
        FolderPicker(
            actions,
            title = if (name != null) stringResource(R.string.explorer_move_one, name) else pluralStringResource(R.plurals.explorer_move_many, rows.size, rows.size),
            confirm = R.string.explorer_move_here,
            start = ui.folder ?: rows.first().parent,
            hidden = ids.toSet(),
            // Ya están ahí.
            blocked = rows.map { it.parent }.distinct().singleOrNull(),
            // Lo de otro no sale de su raíz.
            confined = rows.any { it.foreign },
            onClose = { edit.moving = null },
        ) { to, target ->
            explorer.select(emptySet())
            explorer.changes.move(ids, to, name, target)
        }
    }
    val uploads by explorer.uploadsUi.collectAsState()
    val shared by explorer.shared.collectAsState()
    val question = uploads.question
    if (question != null) key(question.id) { DuplicateDialog(question) { replace, all -> explorer.uploads.answer(question.id, replace, all) } }
    else shared?.let { files ->
        FolderPicker(
            actions,
            title = pluralStringResource(R.plurals.explorer_upload_to, files.size, files.size),
            confirm = R.string.explorer_upload_here,
            start = ui.folder,
            hidden = emptySet(),
            blocked = null,
            confined = false,
            onClose = { explorer.takeShared(null) },
        ) { to, _ -> explorer.takeShared(to) }
    }
}

@Composable
private fun NameDialog(title: Int, label: Int, confirm: Int, initial: String, select: Int, onClose: () -> Unit, onDone: (String) -> Unit) {
    // Es un nombre descifrado: no se guarda con el estado de la actividad.
    var value by remember { mutableStateOf(TextFieldValue(initial, TextRange(0, select))) }
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    val name = value.text.trim()
    val valid = name.isNotEmpty() && name.length <= MAX_NAME
    val submit = {
        if (valid) {
            onClose()
            onDone(name)
        }
    }
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(stringResource(title)) },
        text = {
            OutlinedTextField(
                value = value,
                onValueChange = { if (it.text.length <= maxOf(MAX_NAME, initial.length)) value = it },
                label = { Text(stringResource(label)) },
                singleLine = true,
                keyboardOptions = KeyboardOptions(imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { submit() }),
                modifier = Modifier.fillMaxWidth().focusRequester(focus),
            )
        },
        confirmButton = { TextButton(onClick = submit, enabled = valid) { Text(stringResource(confirm)) } },
        dismissButton = { TextButton(onClick = onClose) { Text(stringResource(R.string.cancel)) } },
    )
}

/** Elige una carpeta; con [confined], sin salir de la raíz recibida. [onPick] recibe también su nombre; null en «Mi unidad». */
@Composable
private fun FolderPicker(
    actions: Actions,
    title: String,
    confirm: Int,
    start: Id?,
    hidden: Set<Id>,
    blocked: Id?,
    confined: Boolean,
    onClose: () -> Unit,
    onPick: (Id, String?) -> Unit,
) {
    var at by remember { mutableStateOf(start) }
    var view by remember { mutableStateOf<Browsed?>(null) }
    val ui by actions.explorer.ui.collectAsState()
    // Con cada cambio del árbol se vuelve a leer.
    LaunchedEffect(at, ui.rows) {
        view = try {
            actions.explorer.browse(at, hidden)
        } catch (_: IllegalStateException) {
            // Se cerró.
            null
        }
    }
    val v = view
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(title, maxLines = 2, overflow = TextOverflow.Ellipsis) },
        text = {
            Column(Modifier.fillMaxWidth().height(320.dp)) {
                if (v == null) return@Column
                val here = v.crumbs.lastOrNull()
                Row(Modifier.fillMaxWidth().heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                    if (here != null && !(confined && v.crumbs.size == 1 && v.foreign)) {
                        val up = stringResource(R.string.explorer_parent)
                        TextButton(onClick = { at = v.crumbs.getOrNull(v.crumbs.size - 2)?.id ?: actions.explorer.rootId }) {
                            Icon(painterResource(R.drawable.ic_arrow_up), up, Modifier.size(20.dp))
                        }
                    }
                    Text(
                        here?.let { nameText(it.name) } ?: stringResource(R.string.root_name),
                        Modifier.semantics { heading() },
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.titleSmall,
                    )
                }
                if (v.folders.isEmpty()) Text(stringResource(R.string.explorer_no_subfolders), color = MaterialTheme.colorScheme.onSurfaceVariant)
                LazyColumn(Modifier.weight(1f)) {
                    items(v.folders, key = { it.key }) { row ->
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable { at = row.id }.padding(horizontal = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            KindIcon(FileKind.FOLDER)
                            Text(nameText(row.name), Modifier.padding(start = 12.dp), maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    onClose()
                    onPick(v!!.folder, (v.crumbs.lastOrNull()?.name as? NodeName.Known)?.name)
                },
                enabled = v != null && v.state == FolderState.READY && v.canAdd && v.folder != blocked,
            ) { Text(stringResource(confirm)) }
        },
        dismissButton = { TextButton(onClick = onClose) { Text(stringResource(R.string.cancel)) } },
    )
}

@Composable
private fun DuplicateDialog(q: Duplicate, onAnswer: (Boolean?, Boolean) -> Unit) {
    var replace by remember { mutableStateOf(q.canReplace) }
    var all by remember { mutableStateOf(false) }
    AlertDialog(
        // Tocar fuera no decide nada.
        onDismissRequest = {},
        title = { Text(stringResource(R.string.explorer_dup_title, q.name), maxLines = 4, overflow = TextOverflow.Ellipsis) },
        text = {
            Column {
                @Composable
                fun option(text: Int, value: Boolean) = Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).selectable(replace == value, role = Role.RadioButton) { replace = value },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    RadioButton(replace == value, onClick = null)
                    Text(stringResource(text), Modifier.padding(start = 12.dp))
                }
                if (q.canReplace) option(R.string.explorer_dup_replace, true)
                option(R.string.explorer_dup_keep, false)
                Row(
                    Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(all, role = Role.Checkbox) { all = it },
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Checkbox(all, onCheckedChange = null)
                    Text(stringResource(R.string.explorer_dup_all), Modifier.padding(start = 12.dp))
                }
            }
        },
        confirmButton = { TextButton(onClick = { onAnswer(replace, all) }) { Text(stringResource(R.string.explorer_continue)) } },
        dismissButton = { TextButton(onClick = { onAnswer(null, false) }) { Text(stringResource(R.string.explorer_dup_cancel)) } },
    )
}

// --- Aviso de cambios ----------------------------------------------------------------------

/** Lo que solo la web puede terminar. */
private val IN_WEB = setOf("import_pending", "server_outdated")

/** Lo que el dueño resuelve en «Compartir». */
private val IN_SHARE = setOf("rotation_pending", "rotation_pending_owner", "rotation_required", "rotation_blocked", "rotation_unverified", "contact_unknown")

@Composable
internal fun ChangeBar(actions: Actions) {
    val change by actions.explorer.change.collectAsState()
    val c = change ?: return
    val changes = actions.explorer.changes
    val item = c.item
    LaunchedEffect(c) {
        if (!c.running && c.error == null && c.rotation == Rotation.NO) {
            delay(NOTICE_MS)
            changes.dismiss(c.id)
        }
    }
    Surface(tonalElevation = 6.dp) {
        Column(Modifier.fillMaxWidth()) {
            if (c.running) LinearProgressIndicator(Modifier.fillMaxWidth())
            Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                Text(
                    changeText(c),
                    Modifier.weight(1f).padding(vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
                    color = if (c.error != null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
                    style = MaterialTheme.typography.bodyMedium,
                )
                @Composable
                fun button(text: Int, run: () -> Unit) = TextButton(onClick = run) { Text(stringResource(text)) }
                when {
                    c.running -> if (c.total > 1 || c.kind == ChangeKind.COPY) button(R.string.explorer_change_stop) { changes.stop(c.id) }
                    else -> {
                        val at = item.takeIf { c.kind != ChangeKind.CREATE }
                        if (c.error in IN_WEB) button(R.string.explorer_open_web) { actions.webChange(at, c.inTrash) }
                        else if (c.rotation == Rotation.YES || c.error in IN_SHARE) button(R.string.sharing_action) { actions.fixKeys(at) }
                        if (c.error != null && c.error !in IN_WEB) button(R.string.retry) { changes.retry(c.id) }
                    }
                }
                if (c.canUndo) button(R.string.explorer_undo) { changes.undo(c.id) }
                if (!c.running) IconAction(R.drawable.ic_x, R.string.explorer_transfer_dismiss) { changes.dismiss(c.id) }
            }
        }
    }
}

@Composable
private fun changeText(c: ChangeUi): String {
    if (c.running) {
        return if (c.total > 1) stringResource(R.string.explorer_change_progress, c.done, c.total) else stringResource(R.string.explorer_change_running)
    }
    val rotation = when (c.rotation) {
        Rotation.NO -> null
        Rotation.YES -> stringResource(R.string.explorer_change_rotation)
        Rotation.UNKNOWN -> stringResource(R.string.explorer_change_rotation_unknown)
    }
    if (c.error != null) {
        val why = if (c.inTrash && c.error == "access_lost") stringResource(R.string.explorer_error_restore_access) else workError(c.error)
        val text = if (c.total > 1) stringResource(R.string.explorer_change_partial, c.done, c.total, why) else why
        return listOfNotNull(text, rotation).joinToString(" ")
    }
    if (rotation != null) return rotation
    val target = c.target ?: stringResource(R.string.root_name)
    return when (c.kind) {
        ChangeKind.CREATE -> stringResource(R.string.explorer_created)
        ChangeKind.RENAME -> stringResource(R.string.explorer_renamed)
        ChangeKind.MOVE ->
            if (c.name != null) stringResource(R.string.explorer_moved_one, c.name, target)
            else pluralStringResource(R.plurals.explorer_moved_many, c.total, c.total, target)
        ChangeKind.COPY -> pluralStringResource(R.plurals.explorer_copied_many, c.total, c.total)
        ChangeKind.TRASH -> {
            val left = c.total - c.gone
            listOfNotNull(
                if (left == 0) null
                else if (c.name != null) stringResource(R.string.explorer_trashed_one, c.name)
                else pluralStringResource(R.plurals.explorer_trashed_many, left, left),
                if (c.gone > 0) pluralStringResource(R.plurals.explorer_trash_gone, c.gone, c.gone) else null,
            ).joinToString(". ")
        }
        ChangeKind.STAR -> pluralStringResource(R.plurals.explorer_starred_many, c.total, c.total)
        ChangeKind.UNSTAR -> stringResource(R.string.explorer_unstarred_done)
        ChangeKind.RESTORE -> {
            val left = c.total - c.gone
            listOfNotNull(
                when {
                    left == 0 -> null
                    c.toRoot && c.total == 1 -> stringResource(R.string.explorer_restored_root)
                    c.toRoot -> pluralStringResource(R.plurals.explorer_restored_some_root, left, left)
                    else -> pluralStringResource(R.plurals.explorer_restored_many, left, left)
                },
                if (c.gone > 0) pluralStringResource(R.plurals.explorer_trash_gone, c.gone, c.gone) else null,
            ).joinToString(". ")
        }
        ChangeKind.PURGE -> {
            val left = c.total - c.kept
            listOfNotNull(
                if (left > 0) pluralStringResource(R.plurals.explorer_purged_many, left, left) else null,
                if (c.kept > 0) pluralStringResource(R.plurals.explorer_purge_kept, c.kept, c.kept) else null,
            ).joinToString(". ")
        }
        ChangeKind.RESTORE_VERSION -> stringResource(R.string.explorer_version_restored)
        ChangeKind.DELETE_VERSION -> stringResource(R.string.explorer_version_deleted)
        ChangeKind.UNDO -> stringResource(if (c.toRoot) R.string.explorer_restored_root else R.string.explorer_undone)
    }
}

/** Textos de la web para los errores de cambios y subidas. */
@Composable
internal fun workError(code: String): String = stringResource(
    when (code) {
        "stopped" -> R.string.explorer_error_stopped
        "time_limit" -> R.string.explorer_error_time_limit
        "no_service" -> R.string.explorer_error_no_service
        "source_stalled" -> R.string.explorer_error_source_stalled
        "queue_unsaved" -> R.string.explorer_error_queue_unsaved
        "server_outdated" -> R.string.explorer_error_server_outdated
        "version_changed", "version_mismatch" -> R.string.explorer_error_version_changed
        "version_current" -> R.string.explorer_error_version_current
        "version_gone" -> R.string.explorer_error_version_gone
        "copy_mismatch" -> R.string.explorer_error_copy_mismatch
        "other_share" -> R.string.explorer_error_other_share
        "too_many_shared" -> R.string.explorer_error_too_many_shared
        "share_unavailable" -> R.string.explorer_unavailable_text
        "rotation_pending" -> R.string.explorer_error_rotation_pending
        "no_key_path" -> R.string.explorer_error_no_key_path
        "key_rollback" -> R.string.explorer_rollback
        "keyring_rollback" -> R.string.explorer_keyring_rollback
        "keyring_fork" -> R.string.explorer_keyring_fork
        "keyring_unreadable" -> R.string.explorer_keyring_unreadable
        "source_changed" -> R.string.explorer_error_source_changed
        "source_gone" -> R.string.explorer_uploads_needs_file
        "too_many_files" -> R.string.explorer_error_too_many_files
        "forbidden" -> R.string.explorer_error_forbidden
        "not_found" -> R.string.explorer_error_not_found
        "conflict" -> R.string.explorer_error_conflict
        "cycle" -> R.string.explorer_error_cycle
        "trashed" -> R.string.explorer_error_trashed
        "not_trashed" -> R.string.explorer_error_not_trashed
        "parent_unavailable" -> R.string.explorer_error_parent_unavailable
        "too_deep" -> R.string.explorer_error_too_deep
        "node_limit" -> R.string.explorer_error_node_limit
        "insufficient_storage" -> R.string.explorer_error_insufficient_storage
        "quota_exceeded" -> R.string.explorer_error_quota_exceeded
        "quota_exceeded_owner" -> R.string.explorer_error_quota_exceeded_owner
        "storage_unavailable" -> R.string.explorer_error_storage_unavailable
        "upload_limit" -> R.string.explorer_error_upload_limit
        "upload_busy" -> R.string.explorer_error_upload_busy
        "stale_key" -> R.string.explorer_error_stale_key
        "rotation_required" -> R.string.explorer_error_rotation_required
        "rotation_pending_owner" -> R.string.explorer_error_rotation_pending_owner
        "contact_unknown" -> R.string.explorer_error_contact_unknown
        "request_pending" -> R.string.explorer_error_request_pending
        "import_pending" -> R.string.explorer_error_import_pending
        "user_not_found" -> R.string.sharing_error_user_not_found
        "already_shared" -> R.string.sharing_error_already_shared
        "contact_key_changed" -> R.string.sharing_error_contact_key_changed
        "rotation_stale" -> R.string.sharing_error_rotation_stale
        "rotation_blocked" -> R.string.sharing_error_rotation_blocked
        "rotation_unverified" -> R.string.sharing_error_rotation_unverified
        "adopt_unverified" -> R.string.sharing_error_adopt_unverified
        "grant_unverified" -> R.string.sharing_error_grant_unverified
        "link_limit" -> R.string.sharing_error_link_limit
        "link_too_large" -> R.string.sharing_error_link_too_large
        "invalid_request" -> R.string.sharing_error_invalid_request
        "too_large" -> R.string.sharing_error_too_large
        "keyring_full" -> R.string.sharing_error_keyring_full
        "damaged" -> R.string.sharing_error_damaged
        "gone_full" -> R.string.sharing_error_gone_full
        "floors_unsaved" -> R.string.explorer_floors_unsaved
        else -> return errorText(LoginError(code))
    },
)

// --- Subidas -------------------------------------------------------------------------------

@Composable
internal fun UploadsPanel(actions: Actions) {
    val ui by actions.explorer.uploadsUi.collectAsState()
    val uploads = actions.explorer.uploads
    if (ui.count == 0 && ui.done == 0 && ui.skipped == 0 && ui.prepareError == null && !ui.preparing) return
    var expanded by remember { mutableStateOf(false) }
    val finished = ui.count == 0 && !ui.preparing && ui.prepareError == null
    LaunchedEffect(finished, ui.done, ui.skipped) {
        if (finished) {
            delay(NOTICE_MS)
            uploads.dismissSkipped()
            uploads.clearDone()
        }
    }
    Surface(tonalElevation = 3.dp, shape = RoundedCornerShape(topStart = 12.dp, topEnd = 12.dp)) {
        Column(Modifier.fillMaxWidth()) {
            Row(
                Modifier.fillMaxWidth().heightIn(min = 48.dp).clickable(enabled = ui.count > 0) { expanded = !expanded }.padding(start = 16.dp, end = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                Text(
                    when {
                        ui.preparing && !ui.active -> stringResource(R.string.explorer_uploads_preparing)
                        ui.active -> stringResource(R.string.explorer_uploads_progress, ui.done + 1, ui.done + ui.count)
                        ui.count > 0 -> stringResource(R.string.explorer_uploads_title)
                        else -> pluralStringResource(R.plurals.explorer_uploads_done, ui.done, ui.done)
                    },
                    Modifier.weight(1f).semantics { if (finished) liveRegion = LiveRegionMode.Polite },
                    style = MaterialTheme.typography.titleSmall,
                )
                if (ui.count > 0) {
                    if (expanded) TextButton(onClick = uploads::cancelAll) { Text(stringResource(R.string.explorer_uploads_cancel_all)) }
                    IconAction(
                        if (expanded) R.drawable.ic_arrow_down else R.drawable.ic_arrow_up,
                        if (expanded) R.string.explorer_uploads_collapse else R.string.explorer_uploads_expand,
                    ) { expanded = !expanded }
                }
            }
            if (ui.active && ui.totalBytes > 0) {
                LinearProgressIndicator(progress = { (ui.sentBytes.toDouble() / ui.totalBytes).toFloat() }, modifier = Modifier.fillMaxWidth())
            }
            if (ui.skipped > 0) Note(pluralStringResource(R.plurals.explorer_uploads_skipped, ui.skipped, ui.skipped), error = true)
            ui.prepareError?.let {
                Note(workError(it), error = true)
                Row(Modifier.padding(horizontal = 4.dp)) {
                    TextButton(onClick = uploads::retryPrepare) { Text(stringResource(R.string.retry)) }
                    TextButton(onClick = uploads::dropPrepare) { Text(stringResource(R.string.explorer_dup_cancel)) }
                    if (it in IN_SHARE) TextButton(onClick = { actions.fixKeys(null) }) { Text(stringResource(R.string.sharing_action)) }
                    if (it in IN_WEB) TextButton(onClick = { actions.webFolder() }) { Text(stringResource(R.string.explorer_open_web)) }
                }
            }
            if (ui.items.any { it.volatile && it.status != UploadStatus.NEEDS_FILE }) Note(stringResource(R.string.explorer_uploads_volatile))
            // Lo que pide algo se ve sin desplegar.
            val shown = if (expanded) ui.items else ui.items.filter { it.status == UploadStatus.NEEDS_FILE || it.status == UploadStatus.ERROR }
            if (shown.isNotEmpty()) {
                val dates = rememberDates()
                LazyColumn(Modifier.fillMaxWidth().heightIn(max = if (expanded) 280.dp else 144.dp)) {
                    items(shown, key = { it.id }) { UploadRow(actions, it, dates) }
                }
            }
        }
    }
}

@Composable
private fun Note(text: String, error: Boolean = false) = Text(
    text,
    Modifier.padding(horizontal = 16.dp, vertical = 4.dp).semantics { if (error) liveRegion = LiveRegionMode.Polite },
    color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
    style = MaterialTheme.typography.bodySmall,
)

@Composable
private fun UploadRow(actions: Actions, u: UploadUi, dates: FileDates) {
    val uploads = actions.explorer.uploads
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f).padding(vertical = 8.dp), Arrangement.spacedBy(4.dp)) {
            Text(u.name, maxLines = 1, overflow = TextOverflow.Ellipsis, style = MaterialTheme.typography.bodyMedium)
            if (u.status == UploadStatus.UPLOADING && u.size > 0) {
                LinearProgressIndicator(progress = { (u.sent.toDouble() / u.size).toFloat() }, modifier = Modifier.fillMaxWidth())
            }
            val failed = u.status == UploadStatus.ERROR || u.status == UploadStatus.NEEDS_FILE
            Text(
                when {
                    u.error != null -> workError(u.error)
                    u.wait == UploadWait.TURN -> stringResource(R.string.explorer_uploads_turn)
                    u.wait == UploadWait.NETWORK -> stringResource(R.string.explorer_uploads_offline)
                    u.status == UploadStatus.QUEUED -> stringResource(R.string.explorer_uploads_queued)
                    u.status == UploadStatus.PAUSED -> stringResource(R.string.explorer_uploads_paused)
                    u.status == UploadStatus.FINISHING -> stringResource(R.string.explorer_uploads_finishing)
                    else -> stringResource(R.string.explorer_transfer_progress, dates.bytes(u.sent), dates.bytes(u.size))
                },
                color = if (failed) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurfaceVariant,
                style = MaterialTheme.typography.bodySmall,
            )
            if (u.status == UploadStatus.NEEDS_FILE) {
                TextButton(onClick = { actions.pick(folder = false, multiple = false) { uploads.provide(u.id, it) } }) {
                    Text(stringResource(R.string.explorer_uploads_choose))
                }
            }
        }
        when (u.status) {
            UploadStatus.QUEUED, UploadStatus.UPLOADING -> IconAction(R.drawable.ic_pause, R.string.explorer_uploads_pause) { uploads.pause(u.id) }
            UploadStatus.PAUSED -> IconAction(R.drawable.ic_play, R.string.explorer_uploads_resume) { uploads.resume(u.id) }
            UploadStatus.ERROR -> TextButton(onClick = { uploads.resume(u.id) }) { Text(stringResource(R.string.retry)) }
            else -> Unit
        }
        if (u.status != UploadStatus.FINISHING) {
            IconButton({ uploads.cancel(u.id) }, Modifier.size(48.dp)) {
                Icon(painterResource(R.drawable.ic_x), stringResource(R.string.explorer_uploads_cancel_one, u.name))
            }
        }
    }
}
