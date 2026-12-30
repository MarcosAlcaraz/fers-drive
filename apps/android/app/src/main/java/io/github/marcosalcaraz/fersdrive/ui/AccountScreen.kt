package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.Checkbox
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.autofill.ContentType
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.contentType
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.unit.dp
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.login.LoginMode
import io.github.marcosalcaraz.fersdrive.login.LoginUi
import io.github.marcosalcaraz.fersdrive.login.NativeLogin
import io.github.marcosalcaraz.fersdrive.login.ShownKey
import io.github.marcosalcaraz.fersdrive.login.TotpSecret
import io.github.marcosalcaraz.fersdrive.login.USERNAME
import kotlinx.coroutines.delay
import java.time.LocalDate
import java.time.ZoneOffset
import java.util.Locale

/**
 * Alta con invitación, primera configuración y recuperación: los mismos pasos y textos que las
 * páginas de la web. Lo que se escribe solo vive en esta composición (`remember`, nunca
 * `rememberSaveable`) y la ventana impide capturas mientras dura.
 */
@Composable
internal fun AccountScreen(controller: AppController, accountId: String, ui: LoginUi) {
    val account = controller.account(accountId) ?: return
    SecretScreen(controller)
    fun login() = controller.pool.get(accountId)?.login
    val rootName = stringResource(R.string.root_name)

    Column(
        Modifier.fillMaxSize().background(MaterialTheme.colorScheme.background).consumeTouches()
            .safeDrawingPadding().imePadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Text(
            when (ui.mode) {
                LoginMode.INVITE -> stringResource(R.string.register_title, ui.brand.ifEmpty { account.label })
                LoginMode.SETUP -> stringResource(R.string.setup_title)
                else -> stringResource(R.string.recover_title)
            },
            style = MaterialTheme.typography.headlineSmall,
        )
        Text(ServerUrl.displayHost(account.origin), style = MaterialTheme.typography.bodyMedium)
        StepCount(ui)
        when (ui.step) {
            LoginUi.Step.LOADING -> if (ui.busy) {
                Working(R.string.loading)
            } else {
                Button(onClick = { login()?.reload() }) { Text(stringResource(R.string.retry)) }
            }
            LoginUi.Step.INVALID_LINK -> Text(stringResource(R.string.register_invalid_link))
            LoginUi.Step.FORM -> AccountForm(ui, ::login)
            LoginUi.Step.RECOVER -> RecoverForm(ui, account.origin, ::login)
            LoginUi.Step.NEW_PASSWORD -> {
                Text(stringResource(R.string.recover_new_password))
                var password by remember { mutableStateOf<String?>(null) }
                NewPassword(R.string.password_new, "", ui.busy, { u, p -> login()?.score(u, p) }) { password = it }
                if (ui.busy) Working(R.string.register_preparing)
                else Button(enabled = password != null, onClick = { password?.let { login()?.prepare("", it, true) } }) {
                    Text(stringResource(R.string.register_continue))
                }
            }
            LoginUi.Step.RECOVERY_KEY -> ui.key?.let { shown ->
                key(shown) {
                    val recover = ui.mode == LoginMode.RECOVER
                    val needsToken = ui.turnstileOnSubmit && ui.link?.totpRequired != true
                    KeyStep(
                        controller, account.origin, shown,
                        title = if (recover) R.string.recovery_new_title else R.string.recovery_title,
                        confirm = if (recover) R.string.recover_finish else R.string.recovery_confirm,
                        gate = { button -> TurnstileSlot(account.origin, ui, needsToken, button) },
                    ) { typed, token -> login()?.confirmKey(typed, token, rootName) }
                }
            }
            LoginUi.Step.SUBMIT -> if (ui.busy) {
                Working(R.string.register_submitting)
            } else {
                val needsToken = ui.turnstileOnSubmit && ui.link?.totpRequired != true
                TurnstileSlot(account.origin, ui, needsToken) { token, ready ->
                    Button(enabled = ready, onClick = { login()?.retrySubmit(token) }) { Text(stringResource(R.string.retry)) }
                }
            }
            LoginUi.Step.TOTP_SETUP -> ui.totp?.let { TotpSetup(controller, account.origin, ui, it, ::login) }
            else -> Working(R.string.login_opening)
        }
        ui.error?.let { ErrorLine(it) }
        if (!ui.busy) when (ui.step) {
            LoginUi.Step.LOADING, LoginUi.Step.FORM, LoginUi.Step.RECOVER -> {
                if (ui.mode == LoginMode.RECOVER) TextButton(onClick = { login()?.leave() }) { Text(stringResource(R.string.recover_back)) }
                TextButton(onClick = { login()?.dismiss() }) { Text(stringResource(R.string.login_use_web)) }
                TextButton(onClick = controller::showSwitcher) { Text(stringResource(R.string.accounts)) }
            }
            LoginUi.Step.INVALID_LINK -> TextButton(onClick = { login()?.leave() }) { Text(stringResource(R.string.account_go_login)) }
            LoginUi.Step.NEW_PASSWORD -> TextButton(onClick = { login()?.cancel() }) { Text(stringResource(R.string.back)) }
            LoginUi.Step.RECOVERY_KEY, LoginUi.Step.SUBMIT, LoginUi.Step.TOTP_SETUP -> {
                TextButton(onClick = { login()?.cancel() }) { Text(stringResource(R.string.account_start_over)) }
                Text(stringResource(R.string.account_start_over_hint), style = MaterialTheme.typography.bodySmall)
            }
            else -> Unit
        }
    }
}

