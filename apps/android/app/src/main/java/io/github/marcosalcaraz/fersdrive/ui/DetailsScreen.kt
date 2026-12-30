package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.bridge.BridgeProtocol.SaveMode
import io.github.marcosalcaraz.fersdrive.explorer.Details
import io.github.marcosalcaraz.fersdrive.explorer.DetailsItem
import io.github.marcosalcaraz.fersdrive.explorer.DetailsUi
import io.github.marcosalcaraz.fersdrive.explorer.FileKind
import io.github.marcosalcaraz.fersdrive.explorer.Row as FileRow
import io.github.marcosalcaraz.fersdrive.explorer.VersionItem
import io.github.marcosalcaraz.fersdrive.explorer.Viewer

/** Panel de detalles a pantalla completa, y encima la versión que se esté viendo. */
@Composable
internal fun DetailsScreen(actions: Actions, details: Details, edit: EditState) {
    val ui by details.ui.collectAsState()
    val viewer by details.viewer.collectAsState()
    Surface(Modifier.fillMaxSize().then(if (viewer != null) Modifier.clearAndSetSemantics {} else Modifier), color = MaterialTheme.colorScheme.background) {
        Column(Modifier.fillMaxSize().safeDrawingPadding()) {
            Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                IconAction(R.drawable.ic_arrow_left, R.string.details_close, actions.explorer::closeDetails)
                Text(
                    ui.item?.let { titleOf(actions, it.row) } ?: stringResource(R.string.details_title),
                    Modifier.weight(1f).padding(horizontal = 4.dp).semantics { heading() },
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    style = MaterialTheme.typography.titleMedium,
                )
            }
            Column(Modifier.weight(1f).fillMaxWidth().verticalScroll(rememberScrollState()).padding(bottom = 24.dp)) {
                val item = ui.item
                if (ui.count > 1) {
                    Text(pluralStringResource(R.plurals.explorer_selected, ui.count, ui.count), Modifier.padding(16.dp))
                    Fact(stringResource(R.string.details_storage), rememberDates().bytes(ui.bytes))
                } else if (item != null) {
                    Facts(actions, ui, item)
                    if (item.row.canShare && !item.inTrash) SharedWithSection(actions, details, ui, item)
                    if (!item.row.folder) Versions(actions, details, ui, item, edit)
                    Hint(stringResource(R.string.details_e2e))
                }
            }
            ChangeBar(actions)
            SharingBar(actions)
            Transfers(actions)
        }
    }
    viewer?.let { key(it) { ViewerScreen(actions, it, edit) } }
}

@Composable
private fun titleOf(actions: Actions, row: FileRow) = if (row.id == actions.explorer.rootId) stringResource(R.string.root_name) else nameText(row.name)

@Composable
private fun Facts(actions: Actions, ui: DetailsUi, item: DetailsItem) {
    val dates = rememberDates()
    val row = item.row
    val meta = ui.meta
    val kind = if (row.kind != FileKind.GENERIC || meta?.mime == null) row.kind else FileKind.of(false, null, meta.mime)
    Box(Modifier.fillMaxWidth().padding(16.dp), Alignment.Center) { KindIcon(kind, 72) }
    @Composable
    fun fact(label: Int, value: String) = Fact(stringResource(label), value)
    fact(R.string.details_type, stringResource(kindLabel(kind)))
    if (!row.folder) {
        fact(R.string.details_size, meta?.let { dates.bytes(it.size) } ?: "≈ ${dates.bytes(row.size ?: 0)}")
        fact(R.string.details_storage, dates.bytes(item.bytes))
        meta?.mime?.let { fact(R.string.details_mime, it) }
    }
    val path = item.location.map { nameText(it) }
    fact(R.string.details_location, (if (item.inMyDrive) listOf(stringResource(R.string.root_name)) + path else path).joinToString(" / ").ifEmpty { "—" })
    item.sender?.let { fact(R.string.details_sender, stringResource(R.string.details_sender_value, it)) }
    fact(R.string.details_owner, if (row.foreign) row.owner ?: "—" else stringResource(R.string.details_me))
    fact(
        R.string.details_access,
        stringResource(
            when {
                row.foreign -> if (row.canWrite) R.string.details_editor else R.string.details_reader
                row.shared -> R.string.details_shared
                else -> R.string.details_not_shared
            },
        ),
    )
    fact(R.string.explorer_sort_modified, dates.long(row.updatedAt))
    meta?.mtime?.let { fact(R.string.details_original, dates.long(it)) }
    fact(R.string.details_created, dates.long(item.createdAt))
    row.trashedAt?.let { at -> fact(R.string.explorer_sort_trashed, listOfNotNull(dates.long(at), daysText(actions, row)).joinToString(" · ")) }
    fact(R.string.explorer_is_starred, stringResource(if (row.starred) R.string.details_yes else R.string.details_no))
}

