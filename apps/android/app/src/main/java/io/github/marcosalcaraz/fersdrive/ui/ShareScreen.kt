package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.crypto.DropReason
import io.github.marcosalcaraz.fersdrive.crypto.GrantRole
import io.github.marcosalcaraz.fersdrive.crypto.provisionalName
import io.github.marcosalcaraz.fersdrive.explorer.Candidate
import io.github.marcosalcaraz.fersdrive.explorer.DroppedGrant
import io.github.marcosalcaraz.fersdrive.explorer.Identified
import io.github.marcosalcaraz.fersdrive.explorer.LINK_MAX_DOWNLOADS
import io.github.marcosalcaraz.fersdrive.explorer.OwnerLink
import io.github.marcosalcaraz.fersdrive.explorer.OwnerRequest
import io.github.marcosalcaraz.fersdrive.explorer.PersonUi
import io.github.marcosalcaraz.fersdrive.explorer.REQUEST_MAX_BYTES
import io.github.marcosalcaraz.fersdrive.explorer.REQUEST_MAX_FILES
import io.github.marcosalcaraz.fersdrive.explorer.REQUEST_MIN_BYTES
import io.github.marcosalcaraz.fersdrive.explorer.RequestOptions
import io.github.marcosalcaraz.fersdrive.explorer.RequestUi
import io.github.marcosalcaraz.fersdrive.explorer.Secret
import io.github.marcosalcaraz.fersdrive.explorer.ShareDone
import io.github.marcosalcaraz.fersdrive.explorer.ShareNote
import io.github.marcosalcaraz.fersdrive.explorer.ShareTask
import io.github.marcosalcaraz.fersdrive.explorer.ShareUi
import io.github.marcosalcaraz.fersdrive.explorer.Stranger
import io.github.marcosalcaraz.fersdrive.explorer.To
import io.github.marcosalcaraz.fersdrive.explorer.Trust
import io.github.marcosalcaraz.fersdrive.explorer.Unreadable
import kotlinx.coroutines.delay
import java.time.Duration
import java.time.Instant

/** Como la web. */
private const val MAX_USERNAME = 32
private const val MAX_PASSWORD = 256
private const val MAX_TITLE = 200
private const val NOTE_MS = 10_000L
private const val STRANGERS = 5

/** Fallos de una rotación que se resuelven en el diálogo. */
private val IN_DIALOG = setOf("rotation_blocked", "contact_unknown")

/** El diálogo «Compartir» de la web, a pantalla completa. Hereda FLAG_SECURE de la ventana. */
@Composable
internal fun ShareScreen(actions: Actions) {
    val people = actions.explorer.people
    val state by people.ui.collectAsState()
    val ui = state ?: return
    var confirm by remember(ui.id) { mutableStateOf<Confirm?>(null) }
    var editing by remember(ui.id) { mutableStateOf<OwnerLink?>(null) }
    Dialog(onDismissRequest = people::hide, properties = DialogProperties(usePlatformDefaultWidth = false, decorFitsSystemWindows = false)) {
        Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
            Column(Modifier.fillMaxSize().safeDrawingPadding().imePadding()) {
                Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
                    IconAction(R.drawable.ic_x, R.string.sharing_done, people::hide)
                    Text(
                        stringResource(R.string.sharing_title, ui.name),
                        Modifier.weight(1f).padding(horizontal = 4.dp).semantics { heading() },
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        style = MaterialTheme.typography.titleMedium,
                    )
                }
                if (ui.busy != null) LinearProgressIndicator(Modifier.fillMaxWidth())
                Status(ui)
                Column(
                    Modifier.weight(1f).verticalScroll(rememberScrollState()).padding(16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Alerts(actions, ui)
                    if (ui.loaded) {
                        Add(actions, ui)
                        People(actions, ui) { confirm = it }
                        Links(actions, ui, { editing = it }) { confirm = it }
                        if (ui.folder) Requests(actions, ui) { confirm = it }
                    } else if (ui.busy == null) TextButton(onClick = people::reload) { Text(stringResource(R.string.retry)) }
                }
            }
        }
        confirm?.let { c ->
            AlertDialog(
                onDismissRequest = { confirm = null },
                title = { Text(c.title) },
                text = { Text(c.text) },
                confirmButton = {
                    TextButton(onClick = {
                        confirm = null
                        c.run()
                    }) { Text(c.action, color = MaterialTheme.colorScheme.error) }
                },
                dismissButton = { TextButton(onClick = { confirm = null }) { Text(stringResource(R.string.cancel)) } },
            )
        }
        editing?.let { l -> EditLink(l, { editing = null }) { password, until, max -> people.editLink(l, password, until, max) } }
    }
}

