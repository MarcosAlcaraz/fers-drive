package io.github.marcosalcaraz.fersdrive.ui

import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.LocalActivity
import androidx.activity.enableEdgeToEdge
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.toArgb
import io.github.marcosalcaraz.fersdrive.settings.Theme

/** Teal de la web (apps/web/src/styles/tokens.css, `--fd-brand: #0b7a6e`). */
val Brand = Color(0xFF0B7A6E)
val BrandOn = Color(0xFFE6FFFA)

private val Light = lightColorScheme(
    primary = Brand,
    onPrimary = Color.White,
    primaryContainer = Color(0xFFD2EFEA),
    onPrimaryContainer = Color(0xFF00201C),
    secondary = Color(0xFF4A635F),
    surface = Color(0xFFFFFFFF),
    background = Color(0xFFF6FAF9),
)

private val Dark = darkColorScheme(
    primary = Color(0xFF5DD5C4),
    onPrimary = Color(0xFF003731),
    primaryContainer = Color(0xFF005048),
    onPrimaryContainer = BrandOn,
    secondary = Color(0xFFB1CCC6),
    surface = Color(0xFF101716),
    background = Color(0xFF0B1110),
)

/** Tema en uso: el elegido en la app, que puede no ser el del sistema. */
internal val LocalDark = staticCompositionLocalOf { false }

@Composable
fun FersDriveTheme(theme: Theme, content: @Composable () -> Unit) {
    val dark = theme.dark(isSystemInDarkTheme())
    val activity = LocalActivity.current as? ComponentActivity
    // Los iconos de las barras del sistema, según el tema de la app.
    LaunchedEffect(activity, dark) {
        val bars = SystemBarStyle.auto(Color.Transparent.toArgb(), Color.Transparent.toArgb()) { dark }
        activity?.enableEdgeToEdge(bars, bars)
    }
    FersDriveColors(dark, content)
}

/** Solo los colores, sin tocar las barras del sistema. */
@Composable
internal fun FersDriveColors(dark: Boolean, content: @Composable () -> Unit) = CompositionLocalProvider(LocalDark provides dark) {
    MaterialTheme(colorScheme = if (dark) Dark else Light, content = content)
}
