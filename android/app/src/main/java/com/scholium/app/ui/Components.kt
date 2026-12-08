package com.scholium.app.ui

import android.graphics.BitmapFactory
import android.util.LruCache
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.LocalIndication
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.itemsIndexed
import androidx.compose.material.icons.filled.Check
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Delete
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import kotlinx.coroutines.delay
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.MoreVert
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scholium.app.ScholiumApp
import com.scholium.app.data.Book
import com.scholium.app.data.nowSeconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File
import java.text.DateFormat
import java.util.Date

val app: ScholiumApp get() = ScholiumApp.instance

/** Runs [block] on IO, then bumps the library version so every list reloads. */
fun libraryWrite(block: () -> Unit) {
  app.io.launch {
    runCatching(block).onFailure { app.state.toast(it.message ?: "Something went wrong") }
    app.state.bump()
  }
}

/** Loads [load] on IO whenever the library changes (or [keys] change). */
@Composable
fun <T> libraryData(initial: T, vararg keys: Any?, load: () -> T): T {
  val version = app.state.version
  val value by produceState(initial, version, *keys) { value = withContext(Dispatchers.IO) { runCatching(load).getOrDefault(initial) } }
  return value
}

/* ---------- covers ---------- */

private val coverCache = object : LruCache<String, ImageBitmap>(24 * 1024 * 1024) {
  override fun sizeOf(key: String, value: ImageBitmap) = value.width * value.height * 4
}

