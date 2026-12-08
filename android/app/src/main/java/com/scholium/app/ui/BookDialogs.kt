package com.scholium.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.AssistChip
import androidx.compose.material3.Checkbox
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import com.scholium.app.backup.Backup
import com.scholium.app.core.TITLE_MAX
import com.scholium.app.core.AUTHOR_MAX
import com.scholium.app.core.abbreviateSha256
import com.scholium.app.core.basenameOf
import com.scholium.app.core.cleanFilenameTitle
import com.scholium.app.core.suggestAuthorTitle
import com.scholium.app.core.titleFromFilename
import com.scholium.app.data.Book
import com.scholium.app.data.Shelf
import org.json.JSONObject
import java.io.File

private val EDIT_ERRORS = mapOf(
  "title-empty" to "Enter a title.",
  "title-too-long" to "Titles can be at most $TITLE_MAX characters.",
  "author-too-long" to "Author names can be at most $AUTHOR_MAX characters.",
)

fun copyToClipboard(context: Context, text: String, label: String = "Scholium") {
  if (text.length > 1_000_000) return
  (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(ClipData.newPlainText(label, text))
  app.state.toast("Copied")
}

@Composable
fun AddToShelfDialog(book: Book, onDismiss: () -> Unit) {
  val shelves = libraryData(emptyList<Shelf>()) { app.db.getShelfs() }
  val mine = libraryData(emptySet<String>(), book.id) { app.db.getShelfsForBook(book.id).map { it.id }.toSet() }
  var name by remember { mutableStateOf("") }
  var error by remember { mutableStateOf<String?>(null) }
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Add to Shelf") },
    text = {
      Column(Modifier.verticalScroll(rememberScrollState())) {
        if (shelves.isEmpty()) Text("No shelves yet. Create one below.", color = LocalPalette.current.textSecondary)
        shelves.forEach { s ->
          val checked = s.id in mine
          Row(Modifier.fillMaxWidth().clickable {
            libraryWrite { if (checked) app.db.removeBookFromShelf(book.id, s.id) else app.db.addBookToShelf(book.id, s.id) }
          }, verticalAlignment = Alignment.CenterVertically) {
            Checkbox(checked, onCheckedChange = null)
            Spacer(Modifier.width(8.dp))
            Text(s.name)
          }
        }
        Spacer(Modifier.height(12.dp))
        OutlinedTextField(name, { if (it.length <= 80) { name = it; error = null } }, label = { Text("New shelf") }, singleLine = true,
          isError = error != null, supportingText = error?.let { { Text(it) } }, modifier = Modifier.fillMaxWidth())
        TextButton(onClick = {
          val n = name.trim()
          if (n.isEmpty() || n.length > 80) { error = "Enter a shelf name of 1 to 80 characters"; return@TextButton }
          name = ""
          libraryWrite { app.db.addShelf(n)?.let { app.db.addBookToShelf(book.id, it) } }
        }) { Text("Create and add") }
      }
    },
    confirmButton = { TextButton(onClick = onDismiss) { Text("Done") } },
  )
}

@Composable
fun RenameDialog(book: Book, onDismiss: () -> Unit) {
  val original = libraryData<String?>(null, book.id) {
    app.db.getMetadataJson(book.id)?.optString("title")?.takeIf { it.isNotEmpty() && it != "null" } ?: titleFromFilename(book.originalPath)
  }
  val fileName = basenameOf(book.originalPath).ifEmpty { basenameOf(book.path) }
  val suggested = cleanFilenameTitle(fileName)
  val split = suggestAuthorTitle(suggested)
  var setAuthor by remember { mutableStateOf(false) }
  var text by remember { mutableStateOf(book.title ?: "") }
  var error by remember { mutableStateOf<String?>(null) }
  val p = LocalPalette.current
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text("Rename") },
    text = {
      Column(Modifier.verticalScroll(rememberScrollState())) {
        OutlinedTextField(text, { if (it.length <= TITLE_MAX) { text = it; error = null } }, label = { Text("Title") },
          isError = error != null, supportingText = { Text(error ?: "${text.length} / $TITLE_MAX") }, modifier = Modifier.fillMaxWidth())
        Text("File: $fileName", fontSize = 12.sp, color = p.textSecondary)
        val suggestion = split?.second ?: suggested
        if (suggestion.isNotEmpty() && suggestion != text) {
          Row(verticalAlignment = Alignment.CenterVertically) {
            Text("Suggested title: $suggestion", fontSize = 13.sp, modifier = Modifier.weight(1f))
            TextButton(onClick = { text = suggestion }) { Text("Apply") }
          }
        }
        if (split != null && split.first != book.author) {
          Row(Modifier.clickable { setAuthor = !setAuthor }, verticalAlignment = Alignment.CenterVertically) {
            Checkbox(setAuthor, null)
            Text("Also set author to ${split.first}", fontSize = 13.sp)
          }
        }
        Text("Display title only; the file on disk is not renamed. Reading state is unchanged.", fontSize = 12.sp, color = p.textSecondary)
        if (original != null && original != text) TextButton(onClick = { text = original }) { Text("Reset to original") }
      }
    },
    confirmButton = {
      TextButton(onClick = {
        val result = app.library.applyBookEdits(book, text, if (setAuthor && split != null) split.first else null)
        if (result.error != null) { error = EDIT_ERRORS[result.error] ?: result.error; return@TextButton }
        app.state.bump()
        onDismiss()
        app.state.toast("Renamed", "Undo") { libraryWrite { result.undo?.invoke() } }
      }) { Text("Save") }
    },
    dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
  )
}

