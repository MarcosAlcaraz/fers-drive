package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DatePickerDialog
import androidx.compose.material3.DateRangePicker
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberDateRangePickerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.unit.dp
import io.github.marcosalcaraz.fersdrive.R
import io.github.marcosalcaraz.fersdrive.explorer.ExplorerUi
import io.github.marcosalcaraz.fersdrive.explorer.FileKind
import io.github.marcosalcaraz.fersdrive.explorer.MAX_QUERY
import io.github.marcosalcaraz.fersdrive.explorer.ModifiedFilter
import io.github.marcosalcaraz.fersdrive.explorer.OwnerFilter
import io.github.marcosalcaraz.fersdrive.explorer.PlaceFilter
import io.github.marcosalcaraz.fersdrive.explorer.SearchQuery
import java.time.LocalDate
import java.time.ZoneOffset

/** Buscador: el texto, los filtros y cuántos hay. */
@Composable
internal fun SearchHeader(actions: Actions, ui: ExplorerUi) {
    val explorer = actions.explorer
    val focus = remember { FocusRequester() }
    val keyboard = LocalFocusManager.current
    // Lo escrito manda: lo del explorador puede ir por detrás.
    var text by remember { mutableStateOf(ui.query.text) }
    LaunchedEffect(Unit) { if (text.isEmpty()) focus.requestFocus() }
    Column(Modifier.fillMaxWidth()) {
        Row(Modifier.fillMaxWidth().padding(end = 12.dp), verticalAlignment = Alignment.CenterVertically) {
            IconAction(R.drawable.ic_x, if (text.isEmpty()) R.string.cancel else R.string.explorer_search_clear) {
                if (text.isEmpty()) explorer.back()
                else {
                    text = ""
                    explorer.search(ui.query.copy(text = ""))
                    focus.requestFocus()
                }
            }
            OutlinedTextField(
                value = text,
                onValueChange = {
                    text = it.take(MAX_QUERY)
                    explorer.search(ui.query.copy(text = text))
                },
                label = { Text(stringResource(R.string.explorer_search_hint)) },
                singleLine = true,
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search),
                keyboardActions = KeyboardActions(onSearch = { keyboard.clearFocus() }),
                modifier = Modifier.weight(1f).focusRequester(focus),
            )
        }
        Filters(ui.query) { explorer.search(it.copy(text = text)) }
        val status = when {
            ui.query.empty -> stringResource(R.string.explorer_search_private)
            ui.found > ui.rows.size -> stringResource(R.string.explorer_results_limited, ui.rows.size, ui.found)
            else -> pluralStringResource(R.plurals.explorer_results, ui.found, ui.found)
        }
        val pending = if (ui.unread > 0) pluralStringResource(R.plurals.explorer_indexing, ui.unread, ui.unread) else null
        Text(
            listOfNotNull(status, pending).joinToString(" · "),
            Modifier.padding(horizontal = 16.dp, vertical = 4.dp).semantics { liveRegion = LiveRegionMode.Polite },
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
    }
}

@Composable
private fun Filters(q: SearchQuery, change: (SearchQuery) -> Unit) {
    var picking by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()).padding(horizontal = 12.dp),
        Arrangement.spacedBy(8.dp),
        Alignment.CenterVertically,
    ) {
        Filter(R.string.explorer_filter_type, q.kind, listOf<FileKind?>(null) + FileKind.entries, { if (it == null) R.string.explorer_any else kindLabel(it) }) {
            change(q.copy(kind = it))
        }
        Filter(R.string.explorer_filter_owner, q.owner, OwnerFilter.entries, {
            when (it) {
                OwnerFilter.ANY -> R.string.explorer_any
                OwnerFilter.ME -> R.string.explorer_owner_me
                OwnerFilter.OTHERS -> R.string.explorer_owner_others
            }
        }) { change(q.copy(owner = it)) }
        Filter(R.string.explorer_filter_modified, q.modified, ModifiedFilter.entries, {
            when (it) {
                ModifiedFilter.ANY -> R.string.explorer_any
                ModifiedFilter.TODAY -> R.string.explorer_modified_today
                ModifiedFilter.WEEK -> R.string.explorer_modified_week
                ModifiedFilter.MONTH -> R.string.explorer_modified_month
                ModifiedFilter.YEAR -> R.string.explorer_modified_year
                ModifiedFilter.CUSTOM -> R.string.explorer_modified_custom
            }
        }) { if (it == ModifiedFilter.CUSTOM) picking = true else change(q.copy(modified = it, from = null, to = null)) }
        Filter(R.string.explorer_filter_place, q.place, PlaceFilter.entries, {
            when (it) {
                PlaceFilter.ANY -> R.string.explorer_place_any
                PlaceFilter.DRIVE -> R.string.root_name
                PlaceFilter.SHARED -> R.string.explorer_shared_with_me
                PlaceFilter.TRASH -> R.string.explorer_trash
            }
        }) { change(q.copy(place = it)) }
        if (q.filtered) TextButton(onClick = { change(SearchQuery(q.text)) }) { Text(stringResource(R.string.explorer_clear_filters)) }
    }
    if (picking) DatesDialog(q, { picking = false }) { from, to -> change(q.copy(modified = ModifiedFilter.CUSTOM, from = from, to = to)) }
}

/** El primero de [values] es «cualquiera». */
@Composable
private fun <T> Filter(title: Int, value: T, values: List<T>, label: (T) -> Int, pick: (T) -> Unit) {
    var open by remember { mutableStateOf(false) }
    val name = stringResource(title)
    Box {
        FilterChip(
            selected = value != values[0],
            onClick = { open = true },
            label = { Text(if (value == values[0]) name else stringResource(R.string.explorer_filter_value, name, stringResource(label(value)))) },
            modifier = Modifier.heightIn(min = 48.dp),
        )
        DropdownMenu(open, onDismissRequest = { open = false }) {
            values.forEach { v ->
                DropdownMenuItem(
                    text = { Text(stringResource(label(v)), color = if (v == value) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurface) },
                    onClick = {
                        open = false
                        pick(v)
                    },
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun DatesDialog(q: SearchQuery, onClose: () -> Unit, onPick: (LocalDate?, LocalDate?) -> Unit) {
    // El selector trabaja con días en UTC.
    fun millis(d: LocalDate?) = d?.atStartOfDay(ZoneOffset.UTC)?.toInstant()?.toEpochMilli()
    fun day(ms: Long?) = ms?.let { LocalDate.ofEpochDay(Math.floorDiv(it, 86_400_000L)) }
    val state = rememberDateRangePickerState(millis(q.from), millis(q.to))
    DatePickerDialog(
        onDismissRequest = onClose,
        confirmButton = {
            TextButton(
                onClick = {
                    onClose()
                    onPick(day(state.selectedStartDateMillis), day(state.selectedEndDateMillis))
                },
                enabled = state.selectedStartDateMillis != null,
            ) { Text(stringResource(R.string.explorer_continue)) }
        },
        dismissButton = { TextButton(onClick = onClose) { Text(stringResource(R.string.cancel)) } },
    ) { DateRangePicker(state, Modifier.height(480.dp), title = null) }
}