@Composable
private fun StepCount(ui: LoginUi) {
    val link = ui.link ?: return
    val total = if (link.totpRequired) 3 else 2
    val current = when (ui.step) {
        LoginUi.Step.FORM -> 1
        LoginUi.Step.RECOVERY_KEY, LoginUi.Step.SUBMIT -> 2
        else -> total
    }
    Text(stringResource(R.string.register_step, current, total), style = MaterialTheme.typography.labelLarge)
}

@Composable
private fun AccountForm(ui: LoginUi, login: () -> NativeLogin?) {
    val link = ui.link ?: return
    var username by remember { mutableStateOf("") }
    var password by remember { mutableStateOf<String?>(null) }
    var accepted by remember { mutableStateOf(false) }
    val valid = link.username != null || USERNAME.matches(username.trim().lowercase(Locale.ROOT))
    if (link.username != null) {
        Text("${stringResource(R.string.setup_for_user)} ${link.username}")
    } else {
        OutlinedTextField(
            value = username,
            onValueChange = { username = it.take(64) },
            label = { Text(stringResource(R.string.login_username)) },
            supportingText = {
                Text(stringResource(if (username.isEmpty() || valid) R.string.register_username_hint else R.string.register_username_invalid))
            },
            isError = username.isNotEmpty() && !valid,
            singleLine = true,
            enabled = !ui.busy,
            keyboardOptions = plainText,
            modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.NewUsername },
        )
    }
    NewPassword(R.string.login_password, link.username ?: username, ui.busy, { u, p -> login()?.score(u, p) }) { password = it }
    Card {
        Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            Text(stringResource(R.string.register_notice_title), style = MaterialTheme.typography.titleMedium)
            Text(link.notice.text(language()).orEmpty(), style = MaterialTheme.typography.bodyMedium)
        }
    }
    CheckRow(R.string.register_accept, accepted, !ui.busy) { accepted = it }
    if (ui.busy) Working(R.string.register_preparing)
    else Button(
        enabled = valid && accepted && password != null,
        onClick = { password?.let { login()?.prepare(username, it, accepted) } },
    ) { Text(stringResource(R.string.register_continue)) }
}