@Composable
fun AuthorDialog(book: Book, onDismiss: () -> Unit) {
  TextFieldDialog("Edit author", book.author ?: "", "Author", AUTHOR_MAX, "Save", onConfirm = { value ->
    val r = app.library.applyBookEdits(book, null, value)
    if (r.error != null) EDIT_ERRORS[r.error] ?: r.error else { app.state.bump(); null }
  }, onDismiss = onDismiss)
}

private val IDENTIFIER_LABELS = mapOf("isbn" to "ISBN", "asin" to "ASIN", "doi" to "DOI", "uuid" to "UUID", "google" to "Google Books", "calibre" to "Calibre", "other" to "Identifier")
private val ROLE_LABELS = mapOf("aut" to "Author", "edt" to "Editor", "trl" to "Translator", "ill" to "Illustrator", "art" to "Artist", "ink" to "Inker", "clr" to "Colorist", "ltr" to "Letterer", "cov" to "Cover artist", "nrt" to "Narrator")

private class InfoData(val meta: JSONObject?, val description: String?, val shelves: List<Shelf>, val quotes: Int, val annotations: Int, val size: Long?)

@OptIn(ExperimentalLayoutApi::class)
@Composable
fun BookInfoDialog(bookIn: Book, onDismiss: () -> Unit) {
  val book = libraryData(bookIn, bookIn.id) { app.db.getBook(bookIn.id) ?: bookIn }
  val data = libraryData<InfoData?>(null, book.id) {
    InfoData(app.db.getMetadataJson(book.id), app.db.getDescription(book.id), app.db.getShelfsForBook(book.id),
      app.db.countQuotes(book.id), app.db.countAnnotations(book.id), File(book.path).takeIf { it.isFile }?.length() ?: book.fileSize)
  }
  var sub by remember { mutableStateOf<String?>(null) }
  val context = LocalContext.current
  val p = LocalPalette.current
  Dialog(onDismissRequest = onDismiss, properties = DialogProperties(usePlatformDefaultWidth = false)) {
    Surface(Modifier.fillMaxSize(), color = MaterialTheme.colorScheme.background) {
      Column(Modifier.verticalScroll(rememberScrollState()).padding(16.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          Text("Book Info", style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f))
          IconButton(onClick = onDismiss) { Icon(Icons.Default.Close, "Close") }
        }
        val meta = data?.meta
        Row {
          BookCover(book, Modifier.width(110.dp))
          Spacer(Modifier.width(14.dp))
          Column(Modifier.weight(1f)) {
            Text(book.displayTitle, fontFamily = FontFamily.Serif, fontSize = 20.sp, fontWeight = FontWeight.SemiBold)
            TextButton(onClick = { sub = "rename" }) { Text("Edit title") }
            meta?.optString("subtitle")?.takeIf { it.isNotEmpty() && it != "null" }?.let { Text(it, color = p.textSecondary) }
            Text(book.author?.ifEmpty { null } ?: "Unknown author", color = p.textSecondary)
            TextButton(onClick = { sub = "author" }) { Text("Edit author") }
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
              AssistChip(onClick = {}, label = { Text(book.format.uppercase()) })
              book.seriesName?.let { s -> AssistChip(onClick = {}, label = { Text(s + (book.seriesIndex?.let { " #" + (if (it % 1.0 == 0.0) it.toLong().toString() else it.toString()) } ?: "")) }) }
            }
            val pub = listOfNotNull(meta?.optString("pubDate")?.takeIf { it.isNotEmpty() && it != "null" }, meta?.optString("publisher")?.takeIf { it.isNotEmpty() && it != "null" })
            if (pub.isNotEmpty()) Text(pub.joinToString(" · "), fontSize = 13.sp, color = p.textSecondary)
          }
        }
        val description = data?.description ?: meta?.optString("descriptionShort")?.takeIf { it.isNotEmpty() && it != "null" }
        if (description != null) InfoSection("Description") { Text(description) }
        meta?.optJSONArray("contributors")?.takeIf { it.length() > 0 }?.let { arr ->
          InfoSection("Contributors") {
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { c ->
              InfoRow(ROLE_LABELS[c.optString("role")] ?: c.optString("role").ifEmpty { "Contributor" }, c.optString("name"))
            }
          }
        }
        InfoSection("Publication") {
          InfoRow("Publisher", meta?.optString("publisher")?.takeIf { it != "null" })
          InfoRow("Published", meta?.optString("pubDate")?.takeIf { it != "null" })
          InfoRow("Language", book.language ?: meta?.optString("language")?.takeIf { it != "null" })
          meta?.optInt("pageCount")?.takeIf { it > 0 }?.let { InfoRow("Pages", it.toString()) }
        }
        meta?.optJSONArray("identifiers")?.takeIf { it.length() > 0 }?.let { arr ->
          InfoSection("Identifiers") {
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { id ->
              val value = id.optString("value13").takeIf { it.isNotEmpty() && it != "null" } ?: id.optString("value").ifEmpty { id.optString("raw") }
              Row(verticalAlignment = Alignment.CenterVertically) {
                InfoRow(IDENTIFIER_LABELS[id.optString("scheme")] ?: "Identifier", value, Modifier.weight(1f))
                TextButton(onClick = { copyToClipboard(context, value) }) { Text("Copy") }
              }
            }
          }
        }
        meta?.optJSONArray("subjects")?.takeIf { it.length() > 0 }?.let { arr ->
          InfoSection("Subjects") {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(6.dp)) { for (i in 0 until arr.length()) AssistChip(onClick = {}, label = { Text(arr.optString(i)) }) }
          }
        }
        InfoSection("Reading and library") {
          InfoRow("Status", statusLabel(book.status))
          InfoRow("Progress", "${book.progressPercent.toInt()}%")
          InfoRow("Favourite", if (book.favourite) "Yes" else "No")
          InfoRow("Time spent", formatTime(book.totalTimeSpent))
          InfoRow("Last opened", formatDate(book.lastOpened))
          InfoRow("Added", formatDate(book.dateAdded))
          InfoRow("Quotes", (data?.quotes ?: 0).toString())
          InfoRow("Highlights & notes", (data?.annotations ?: 0).toString())
          InfoRow("Shelves", data?.shelves?.joinToString(", ") { it.name }?.ifEmpty { "None" })
        }
        InfoSection("File") {
          InfoRow("Original file", basenameOf(book.originalPath).ifEmpty { null })
          InfoRow("Size", data?.size?.let { Backup.formatBytes(it) })
          InfoRow("Location", book.path)
        }
        InfoSection("Technical") {
          Row(verticalAlignment = Alignment.CenterVertically) {
            InfoRow("SHA-256", abbreviateSha256(book.contentHash).ifEmpty { null }, Modifier.weight(1f))
            book.contentHash?.let { h -> TextButton(onClick = { copyToClipboard(context, h) }) { Text("Copy full") } }
          }
          InfoRow("Book ID", book.id)
        }
      }
    }
  }
  when (sub) {
    "rename" -> RenameDialog(book) { sub = null }
    "author" -> AuthorDialog(book) { sub = null }
  }
}

@Composable
private fun InfoSection(title: String, content: @Composable () -> Unit) {
  Spacer(Modifier.height(16.dp))
  Text(title, style = MaterialTheme.typography.titleSmall, color = LocalPalette.current.accent)
  HorizontalDivider(Modifier.padding(vertical = 6.dp), color = LocalPalette.current.border)
  content()
}

@Composable
private fun InfoRow(label: String, value: String?, modifier: Modifier = Modifier) {
  if (value.isNullOrEmpty()) return
  Row(modifier.padding(vertical = 3.dp)) {
    Text(label, color = LocalPalette.current.textSecondary, fontSize = 13.sp, modifier = Modifier.width(120.dp))
    Text(value, fontSize = 14.sp)
  }
}