private class Confirm(val title: String, val text: String, val action: String, val run: () -> Unit)

/** Siempre a la vista, aunque la lista esté bajada. */
@Composable
private fun Status(ui: ShareUi) {
    val error = ui.error
    val text = when {
        ui.busy == ShareTask.REMOVE || ui.busy == ShareTask.ROTATE || ui.busy == ShareTask.LINK_REVOKE -> stringResource(R.string.sharing_rotating)
        error != null -> workError(error)
        else -> ui.done?.let { doneText(it) }
    } ?: return
    Text(
        text,
        Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 8.dp).semantics { liveRegion = LiveRegionMode.Polite },
        color = if (error != null && ui.busy == null) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
        style = MaterialTheme.typography.bodyMedium,
    )
}

@Composable
private fun doneText(d: ShareDone): String? = when (d.task) {
    ShareTask.ADD -> stringResource(R.string.sharing_added, d.name.orEmpty())
    ShareTask.ROLE -> stringResource(R.string.sharing_role_changed, d.name.orEmpty())
    ShareTask.REMOVE -> stringResource(R.string.sharing_removed, d.name.orEmpty())
    ShareTask.ROTATE ->
        if (d.quarantined > 0) pluralStringResource(R.plurals.sharing_rotated_quarantined, d.quarantined, d.quarantined)
        else stringResource(R.string.sharing_rotated)
    ShareTask.LINK -> stringResource(R.string.links_created)
    ShareTask.LINK_EDIT -> stringResource(R.string.links_updated)
    ShareTask.LINK_REVOKE -> stringResource(R.string.links_revoked)
    ShareTask.REQUEST -> stringResource(R.string.requests_created)
    else -> null
}

@Composable
private fun Alert(content: @Composable ColumnScope.() -> Unit) = Column(
    Modifier.fillMaxWidth().clip(RoundedCornerShape(12.dp)).background(MaterialTheme.colorScheme.surfaceContainerHigh)
        .padding(12.dp).semantics { liveRegion = LiveRegionMode.Polite },
    content = content,
)