/** Contraseña nueva y su repetición, con el medidor de la web. [onChange] recibe la contraseña o null. */
@Composable
internal fun NewPassword(
    label: Int,
    username: String,
    busy: Boolean,
    measure: suspend (String, String) -> Int?,
    onChange: (String?) -> Unit,
) {
    var password by remember { mutableStateOf("") }
    var confirm by remember { mutableStateOf("") }
    var score by remember { mutableStateOf<Int?>(null) }
    val short = NativeLogin.tooShort(password)
    LaunchedEffect(password, username) {
        score = null
        if (password.isEmpty()) return@LaunchedEffect
        delay(150)
        score = measure(username, password)
    }
    val matches = confirm.isNotEmpty() && confirm == password
    val valid = !short && matches && (score ?: 0) >= NativeLogin.MIN_SCORE
    LaunchedEffect(valid, password) { onChange(password.takeIf { valid }) }
    val known = score
    val hint = when {
        password.isEmpty() || known == null -> stringResource(R.string.password_requirements, NativeLogin.MIN_LENGTH)
        short -> stringResource(R.string.password_too_short, NativeLogin.MIN_LENGTH)
        else -> stringResource(SCORES[known])
    }
    PasswordField(label, password, busy, ImeAction.Next, supporting = {
        Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
            LinearProgressIndicator(progress = { (known ?: 0) / 4f }, modifier = Modifier.fillMaxWidth().clearAndSetSemantics {})
            Text(hint, modifier = Modifier.semantics { liveRegion = LiveRegionMode.Polite })
        }
    }) { password = it }
    val mismatch = confirm.isNotEmpty() && !matches
    PasswordField(R.string.password_confirm, confirm, busy, ImeAction.Done, mismatch, if (mismatch) {
        { Text(stringResource(R.string.password_mismatch)) }
    } else {
        null
    }) { confirm = it }
}

@Composable
internal fun PasswordField(
    label: Int,
    value: String,
    busy: Boolean,
    action: ImeAction,
    error: Boolean = false,
    supporting: (@Composable () -> Unit)? = null,
    type: ContentType = ContentType.NewPassword,
    onChange: (String) -> Unit,
) = OutlinedTextField(
    value = value,
    onValueChange = { onChange(it.take(1024)) },
    label = { Text(stringResource(label)) },
    supportingText = supporting,
    isError = error,
    singleLine = true,
    enabled = !busy,
    visualTransformation = PasswordVisualTransformation(),
    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Password, imeAction = action),
    modifier = Modifier.fillMaxWidth().semantics { contentType = type },
)

@Composable
private fun RecoverForm(ui: LoginUi, origin: String, login: () -> NativeLogin?) {
    var username by remember { mutableStateOf("") }
    var recoveryKey by remember { mutableStateOf("") }
    var code by remember { mutableStateOf("") }
    Text(stringResource(R.string.recover_explain))
    OutlinedTextField(
        value = username,
        onValueChange = { username = it.take(64) },
        label = { Text(stringResource(R.string.login_username)) },
        singleLine = true,
        enabled = !ui.busy,
        keyboardOptions = plainText,
        modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.Username },
    )
    SecretField(R.string.recover_key, recoveryKey, !ui.busy, placeholder = "FDRK-XXXX-XXXX-…") { recoveryKey = it.take(128) }
    if (ui.needTotp) CodeField(code, !ui.busy, R.string.recover_totp_hint) { code = it }
    if (ui.busy) {
        Working(R.string.recover_checking)
    } else {
        TurnstileSlot(origin, ui, ui.turnstile != null) { token, ready ->
            Button(
                enabled = ready && username.isNotBlank() && recoveryKey.isNotBlank() && (!ui.needTotp || code.length == 6),
                onClick = { login()?.startRecovery(username, recoveryKey, code.takeIf { ui.needTotp }, token) },
            ) { Text(stringResource(R.string.register_continue)) }
        }
    }
}

/** La ventana no se deja capturar desde antes de dibujarse esto y hasta que desaparece. */
@Composable
internal fun SecretScreen(controller: AppController) = DisposableEffect(Unit) {
    controller.secrets.enter()
    onDispose { controller.secrets.leave() }
}

/** Lo que se copie aquí se borra del portapapeles al irse. */
@Composable
private fun CopiedHere(controller: AppController) = DisposableEffect(Unit) { onDispose { controller.clipboard.expire() } }