private fun decodeCover(path: String, maxWidth: Int): ImageBitmap? {
  val f = File(path)
  if (!f.isFile) return null
  val key = "$path@${f.lastModified()}@$maxWidth"
  coverCache.get(key)?.let { return it }
  val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeFile(path, o)
  var sample = 1
  while (o.outWidth / (sample * 2) >= maxWidth) sample *= 2
  val bmp = BitmapFactory.decodeFile(path, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
  return bmp.asImageBitmap().also { coverCache.put(key, it) }
}

@Composable
fun BookCover(book: Book, modifier: Modifier = Modifier, maxWidthPx: Int = 360) {
  val p = LocalPalette.current
  val bitmap by produceState<ImageBitmap?>(null, book.coverPath, app.state.version) {
    value = book.coverPath?.let { withContext(Dispatchers.IO) { runCatching { decodeCover(it, maxWidthPx) }.getOrNull() } }
  }
  Box(modifier.aspectRatio(2f / 3f).clip(RoundedCornerShape(8.dp)).background(p.bgTertiary), contentAlignment = Alignment.Center) {
    val b = bitmap
    if (b != null) {
      Image(b, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
    } else {
      Column(Modifier.padding(10.dp), horizontalAlignment = Alignment.CenterHorizontally) {
        Text(book.format.uppercase(), fontSize = 10.sp, color = p.accent, fontWeight = FontWeight.Bold)
        Spacer(Modifier.height(6.dp))
        Text(book.displayTitle, fontFamily = FontFamily.Serif, fontSize = 13.sp, textAlign = TextAlign.Center, maxLines = 5, overflow = TextOverflow.Ellipsis, color = p.textPrimary)
      }
    }
  }
}

/* ---------- book card ---------- */

fun statusLabel(status: String) = when (status) { "reading" -> "Reading"; "finished" -> "Finished"; else -> "Unread" }

@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Modifier.pressable(onClick: () -> Unit, onLongClick: (() -> Unit)? = null): Modifier {
  val source = remember { MutableInteractionSource() }
  val pressed by source.collectIsPressedAsState()
  val scale by animateFloatAsState(if (pressed) 0.95f else 1f, spring(dampingRatio = 0.55f, stiffness = Spring.StiffnessMediumLow), label = "press")
  return graphicsLayer { scaleX = scale; scaleY = scale }
    .combinedClickable(interactionSource = source, indication = LocalIndication.current, onClick = onClick, onLongClick = onLongClick)
}

/** Fades and lifts an item in when it first appears; the first dozen are staggered. */
@Composable
fun Modifier.appear(index: Int): Modifier {
  val a = remember { Animatable(0f) }
  LaunchedEffect(Unit) {
    if (index < 12) delay(index * 35L)
    a.animateTo(1f, tween(380, easing = FastOutSlowInEasing))
  }
  return graphicsLayer { alpha = a.value; translationY = (1f - a.value) * 48f }
}

@Composable
fun BookCard(
  book: Book, onOpen: (Book) -> Unit, modifier: Modifier = Modifier,
  selecting: Boolean = false, selected: Boolean = false, onSelect: (() -> Unit)? = null,
) {
  val p = LocalPalette.current
  val haptic = LocalHapticFeedback.current
  var menu by remember { mutableStateOf(false) }
  var dialog by remember { mutableStateOf<String?>(null) }
  val coverScale by animateFloatAsState(if (selected) 0.9f else 1f, spring(dampingRatio = 0.6f), label = "selected")
  Column(modifier.clip(RoundedCornerShape(12.dp)).pressable(
    onClick = { onOpen(book) },
    onLongClick = {
      haptic.performHapticFeedback(HapticFeedbackType.LongPress)
      if (selecting) onSelect?.invoke() else menu = true
    },
  ).padding(6.dp)) {
    Box {
      BookCover(book, Modifier.fillMaxWidth().graphicsLayer { scaleX = coverScale; scaleY = coverScale }
        .shadow(if (selected) 0.dp else 6.dp, RoundedCornerShape(8.dp))
        .border(if (selected) 3.dp else 0.dp, if (selected) p.accent else Color.Transparent, RoundedCornerShape(8.dp)))
      if (book.favourite) {
        Text("♥", color = Color(0xFFE74856), fontSize = 16.sp, modifier = Modifier.align(Alignment.BottomStart).padding(6.dp)
          .background(Color.Black.copy(alpha = 0.35f), CircleShape).padding(horizontal = 6.dp, vertical = 1.dp))
      }
      if (selecting) {
        Box(Modifier.align(Alignment.TopStart).padding(6.dp).size(26.dp).clip(CircleShape)
          .background(if (selected) p.accent else Color.Black.copy(alpha = 0.35f)).border(2.dp, Color.White, CircleShape),
          contentAlignment = Alignment.Center) {
          if (selected) Icon(Icons.Default.Check, contentDescription = "Selected", tint = Color.White, modifier = Modifier.size(16.dp))
        }
      } else {
        Box(Modifier.align(Alignment.TopEnd)) {
          IconButton(onClick = { menu = true }, modifier = Modifier.padding(2.dp).size(32.dp).background(Color.Black.copy(alpha = 0.35f), CircleShape)) {
            Icon(Icons.Default.MoreVert, contentDescription = "Book options", tint = Color.White)
          }
          BookMenu(book, menu, { menu = false }, onSelect) { dialog = it }
        }
      }
    }
    Spacer(Modifier.height(8.dp))
    Text(book.displayTitle, style = MaterialTheme.typography.titleSmall, maxLines = 2, overflow = TextOverflow.Ellipsis, color = p.textPrimary)
    if (!book.author.isNullOrBlank()) Text(book.author, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis, color = p.textSecondary)
    Row(verticalAlignment = Alignment.CenterVertically) {
      Text(statusLabel(book.status), fontSize = 11.sp, color = if (book.status == "reading") p.accent else p.textSecondary)
      Spacer(Modifier.weight(1f))
      if (book.progressPercent > 0) Text("${book.progressPercent.toInt()}%", fontSize = 11.sp, color = p.textSecondary)
    }
    LinearProgressIndicator(
      progress = { (book.progressPercent / 100.0).toFloat().coerceIn(0f, 1f) },
      modifier = Modifier.fillMaxWidth().padding(top = 4.dp).height(3.dp).clip(RoundedCornerShape(2.dp)),
      color = p.accent, trackColor = p.bgTertiary, drawStopIndicator = {},
    )
  }
  BookDialogs(book, dialog) { dialog = null }
}

/** Cover and title for horizontal rows; long-press opens the book menu. */
@Composable
fun BookTile(book: Book, onOpen: (Book) -> Unit, subtitle: String, modifier: Modifier = Modifier) {
  val p = LocalPalette.current
  val haptic = LocalHapticFeedback.current
  var menu by remember { mutableStateOf(false) }
  var dialog by remember { mutableStateOf<String?>(null) }
  Column(modifier.width(120.dp)) {
    Box {
      BookCover(book, Modifier.fillMaxWidth().shadow(8.dp, RoundedCornerShape(8.dp))
        .pressable(onClick = { onOpen(book) }, onLongClick = { haptic.performHapticFeedback(HapticFeedbackType.LongPress); menu = true }))
      BookMenu(book, menu, { menu = false }) { dialog = it }
    }
    Text(book.displayTitle, maxLines = 2, overflow = TextOverflow.Ellipsis, fontSize = 13.sp, fontWeight = FontWeight.Medium, color = p.textPrimary, modifier = Modifier.padding(top = 8.dp))
    Text(subtitle, fontSize = 11.sp, color = p.textSecondary)
  }
  BookDialogs(book, dialog) { dialog = null }
}

@Composable
fun BookMenu(book: Book, expanded: Boolean, onDismiss: () -> Unit, onSelect: (() -> Unit)? = null, openDialog: (String) -> Unit) {
  val items = buildList<Pair<String, () -> Unit>> {
    if (onSelect != null) add("Select" to onSelect)
    if (book.status != "unread") add("Mark as Unread" to { libraryWrite { app.db.updateBook(book.id, mapOf("status" to "unread", "progress_percent" to 0.0)) } })
    if (book.status != "reading") add("Mark as Reading" to { libraryWrite { app.db.updateBook(book.id, mapOf("status" to "reading")) } })
    if (book.status != "finished") add("Mark as Finished" to { libraryWrite { app.db.updateBook(book.id, mapOf("status" to "finished", "progress_percent" to 100.0)) } })
    add((if (book.favourite) "Remove from Favourites" else "Add to Favourites") to { libraryWrite { app.db.updateBook(book.id, mapOf("favourite" to if (book.favourite) 0 else 1)) } })
    add("Add to Shelf" to { openDialog("shelf") })
    add("Rename…" to { openDialog("rename") })
    add("Book Info" to { openDialog("info") })
    add("Remove from Library" to { openDialog("remove") })
  }
  DropdownMenu(expanded, onDismiss) {
    items.forEach { (label, action) -> DropdownMenuItem(text = { Text(label) }, onClick = { onDismiss(); action() }) }
  }
}

@Composable
fun BookDialogs(book: Book, dialog: String?, onDismiss: () -> Unit) {
  when (dialog) {
    "shelf" -> AddToShelfDialog(book, onDismiss)
    "rename" -> RenameDialog(book, onDismiss)
    "author" -> AuthorDialog(book, onDismiss)
    "info" -> BookInfoDialog(book, onDismiss)
    "remove" -> ConfirmDialog(
      "Remove book", "Remove \"${book.displayTitle}\" from your library? The file on disk will not be deleted.", "Remove",
      onConfirm = { libraryWrite { app.library.removeBook(book) } }, onDismiss = onDismiss,
    )
  }
}

/** Bar shown while several items are picked: cancel, count, select all or none, delete. */
@Composable
fun SelectionBar(visible: Boolean, count: Int, total: Int, onClose: () -> Unit, onSelectAll: () -> Unit, onDelete: () -> Unit, deleteLabel: String) {
  val p = LocalPalette.current
  AnimatedVisibility(visible, enter = expandVertically() + fadeIn(), exit = shrinkVertically() + fadeOut()) {
    Row(
      Modifier.fillMaxWidth().padding(horizontal = 12.dp, vertical = 6.dp).clip(RoundedCornerShape(16.dp))
        .background(p.accent.copy(alpha = 0.14f)).padding(horizontal = 4.dp),
      verticalAlignment = Alignment.CenterVertically,
    ) {
      IconButton(onClick = onClose) { Icon(Icons.Default.Close, "Cancel selection", tint = p.textPrimary) }
      Text("$count selected", Modifier.weight(1f), fontWeight = FontWeight.SemiBold, color = p.textPrimary)
      val all = count == total
      TextButton(onClick = { if (all) onClose() else onSelectAll() }) { Text(if (all) "Select none" else "Select all") }
      IconButton(onClick = onDelete, enabled = count > 0) { Icon(Icons.Default.Delete, deleteLabel, tint = Color(0xFFD13438)) }
    }
  }
}

/** Grid of books. Long-press a book (or choose Select) to pick several and remove them together. */
@Composable
fun BookGrid(books: List<Book>, onOpen: (Book) -> Unit, modifier: Modifier = Modifier, header: (@Composable () -> Unit)? = null) {
  val p = LocalPalette.current
  val selected = remember { mutableStateListOf<String>() }
  var selecting by remember { mutableStateOf(false) }
  var confirm by remember { mutableStateOf(false) }
  // Books removed elsewhere leave the selection
  LaunchedEffect(books) {
    val ids = books.mapTo(HashSet()) { it.id }
    selected.retainAll { it in ids }
  }
  fun exit() { selecting = false; selected.clear() }
  fun toggle(id: String) {
    if (id in selected) selected.remove(id) else selected.add(id)
    if (selected.isEmpty()) selecting = false
  }
  BackHandler(selecting) { exit() }
  Column(modifier.fillMaxSize()) {
    SelectionBar(selecting, selected.size, books.size, onClose = ::exit,
      onSelectAll = { selected.clear(); selected.addAll(books.map { it.id }) }, onDelete = { confirm = true }, deleteLabel = "Remove selected")
    LazyVerticalGrid(
      columns = GridCells.Adaptive(132.dp), modifier = Modifier.fillMaxSize(), contentPadding = PaddingValues(10.dp),
      horizontalArrangement = Arrangement.spacedBy(4.dp), verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
      if (header != null) item(span = { GridItemSpan(maxLineSpan) }) { header() }
      itemsIndexed(books, key = { _, b -> b.id }) { i, b ->
        BookCard(
          b, onOpen = { if (selecting) toggle(it.id) else onOpen(it) }, modifier = Modifier.animateItem().appear(i),
          selecting = selecting, selected = b.id in selected, onSelect = { selecting = true; toggle(b.id) },
        )
      }
    }
  }
  if (confirm) {
    val chosen = books.filter { it.id in selected }
    val n = chosen.size
    ConfirmDialog(
      "Remove books", "Remove $n book${if (n == 1) "" else "s"} from your library? The files on disk will not be deleted.", "Remove",
      onConfirm = { libraryWrite { chosen.forEach { app.library.removeBook(it) } }; exit() }, onDismiss = { confirm = false },
    )
  }
}

/* ---------- small building blocks ---------- */

@Composable
fun EmptyState(title: String, hint: String, modifier: Modifier = Modifier) {
  val p = LocalPalette.current
  Column(modifier.fillMaxWidth().padding(32.dp), horizontalAlignment = Alignment.CenterHorizontally) {
    Text(title, style = MaterialTheme.typography.titleMedium, color = p.textPrimary, textAlign = TextAlign.Center)
    Spacer(Modifier.height(6.dp))
    Text(hint, color = p.textSecondary, textAlign = TextAlign.Center)
  }
}

@Composable
fun SectionTitle(text: String, modifier: Modifier = Modifier) {
  Text(text, fontFamily = FontFamily.Serif, fontSize = 22.sp, fontWeight = FontWeight.SemiBold, color = LocalPalette.current.textPrimary, modifier = modifier.padding(vertical = 8.dp))
}

@Composable
fun Card(modifier: Modifier = Modifier, content: @Composable () -> Unit) {
  val p = LocalPalette.current
  Box(
    modifier.clip(RoundedCornerShape(12.dp)).background(p.cardBg)
      .border(1.dp, p.border, RoundedCornerShape(12.dp)).padding(14.dp)
  ) { content() }
}

@Composable
fun ConfirmDialog(title: String, message: String, confirm: String, onConfirm: () -> Unit, onDismiss: () -> Unit, dismiss: String = "Cancel") {
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text(title) },
    text = { Text(message) },
    confirmButton = { TextButton(onClick = { onDismiss(); onConfirm() }) { Text(confirm) } },
    dismissButton = { TextButton(onClick = onDismiss) { Text(dismiss) } },
  )
}