@Composable
private fun Alerts(actions: Actions, ui: ShareUi) {
    val people = actions.explorer.people
    if (ui.dropped.isNotEmpty()) Alert { Dropped(ui.dropped) }
    val blocked = ui.blocked
    if (blocked.isNotEmpty()) Alert {
        Text(pluralStringResource(R.plurals.sharing_blocked, blocked.size, blocked.size), style = MaterialTheme.typography.bodyMedium)
        // Todos, aunque sean muchos: lo que se acepta es esta lista.
        LazyColumn(Modifier.fillMaxWidth().heightIn(max = 320.dp).padding(vertical = 8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            items(blocked.toList(), key = { it.id.toString() }) { UnreadableRow(it) }
        }
        TextButton(onClick = { people.rotate(blocked) }, enabled = ui.busy == null) {
            Text(stringResource(R.string.sharing_accept_unreadable), color = MaterialTheme.colorScheme.error)
        }
    } else if (ui.rotationPending && ui.busy == null) Alert {
        Text(stringResource(R.string.sharing_rotation_pending), style = MaterialTheme.typography.bodyMedium)
        TextButton(onClick = { people.rotate() }) { Text(stringResource(R.string.sharing_rotate_now)) }
    }
}

@Composable
private fun UnreadableRow(u: Unreadable) = Column(Modifier.fillMaxWidth().semantics(mergeDescendants = true) {}) {
    val short = u.id.toString().take(8)
    Text(
        u.name ?: stringResource(if (u.folder) R.string.sharing_unreadable_folder else R.string.sharing_unreadable_item, short),
        style = MaterialTheme.typography.bodyMedium,
    )
    val root = stringResource(R.string.root_name)
    Hint(stringResource(R.string.sharing_unreadable_in, (listOf(root) + u.path.map { it ?: "?" }).joinToString(" / ")))
    Hint(
        when {
            !u.apart -> stringResource(R.string.sharing_unreadable_rename, provisionalName(u.id))
            u.inside.isEmpty() -> stringResource(R.string.sharing_unreadable_apart)
            else -> pluralStringResource(R.plurals.sharing_unreadable_apart_with, u.inside.size, u.inside.size)
        },
    )
}

@Composable
private fun Dropped(list: List<DroppedGrant>) {
    Text(pluralStringResource(R.plurals.sharing_dropped, list.size, list.size), style = MaterialTheme.typography.bodyMedium)
    for (d in list) Text(droppedText(d), Modifier.padding(top = 4.dp), style = MaterialTheme.typography.bodySmall)
}

@Composable
private fun droppedText(d: DroppedGrant) = stringResource(
    R.string.sharing_dropped_one,
    d.username,
    stringResource(
        when (d.reason) {
            DropReason.IDENTITY -> R.string.sharing_drop_identity
            DropReason.SIGNATURE -> R.string.sharing_drop_signature
            DropReason.EPOCH -> R.string.sharing_drop_epoch
            DropReason.REVOKED -> R.string.sharing_drop_revoked
            DropReason.UNDECRYPTABLE -> R.string.sharing_drop_undecryptable
            DropReason.QUARANTINED -> R.string.sharing_drop_quarantined
        },
    ),
)

// --- Personas ------------------------------------------------------------------------------

@Composable
private fun Heading(text: Int, icon: Int) = Row(Modifier.fillMaxWidth().padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
    Icon(painterResource(icon), null, Modifier.size(20.dp))
    Text(stringResource(text), Modifier.padding(start = 8.dp).semantics { heading() }, style = MaterialTheme.typography.titleSmall)
}

@Composable
private fun Hint(text: String, modifier: Modifier = Modifier) =
    Text(text, modifier, color = MaterialTheme.colorScheme.onSurfaceVariant, style = MaterialTheme.typography.bodySmall)

@Composable
private fun Check(text: Int, checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) = Row(
    Modifier.fillMaxWidth().heightIn(min = 48.dp).toggleable(checked, enabled = enabled, role = Role.Checkbox, onValueChange = onChange),
    verticalAlignment = Alignment.CenterVertically,
) {
    Checkbox(checked, onCheckedChange = null, enabled = enabled)
    Text(stringResource(text), Modifier.padding(start = 12.dp), style = MaterialTheme.typography.bodyMedium)
}

@Composable
internal fun TrustBadge(t: Identified) = Text(
    stringResource(
        when {
            t.trust == Trust.CHANGED -> R.string.sharing_trust_changed
            t.trust == Trust.NEW -> R.string.sharing_trust_new
            t.verified -> R.string.sharing_trust_verified
            else -> R.string.sharing_trust_pinned
        },
    ),
    color = if (t.trust == Trust.CHANGED) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.primary,
    style = MaterialTheme.typography.labelMedium,
)

@Composable
private fun Fingerprint(text: String) = Text(text, fontFamily = FontFamily.Monospace, style = MaterialTheme.typography.bodyMedium)

/** Una lista cerrada de opciones, en un botón con su menú. */
@Composable
private fun <T> Choice(label: String, options: List<Pair<T, String>>, value: T, enabled: Boolean = true, onPick: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val now = options.first { it.first == value }.second
    Column {
        OutlinedButton(onClick = { open = true }, enabled = enabled, modifier = Modifier.semantics { contentDescription = "$label: $now" }) {
            Text(now)
            Icon(painterResource(R.drawable.ic_arrow_down), null, Modifier.padding(start = 8.dp).size(16.dp))
        }
        DropdownMenu(open, onDismissRequest = { open = false }) {
            for ((v, text) in options) DropdownMenuItem(
                text = { Text(text) },
                onClick = {
                    open = false
                    if (v != value) onPick(v)
                },
            )
        }
    }
}

@Composable
private fun Roles(label: String, value: GrantRole, enabled: Boolean, onPick: (GrantRole) -> Unit) = Choice(
    label,
    listOf(GrantRole.READER to stringResource(R.string.sharing_reader), GrantRole.EDITOR to stringResource(R.string.sharing_editor)),
    value,
    enabled,
    onPick,
)

@Composable
private fun Add(actions: Actions, ui: ShareUi) {
    val people = actions.explorer.people
    var name by remember(ui.id) { mutableStateOf("") }
    LaunchedEffect(ui.done) { if (ui.done?.task == ShareTask.ADD) name = "" }
    val find = { if (name.isNotBlank()) people.find(name) }
    OutlinedTextField(
        value = name,
        onValueChange = {
            name = it.take(MAX_USERNAME)
            people.forgetCandidate()
        },
        label = { Text(stringResource(R.string.sharing_username_hint)) },
        supportingText = { Text(stringResource(R.string.sharing_exact)) },
        singleLine = true,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { find() }),
        modifier = Modifier.fillMaxWidth(),
    )
    OutlinedButton(onClick = find, enabled = name.isNotBlank() && ui.busy == null) { Text(stringResource(R.string.sharing_find)) }
    ui.candidate?.let { c -> key(c) { Found(actions, ui, c) } }
}

