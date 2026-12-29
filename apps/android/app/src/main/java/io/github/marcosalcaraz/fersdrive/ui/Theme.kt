package io.github.marcosalcaraz.fersdrive.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color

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

@Composable
fun FersDriveTheme(dark: Boolean = isSystemInDarkTheme(), content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = if (dark) Dark else Light, content = content)
}
