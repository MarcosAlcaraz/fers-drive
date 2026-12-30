package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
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
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.platform.LocalConfiguration
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.login.LoginError
import io.github.marcosalcaraz.fersdrive.login.LoginMode
import io.github.marcosalcaraz.fersdrive.login.LoginUi
import io.github.marcosalcaraz.fersdrive.login.NativeLogin
import io.github.marcosalcaraz.fersdrive.login.TurnstileBox
import io.github.marcosalcaraz.fersdrive.login.TurnstileConfig
import io.github.marcosalcaraz.fersdrive.login.TurnstilePage

/**
 * Inicio de sesión de una cuenta, encima de su WebView. La contraseña solo vive en esta composición:
 * no se guarda con el estado de la actividad y se vacía en cuanto deja de hacer falta.
 */
@Composable
fun LoginScreen(controller: AppController, accountId: String, ui: LoginUi) {
    if (ui.mode != LoginMode.LOGIN) return AccountScreen(controller, accountId, ui)
    val account = controller.account(accountId) ?: return
    fun login() = controller.pool.get(accountId)?.login
    var username by remember(ui.username) { mutableStateOf(ui.username) }
    var password by remember { mutableStateOf("") }
    var remembered by remember { mutableStateOf(false) }

    // Autenticado (TOTP o abriendo): la contraseña ya no hace falta.
    LaunchedEffect(ui.step) { if (ui.step != LoginUi.Step.CREDENTIALS) password = "" }

    Column(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).consumeTouches()
            .safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(stringResource(R.string.login_title), style = MaterialTheme.typography.headlineSmall)
        Text(
            listOf(account.label, ServerUrl.displayHost(account.origin)).distinct().joinToString(" · "),
            style = MaterialTheme.typography.bodyMedium,
        )
        if (ui.maintenance != null) {
            Text(ui.maintenance.text(language()) ?: stringResource(R.string.login_maintenance))
            Text(stringResource(R.string.login_maintenance_admin))
        }
        if (ui.expired) Text(stringResource(R.string.login_expired))
        val doubts by controller.panels.doubts.collectAsState()
        if (doubts[accountId]?.password != null) Text(stringResource(R.string.password_maybe_login))
        if (doubts[accountId]?.totp == true) Text(stringResource(R.string.totp_maybe_login))
        if (doubts[accountId]?.unreadable == true) Text(stringResource(R.string.doubt_unreadable_notice))
        ui.notice?.let { Text(noticeText(it), modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite }) }
        when (ui.step) {
            LoginUi.Step.CREDENTIALS -> Credentials(
                ui, account.origin, username, { username = it }, password, { password = it }, remembered, { remembered = it },
                onSubmit = { token -> login()?.submit(username, password, remembered, token) },
            )
            LoginUi.Step.TOTP -> key(ui.attempt) { Totp(ui.busy) { login()?.submitTotp(it) } }
            else -> Working(R.string.login_opening)
        }
        ui.error?.let { ErrorLine(it) }
        if (!ui.ready && !ui.busy) {
            Button(onClick = { login()?.loadConfig() }) { Text(stringResource(R.string.retry)) }
        }
        when (ui.step) {
            LoginUi.Step.CREDENTIALS -> {
                TextButton(onClick = { controller.pool.get(accountId)?.openRecovery() }) { Text(stringResource(R.string.login_forgot)) }
                TextButton(onClick = { login()?.dismiss() }) { Text(stringResource(R.string.login_use_web)) }
                TextButton(onClick = controller::showSwitcher) { Text(stringResource(R.string.accounts)) }
            }
            LoginUi.Step.TOTP -> TextButton(onClick = { login()?.restart() }) { Text(stringResource(R.string.back)) }
            else -> Unit
        }
    }
}

@Composable
private fun Credentials(
    ui: LoginUi,
    origin: String,
    username: String,
    onUsername: (String) -> Unit,
    password: String,
    onPassword: (String) -> Unit,
    remembered: Boolean,
    onRemember: (Boolean) -> Unit,
    onSubmit: (String?) -> Unit,
) {
    var token by remember(ui.attempt) { mutableStateOf<String?>(null) }
    val canSubmit = ui.ready && !ui.busy && username.isNotBlank() && password.isNotEmpty() &&
        (ui.turnstile == null || token != null)
    val submit = { if (canSubmit) onSubmit(token) }
    OutlinedTextField(
        value = username,
        onValueChange = { onUsername(it.take(64)) },
        label = { Text(stringResource(R.string.login_username)) },
        singleLine = true,
        enabled = !ui.busy,
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.None,
            autoCorrectEnabled = false,
            imeAction = ImeAction.Next,
        ),
        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.Username },
    )
    OutlinedTextField(
        value = password,
        onValueChange = { onPassword(it.take(1024)) },
        label = { Text(stringResource(R.string.login_password)) },
        singleLine = true,
        enabled = !ui.busy,
        visualTransformation = PasswordVisualTransformation(),
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { submit() }),
        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.Password },
    )
    Row(
        Modifier.fillMaxWidth().toggleable(remembered, enabled = !ui.busy, role = Role.Checkbox, onValueChange = onRemember)
            .padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Checkbox(checked = remembered, onCheckedChange = null)
        Text(stringResource(R.string.login_remember))
    }
    ui.turnstile?.let { config -> key(ui.attempt) { Turnstile(origin, config, ui.mode) { token = it } } }
    if (ui.busy) Working(R.string.login_working)
    else Button(onClick = submit, enabled = canSubmit) { Text(stringResource(R.string.login_submit)) }
}