/** Personas, enlaces y solicitudes de lo mío, como en «Compartir», que es donde se cambian. */
@Composable
private fun SharedWithSection(actions: Actions, details: Details, ui: DetailsUi, item: DetailsItem) {
    val dates = rememberDates()
    val explorer by actions.explorer.ui.collectAsState()
    HorizontalDivider(Modifier.padding(vertical = 8.dp))
    Text(
        stringResource(R.string.sharing_people),
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).semantics { heading() },
        style = MaterialTheme.typography.titleSmall,
    )
    val now = ui.sharing
    when {
        ui.sharingError != null -> Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                workError(ui.sharingError),
                Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium,
            )
            TextButton(details::reshare) { Text(stringResource(R.string.retry)) }
        }
        now == null -> Hint(if (explorer.synced) stringResource(R.string.loading) else workError("network"))
        else -> {
            if (now.nobody) Hint(stringResource(R.string.details_nobody))
            for (p in now.people) key(p.share.id) {
                Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).semantics(mergeDescendants = true) {}) {
                    Text(p.share.grantee.username, style = MaterialTheme.typography.bodyMedium)
                    Text(roleText(p.share.role), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    TrustBadge(p.trust)
                }
            }
            for (s in now.inherited) key(s.id) { Fact(s.grantee.username, stringResource(R.string.sharing_inherited, roleText(s.role))) }
            for (l in now.links) key(l.id) {
                val ended = l.ended(java.time.Instant.now())?.let { endedText(it) }
                Fact(stringResource(R.string.links_url), listOfNotNull(ended, linkText(l, dates)).joinToString(" · "))
            }
            for (r in now.requests) key(r.request.id) {
                Fact(
                    "${stringResource(R.string.requests_title)}: ${r.title ?: stringResource(R.string.explorer_unreadable)}",
                    requestText(r.request, r.request.state(java.time.Instant.now()), dates),
                )
            }
            if (now.rotationPending) Hint(stringResource(R.string.details_rotation_pending))
        }
    }
    if (explorer.synced) OutlinedButton({ actions.share(item.row) }, Modifier.padding(horizontal = 16.dp, vertical = 8.dp)) {
        Text(stringResource(if (now == null || now.nobody) R.string.sharing_action else R.string.details_manage_sharing))
    }
}

/** Etiqueta y valor, que el lector de pantalla dice juntos. */
@Composable
private fun Fact(label: String, value: String) = Column(Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 6.dp).semantics(mergeDescendants = true) {}) {
    Text(label, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
    Text(value, style = MaterialTheme.typography.bodyMedium)
}

@Composable
private fun Hint(text: String) =
    Text(text, Modifier.padding(16.dp), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)

@Composable
private fun Versions(actions: Actions, details: Details, ui: DetailsUi, item: DetailsItem, edit: EditState) {
    HorizontalDivider(Modifier.padding(vertical = 8.dp))
    Text(
        stringResource(R.string.details_versions),
        Modifier.padding(horizontal = 16.dp, vertical = 8.dp).semantics { heading() },
        style = MaterialTheme.typography.titleSmall,
    )
    val versions = ui.versions
    when {
        ui.error != null -> Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                transferError(ui.error),
                Modifier.weight(1f).semantics { liveRegion = LiveRegionMode.Polite },
                color = MaterialTheme.colorScheme.error,
                style = MaterialTheme.typography.bodyMedium,
            )
            TextButton(details::reload) { Text(stringResource(R.string.retry)) }
        }
        versions == null -> Hint(stringResource(R.string.loading))
        else -> versions.forEach { v -> key(v.id) { VersionRow(actions, details, item, v, edit) } }
    }
    val storage by actions.explorer.storage.collectAsState()
    storage?.keep?.let { (count, days) -> Hint(stringResource(R.string.details_retention, count, days)) }
}

@Composable
private fun VersionRow(actions: Actions, details: Details, item: DetailsItem, v: VersionItem, edit: EditState) {
    val dates = rememberDates()
    val row = item.row
    val explorer by actions.explorer.ui.collectAsState()
    val view = explorer.synced && !item.inTrash && Viewer.shows(row)
    Row(Modifier.fillMaxWidth().heightIn(min = 56.dp).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Column(
            Modifier.weight(1f).heightIn(min = 56.dp)
                .then(if (view) Modifier.clickable(onClickLabel = stringResource(R.string.details_version_view)) { details.view(v) } else Modifier)
                .semantics(mergeDescendants = true) {}.padding(start = 16.dp, top = 8.dp, bottom = 8.dp),
            Arrangement.Center,
        ) {
            Text(dates.long(v.at), style = MaterialTheme.typography.bodyMedium)
            if (v.current) Text(stringResource(R.string.details_current), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.primary)
            Text(
                listOf(
                    stringResource(R.string.details_version, v.number),
                    dates.bytes(v.size),
                    stringResource(if (v.mine) R.string.details_me else R.string.details_other_user),
                ).joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        if (explorer.synced) {
            IconAction(R.drawable.ic_download, R.string.details_version_download) { actions.save(row, SaveMode.DOWNLOAD, v.id) }
            if (restorable(row, v.current) && !item.inTrash) {
                IconAction(R.drawable.ic_history, R.string.details_version_restore) { edit.version = VersionQuestion(row.id, v, delete = false) }
            }
            if (!v.current && !row.foreign) {
                IconAction(R.drawable.ic_trash_2, R.string.details_version_delete) { edit.version = VersionQuestion(row.id, v, delete = true) }
            }
        }
    }
}

internal fun restorable(row: FileRow, current: Boolean) = !current && row.canWrite
