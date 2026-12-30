package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.Screen
import io.github.marcosalcaraz.fersdrive.account.AccountPanel
import io.github.marcosalcaraz.fersdrive.account.DeviceSession
import io.github.marcosalcaraz.fersdrive.account.Done
import io.github.marcosalcaraz.fersdrive.account.Page
import io.github.marcosalcaraz.fersdrive.account.PanelUi
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.login.LoginError
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/**
 * Ajustes de la cuenta, con las mismas secciones y textos que la página de la web. Las contraseñas solo
 * viven en esta composición (`remember`, nunca `rememberSaveable`) y la ventana impide capturas.
 */
@Composable
internal fun AccountSettingsScreen(controller: AppController, accountId: String, panel: AccountPanel) {
    val ui by panel.ui.collectAsState()
    val account = controller.account(accountId) ?: return
    SecretScreen(controller)
    Column(Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).safeDrawingPadding().imePadding()) {
        Row(Modifier.fillMaxWidth().padding(horizontal = 4.dp), verticalAlignment = Alignment.CenterVertically) {
            IconAction(R.drawable.ic_arrow_left, R.string.viewer_back) { controller.handleBack() }
            Text(
                stringResource(title(ui.page)),
                style = MaterialTheme.typography.titleLarge,
                modifier = Modifier.padding(8.dp).semantics { heading() },
            )
        }
        key(ui.page) {
            Column(
                Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 24.dp, vertical = 8.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                AccountNotices(controller, accountId, inset = false)
                ui.done?.let { Text(stringResource(doneText(it)), color = MaterialTheme.colorScheme.primary, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
                ui.error?.let { SettingsError(it) }
                if (ui.me == null && ui.page != Page.ABOUT && ui.page != Page.SESSIONS) {
                    if (ui.loading) Working(R.string.loading)
                    else OutlinedButton(onClick = panel::refresh) { Text(stringResource(R.string.retry)) }
                }
                when (ui.page) {
                    Page.INDEX -> Index(controller, account.origin, panel, ui)
                    Page.PASSWORD -> if (ui.me != null) key(ui.form) { ChangePassword(panel, ui) }
                    Page.TOTP -> if (ui.me != null) key(ui.form) { TwoFactor(controller, panel, ui) }
                    Page.RECOVERY -> if (ui.me != null) key(ui.form) { NewRecoveryKey(controller, account.origin, panel, ui) }
                    Page.SESSIONS -> Sessions(panel, ui)
                    Page.DATA -> LocalData(panel, ui)
                    Page.ABOUT -> AboutServer(controller, account.origin, panel, ui)
                }
            }
        }
    }
}

private fun title(page: Page) = when (page) {
    Page.INDEX -> R.string.explorer_account_settings
    Page.PASSWORD -> R.string.account_password_title
    Page.TOTP -> R.string.totp_title
    Page.RECOVERY -> R.string.recovery_key_label
    Page.SESSIONS -> R.string.sessions_title
    Page.DATA -> R.string.local_data_title
    Page.ABOUT -> R.string.server_about_title
}

private fun doneText(done: Done) = when (done) {
    Done.PASSWORD_CHANGED -> R.string.account_password_done
    Done.PASSWORD_OTHER -> R.string.account_password_other
    Done.KEY_SAVED -> R.string.recovery_done
    Done.KEY_SAVED_MAYBE -> R.string.recovery_done_maybe
    Done.KEY_DISCARDED -> R.string.recovery_discarded
    Done.TOTP_ON -> R.string.totp_on_done
    Done.TOTP_OFF -> R.string.totp_off_done
    Done.TOTP_DISCARDED -> R.string.totp_discarded
    Done.SESSIONS_CLOSED -> R.string.sessions_closed
    Done.DATA_CLEARED -> R.string.local_data_cleared
}

@Composable
private fun SettingsError(e: LoginError) {
    val own = when (e.code) {
        "wrong_password", "invalid_credentials" -> R.string.explorer_wrong_password
        "conflict" -> R.string.account_error_changed
        "identity_mismatch" -> R.string.account_error_identity
        "password_maybe" -> R.string.account_error_password_maybe
        "recovery_maybe" -> R.string.account_error_recovery_maybe
        "recovery_pending" -> R.string.account_error_recovery_pending
        "doubt_kept" -> R.string.account_error_doubt_kept
        "doubt_unsaved" -> R.string.account_error_doubt_unsaved
        "totp_maybe" -> R.string.account_error_totp_maybe
        "totp_which" -> R.string.account_error_totp_which
        "totp_off_maybe" -> R.string.account_error_totp_off_maybe
        "sessions_maybe" -> R.string.account_error_sessions_maybe
        "web_data" -> R.string.account_error_web_data
        "interrupted" -> R.string.account_error_interrupted
        "strength_unavailable" -> R.string.account_error_strength_settings
        "http_error", "bad_response", "redirected" -> R.string.account_error_unexpected
        else -> return ErrorLine(e)
    }
    Text(
        stringResource(own),
        color = MaterialTheme.colorScheme.error,
        modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
    )
}

/** Avisos de seguridad de la cuenta: se ven en el explorador y en sus ajustes. */
@Composable
internal fun AccountNotices(controller: AppController, accountId: String, inset: Boolean = true) {
    val panels by controller.panels.open.collectAsState()
    val panel = panels[accountId] ?: return
    val ui by panel.ui.collectAsState()
    val me = ui.me
    if (me != null && me.failedLogins > 0) {
        val text = me.lastFailedAt?.let { pluralStringResource(R.plurals.failed_logins, me.failedLogins, me.failedLogins, dateTime(it)) }
            ?: pluralStringResource(R.plurals.failed_logins_undated, me.failedLogins, me.failedLogins)
        NoticeCard(text, inset) {
            if (inset) TextButton(onClick = { controller.showAccountSettings() }) { Text(stringResource(R.string.failed_logins_review)) }
            TextButton(onClick = panel::ackFailedLogins) { Text(stringResource(R.string.failed_logins_ack)) }
        }
    }
    if (ui.doubt.password != null) {
        NoticeCard(stringResource(if (ui.oldPassword) R.string.password_maybe_old else R.string.password_maybe_notice), inset) {
            TextButton(onClick = panel::check, enabled = !ui.busy) { Text(stringResource(R.string.password_maybe_check)) }
            Resolved(ui) { panel.resolve { copy(password = null) } }
        }
    }
    // Con la clave aún a mano, se repite el envío en vez de esto.
    if (ui.doubt.recovery && !ui.canResend && !ui.busy) {
        NoticeCard(stringResource(if (ui.doubt.sealed) R.string.recovery_sealed_notice else R.string.recovery_maybe_notice), inset) { Resolved(ui) { panel.resolve { copy(recovery = false) } } }
    }
    if (ui.doubt.totp && !ui.busy) {
        NoticeCard(stringResource(if (me?.totp == true) R.string.totp_which_notice else R.string.totp_maybe_notice), inset) {
            Resolved(ui) { panel.resolve { copy(totp = false) } }
        }
    }
    if (ui.doubt.unreadable) {
        NoticeCard(stringResource(R.string.doubt_unreadable_notice), inset) { Resolved(ui) { panel.resolve { copy(unreadable = false) } } }
    }
    ui.settled?.let {
        NoticeCard(stringResource(doneText(it)), inset) {
            TextButton(onClick = panel::dismissSettled) { Text(stringResource(R.string.failed_logins_ack)) }
        }
    }
}

@Composable
private fun Resolved(ui: PanelUi, run: () -> Unit) =
    TextButton(onClick = run, enabled = !ui.busy) { Text(stringResource(R.string.doubt_resolved)) }

@Composable
private fun NoticeCard(text: String, inset: Boolean, actions: @Composable () -> Unit) = Column(
    Modifier.fillMaxWidth().padding(horizontal = if (inset) 16.dp else 0.dp, vertical = 4.dp).clip(RoundedCornerShape(12.dp))
        .background(MaterialTheme.colorScheme.surfaceContainerHigh).padding(start = 12.dp, end = 12.dp, top = 12.dp),
) {
    Text(text, Modifier.semantics { liveRegion = LiveRegionMode.Polite }, style = MaterialTheme.typography.bodyMedium)
    FlowRow { actions() }
}

@Composable
private fun Index(controller: AppController, origin: String, panel: AccountPanel, ui: PanelUi) {
    val me = ui.me
    Text(listOfNotNull(me?.username, ServerUrl.displayHost(origin)).joinToString(" · "), style = MaterialTheme.typography.bodyMedium)
    Item(R.string.account_password_title, null) {
        // Sin medidor no se puede exigir aquí la misma fortaleza: ese cambio se hace en la web.
        if (panel.canChangePassword) panel.open(Page.PASSWORD)
        else {
            controller.show(Screen.WEB)
            controller.explorers.openInWeb(controller.activeId.value ?: return@Item, "/settings")
        }
    }
    val totp = when {
        me == null -> null
        me.totp -> R.string.totp_state_on
        else -> R.string.totp_state_off
    }
    Item(R.string.totp_title, totp) { panel.open(Page.TOTP) }
    Item(R.string.recovery_key_label, null) { panel.open(Page.RECOVERY) }
    Item(R.string.sessions_title, null) { panel.open(Page.SESSIONS) }
    Item(R.string.local_data_title, null) { panel.open(Page.DATA) }
    Item(R.string.server_about_title, null) { panel.open(Page.ABOUT) }
    HorizontalDivider()
    Item(R.string.app_settings, R.string.app_settings_help) { controller.show(Screen.SETTINGS) }
}

@Composable
private fun Item(title: Int, detail: Int?, onClick: () -> Unit) = Column(
    Modifier.fillMaxWidth().clip(RoundedCornerShape(8.dp)).clickable(role = Role.Button, onClick = onClick)
        .heightIn(min = 48.dp).padding(vertical = 8.dp),
    verticalArrangement = Arrangement.Center,
) {
    Text(stringResource(title), style = MaterialTheme.typography.bodyLarge)
    detail?.let { Text(stringResource(it), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
}

@Composable
private fun CurrentPassword(value: String, busy: Boolean, label: Int = R.string.login_password, onChange: (String) -> Unit) =
    PasswordField(label, value, busy, ImeAction.Next, type = ContentType.Password, onChange = onChange)

@Composable
private fun ChangePassword(panel: AccountPanel, ui: PanelUi) {
    var current by remember { mutableStateOf("") }
    var next by remember { mutableStateOf<String?>(null) }
    CurrentPassword(current, ui.busy, R.string.account_password_current) { current = it }
    NewPassword(R.string.password_new, ui.me?.username.orEmpty(), ui.busy, { _, p -> panel.score(p) }) { next = it }
    Text(stringResource(R.string.account_password_help), style = MaterialTheme.typography.bodySmall)
    if (ui.busy) Working(R.string.account_working)
    else Button(enabled = current.isNotEmpty() && next != null, onClick = { next?.let { panel.changePassword(current, it) } }) {
        Text(stringResource(R.string.account_password_submit))
    }
}

@Composable
private fun TwoFactor(controller: AppController, panel: AccountPanel, ui: PanelUi) {
    val me = ui.me ?: return
    var password by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    val secret = ui.totp
    when {
        me.totp && me.admin -> Text(stringResource(R.string.totp_admin_required))
        me.totp -> {
            Text(stringResource(R.string.totp_enabled))
            if (ui.doubt.totp) Text(stringResource(R.string.totp_which_disable))
            CurrentPassword(password, ui.busy) { password = it }
            CodeField(code, !ui.busy, null) { code = it }
            if (ui.busy) Working(R.string.account_working)
            else Button(enabled = password.isNotEmpty() && code.length == 6, onClick = { panel.disableTotp(password, code) }) {
                Text(stringResource(R.string.totp_disable))
            }
        }
        secret != null -> {
            TotpKey(controller, secret)
            CodeField(code, !ui.busy, null) { code = it }
            if (ui.busy) Working(R.string.account_working)
            else Button(enabled = code.length == 6, onClick = { panel.enableTotp(code) }) { Text(stringResource(R.string.totp_enable)) }
        }
        else -> {
            Text(stringResource(if (me.admin) R.string.totp_admin_missing else R.string.totp_optional))
            CurrentPassword(password, ui.busy) { password = it }
            if (ui.busy) Working(R.string.account_working)
            else Button(enabled = password.isNotEmpty(), onClick = { panel.beginTotp(password) }) { Text(stringResource(R.string.totp_start)) }
        }
    }
}

@Composable
private fun NewRecoveryKey(controller: AppController, origin: String, panel: AccountPanel, ui: PanelUi) {
    val shown = ui.key
    when {
        shown != null -> key(shown) {
            KeyStep(
                controller, origin, shown,
                title = R.string.recovery_new_title,
                confirm = R.string.recovery_save,
                gate = { button -> button(null, !ui.busy) },
            ) { typed, _ -> panel.confirmKey(typed) }
            Text(stringResource(R.string.recovery_leave_hint), style = MaterialTheme.typography.bodySmall)
        }
        ui.canResend && !ui.busy -> Button(onClick = panel::resendKey) { Text(stringResource(R.string.retry)) }
        ui.busy -> Working(R.string.account_working)
        else -> {
            var password by remember { mutableStateOf("") }
            Text(stringResource(R.string.recovery_generate_explain))
            CurrentPassword(password, false) { password = it }
            var asking by remember { mutableStateOf(false) }
            if (asking) {
                Confirm(R.string.recovery_generate, R.string.recovery_generate_despite, { asking = false }) { panel.newKey(password, despiteDoubt = true) }
            }
            Button(enabled = password.isNotEmpty(), onClick = { if (ui.doubt.recoveryPending) asking = true else panel.newKey(password) }) { Text(stringResource(R.string.recovery_generate)) }
        }
    }
}

@Composable
private fun Sessions(panel: AccountPanel, ui: PanelUi) {
    var asking by remember { mutableStateOf(false) }
    Text(stringResource(R.string.sessions_explain))
    ui.sessions?.forEach { s -> key(s.id) { SessionRow(s, ui.busy) { panel.closeSession(s.id) } } }
    if (ui.busy) Working(R.string.account_working)
    else {
        if (ui.sessions == null) OutlinedButton(onClick = panel::refresh) { Text(stringResource(R.string.retry)) }
        if (ui.sessions.orEmpty().any { !it.current }) {
            OutlinedButton(onClick = panel::closeOthers) { Text(stringResource(R.string.sessions_close_others)) }
        }
        TextButton(onClick = { asking = true }) { Text(stringResource(R.string.sessions_logout_all), color = MaterialTheme.colorScheme.error) }
    }
    if (ui.canLeave && !ui.busy) OutlinedButton(onClick = panel::leaveHere) { Text(stringResource(R.string.sessions_leave_here)) }
    if (asking) Confirm(R.string.sessions_logout_all, R.string.sessions_logout_all_confirm, { asking = false }, panel::closeAll)
}

@Composable
private fun SessionRow(s: DeviceSession, busy: Boolean, onClose: () -> Unit) = Card(Modifier.fillMaxWidth()) {
    Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        val name = s.label ?: stringResource(R.string.sessions_unknown)
        Column(Modifier.semantics(mergeDescendants = true) {}, verticalArrangement = Arrangement.spacedBy(4.dp)) {
            Text(name, style = MaterialTheme.typography.titleSmall)
            if (s.current) Text(stringResource(R.string.sessions_current), color = MaterialTheme.colorScheme.primary, style = MaterialTheme.typography.labelLarge)
            Text(
                listOfNotNull(
                    stringResource(R.string.sessions_last_seen, dateTime(s.lastSeen)),
                    stringResource(R.string.sessions_started, dateTime(s.createdAt)),
                    if (s.remember) stringResource(R.string.sessions_remembered) else null,
                ).joinToString(" · "),
                style = MaterialTheme.typography.bodySmall,
            )
        }
        if (!s.current) TextButton(onClick = onClose, enabled = !busy) { Text(stringResource(R.string.sessions_close)) }
    }
}

@Composable
private fun LocalData(panel: AccountPanel, ui: PanelUi) {
    var forgetting by remember { mutableStateOf(false) }
    Text(stringResource(R.string.local_data_explain))
    OutlinedButton(onClick = panel::clearLocalData, enabled = !ui.busy && ui.me != null) { Text(stringResource(R.string.local_data_clear)) }
    TextButton(onClick = { forgetting = true }, enabled = !ui.busy && ui.me != null) { Text(stringResource(R.string.explorer_forget)) }
    if (forgetting) Confirm(null, R.string.explorer_forget_confirm, { forgetting = false }, panel::forgetMarks)
}

@Composable
private fun AboutServer(controller: AppController, origin: String, panel: AccountPanel, ui: PanelUi) {
    Text(listOf(ui.brand, ServerUrl.displayHost(origin)).filter { it.isNotEmpty() }.joinToString(" · "))
    val about = ui.about
    if (about == null) {
        if (ui.busy) Working(R.string.loading)
        else OutlinedButton(onClick = panel::refresh) { Text(stringResource(R.string.retry)) }
        return
    }
    Text(stringResource(R.string.server_version, about.version))
    TextButton(onClick = { controller.openExternal(AUTHOR_URL) }) { Text(stringResource(R.string.attribution)) }
    Text(stringResource(R.string.license_summary), style = MaterialTheme.typography.bodySmall)
    TextButton(onClick = { controller.openExternal(LICENSE_URL) }) { Text(stringResource(R.string.license_read)) }
    // Con código propio enlazado manda el de la instancia (AGPLv3 §13); si no, el original.
    TextButton(onClick = { controller.openExternal(about.sourceUrl ?: SOURCE_URL) }) {
        Text(stringResource(if (about.sourceUrl != null) R.string.server_source else R.string.server_source_upstream))
    }
    if (about.sourceUrl == null) Text(stringResource(R.string.server_source_modified), style = MaterialTheme.typography.bodySmall)
    about.notice.text(language())?.let {
        Text(stringResource(R.string.server_notice), style = MaterialTheme.typography.titleMedium, modifier = Modifier.semantics { heading() })
        Text(it, style = MaterialTheme.typography.bodyMedium)
    }
}

@Composable
private fun Confirm(title: Int?, text: Int, close: () -> Unit, run: () -> Unit) = AlertDialog(
    onDismissRequest = close,
    title = title?.let { { Text(stringResource(it)) } },
    text = { Text(stringResource(text)) },
    confirmButton = {
        TextButton(onClick = {
            close()
            run()
        }) { Text(stringResource(R.string.explorer_continue)) }
    },
    dismissButton = { TextButton(onClick = close) { Text(stringResource(R.string.cancel)) } },
)

@Composable
private fun dateTime(at: Long): String {
    val locale = LocalConfiguration.current.locales[0]
    return remember(at, locale) {
        DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM, FormatStyle.SHORT).withLocale(locale)
            .format(Instant.ofEpochMilli(at).atZone(ZoneId.systemDefault()))
    }
}
