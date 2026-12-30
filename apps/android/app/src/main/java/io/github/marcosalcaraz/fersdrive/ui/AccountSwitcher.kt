package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.ListItem
import androidx.compose.material3.ListItemDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.Screen
import io.github.marcosalcaraz.fersdrive.account.Account
import io.github.marcosalcaraz.fersdrive.core.Labels
import io.github.marcosalcaraz.fersdrive.core.ServerUrl

/**
 * Identidad de una cuenta: el host real del origen siempre es lo principal (un servidor no puede
 * hacerse pasar por otro con su nombre). Nombre propio, usuario y nombre del servidor (saneado)
 * van como texto secundario.
 */
fun accountTitle(a: Account): String = ServerUrl.displayHost(a.origin)

@Composable
fun accountSubtitle(a: Account): String {
    val parts = mutableListOf<String>()
    if (a.label != ServerUrl.displayHost(a.origin)) Labels.clean(a.label)?.let(parts::add)
    parts += if (a.signedIn && a.username != null) Labels.clean(a.username) ?: "" else stringResource(R.string.signed_out)
    Labels.clean(a.serverName)?.let(parts::add)
    return parts.filter { it.isNotEmpty() }.joinToString(" · ")
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AccountSwitcher(controller: AppController) {
    val accounts by controller.accounts.collectAsState()
    val active by controller.activeId.collectAsState()
    val update by controller.update.collectAsState()
    var renaming by remember { mutableStateOf<Account?>(null) }
    var removing by remember { mutableStateOf<Account?>(null) }

    ModalBottomSheet(onDismissRequest = controller::hideSwitcher, sheetState = rememberModalBottomSheetState()) {
        Column(Modifier.navigationBarsPadding().verticalScroll(rememberScrollState())) {
            Text(
                stringResource(R.string.accounts),
                style = MaterialTheme.typography.titleMedium,
                modifier = Modifier.padding(horizontal = 24.dp, vertical = 8.dp),
            )
            if (!controller.multiProfile) {
                Text(
                    stringResource(R.string.no_profiles_banner),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                    modifier = Modifier.padding(horizontal = 24.dp, vertical = 4.dp),
                )
            }
            accounts.sortedByDescending { it.lastUsedAt }.forEach { a ->
                var menu by remember { mutableStateOf(false) }
                ListItem(
                    headlineContent = {
                        Text(accountTitle(a), fontWeight = if (a.id == active) FontWeight.Bold else FontWeight.Normal)
                    },
                    supportingContent = { Text(accountSubtitle(a)) },
                    leadingContent = { Text(if (a.id == active) "●" else "○", color = Brand) },
                    trailingContent = {
                        Box {
                            TextButton(onClick = { menu = true }) { Text("⋮") }
                            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }) {
                                DropdownMenuItem(text = { Text(stringResource(R.string.rename)) }, onClick = {
                                    menu = false
                                    renaming = a
                                })
                                DropdownMenuItem(text = { Text(stringResource(R.string.remove_account)) }, onClick = {
                                    menu = false
                                    removing = a
                                })
                            }
                        }
                    },
                    colors = ListItemDefaults.colors(
                        containerColor = if (a.id == active) MaterialTheme.colorScheme.primaryContainer else MaterialTheme.colorScheme.surface,
                    ),
                    modifier = Modifier.fillMaxWidth().clickable { controller.switchTo(a.id) },
                )
            }
            ListItem(
                headlineContent = { Text(stringResource(R.string.add_account), color = Brand) },
                leadingContent = { Text("+", color = Brand) },
                modifier = Modifier.clickable { controller.show(Screen.ADD_SERVER) },
            )
            HorizontalDivider()
            val visiting by controller.explorers.visiting.collectAsState()
            active?.takeIf { it in visiting }?.let { id ->
                ListItem(
                    headlineContent = { Text(stringResource(R.string.explorer_open)) },
                    modifier = Modifier.clickable {
                        controller.hideSwitcher()
                        controller.explorers.backToExplorer(id)
                    },
                )
            }
            val settings by controller.settingsState.collectAsState()
            accounts.firstOrNull { it.id == active && it.web && it.signedIn }?.takeIf { settings.nativeExplorer }?.let { a ->
                ListItem(
                    headlineContent = { Text(stringResource(R.string.explorer_use_native)) },
                    supportingContent = { Text(stringResource(R.string.explorer_use_native_help)) },
                    modifier = Modifier.clickable {
                        controller.hideSwitcher()
                        controller.preferWeb(a.id, false)
                    },
                )
            }
            update?.let { (tag, url) ->
                ListItem(
                    headlineContent = { Text(stringResource(R.string.update_available, tag.removePrefix("android-v"))) },
                    supportingContent = { Text(stringResource(R.string.update_open_release)) },
                    modifier = Modifier.clickable { controller.openExternal(url) },
                )
            }
            ListItem(
                headlineContent = { Text(stringResource(R.string.app_settings)) },
                modifier = Modifier.clickable { controller.show(Screen.SETTINGS) },
            )
        }
    }

    renaming?.let { a ->
        var text by remember(a.id) { mutableStateOf(a.label) }
        AlertDialog(
            onDismissRequest = { renaming = null },
            title = { Text(stringResource(R.string.rename)) },
            text = { OutlinedTextField(value = text, onValueChange = { text = it.take(64) }, singleLine = true) },
            confirmButton = {
                TextButton(onClick = {
                    controller.renameAccount(a.id, text)
                    renaming = null
                }) { Text(stringResource(R.string.save)) }
            },
            dismissButton = { TextButton(onClick = { renaming = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
    removing?.let { a ->
        AlertDialog(
            onDismissRequest = { removing = null },
            title = { Text(stringResource(R.string.remove_account_title, accountTitle(a))) },
            text = {
                Text(
                    stringResource(
                        if (controller.multiProfile) R.string.remove_account_body else R.string.remove_account_body_shared,
                    ),
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    controller.removeAccount(a.id)
                    removing = null
                }) { Text(stringResource(R.string.remove), color = MaterialTheme.colorScheme.error) }
            },
            dismissButton = { TextButton(onClick = { removing = null }) { Text(stringResource(R.string.cancel)) } },
        )
    }
}

/** Elegir la cuenta que recibe lo compartido (por defecto, la activa). */
@Composable
fun ShareTargetDialog(controller: AppController) {
    val batch by controller.shareChoice.collectAsState()
    val b = batch ?: return
    val accounts by controller.accounts.collectAsState()
    val active by controller.activeId.collectAsState()
    AlertDialog(
        onDismissRequest = controller::cancelShareChoice,
        title = { Text(stringResource(R.string.share_choose_account, b.files.size)) },
        text = {
            Column {
                accounts.sortedByDescending { it.id == active }.forEach { a ->
                    ListItem(
                        headlineContent = { Text(accountTitle(a)) },
                        supportingContent = { Text(accountSubtitle(a)) },
                        leadingContent = { Text(if (a.id == active) "●" else "○", color = Brand) },
                        modifier = Modifier.clickable { controller.chooseShareTarget(b, a.id) },
                    )
                }
            }
        },
        confirmButton = {
            TextButton(onClick = { controller.chooseShareTarget(b, active ?: accounts.first().id) }) {
                Text(stringResource(R.string.share_to_active))
            }
        },
        dismissButton = { TextButton(onClick = controller::cancelShareChoice) { Text(stringResource(R.string.cancel)) } },
    )
}