/** La clave, una sola vez: guardarla, decir que se guardó y teclear un grupo al azar. */
@Composable
internal fun KeyStep(
    controller: AppController,
    origin: String,
    shown: ShownKey,
    title: Int,
    confirm: Int,
    gate: @Composable (@Composable (String?, Boolean) -> Unit) -> Unit,
    onConfirm: (String, String?) -> Unit,
) {
    var saved by remember { mutableStateOf(false) }
    var typed by remember { mutableStateOf("") }
    CopiedHere(controller)
    val kit = kitText(shown, origin)
    Text(stringResource(title), style = MaterialTheme.typography.titleLarge)
    Text(stringResource(R.string.recovery_explain))
    val label = stringResource(R.string.recovery_key_label)
    // Sin selección de texto: copiar pasa siempre por el botón, que la marca como sensible.
    Card(Modifier.fillMaxWidth()) {
        Text(
            shown.display,
            fontFamily = FontFamily.Monospace,
            style = MaterialTheme.typography.titleMedium,
            modifier = Modifier.padding(16.dp).semantics { contentDescription = "$label: ${shown.display}" },
        )
    }
    Button(onClick = { controller.saveKit(shown, kit) }) { Text(stringResource(R.string.recovery_download)) }
    OutlinedButton(onClick = { controller.copySecret(shown.display) }) { Text(stringResource(R.string.copy)) }
    Text(stringResource(R.string.copy_expires), style = MaterialTheme.typography.bodySmall)
    CheckRow(R.string.recovery_saved, saved, true) { saved = it }
    if (saved) {
        SecretField(R.string.recovery_key_label, typed, true) { typed = it.take(12) }
        Text(stringResource(R.string.recovery_type_group, shown.index + 1), style = MaterialTheme.typography.bodySmall)
    }
    gate { token, ready ->
        Button(
            enabled = ready && saved && ShownKey.normalizeGroup(typed).length == 4,
            onClick = { onConfirm(typed, token) },
        ) { Text(stringResource(confirm)) }
    }
}

@Composable
private fun kitText(shown: ShownKey, origin: String): String = listOf(
    stringResource(R.string.kit_title, shown.brand),
    "",
    "${stringResource(R.string.kit_user)}: ${shown.username}",
    "${stringResource(R.string.kit_url)}: $origin",
    "${stringResource(R.string.kit_date)}: ${LocalDate.now(ZoneOffset.UTC)}",
    "",
    "${stringResource(R.string.kit_key)}:",
    shown.display,
    "",
    stringResource(R.string.kit_body1),
    stringResource(R.string.kit_body2),
    "",
).joinToString("\n")

@Composable
private fun TotpSetup(controller: AppController, origin: String, ui: LoginUi, totp: TotpSecret, login: () -> NativeLogin?) {
    var code by remember(totp) { mutableStateOf("") }
    Text(stringResource(R.string.totp_title), style = MaterialTheme.typography.titleLarge)
    TotpKey(controller, totp)
    CodeField(code, !ui.busy, null) { code = it }
    if (ui.busy) {
        Working(R.string.register_submitting)
    } else {
        TurnstileSlot(origin, ui, ui.turnstileOnSubmit) { token, ready ->
            Button(enabled = ready && code.length == 6, onClick = { login()?.submitTotpSetup(code, token) }) {
                Text(stringResource(R.string.setup_finish))
            }
        }
    }
}

/** El secreto, para la app de códigos de otro dispositivo (QR), de este, o a mano. */
@Composable
internal fun TotpKey(controller: AppController, totp: TotpSecret) {
    CopiedHere(controller)
    Text(stringResource(R.string.totp_explain))
    QrCode(totp.uri)
    OutlinedButton(onClick = { controller.openAuthenticator(totp.uri) }) { Text(stringResource(R.string.totp_open_app)) }
    Text(stringResource(R.string.totp_manual))
    Text(totp.secret.chunked(4).joinToString(" "), fontFamily = FontFamily.Monospace)
    OutlinedButton(onClick = { controller.copySecret(totp.secret) }) { Text(stringResource(R.string.copy)) }
    Text(stringResource(R.string.copy_expires), style = MaterialTheme.typography.bodySmall)
}

