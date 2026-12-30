package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.material3.AlertDialog
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.crypto.Id
import io.github.marcosalcaraz.fersdrive.explorer.ExplorerUi
import io.github.marcosalcaraz.fersdrive.explorer.NodeName
import io.github.marcosalcaraz.fersdrive.explorer.Row as FileRow
import io.github.marcosalcaraz.fersdrive.explorer.Section
import io.github.marcosalcaraz.fersdrive.explorer.VersionItem
import io.github.marcosalcaraz.fersdrive.explorer.trashDaysLeft

/** Lo que se va a eliminar para siempre: justo lo que se enseñó al preguntar, aunque llegue más a la papelera. */
internal class Purge(val ids: List<Id>, val name: String?, val all: Boolean) {
    constructor(rows: List<FileRow>) : this(rows.map { it.id }, (rows.singleOrNull()?.name as? NodeName.Known)?.name, false)
}

/** [delete]: borrarla; si no, hacerla vigente. */
internal class VersionQuestion(val node: Id, val version: VersionItem, val delete: Boolean)

/** «quedan 12 días», si está en la papelera y se sabe cuánto guarda el servidor. */
@Composable
internal fun daysText(actions: Actions, row: FileRow): String? {
    val at = row.trashedAt ?: return null
    val storage by actions.explorer.storage.collectAsState()
    val left = trashDaysLeft(at, storage?.trashDays ?: return null, System.currentTimeMillis())
    return pluralStringResource(R.plurals.explorer_days_left, left, left)
}

/** Cuánto dura lo de la papelera, y vaciarla. */
@Composable
internal fun TrashNotice(actions: Actions, ui: ExplorerUi, edit: EditState) {
    if (ui.place != Section.TRASH || ui.rows.isEmpty()) return
    val storage by actions.explorer.storage.collectAsState()
    val text = storage?.trashDays?.let { pluralStringResource(R.plurals.explorer_trash_note, it, it) } ?: stringResource(R.string.explorer_trash_note_short)
    if (ui.synced) Notice(text, R.string.explorer_empty_trash) { edit.purging = Purge(ui.rows.map { it.id }, null, all = true) }
    else Notice(text)
}

/** Confirmaciones de lo que no se puede deshacer, y de restaurar una versión. */
@Composable
internal fun TrashDialogs(actions: Actions, edit: EditState) {
    val changes = actions.explorer.changes
    edit.purging?.let { p ->
        val n = p.ids.size
        Confirm(
            title = when {
                p.all -> stringResource(R.string.explorer_empty_trash_title)
                n == 1 -> stringResource(R.string.explorer_purge_title)
                else -> pluralStringResource(R.plurals.explorer_purge_many, n, n)
            },
            text = if (p.name != null) stringResource(R.string.explorer_purge_one, p.name) else pluralStringResource(R.plurals.explorer_purge_text, n, n),
            confirm = if (p.all) R.string.explorer_empty_trash else R.string.explorer_purge,
            danger = true,
            onClose = { edit.purging = null },
        ) {
            actions.explorer.select(emptySet())
            changes.purge(p.ids)
        }
    }
    edit.version?.let { q ->
        val date = rememberDates().long(q.version.at)
        Confirm(
            title = stringResource(if (q.delete) R.string.explorer_version_delete_title else R.string.explorer_version_restore_title),
            text = stringResource(if (q.delete) R.string.explorer_version_delete_text else R.string.explorer_version_restore_text, date),
            confirm = if (q.delete) R.string.explorer_purge else R.string.explorer_restore,
            danger = q.delete,
            onClose = { edit.version = null },
        ) { if (q.delete) changes.deleteVersion(q.node, q.version.id) else changes.restoreVersion(q.node, q.version.id) }
    }
}

@Composable
private fun Confirm(title: String, text: String, confirm: Int, danger: Boolean, onClose: () -> Unit, onConfirm: () -> Unit) = AlertDialog(
    onDismissRequest = onClose,
    title = { Text(title) },
    text = { Text(text) },
    confirmButton = {
        TextButton(
            onClick = {
                onClose()
                onConfirm()
            },
        ) { Text(stringResource(confirm), color = if (danger) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary) }
    },
    dismissButton = { TextButton(onClick = onClose) { Text(stringResource(R.string.cancel)) } },
)