@Composable
internal fun Turnstile(origin: String, config: TurnstileConfig, mode: LoginMode, onToken: (String?) -> Unit) {
    val language = language()
    AndroidView(
        factory = { ctx -> TurnstileBox(ctx, TurnstilePage(origin, config, language, mode.turnstile), origin, onToken) },
        onRelease = { it.destroy() },
        modifier = Modifier.width(304.dp).height(74.dp),
    )
}

@Composable
private fun Totp(busy: Boolean, onSubmit: (String) -> Unit) {
    var code by remember { mutableStateOf("") }
    val submit = { if (code.length == 6 && !busy) onSubmit(code) }
    Text(stringResource(R.string.login_totp_explain))
    OutlinedTextField(
        value = code,
        onValueChange = { text -> code = text.filter { it in '0'..'9' }.take(6) },
        label = { Text(stringResource(R.string.login_totp_code)) },
        singleLine = true,
        enabled = !busy,
        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done),
        keyboardActions = KeyboardActions(onDone = { submit() }),
        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.SmsOtpCode },
    )
    if (busy) Working(R.string.login_working)
    else Button(onClick = submit, enabled = code.length == 6) { Text(stringResource(R.string.login_verify)) }
}

@Composable
internal fun Working(text: Int) {
    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
        CircularProgressIndicator(Modifier.height(32.dp))
        Text(stringResource(text), modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
    }
}

@Composable
internal fun language(): String = LocalConfiguration.current.locales[0].language

@Composable
internal fun ErrorLine(error: LoginError) = Text(
    errorText(error),
    color = MaterialTheme.colorScheme.error,
    modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite },
)

/** Por qué se pide iniciar sesión después de un alta o una recuperación. */
@Composable
private fun noticeText(code: String): String = stringResource(
    when (code) {
        "account_ready" -> R.string.account_notice_ready
        "identity_mismatch" -> R.string.login_error_identity
        else -> R.string.account_notice_maybe
    },
)

@Composable
internal fun errorText(e: LoginError): String {
    val wait = e.retryAfter
    return when (e.code) {
        "invalid_credentials" -> stringResource(R.string.login_error_credentials)
        "invalid_totp" -> stringResource(R.string.login_error_totp)
        "totp_expired" -> stringResource(R.string.login_error_totp_expired)
        "turnstile_failed" -> stringResource(R.string.login_error_turnstile)
        "rate_limited" -> when {
            wait == null -> stringResource(R.string.login_error_rate)
            wait > 120 -> stringResource(R.string.login_error_rate_minutes, (wait + 59) / 60)
            else -> stringResource(R.string.login_error_rate_seconds, wait)
        }
        "server_busy" -> stringResource(R.string.login_error_busy)
        "account_disabled" -> stringResource(R.string.login_error_disabled)
        "maintenance" -> stringResource(R.string.login_maintenance_admin)
        "network" -> stringResource(R.string.login_error_network)
        "redirected", "http_error", "bad_response" -> stringResource(R.string.login_error_unexpected)
        "kdf_below_floor", "kdf_unsupported" -> stringResource(R.string.login_error_kdf)
        "kdf_above_limit" -> stringResource(R.string.login_error_kdf_limit)
        "identity_mismatch" -> stringResource(R.string.login_error_identity)
        "handoff_failed" -> stringResource(R.string.login_error_handoff)
        "invalid_link" -> stringResource(R.string.register_invalid_link)
        "username_taken" -> stringResource(R.string.account_error_username_taken)
        "conflict" -> stringResource(R.string.account_error_conflict)
        "weak_password" -> stringResource(R.string.password_requirements, NativeLogin.MIN_LENGTH)
        "strength_unavailable" -> stringResource(R.string.account_error_strength)
        "group_mismatch" -> stringResource(R.string.recovery_group_mismatch)
        "invalid_recovery" -> stringResource(R.string.account_error_recovery)
        "invalid_recovery_key" -> stringResource(R.string.account_error_recovery_format)
        "recovery_checksum" -> stringResource(R.string.account_error_recovery_checksum)
        "recovery_expired" -> stringResource(R.string.account_error_recovery_expired)
        "decrypt_failed" -> stringResource(R.string.account_error_decrypt)
        "totp_required" -> stringResource(R.string.account_error_totp_required)
        else -> stringResource(R.string.login_error_generic)
    }
}