@Composable
fun TextFieldDialog(
  title: String, initial: String, label: String, maxLength: Int, confirm: String,
  onConfirm: (String) -> String?, onDismiss: () -> Unit, singleLine: Boolean = true, extra: (@Composable () -> Unit)? = null,
) {
  var text by remember { mutableStateOf(initial) }
  var error by remember { mutableStateOf<String?>(null) }
  AlertDialog(
    onDismissRequest = onDismiss,
    title = { Text(title) },
    text = {
      Column {
        OutlinedTextField(
          value = text, onValueChange = { if (it.length <= maxLength) { text = it; error = null } }, label = { Text(label) },
          singleLine = singleLine, minLines = if (singleLine) 1 else 4, isError = error != null,
          supportingText = { Text(error ?: "${text.length} / $maxLength") }, modifier = Modifier.fillMaxWidth(),
        )
        extra?.invoke()
      }
    },
    confirmButton = { TextButton(onClick = { val e = onConfirm(text); if (e == null) onDismiss() else error = e }) { Text(confirm) } },
    dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
  )
}

/* ---------- formatting (stats-page formatTime, bookinfo formatters) ---------- */

fun formatTime(seconds: Long): String = when {
  seconds < 60 -> "${seconds}s"
  seconds < 3600 -> "${seconds / 60}m"
  else -> "${seconds / 3600}h ${(seconds % 3600) / 60}m"
}

fun formatDate(epochSeconds: Long): String = if (epochSeconds <= 0) "Never" else DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(epochSeconds * 1000))

fun markOpened(book: Book) = libraryWrite {
  val updates = HashMap<String, Any?>(mapOf("last_opened" to nowSeconds()))
  if (book.status == "unread") updates["status"] = "reading"
  app.db.updateBook(book.id, updates)
}
