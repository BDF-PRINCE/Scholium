package com.scholium.app.ui

import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.graphics.toArgb

/** One desktop theme (assets/css/styles.css [data-theme]); the accent is replaced by the user's accent. */
data class Palette(
  val bgPrimary: Color, val bgSecondary: Color, val bgTertiary: Color, val bgSidebar: Color,
  val textPrimary: Color, val textSecondary: Color, val statAccent: Color, val border: Color,
  val cardBg: Color, val readerBg: Color, val readerText: Color, val dark: Boolean,
  val accent: Color = Color(0xFF0063B1),
)

private fun c(hex: Long) = Color(hex or 0xFF000000)
private fun a(rgb: Long, alpha: Float) = Color(rgb or 0xFF000000).copy(alpha = alpha)

val THEMES: List<Pair<String, String>> = listOf(
  "light" to "Light", "dark" to "Dark", "sepia" to "Sepia", "dracula" to "Dracula", "catppuccin" to "Catppuccin",
  "nord" to "Nord", "gruvbox" to "Gruvbox", "everforest" to "Everforest", "solarized" to "Solarized",
  "tokyo-night" to "Tokyo Night", "rose-pine" to "Rose Pine", "one-dark" to "One Dark", "monokai" to "Monokai",
)

val THEME_SWATCHES = mapOf(
  "light" to c(0xFFFFFF), "dark" to c(0x2D2D2D), "sepia" to c(0xEAE0D5), "dracula" to c(0xFF79C6), "catppuccin" to c(0xF5C2E7),
  "nord" to c(0x88C0D0), "gruvbox" to c(0xFABD2F), "everforest" to c(0xA7C080), "solarized" to c(0x268BD2),
  "tokyo-night" to c(0x9D7CD8), "rose-pine" to c(0xEBBCBA), "one-dark" to c(0x61AFEF), "monokai" to c(0xA6E22E),
)

val PALETTES: Map<String, Palette> = mapOf(
  "light" to Palette(c(0xfafafa), c(0xf5f5f4), c(0xeeeeec), c(0xf5f5f4), c(0x18181b), c(0x71717a), c(0x2F6FDE), c(0xe4e4e7), c(0xffffff), c(0xffffff), c(0x27272a), false),
  "dark" to Palette(c(0x1a1a1a), c(0x202020), c(0x262626), c(0x181818), c(0xececec), c(0x9b9b9b), c(0x5B9DF5), a(0xffffff, 0.07f), c(0x222222), c(0x1a1a1a), c(0xe8e8e8), true),
  "sepia" to Palette(c(0xf4ecd8), c(0xece3cd), c(0xe2d6ba), c(0xece3cd), c(0x4b3b30), c(0x8d6e63), c(0xB5651D), c(0xddd0b6), c(0xfaf3e0), c(0xf4ecd8), c(0x4b3b30), false),
  "dracula" to Palette(c(0x282a36), c(0x2f313f), c(0x3a3d4d), c(0x23242f), c(0xf8f8f2), c(0x8b90a5), c(0x8be9fd), a(0xf8f8f2, 0.08f), c(0x2f313f), c(0x282a36), c(0xf8f8f2), true),
  "catppuccin" to Palette(c(0x1e1e2e), c(0x242438), c(0x313244), c(0x181825), c(0xcdd6f4), c(0xa6adc8), c(0x89b4fa), a(0xcdd6f4, 0.08f), c(0x242438), c(0x1e1e2e), c(0xcdd6f4), true),
  "nord" to Palette(c(0x2e3440), c(0x353c4a), c(0x3f4757), c(0x292f3a), c(0xeceff4), c(0xa7b1bf), c(0x88c0d0), a(0xeceff4, 0.08f), c(0x353c4a), c(0x2e3440), c(0xeceff4), true),
  "gruvbox" to Palette(c(0x282828), c(0x32302c), c(0x3c3836), c(0x232323), c(0xebdbb2), c(0xa89984), c(0xfe8019), a(0xebdbb2, 0.08f), c(0x32302c), c(0x282828), c(0xebdbb2), true),
  "everforest" to Palette(c(0x2d353b), c(0x333d44), c(0x3d484d), c(0x272e33), c(0xd3c6aa), c(0x9da9a0), c(0xa7c080), a(0xd3c6aa, 0.08f), c(0x333d44), c(0x2d353b), c(0xd3c6aa), true),
  "solarized" to Palette(c(0x002b36), c(0x06323d), c(0x0a4350), c(0x01232b), c(0xfdf6e3), c(0x93a1a1), c(0x38b7ad), a(0xfdf6e3, 0.08f), c(0x06323d), c(0x002b36), c(0xfdf6e3), true),
  "tokyo-night" to Palette(c(0x1a1b26), c(0x1f2335), c(0x292e42), c(0x16161e), c(0xc0caf5), c(0x565f89), c(0x7aa2f7), c(0x292e42), c(0x1f2335), c(0x1a1b26), c(0xc0caf5), true),
  "rose-pine" to Palette(c(0x191724), c(0x1f1d2e), c(0x26233a), c(0x191724), c(0xe0def4), c(0x908caa), c(0xc4a7e7), c(0x26233a), c(0x1f1d2e), c(0x191724), c(0xe0def4), true),
  "one-dark" to Palette(c(0x282c34), c(0x21252b), c(0x3e4451), c(0x21252b), c(0xabb2bf), c(0x5c6370), c(0x61afef), c(0x3e4451), c(0x21252b), c(0x282c34), c(0xabb2bf), true),
  "monokai" to Palette(c(0x272822), c(0x1e1f1c), c(0x3e3d32), c(0x1e1f1c), c(0xf8f8f2), c(0x75715e), c(0xfd971f), c(0x3e3d32), c(0x1e1f1c), c(0x272822), c(0xf8f8f2), true),
)