/** Generado en el teléfono, siempre oscuro sobre blanco para que se pueda leer. */
@Composable
private fun QrCode(value: String) {
    val matrix = remember(value) {
        val hints = mapOf(EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M, EncodeHintType.MARGIN to 2)
        QRCodeWriter().encode(value, BarcodeFormat.QR_CODE, 0, 0, hints)
    }
    val label = stringResource(R.string.totp_qr)
    Canvas(
        Modifier.widthIn(max = 240.dp).fillMaxWidth().aspectRatio(1f).background(Color.White)
            .semantics {
                contentDescription = label
                role = Role.Image
            },
    ) {
        val cell = size.width / matrix.width
        for (y in 0 until matrix.height) for (x in 0 until matrix.width) {
            // Medio píxel de más evita rendijas entre módulos.
            if (matrix[x, y]) drawRect(Color.Black, Offset(x * cell, y * cell), Size(cell + 0.5f, cell + 0.5f))
        }
    }
}

/**
 * Turnstile (si [needed]) y el botón que lo espera. Cambia con cada intento; si a los 15 segundos no
 * ha terminado se puede reiniciar sin perder lo escrito ni la clave.
 */
@Composable
private fun TurnstileSlot(origin: String, ui: LoginUi, needed: Boolean, button: @Composable (String?, Boolean) -> Unit) {
    val config = ui.turnstile
    if (!needed || config == null) return button(null, true)
    var round by remember(ui.attempt) { mutableIntStateOf(0) }
    key(ui.attempt, round) {
        var token by remember { mutableStateOf<String?>(null) }
        var stuck by remember { mutableStateOf(false) }
        Turnstile(origin, config, ui.mode) { token = it }
        if (token == null) {
            Text(stringResource(R.string.turnstile_wait), style = MaterialTheme.typography.bodySmall)
            LaunchedEffect(Unit) {
                delay(15_000)
                stuck = true
            }
            if (stuck) OutlinedButton(onClick = { round++ }) { Text(stringResource(R.string.turnstile_retry)) }
        }
        button(token, token != null)
    }
}

@Composable
internal fun CodeField(code: String, enabled: Boolean, hint: Int?, onChange: (String) -> Unit) = OutlinedTextField(
    value = code,
    onValueChange = { text -> onChange(text.filter { it in '0'..'9' }.take(6)) },
    label = { Text(stringResource(R.string.login_totp_code)) },
    supportingText = hint?.let { { Text(stringResource(it)) } },
    singleLine = true,
    enabled = enabled,
    keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.NumberPassword, imeAction = ImeAction.Done),
    modifier = Modifier.fillMaxWidth().semantics { contentType = ContentType.SmsOtpCode },
)

/** Se ve lo que se escribe, pero con teclado de contraseña: no lo aprende ni lo sugiere. */
@Composable
private fun SecretField(label: Int, value: String, enabled: Boolean, placeholder: String? = null, onChange: (String) -> Unit) =
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(stringResource(label)) },
        placeholder = placeholder?.let { { Text(it) } },
        singleLine = true,
        enabled = enabled,
        visualTransformation = VisualTransformation.None,
        keyboardOptions = KeyboardOptions(
            capitalization = KeyboardCapitalization.Characters,
            autoCorrectEnabled = false,
            keyboardType = KeyboardType.Password,
            imeAction = ImeAction.Done,
        ),
        modifier = Modifier.fillMaxWidth(),
    )

@Composable
private fun CheckRow(text: Int, checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) = Row(
    Modifier.fillMaxWidth().toggleable(checked, enabled = enabled, role = Role.Checkbox, onValueChange = onChange)
        .padding(vertical = 8.dp),
    verticalAlignment = Alignment.CenterVertically,
    horizontalArrangement = Arrangement.spacedBy(8.dp),
) {
    Checkbox(checked = checked, onCheckedChange = null)
    Text(stringResource(text))
}

private val plainText = KeyboardOptions(
    capitalization = KeyboardCapitalization.None,
    autoCorrectEnabled = false,
    imeAction = ImeAction.Next,
)

private val SCORES = listOf(
    R.string.password_score0,
    R.string.password_score1,
    R.string.password_score2,
    R.string.password_score3,
    R.string.password_score4,
)