@Composable
private fun Found(actions: Actions, ui: ShareUi, c: Candidate) {
    var verified by remember { mutableStateOf(false) }
    var accept by remember { mutableStateOf(false) }
    var role by remember { mutableStateOf(GrantRole.READER) }
    val changed = c.trust.trust == Trust.CHANGED
    Alert {
        Text(c.who.username, style = MaterialTheme.typography.titleMedium)
        TrustBadge(c.trust)
        Fingerprint(c.fingerprint)
        when {
            !c.trust.valid -> Text(stringResource(R.string.sharing_invalid_keys, c.who.username), color = MaterialTheme.colorScheme.error)
            changed -> {
                Text(
                    stringResource(R.string.sharing_changed_warning, c.who.username, c.trust.previous ?: "—"),
                    color = MaterialTheme.colorScheme.error,
                    style = MaterialTheme.typography.bodyMedium,
                )
                Check(R.string.sharing_accept_change, accept) { accept = it }
            }
            !c.trust.verified -> Check(R.string.sharing_compared, verified) { verified = it }
        }
        Row(Modifier.fillMaxWidth(), Arrangement.spacedBy(12.dp), Alignment.CenterVertically) {
            Roles(stringResource(R.string.sharing_role), role, true) { role = it }
            Button(
                onClick = { actions.explorer.people.add(c, role, verified, accept) },
                enabled = ui.busy == null && c.trust.valid && (!changed || accept),
            ) { Text(stringResource(R.string.sharing_action)) }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun People(actions: Actions, ui: ShareUi, ask: (Confirm) -> Unit) {
    Heading(R.string.sharing_people, R.drawable.ic_users)
    Column(Modifier.semantics(mergeDescendants = true) {}) {
        Text(stringResource(R.string.sharing_you), style = MaterialTheme.typography.bodyLarge)
        Hint(stringResource(R.string.sharing_owner))
    }
    for (p in ui.people) key(p.share.id) { PersonRow(actions, ui, p, ask) }
    for (s in ui.inherited) Column(Modifier.semantics(mergeDescendants = true) {}) {
        Text(s.grantee.username, style = MaterialTheme.typography.bodyLarge)
        Hint(stringResource(R.string.sharing_inherited, roleText(s.role)))
    }
    Hint(stringResource(R.string.sharing_limits))
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PersonRow(actions: Actions, ui: ShareUi, p: PersonUi, ask: (Confirm) -> Unit) {
    val people = actions.explorer.people
    var open by remember { mutableStateOf(false) }
    val name = p.share.grantee.username
    val free = ui.busy == null
    Column(Modifier.fillMaxWidth()) {
        Text(name, style = MaterialTheme.typography.bodyLarge)
        TrustBadge(p.trust)
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), itemVerticalAlignment = Alignment.CenterVertically) {
            Roles(stringResource(R.string.sharing_role_for, name), p.share.role, free) { people.changeRole(p, it) }
            TextButton(onClick = { open = !open }) { Text(stringResource(R.string.sharing_fingerprint)) }
            val remove = Confirm(
                stringResource(R.string.sharing_confirm_remove, name),
                stringResource(R.string.sharing_confirm_remove_text),
                stringResource(R.string.sharing_remove_short),
            ) { people.remove(p) }
            IconButton({ ask(remove) }, Modifier.size(48.dp), enabled = free) {
                Icon(painterResource(R.drawable.ic_trash_2), stringResource(R.string.sharing_remove, name))
            }
        }
        if (open) {
            Fingerprint(p.fingerprint)
            if (p.trust.trust == Trust.PINNED) Check(R.string.sharing_compared, p.trust.verified, free) { people.setVerified(p, it) }
        }
    }
}

// --- Enlaces -------------------------------------------------------------------------------

/** La dirección, con la clave tras «#»: copiar la marca como secreto y enviar la da a la app que se elija. */
@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Url(actions: Actions, url: Secret) = Column(Modifier.fillMaxWidth()) {
    val label = stringResource(R.string.links_url)
    Text(
        url.value,
        Modifier.fillMaxWidth().semantics { contentDescription = label },
        maxLines = 2,
        overflow = TextOverflow.Ellipsis,
        fontFamily = FontFamily.Monospace,
        style = MaterialTheme.typography.bodySmall,
    )
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        TextButton(onClick = { actions.controller.copyLink(url.value) }) { Text(stringResource(R.string.copy)) }
        TextButton(onClick = { actions.controller.sendText(url.value) }) { Text(stringResource(R.string.links_send)) }
    }
}

@Composable
internal fun linkText(l: OwnerLink, dates: FileDates): String = listOfNotNull(
    if (l.hasPassword) stringResource(R.string.links_with_password) else null,
    l.expiresAt?.let { stringResource(R.string.links_expires, dates.format(it.toEpochMilli())) } ?: stringResource(R.string.links_no_expiry),
    l.maxDownloads?.let { stringResource(R.string.links_downloads_of, l.downloads, it) }
        ?: pluralStringResource(R.plurals.links_downloads, l.downloads.coerceAtMost(1_000_000).toInt(), l.downloads),
).joinToString(" · ")

@Composable
internal fun endedText(ended: OwnerLink.Ended) = stringResource(if (ended == OwnerLink.Ended.EXPIRED) R.string.links_expired else R.string.links_exhausted)

@Composable
internal fun roleText(role: GrantRole) = stringResource(if (role == GrantRole.EDITOR) R.string.sharing_editor else R.string.sharing_reader)

@Composable
internal fun requestText(r: OwnerRequest, state: OwnerRequest.State, dates: FileDates): String = listOf(
    stringResource(
        when (state) {
            OwnerRequest.State.OPEN -> R.string.requests_open
            OwnerRequest.State.CLOSED -> R.string.requests_closed
            OwnerRequest.State.EXPIRED -> R.string.requests_expired
        },
    ),
    stringResource(R.string.requests_received, r.usedFiles, r.maxFiles),
    stringResource(R.string.requests_until, dates.format(r.expiresAt.toEpochMilli())),
).joinToString(" · ")

private fun inDays(days: Int): Instant? = if (days == 0) null else Instant.now().plus(Duration.ofDays(days.toLong())).truncatedTo(java.time.temporal.ChronoUnit.MILLIS)

@Composable
private fun days(n: Int) = if (n == 0) stringResource(R.string.links_never) else pluralStringResource(R.plurals.links_days, n, n)

@Composable
private fun Field(label: Int, control: @Composable () -> Unit) = Column {
    Text(stringResource(label), style = MaterialTheme.typography.labelLarge)
    control()
}

@Composable
private fun NumberField(label: String, value: String, valid: Boolean, onChange: (String) -> Unit) = OutlinedTextField(
    value = value,
    onValueChange = { text -> onChange(text.filter(Char::isDigit).take(9)) },
    label = { Text(label) },
    isError = !valid,
    singleLine = true,
    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
    modifier = Modifier.fillMaxWidth(),
)

@Composable
private fun PasswordField(label: Int, value: String, onChange: (String) -> Unit) = OutlinedTextField(
    value = value,
    onValueChange = { onChange(it.take(MAX_PASSWORD)) },
    label = { Text(stringResource(label)) },
    singleLine = true,
    visualTransformation = PasswordVisualTransformation(),
    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password),
    modifier = Modifier.fillMaxWidth(),
)

