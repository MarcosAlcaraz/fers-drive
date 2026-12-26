package io.github.marcosalcaraz.fersdrive.ui

import androidx.appcompat.app.AppCompatDelegate
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.unit.dp
import androidx.core.os.LocaleListCompat
import androidx.webkit.WebViewCompat
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.BuildConfig
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.Screen
import io.github.marcosalcaraz.fersdrive.lock.AppLock
import io.github.marcosalcaraz.fersdrive.settings.Settings
import kotlinx.coroutines.launch

const val SOURCE_URL = "https://github.com/MarcosAlcaraz/fers-drive"
const val AUTHOR_URL = "https://github.com/MarcosAlcaraz"
const val LICENSE_URL = "https://www.gnu.org/licenses/agpl-3.0.html"

@Composable
private fun Section(title: String) {
    Text(title, style = MaterialTheme.typography.titleSmall, color = Brand, modifier = Modifier.padding(top = 16.dp))
}

@Composable
private fun SwitchRow(label: String, help: String?, checked: Boolean, enabled: Boolean = true, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        Column(Modifier.weight(1f)) {
            Text(label)
            help?.let { Text(it, style = MaterialTheme.typography.bodySmall) }
        }
        Switch(checked = checked, onCheckedChange = onChange, enabled = enabled)
    }
}

@Composable
private fun RadioRow(label: String, selected: Boolean, onClick: () -> Unit) {
    Row(Modifier.fillMaxWidth().clickable(onClick = onClick), verticalAlignment = Alignment.CenterVertically) {
        RadioButton(selected = selected, onClick = onClick)
        Text(label)
    }
}

/** Solo tras restaurar un respaldo del servidor (docs/criptografia.md §2.18), como en la web. */
@Composable
private fun ForgetFloors(controller: AppController) {
    var asking by remember { mutableStateOf(false) }
    TextButton(onClick = { asking = true }) { Text(stringResource(R.string.explorer_forget)) }
    if (!asking) return
    AlertDialog(
        onDismissRequest = { asking = false },
        text = { Text(stringResource(R.string.explorer_forget_confirm)) },
        confirmButton = {
            TextButton(onClick = {
                asking = false
                controller.explorers.forgetFloors()
            }) { Text(stringResource(R.string.explorer_continue)) }
        },
        dismissButton = { TextButton(onClick = { asking = false }) { Text(stringResource(R.string.cancel)) } },
    )
}

@Composable
fun SettingsScreen(controller: AppController) {
    val s by controller.settingsState.collectAsState()
    val update by controller.update.collectAsState()
    val context = LocalContext.current
    val lockAvailable = remember { AppLock.isAvailable(context) }
    val lockOn = lockAvailable && (s.lockEnabled ?: true)
    val scope = controller.scope
    val webViewVersion = remember { WebViewCompat.getCurrentWebViewPackage(context)?.versionName ?: "?" }
    val currentLang = AppCompatDelegate.getApplicationLocales().toLanguageTags()

    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        TextButton(onClick = { controller.show(Screen.WEB) }) { Text(stringResource(R.string.back)) }
        Text(stringResource(R.string.settings), style = MaterialTheme.typography.headlineSmall)

        Section(stringResource(R.string.security))
        SwitchRow(
            stringResource(R.string.lock_enabled),
            stringResource(if (lockAvailable) R.string.lock_help else R.string.lock_unavailable),
            lockOn,
            enabled = lockAvailable,
        ) { v ->
            scope.launch {
                controller.settings.setLockEnabled(v)
                if (!v) controller.lock.disable()
            }
        }
        if (lockOn) {
            Text(stringResource(R.string.lock_timeout))
            Settings.TIMEOUTS.forEach { m ->
                RadioRow(
                    if (m == Settings.NEVER) stringResource(R.string.lock_timeout_never) else stringResource(R.string.lock_timeout_minutes, m),
                    s.lockTimeoutMinutes == m,
                ) { scope.launch { controller.settings.setLockTimeout(m) } }
            }
        }
        SwitchRow(stringResource(R.string.flag_secure), stringResource(R.string.flag_secure_help), s.flagSecure) { v ->
            scope.launch { controller.settings.setFlagSecure(v) }
        }

        Section(stringResource(R.string.settings_explorer))
        SwitchRow(stringResource(R.string.explorer_setting), stringResource(R.string.explorer_setting_help), s.nativeExplorer) { v ->
            scope.launch { controller.settings.setNativeExplorer(v) }
        }
        if (s.nativeExplorer) ForgetFloors(controller)

        Section(stringResource(R.string.language))
        listOf("" to R.string.language_system, "es" to R.string.language_es, "en" to R.string.language_en).forEach { (tag, label) ->
            RadioRow(stringResource(label), currentLang == tag) {
                AppCompatDelegate.setApplicationLocales(LocaleListCompat.forLanguageTags(tag))
            }
        }

        Section(stringResource(R.string.webview))
        Text(stringResource(R.string.webview_version, webViewVersion), style = MaterialTheme.typography.bodySmall)
        if (!controller.multiProfile) {
            Text(stringResource(R.string.no_profiles_explained), color = MaterialTheme.colorScheme.error)
            TextButton(onClick = { controller.openExternal("https://play.google.com/store/apps/details?id=com.google.android.webview") }) {
                Text(stringResource(R.string.update_webview))
            }
        }
        if (!controller.bridgeSupported) {
            Text(stringResource(R.string.no_bridge_explained), color = MaterialTheme.colorScheme.error)
        }

        Section(stringResource(R.string.about))
        Text(stringResource(R.string.app_version, BuildConfig.VERSION_NAME))
        if (BuildConfig.UPDATE_REPO.isNotEmpty()) {
            SwitchRow(stringResource(R.string.update_check), stringResource(R.string.update_check_help), s.updateCheck, onChange = controller::setUpdateCheck)
        }
        update?.let { (tag, url) ->
            TextButton(onClick = { controller.openExternal(url) }) {
                Text(stringResource(R.string.update_available, tag.removePrefix("android-v")))
            }
        }
        TextButton(onClick = { controller.openExternal(AUTHOR_URL) }) { Text(stringResource(R.string.attribution)) }
        Text(stringResource(R.string.license_summary), style = MaterialTheme.typography.bodySmall)
        TextButton(onClick = { controller.openExternal(LICENSE_URL) }) { Text(stringResource(R.string.license_read)) }
        TextButton(onClick = { controller.openExternal(SOURCE_URL) }) { Text(stringResource(R.string.source_code)) }
        HorizontalDivider()
        Text(stringResource(R.string.no_warranty), style = MaterialTheme.typography.bodySmall)
    }
}
