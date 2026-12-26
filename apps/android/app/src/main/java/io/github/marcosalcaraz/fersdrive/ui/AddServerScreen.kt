package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawingPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import io.github.marcosalcaraz.fersdrive.AppController
import io.github.marcosalcaraz.fersdrive.BuildConfig
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.Screen
import io.github.marcosalcaraz.fersdrive.core.ServerProbe
import io.github.marcosalcaraz.fersdrive.core.ServerUrl
import io.github.marcosalcaraz.fersdrive.core.ServerUrlResult
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

private sealed interface Probe {
    data object Idle : Probe
    data object Running : Probe
    data class Error(val message: Int, val code: Int? = null) : Probe
    data class Ok(val origin: String, val info: ServerProbe.Info) : Probe
}

@Composable
fun AddServerScreen(controller: AppController) {
    val accounts by controller.accounts.collectAsState()
    var url by rememberSaveable { mutableStateOf("") }
    var label by rememberSaveable { mutableStateOf("") }
    var probe by remember { mutableStateOf<Probe>(Probe.Idle) }
    // El enlace lleva un token de un solo uso: solo en memoria, nunca en el estado guardado.
    var link by remember { mutableStateOf<ServerUrl.AccountLink?>(null) }
    val scope = rememberCoroutineScope()

    fun check() {
        val normalized = ServerUrl.normalize(url)
        if (normalized is ServerUrlResult.Invalid) {
            probe = Probe.Error(
                when (normalized.reason) {
                    ServerUrlResult.Reason.EMPTY -> R.string.url_empty
                    ServerUrlResult.Reason.HTTPS_REQUIRED -> R.string.url_https_required
                    ServerUrlResult.Reason.CREDENTIALS -> R.string.url_credentials
                    ServerUrlResult.Reason.PATH_NOT_ALLOWED -> R.string.url_path
                    ServerUrlResult.Reason.MALFORMED -> R.string.url_malformed
                },
            )
            return
        }
        val origin = (normalized as ServerUrlResult.Ok).origin
        probe = Probe.Running
        scope.launch {
            val r = withContext(Dispatchers.IO) {
                ServerProbe.probe(origin, controller.userAgent, BuildConfig.MIN_SERVER_VERSION)
            }
            probe = when (r) {
                is ServerProbe.Result.Ok -> Probe.Ok(origin, r.info)
                is ServerProbe.Result.Failed -> when (r.reason) {
                    ServerProbe.Reason.NETWORK -> Probe.Error(R.string.probe_network)
                    ServerProbe.Reason.REDIRECT -> Probe.Error(R.string.probe_redirect, r.httpCode)
                    ServerProbe.Reason.HTTP -> Probe.Error(R.string.probe_http, r.httpCode)
                    ServerProbe.Reason.NOT_FERS_DRIVE -> Probe.Error(R.string.probe_not_fers_drive)
                }
            }
        }
    }

    Column(
        Modifier.fillMaxSize().safeDrawingPadding().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (accounts.isNotEmpty()) {
            TextButton(onClick = { controller.show(Screen.WEB) }) { Text(stringResource(R.string.back)) }
        }
        Text(stringResource(R.string.add_server_title), style = MaterialTheme.typography.headlineSmall)
        Text(stringResource(R.string.add_server_help), style = MaterialTheme.typography.bodyMedium)
        val known = accounts.map { it.origin }.distinct()
        if (known.isNotEmpty()) {
            Text(stringResource(R.string.add_account_same_server), style = MaterialTheme.typography.labelLarge)
            known.forEach { origin ->
                TextButton(onClick = {
                    url = ServerUrl.displayHost(origin)
                    link = null
                    probe = Probe.Idle
                }) { Text(ServerUrl.displayHost(origin)) }
            }
        }
        OutlinedTextField(
            value = url,
            onValueChange = {
                link = ServerUrl.accountLink(it)
                // Con un enlace a medias tampoco se guarda lo que va tras «#».
                url = link?.let { l -> ServerUrl.displayHost(l.origin) } ?: it.substringBefore('#').take(2048)
                probe = Probe.Idle
            },
            label = { Text(stringResource(R.string.server_url)) },
            placeholder = { Text("drive.example.com") },
            singleLine = true,
            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri, imeAction = ImeAction.Next),
            modifier = Modifier.fillMaxWidth(),
        )
        if (link != null) Text(stringResource(R.string.link_detected), style = MaterialTheme.typography.bodyMedium)
        OutlinedTextField(
            value = label,
            onValueChange = { label = it.take(64) },
            label = { Text(stringResource(R.string.account_label_optional)) },
            singleLine = true,
            modifier = Modifier.fillMaxWidth(),
        )
        Row(horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Button(onClick = ::check, enabled = probe !is Probe.Running) { Text(stringResource(R.string.check_server)) }
            if (probe is Probe.Running) CircularProgressIndicator(Modifier.height(32.dp))
        }
        when (val p = probe) {
            is Probe.Error -> Text(
                if (p.code != null) stringResource(p.message, p.code) else stringResource(p.message),
                color = MaterialTheme.colorScheme.error,
            )
            is Probe.Ok -> Card(colors = CardDefaults.cardColors(containerColor = MaterialTheme.colorScheme.primaryContainer)) {
                Column(Modifier.padding(16.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(stringResource(R.string.server_found, ServerUrl.displayHost(p.origin), p.info.version))
                    if (p.info.tooOld) {
                        Text(
                            stringResource(R.string.server_too_old, BuildConfig.MIN_SERVER_VERSION),
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                    // Sin perfiles, dos cuentas del mismo servidor compartirían la sesión: no se permite.
                    val blocked = !controller.multiProfile && accounts.any { it.origin == p.origin }
                    if (blocked) {
                        Text(stringResource(R.string.same_server_no_profiles), color = MaterialTheme.colorScheme.error)
                    }
                    Button(enabled = !blocked, onClick = {
                        scope.launch { controller.addAccount(p.origin, label, p.info, link?.takeIf { it.origin == p.origin }?.path) }
                    }) { Text(stringResource(if (link != null) R.string.add_and_continue else R.string.add_and_sign_in)) }
                }
            }
            else -> Spacer(Modifier.height(0.dp))
        }
    }
}