/** The 48 accent presets of the desktop settings page. */
val ACCENT_PRESETS = listOf(
  "#FFB900", "#FF8C00", "#F7630C", "#CA5010", "#DA3B01", "#EF6950", "#D13438", "#FF4343", "#E74856", "#E81123", "#EA005E", "#C30052",
  "#E3008C", "#BF0077", "#C239B3", "#9A0089", "#0078D7", "#0063B1", "#8E8CD8", "#6B69D6", "#4747C4", "#8764B8", "#744DA9", "#B146C2",
  "#00B7C3", "#007897", "#00B294", "#008272", "#018574", "#00CC6A", "#107C41", "#008A00", "#7A7574", "#5D5A58", "#68768A", "#515C6B",
  "#498205", "#10893E", "#486810", "#244A1B", "#4A5459", "#404B4F", "#4C4A48", "#434343", "#282A2E", "#3D3C3A", "#6F563B", "#4E3E2F",
)

const val DEFAULT_ACCENT = "#0063B1"

/** Parses #rgb, #rrggbb or #rrggbbaa like the desktop accent check; anything else is the default accent. */
fun parseHexColor(hex: String?): Color {
  val h = hex?.trim().orEmpty()
  if (!Regex("^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$").matches(h)) return Color(0xFF0063B1)
  val s = h.substring(1).let { if (it.length == 3) it.map { ch -> "$ch$ch" }.joinToString("") else it }
  val rgb = s.substring(0, 6).toLong(16)
  val alpha = if (s.length == 8) s.substring(6).toInt(16) / 255f else 1f
  return Color(rgb or 0xFF000000).copy(alpha = alpha)
}

fun Color.toHex(): String = "#%06X".format(0xFFFFFF and toArgb())

val LocalPalette = staticCompositionLocalOf { PALETTES.getValue("light") }

@Composable
fun ScholiumTheme(theme: String, accentHex: String?, content: @Composable () -> Unit) {
  val accent = parseHexColor(accentHex)
  val p = PALETTES[theme] ?: PALETTES.getValue("light")
  val palette = p.copy(accent = accent)
  val onAccent = if (accent.luminance() > 0.5f) Color.Black else Color.White
  val scheme = if (p.dark) {
    darkColorScheme(
      primary = accent, onPrimary = onAccent, secondary = accent, onSecondary = onAccent, background = p.bgPrimary,
      onBackground = p.textPrimary, surface = p.bgPrimary, onSurface = p.textPrimary, surfaceVariant = p.bgSecondary,
      onSurfaceVariant = p.textSecondary, outline = p.border, outlineVariant = p.border, surfaceContainer = p.bgSecondary,
      surfaceContainerHigh = p.bgTertiary, surfaceContainerHighest = p.bgTertiary, surfaceContainerLow = p.cardBg,
      surfaceContainerLowest = p.bgPrimary, primaryContainer = accent.copy(alpha = 0.25f), onPrimaryContainer = p.textPrimary,
      secondaryContainer = accent.copy(alpha = 0.18f), onSecondaryContainer = p.textPrimary,
    )
  } else {
    lightColorScheme(
      primary = accent, onPrimary = onAccent, secondary = accent, onSecondary = onAccent, background = p.bgPrimary,
      onBackground = p.textPrimary, surface = p.bgPrimary, onSurface = p.textPrimary, surfaceVariant = p.bgSecondary,
      onSurfaceVariant = p.textSecondary, outline = p.border, outlineVariant = p.border, surfaceContainer = p.bgSecondary,
      surfaceContainerHigh = p.bgTertiary, surfaceContainerHighest = p.bgTertiary, surfaceContainerLow = p.cardBg,
      surfaceContainerLowest = p.cardBg, primaryContainer = accent.copy(alpha = 0.16f), onPrimaryContainer = p.textPrimary,
      secondaryContainer = accent.copy(alpha = 0.14f), onSecondaryContainer = p.textPrimary,
    )
  }
  CompositionLocalProvider(LocalPalette provides palette) {
    MaterialTheme(colorScheme = scheme, content = content)
  }
}