/** Vacío es sin tope; null, un número que no vale. */
private fun limitOf(text: String): To<Long?>? =
    if (text.isEmpty()) To(null) else text.toLongOrNull()?.takeIf { it in 1..LINK_MAX_DOWNLOADS }?.let { To(it) }

@Composable
private fun Links(actions: Actions, ui: ShareUi, edit: (OwnerLink) -> Unit, ask: (Confirm) -> Unit) {
    val people = actions.explorer.people
    HorizontalDivider()
    Heading(R.string.links_title, R.drawable.ic_external_link)
    Hint(stringResource(R.string.links_hint))
    for (l in ui.links) key(l.id) { LinkRow(actions, ui, l, edit, ask) }
    // Ni la contraseña ni lo demás se guardan con el estado de la actividad.
    var days by remember(ui.id) { mutableStateOf(0) }
    var password by remember(ui.id) { mutableStateOf("") }
    var max by remember(ui.id) { mutableStateOf("") }
    LaunchedEffect(ui.done) { if (ui.done?.task == ShareTask.LINK) password = "" }
    val limit = limitOf(max)
    Field(R.string.links_expiry) {
        Choice(stringResource(R.string.links_expiry), listOf(0, 1, 7, 30).map { it to days(it) }, days) { days = it }
    }
    PasswordField(R.string.links_password, password) { password = it }
    NumberField(stringResource(R.string.links_max), max, limit != null) { max = it }
    Button(onClick = { people.createLink(password, inDays(days), limit!!.value) }, enabled = ui.busy == null && limit != null) {
        Text(stringResource(R.string.links_create))
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun LinkRow(actions: Actions, ui: ShareUi, l: OwnerLink, edit: (OwnerLink) -> Unit, ask: (Confirm) -> Unit) {
    val people = actions.explorer.people
    val dates = rememberDates()
    val ended = l.ended(Instant.now())
    val free = ui.busy == null
    val url = ui.urls[l.id]
    Alert {
        if (ended != null) Text(
            endedText(ended),
            color = MaterialTheme.colorScheme.error,
            style = MaterialTheme.typography.labelMedium,
        )
        Text(linkText(l, dates), style = MaterialTheme.typography.bodyMedium)
        if (ended != null) Hint(stringResource(R.string.links_ended_hint))
        if (url != null) Url(actions, url)
        val revoke = Confirm(
            stringResource(R.string.links_confirm_revoke),
            stringResource(R.string.links_confirm_revoke_text),
            stringResource(R.string.links_revoke),
        ) { people.revokeLink(l) }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (url == null && ended == null) TextButton(onClick = { people.showLink(l) }, enabled = free) { Text(stringResource(R.string.links_show)) }
            TextButton(onClick = { edit(l) }, enabled = free) { Text(stringResource(R.string.links_edit)) }
            TextButton(onClick = { ask(revoke) }, enabled = free) {
                Text(stringResource(if (ended != null) R.string.links_revoke_rotate else R.string.links_revoke), color = MaterialTheme.colorScheme.error)
            }
        }
    }
}

private enum class PasswordEdit { KEEP, NEW, REMOVE }

@Composable
private fun EditLink(l: OwnerLink, onClose: () -> Unit, onDone: (To<Secret?>?, To<Instant?>?, To<Long?>?) -> Unit) {
    var days by remember { mutableStateOf<Int?>(null) }
    var mode by remember { mutableStateOf(PasswordEdit.KEEP) }
    var password by remember { mutableStateOf("") }
    val before = l.maxDownloads?.toString().orEmpty()
    var max by remember { mutableStateOf(before) }
    val limit = limitOf(max)
    val keep = stringResource(R.string.links_keep)
    AlertDialog(
        onDismissRequest = onClose,
        title = { Text(stringResource(R.string.links_edit)) },
        text = {
            Column(Modifier.verticalScroll(rememberScrollState()), Arrangement.spacedBy(12.dp)) {
                Field(R.string.links_expiry) {
                    Choice(stringResource(R.string.links_expiry), listOf<Pair<Int?, String>>(null to keep) + listOf(0, 1, 7, 30).map { it to days(it) }, days) { days = it }
                }
                Field(R.string.links_password_change) {
                    Choice(
                        stringResource(R.string.links_password_change),
                        listOfNotNull(
                            PasswordEdit.KEEP to keep,
                            PasswordEdit.NEW to stringResource(R.string.links_password_new),
                            if (l.hasPassword) PasswordEdit.REMOVE to stringResource(R.string.links_password_remove) else null,
                        ),
                        mode,
                    ) { mode = it }
                }
                if (mode == PasswordEdit.NEW) PasswordField(R.string.links_password_field, password) { password = it }
                NumberField(stringResource(R.string.links_max), max, limit != null) { max = it }
            }
        },
        confirmButton = {
            TextButton(
                onClick = {
                    onClose()
                    onDone(
                        when (mode) {
                            PasswordEdit.KEEP -> null
                            PasswordEdit.NEW -> To(Secret(password))
                            PasswordEdit.REMOVE -> To(null)
                        },
                        days?.let { To(inDays(it)) },
                        limit.takeIf { max != before },
                    )
                },
                enabled = limit != null && (mode != PasswordEdit.NEW || password.isNotEmpty()) && (mode != PasswordEdit.KEEP || days != null || max != before),
            ) { Text(stringResource(R.string.explorer_save)) }
        },
        dismissButton = { TextButton(onClick = onClose) { Text(stringResource(R.string.cancel)) } },
    )
}

// --- Solicitudes ---------------------------------------------------------------------------

@Composable
private fun Requests(actions: Actions, ui: ShareUi, ask: (Confirm) -> Unit) {
    val people = actions.explorer.people
    val dates = rememberDates()
    HorizontalDivider()
    Heading(R.string.requests_title, R.drawable.ic_inbox)
    Hint(stringResource(R.string.requests_hint))
    if (ui.received > 0) Hint(pluralStringResource(R.plurals.requests_pending, ui.received, ui.received))
    for (r in ui.requests) key(r.request.id) { RequestRow(actions, ui, r, ask) }
    var title by remember(ui.id) { mutableStateOf("") }
    var days by remember(ui.id) { mutableStateOf(7) }
    var files by remember(ui.id) { mutableStateOf("20") }
    var mb by remember(ui.id) { mutableStateOf("1000") }
    var askName by remember(ui.id) { mutableStateOf(true) }
    LaunchedEffect(ui.done) { if (ui.done?.task == ShareTask.REQUEST) title = "" }
    val maxFiles = files.toLongOrNull()?.takeIf { it in 1..REQUEST_MAX_FILES }
    val maxBytes = mb.toLongOrNull()?.times(1_000_000)?.takeIf { it in REQUEST_MIN_BYTES..REQUEST_MAX_BYTES }
    OutlinedTextField(
        value = title,
        onValueChange = { title = it.take(MAX_TITLE) },
        label = { Text(stringResource(R.string.requests_name)) },
        singleLine = true,
        modifier = Modifier.fillMaxWidth(),
    )
    Field(R.string.links_expiry) {
        Choice(stringResource(R.string.links_expiry), listOf(1, 7, 30, 90).map { it to days(it) }, days) { days = it }
    }
    NumberField(stringResource(R.string.requests_max_files), files, maxFiles != null) { files = it }
    NumberField(stringResource(R.string.requests_max_size, dates.bytes(maxBytes ?: 0)), mb, maxBytes != null) { mb = it }
    Check(R.string.requests_ask_name, askName) { askName = it }
    Button(
        onClick = { people.createRequest(RequestOptions(title.trim(), askName, inDays(days)!!, maxFiles!!, maxBytes!!)) },
        enabled = ui.busy == null && title.isNotBlank() && maxFiles != null && maxBytes != null,
    ) { Text(stringResource(R.string.requests_create)) }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun RequestRow(actions: Actions, ui: ShareUi, item: RequestUi, ask: (Confirm) -> Unit) {
    val people = actions.explorer.people
    val r = item.request
    val dates = rememberDates()
    val state = r.state(Instant.now())
    val open = state == OwnerRequest.State.OPEN
    val free = ui.busy == null
    val url = ui.urls[r.id]
    Alert {
        Text(item.title ?: stringResource(R.string.explorer_unreadable), style = MaterialTheme.typography.titleSmall)
        Text(requestText(r, state, dates), style = MaterialTheme.typography.bodyMedium)
        if (url != null && open) Url(actions, url)
        val close = Confirm(
            stringResource(R.string.requests_confirm_close), stringResource(R.string.requests_confirm_close_text), stringResource(R.string.requests_close),
        ) { people.closeRequest(r) }
        val delete = Confirm(
            stringResource(R.string.requests_confirm_delete), stringResource(R.string.requests_confirm_delete_text), stringResource(R.string.requests_delete),
        ) { people.deleteRequest(r) }
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            if (open && url == null) TextButton(onClick = { people.showRequest(r) }, enabled = free) { Text(stringResource(R.string.links_show)) }
            if (open) TextButton(onClick = { ask(close) }, enabled = free) { Text(stringResource(R.string.requests_close)) }
            TextButton(onClick = { ask(delete) }, enabled = free) { Text(stringResource(R.string.requests_delete), color = MaterialTheme.colorScheme.error) }
        }
    }
}

// --- Avisos fuera del diálogo --------------------------------------------------------------

/** Quien comparte conmigo y está sin aceptar, con su huella: lo que se acepta es lo que se lee aquí. */
@Composable
internal fun Strangers(actions: Actions, all: List<Stranger>) {
    if (all.isEmpty()) return
    val note by actions.explorer.people.note.collectAsState()
    Column(
        Modifier.fillMaxWidth().heightIn(max = 280.dp).verticalScroll(rememberScrollState()).padding(horizontal = 16.dp, vertical = 4.dp),
        Arrangement.spacedBy(8.dp),
    ) {
        for (s in all.take(STRANGERS)) Alert {
            val name = s.owner.username
            val new = s.trust.trust == Trust.NEW
            Text(
                when {
                    !s.trust.valid -> stringResource(R.string.sharing_invalid_keys, name)
                    new -> stringResource(R.string.sharing_owner_new, name, s.fingerprint)
                    else -> stringResource(R.string.sharing_owner_changed, name, s.fingerprint)
                },
                style = MaterialTheme.typography.bodyMedium,
            )
            if (s.trust.valid) TextButton(onClick = { actions.explorer.people.acceptOwner(s) }, enabled = note?.running != true) {
                Text(stringResource(if (new) R.string.sharing_accept else R.string.sharing_accept_key))
            }
        }
        if (all.size > STRANGERS) Hint(stringResource(R.string.sharing_more_strangers))
    }
}

/** Lo que se hizo sin diálogo o acabó mal con él cerrado, y las rotaciones que se retomaron. */
@Composable
internal fun SharingBar(actions: Actions) {
    val people = actions.explorer.people
    val note by people.note.collectAsState()
    val pending by people.pending.collectAsState()
    note?.let { n ->
        LaunchedEffect(n) {
            if (!n.running && n.error == null) {
                delay(NOTE_MS)
                people.dismissNote()
            }
        }
        Bar(noteText(n), n.error != null, n.running, if (n.running) null else people::dismissNote)
    }
    if (pending.empty) return
    val lines = ArrayList<String>()
    if (pending.done > 0) lines += pluralStringResource(R.plurals.sharing_rotated_pending, pending.done, pending.done)
    if (pending.dropped.isNotEmpty()) {
        lines += pluralStringResource(R.plurals.sharing_dropped_pending, pending.dropped.size, pending.dropped.size, pending.dropped.map { droppedText(it) }.joinToString(" "))
    }
    if (pending.unconfirmed.isNotEmpty()) lines += stringResource(R.string.sharing_unconfirmed, pending.unconfirmed.map { nameText(it.name) }.joinToString())
    if (pending.failed.isNotEmpty()) {
        lines += stringResource(
            R.string.sharing_failed,
            pending.failed.map { nameText(it.first.name) }.joinToString(),
            pending.failed.map { it.second }.distinct().map { workError(it) }.joinToString(" "),
        )
    }
    if (lines.isNotEmpty()) Bar(lines.joinToString("\n"), pending.failed.isNotEmpty(), false, people::dismissPending) {
        // Lo que tiene que decidir el dueño se abre; lo demás se puede repetir desde aquí.
        val decide = pending.unconfirmed + pending.failed.filter { it.second in IN_DIALOG }.map { it.first }
        if (pending.failed.any { it.second !in IN_DIALOG }) TextButton(onClick = people::retry) { Text(stringResource(R.string.retry)) }
        else decide.firstOrNull()?.let { at ->
            TextButton(onClick = { people.openPending(at.id) }) { Text(stringResource(R.string.sharing_action)) }
        }
    }
    pending.missing.firstOrNull()?.let { id ->
        Bar(stringResource(R.string.sharing_missing, id.toString()), true, false, null) {
            TextButton(onClick = { people.discard(id) }) { Text(stringResource(R.string.sharing_discard)) }
        }
    }
}

@Composable
private fun noteText(n: ShareNote): String = when {
    n.running -> stringResource(R.string.explorer_change_running)
    n.error != null -> listOfNotNull(n.name, workError(n.error)).joinToString(": ")
    n.task == ShareTask.LEAVE -> stringResource(R.string.sharing_left)
    n.task == ShareTask.OWNER -> stringResource(R.string.sharing_accepted, n.name.orEmpty())
    else -> stringResource(R.string.requests_accepted)
}

@Composable
private fun Bar(text: String, error: Boolean, running: Boolean, dismiss: (() -> Unit)?, action: @Composable () -> Unit = {}) = Surface(tonalElevation = 6.dp) {
    Column(Modifier.fillMaxWidth()) {
        if (running) LinearProgressIndicator(Modifier.fillMaxWidth())
        Row(Modifier.fillMaxWidth().heightIn(min = 48.dp).padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                text,
                Modifier.weight(1f).heightIn(max = 200.dp).verticalScroll(rememberScrollState()).padding(vertical = 8.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                color = if (error) MaterialTheme.colorScheme.error else MaterialTheme.colorScheme.onSurface,
                style = MaterialTheme.typography.bodyMedium,
            )
            action()
            if (dismiss != null) IconAction(R.drawable.ic_x, R.string.explorer_transfer_dismiss, dismiss)
        }
    }
}

/** «Quitar de compartido conmigo». */
@Composable
internal fun LeaveDialog(actions: Actions, edit: EditState) {
    val row = edit.leaving ?: return
    val name = nameText(row.name)
    val close = { edit.leaving = null }
    AlertDialog(
        onDismissRequest = close,
        title = { Text(stringResource(R.string.sharing_leave_title)) },
        text = { Text(stringResource(R.string.sharing_leave_body, name)) },
        confirmButton = {
            TextButton(onClick = {
                close()
                actions.explorer.closeViewer()
                actions.explorer.people.leave(row.id, name)
            }) { Text(stringResource(R.string.sharing_leave), color = MaterialTheme.colorScheme.error) }
        },
        dismissButton = { TextButton(onClick = close) { Text(stringResource(R.string.cancel)) } },
    )
}
