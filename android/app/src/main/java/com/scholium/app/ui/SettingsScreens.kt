package com.scholium.app.ui

import android.content.Intent
import android.net.Uri
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Slider
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scholium.app.APP_VERSION
import com.scholium.app.READER_SIZE_FORMATS
import com.scholium.app.reader.READER_FONTS
import com.scholium.app.reader.readerFontKey
import com.scholium.app.backup.BackupProgress
import com.scholium.app.backup.StagedBackup
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Calendar

private val EXTERNAL_HOSTS = setOf("github.com", "ko-fi.com", "dictionary.cambridge.org", "translate.google.com")

/** sanitizeExternalUrl: only https links to the four known hosts leave the app. */
fun openExternal(context: android.content.Context, url: String) {
  val u = runCatching { Uri.parse(url.take(2048)) }.getOrNull() ?: return
  if (u.scheme != "https" || u.host !in EXTERNAL_HOSTS || u.userInfo != null || (u.port != -1 && u.port != 443)) return
  runCatching { context.startActivity(Intent(Intent.ACTION_VIEW, u).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
    .onFailure { app.state.toast("No app can open this link") }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun SettingsScreen() {
  val s = app.state
  val p = LocalPalette.current
  val context = LocalContext.current
  var busy by remember { mutableStateOf<String?>(null) }
  var staged by remember { mutableStateOf<StagedBackup?>(null) }
  var dialog by remember { mutableStateOf<String?>(null) }
  var customAccent by remember { mutableStateOf(s.setting("userAccent")) }
  val main = remember { android.os.Handler(android.os.Looper.getMainLooper()) }

  fun progressText(pr: BackupProgress) = when (pr.stage) {
    "writing" -> "Writing backup… ${pr.done} / ${pr.total}"
    "extracting" -> "Reading backup… ${pr.done} files"
    "applying" -> "Restoring…"
    else -> "Preparing…"
  }

  val exportLauncher = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument("application/zip")) { uri ->
    if (uri == null) return@rememberLauncherForActivityResult
    busy = "Preparing…"
    app.io.launch {
      val result = runCatching {
        app.library.exclusive {
          (context.contentResolver.openOutputStream(uri, "wt") ?: error("Cannot write the backup file")).use { out ->
            app.backup.export(out) { pr -> main.post { busy = progressText(pr) } }
          }
        }
      }
      withContext(Dispatchers.Main) {
        busy = null
        result.onSuccess { app.state.toast("Backup exported") }.onFailure {
          runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
          app.state.toast("Export failed: ${it.message}")
        }
      }
    }
  }
  val importLauncher = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
    if (uri == null) return@rememberLauncherForActivityResult
    busy = "Reading backup…"
    app.io.launch {
      val result = runCatching { app.library.exclusive { app.backup.stage(uri) { pr -> main.post { busy = progressText(pr) } } } }
      withContext(Dispatchers.Main) {
        busy = null
        result.onSuccess { staged = it }.onFailure { app.state.toast("Import failed: ${it.message}") }
      }
    }
  }

  Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
    SectionTitle("Appearance")
    Text("Theme", fontWeight = FontWeight.Medium)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(vertical = 8.dp)) {
      THEMES.forEach { (value, label) ->
        FilterChip(selected = s.setting("theme") == value, onClick = { s.setSetting("theme", value) }, label = { Text(label) },
          leadingIcon = { Box(Modifier.size(14.dp).clip(CircleShape).background(THEME_SWATCHES.getValue(value)).border(1.dp, p.border, CircleShape)) })
      }
    }
    Text("Accent colour", fontWeight = FontWeight.Medium, modifier = Modifier.padding(top = 8.dp))
    FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(vertical = 8.dp)) {
      ACCENT_PRESETS.forEach { hex ->
        val selected = s.setting("userAccent").equals(hex, true)
        Box(Modifier.size(30.dp).clip(CircleShape).background(parseHexColor(hex))
          .border(if (selected) 3.dp else 0.dp, if (selected) p.textPrimary else Color.Transparent, CircleShape)
          .clickable { s.setSetting("userAccent", hex); customAccent = hex })
      }
    }
    Row(verticalAlignment = Alignment.CenterVertically) {
      OutlinedTextField(customAccent, { customAccent = it.take(9) }, label = { Text("Custom (#RRGGBB)") }, singleLine = true, modifier = Modifier.weight(1f))
      TextButton(onClick = {
        if (Regex("^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$").matches(customAccent.trim())) s.setSetting("userAccent", customAccent.trim())
        else app.state.toast("Enter a colour like #0063B1")
      }) { Text("Apply") }
    }
    Text("Interface size", fontWeight = FontWeight.Medium, modifier = Modifier.padding(top = 12.dp))
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      listOf("90", "100", "125", "150").forEach { v -> FilterChip(selected = s.setting("uiScale") == v, onClick = { s.setSetting("uiScale", v) }, label = { Text("$v%") }) }
    }

    SectionTitle("Reading", Modifier.padding(top = 16.dp))
    Text("Font", fontWeight = FontWeight.Medium)
    FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      val currentFont = readerFontKey(s.setting("readerFontFamily"))
      READER_FONTS.forEach { (v, label) ->
        val family = when (v) { "serif", "palatino" -> FontFamily.Serif; "mono" -> FontFamily.Monospace; "print", "comic" -> FontFamily.Cursive; else -> FontFamily.SansSerif }
        FilterChip(selected = currentFont == v, onClick = { s.setSetting("readerFontFamily", v) }, label = { Text(label, fontFamily = family) })
      }
    }
    val size = s.setting("readerFontSize.epub", "16").toFloatOrNull()?.coerceIn(12f, 48f) ?: 16f
    Text("Default text size: ${size.toInt()}px", fontWeight = FontWeight.Medium, modifier = Modifier.padding(top = 12.dp))
    Slider(size, { v -> val n = (Math.round(v / 2f) * 2).coerceIn(12, 48); READER_SIZE_FORMATS.forEach { s.setSetting("readerFontSize.$it", n.toString()) } },
      valueRange = 12f..48f, steps = 17)

    SectionTitle("Data", Modifier.padding(top = 16.dp))
    Text("Backups hold your books, covers, shelves, quotes, notes, highlights, reading time and settings. They open in Scholium on the desktop too.", color = p.textSecondary, fontSize = 13.sp)
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.padding(vertical = 8.dp)) {
      Button(onClick = { exportLauncher.launch("scholium-backup.zip") }, enabled = busy == null) { Text("Export backup") }
      OutlinedButton(onClick = { importLauncher.launch(arrayOf("application/zip", "application/x-zip-compressed", "application/octet-stream")) }, enabled = busy == null) { Text("Import backup") }
    }
    OutlinedButton(onClick = { dialog = "reset" }, enabled = busy == null, border = BorderStroke(1.dp, Color(0xFFD13438))) { Text("Factory reset", color = Color(0xFFD13438)) }
    busy?.let { Row(verticalAlignment = Alignment.CenterVertically, modifier = Modifier.padding(top = 8.dp)) { CircularProgressIndicator(Modifier.size(18.dp), strokeWidth = 2.dp); Spacer(Modifier.width(8.dp)); Text(it) } }

    SectionTitle("Defaults", Modifier.padding(top = 16.dp))
    OutlinedButton(onClick = { dialog = "defaults" }) { Text("Reset to Defaults") }

    SectionTitle("About", Modifier.padding(top = 16.dp))
    Text("Scholium $APP_VERSION")
    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
      TextButton(onClick = { openExternal(context, "https://github.com/BDF-PRINCE") }) { Text("GitHub") }
      TextButton(onClick = { openExternal(context, "https://ko-fi.com/bdf_prince") }) { Text("Support on Ko-fi") }
    }
    Text("© ${Calendar.getInstance().get(Calendar.YEAR)} bdf_prince", color = p.textSecondary, fontSize = 12.sp)
    Spacer(Modifier.height(24.dp))
  }

  staged?.let { st ->
    val c = st.counts
    AlertDialog(
      onDismissRequest = { app.backup.discard(st); staged = null },
      title = { Text("Import backup") },
      text = {
        Column {
          Text("Exported ${st.manifest.optString("exportedAt").take(10)} from Scholium ${st.manifest.optString("appVersion")}")
          Text("${c.optInt("books")} books · ${c.optInt("covers")} covers · ${c.optInt("shelves")} shelves · ${c.optInt("quotes")} quotes · ${c.optInt("annotations")} highlights & notes",
            color = p.textSecondary, modifier = Modifier.padding(vertical = 8.dp))
          Text("Replace everything swaps your whole library for the backup. Merge adds what is new and skips books you already have.")
        }
      },
      confirmButton = {
        Column(horizontalAlignment = Alignment.End) {
          listOf("replace" to "Replace everything", "merge" to "Merge (skip duplicates)").forEach { (mode, label) ->
            TextButton(onClick = {
              staged = null
              busy = "Restoring…"
              app.io.launch {
                val r = runCatching { app.library.exclusive { app.backup.apply(st, mode) { } } }
                app.state.reloadSettings()
                withContext(Dispatchers.Main) {
                  busy = null
                  r.onSuccess { (relinked, merged) ->
                    app.state.toast(if (merged != null) "Merged ${merged.books} books (${merged.booksSkipped} already here), ${merged.quotes} quotes, ${merged.annotations} highlights & notes" else "Backup restored ($relinked files relinked)")
                  }.onFailure { app.state.toast("Import failed: ${it.message}") }
                }
              }
            }) { Text(label) }
          }
        }
      },
      dismissButton = { TextButton(onClick = { app.backup.discard(st); staged = null }) { Text("Cancel") } },
    )
  }
  when (dialog) {
    "reset" -> AlertDialog(
      onDismissRequest = { dialog = null },
      title = { Text("Factory reset") },
      text = { Text("This deletes every book, cover, shelf, quote, note, highlight, reading statistic and setting from Scholium on this device. It cannot be undone.") },
      confirmButton = {
        TextButton(onClick = {
          dialog = null
          busy = "Resetting…"
          app.io.launch {
            val failures = runCatching { app.library.exclusive { app.backup.factoryReset() } }
            app.state.reloadSettings()
            withContext(Dispatchers.Main) {
              busy = null
              failures.onSuccess { f -> app.state.toast(if (f.isEmpty()) "Scholium was reset" else "Reset finished, but some files could not be removed: ${f.joinToString()}") }
                .onFailure { app.state.toast("Reset failed: ${it.message}") }
            }
          }
        }) { Text("Erase everything", color = Color(0xFFD13438)) }
      },
      dismissButton = {
        Row {
          TextButton(onClick = { dialog = null; exportLauncher.launch("scholium-backup.zip") }) { Text("Export backup first") }
          TextButton(onClick = { dialog = null }) { Text("Cancel") }
        }
      },
    )
    "defaults" -> ConfirmDialog("Reset to Defaults", "Theme, accent, interface size, reader font and and text sizes go back to their defaults. Your library is not touched.",
      "Reset", onConfirm = { app.state.resetSettings(); customAccent = "#0063B1" }, onDismiss = { dialog = null })
  }
}
