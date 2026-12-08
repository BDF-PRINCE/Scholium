package com.scholium.app.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.activity.compose.BackHandler
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.filled.Close
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.TextField
import androidx.compose.material3.TextFieldDefaults
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.luminance
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyRow
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Delete
import androidx.compose.material.icons.filled.Search
import androidx.compose.material3.Checkbox
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scholium.app.data.Annotation
import com.scholium.app.data.Book
import com.scholium.app.data.DayActivity
import com.scholium.app.data.Quote
import com.scholium.app.data.Shelf
import com.scholium.app.data.Stats
import kotlinx.coroutines.delay
import org.json.JSONObject

/* ---------- Home ---------- */

private fun greeting(): String = when (java.util.Calendar.getInstance().get(java.util.Calendar.HOUR_OF_DAY)) {
  in 5..11 -> "Good morning"
  in 12..17 -> "Good afternoon"
  else -> "Good evening"
}

/** Rounded search field used on Home and in the book lists. */
@Composable
fun SearchField(query: String, onChange: (String) -> Unit, placeholder: String, modifier: Modifier = Modifier) {
  val p = LocalPalette.current
  TextField(
    query, onChange, placeholder = { Text(placeholder) }, singleLine = true,
    leadingIcon = { Icon(Icons.Default.Search, null) },
    trailingIcon = { if (query.isNotEmpty()) IconButton(onClick = { onChange("") }) { Icon(Icons.Default.Close, "Clear search") } },
    shape = RoundedCornerShape(28.dp),
    colors = TextFieldDefaults.colors(
      focusedContainerColor = p.bgSecondary, unfocusedContainerColor = p.bgSecondary,
      focusedIndicatorColor = Color.Transparent, unfocusedIndicatorColor = Color.Transparent,
    ),
    modifier = modifier.fillMaxWidth(),
  )
}

@Composable
fun HomeScreen(onOpen: (Book) -> Unit) {
  var query by rememberSaveable { mutableStateOf("") }
  var debounced by remember { mutableStateOf("") }
  LaunchedEffect(query) { if (query.isNotBlank()) delay(200); debounced = query.trim() }
  Column(Modifier.fillMaxSize()) {
    SearchField(query, { query = it }, "Search your library", Modifier.padding(horizontal = 16.dp, vertical = 6.dp))
    AnimatedContent(debounced.isEmpty(), transitionSpec = { fadeIn(tween(220)) togetherWith fadeOut(tween(160)) }, label = "home") { feed ->
      if (feed) HomeFeed(onOpen) else {
        val results = libraryData(emptyList<Book>(), debounced) { app.db.getBooks(debounced) }
        if (results.isEmpty()) EmptyState("No matching books", "Try another title or author.") else BookGrid(results, onOpen)
      }
    }
  }
}

@Composable
private fun HomeFeed(onOpen: (Book) -> Unit) {
  val p = LocalPalette.current
  val top = libraryData(emptyList<Book>()) { app.db.getTopBooks(8) }
  val current = libraryData<Book?>(null) { app.db.getBooksByStatus("reading").firstOrNull() }
  val stats = libraryData<Stats?>(null) { app.db.getStats() }
  val weekSeconds = libraryData(0L) { app.db.getReadingActivity(7).sumOf { it.seconds } }
  val quotes = libraryData(emptyList<Quote>()) { app.db.getAllQuotes() }
  val quote = remember(quotes.size) { quotes.randomOrNull() }
  Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(horizontal = 16.dp)) {
    Text(greeting(), fontFamily = FontFamily.Serif, fontSize = 30.sp, fontWeight = FontWeight.SemiBold, color = p.textPrimary,
      modifier = Modifier.padding(top = 12.dp).appear(0))
    Text(
      if (stats == null || stats.totalBooks == 0) "Your library is waiting for its first book."
      else "${stats.totalBooks} book${if (stats.totalBooks == 1) "" else "s"} · ${formatTime(weekSeconds)} read this week",
      color = p.textSecondary, modifier = Modifier.padding(top = 2.dp, bottom = 16.dp).appear(1),
    )

    current?.let { ContinueCard(it, onOpen, Modifier.appear(2)) }

    if (stats != null && stats.totalBooks > 0) {
      Row(Modifier.fillMaxWidth().padding(vertical = 16.dp).appear(3), horizontalArrangement = Arrangement.spacedBy(10.dp)) {
        StatChip("Reading", stats.totalReading.toString(), Modifier.weight(1f))
        StatChip("Finished", stats.totalFinished.toString(), Modifier.weight(1f))
        StatChip("Quotes", stats.totalQuotes.toString(), Modifier.weight(1f))
      }
    }

    SectionTitle("Your Most Read", Modifier.appear(4))
    if (top.isEmpty()) {
      Text("Books you spend time with show up here.", color = p.textSecondary)
    } else {
      LazyRow(horizontalArrangement = Arrangement.spacedBy(14.dp), contentPadding = PaddingValues(vertical = 8.dp)) {
        itemsIndexed(top, key = { _, b -> b.id }) { i, b -> BookTile(b, onOpen, formatTime(b.totalTimeSpent), Modifier.appear(i + 4)) }
      }
    }
    Spacer(Modifier.height(24.dp))
    QuoteCard(quote, Modifier.appear(6))
    Spacer(Modifier.height(24.dp))
  }
}

@Composable
private fun StatChip(label: String, value: String, modifier: Modifier) {
  val p = LocalPalette.current
  Column(modifier.clip(RoundedCornerShape(16.dp)).background(p.bgSecondary).padding(vertical = 12.dp), horizontalAlignment = Alignment.CenterHorizontally) {
    Text(value, fontSize = 22.sp, fontWeight = FontWeight.Bold, color = p.accent)
    Text(label, fontSize = 12.sp, color = p.textSecondary)
  }
}

/** The book in progress, with a shimmer of the accent behind it. */
@Composable
private fun ContinueCard(book: Book, onOpen: (Book) -> Unit, modifier: Modifier) {
  val p = LocalPalette.current
  val haptic = LocalHapticFeedback.current
  var menu by remember { mutableStateOf(false) }
  var dialog by remember { mutableStateOf<String?>(null) }
  val shimmer = rememberInfiniteTransition(label = "continue")
  val shift by shimmer.animateFloat(0f, 1f, infiniteRepeatable(tween(6000, easing = LinearEasing), RepeatMode.Reverse), label = "shift")
  val progress by animateFloatAsState((book.progressPercent / 100.0).toFloat().coerceIn(0f, 1f), tween(1200, easing = FastOutSlowInEasing), label = "progress")
  Box(modifier.fillMaxWidth().clip(RoundedCornerShape(22.dp)).drawBehind {
    drawRect(Brush.linearGradient(
      listOf(p.accent.copy(alpha = 0.95f), p.accent.copy(alpha = 0.55f), p.accent.copy(alpha = 0.85f)),
      start = Offset(size.width * shift, 0f), end = Offset(size.width * (1f - shift) + size.width * 0.3f, size.height),
    ))
  }.pressable(onClick = { onOpen(book) }, onLongClick = { haptic.performHapticFeedback(HapticFeedbackType.LongPress); menu = true }).padding(16.dp)) {
    val onAccent = if (p.accent.luminance() > 0.5f) Color.Black else Color.White
    Row(verticalAlignment = Alignment.CenterVertically) {
      BookCover(book, Modifier.width(78.dp).shadow(10.dp, RoundedCornerShape(8.dp)), maxWidthPx = 240)
      Column(Modifier.weight(1f).padding(start = 16.dp)) {
        Text("CONTINUE READING", fontSize = 11.sp, letterSpacing = 1.5.sp, fontWeight = FontWeight.Bold, color = onAccent.copy(alpha = 0.75f))
        Text(book.displayTitle, fontFamily = FontFamily.Serif, fontSize = 20.sp, fontWeight = FontWeight.SemiBold, color = onAccent,
          maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.padding(top = 4.dp))
        if (!book.author.isNullOrBlank()) Text(book.author, fontSize = 13.sp, color = onAccent.copy(alpha = 0.8f), maxLines = 1, overflow = TextOverflow.Ellipsis)
        Row(Modifier.padding(top = 12.dp), verticalAlignment = Alignment.CenterVertically) {
          LinearProgressIndicator(
            progress = { progress }, modifier = Modifier.weight(1f).height(6.dp).clip(RoundedCornerShape(3.dp)),
            color = onAccent, trackColor = onAccent.copy(alpha = 0.25f), drawStopIndicator = {},
          )
          Text("${(progress * 100).toInt()}%", fontSize = 12.sp, fontWeight = FontWeight.SemiBold, color = onAccent, modifier = Modifier.padding(start = 10.dp))
        }
      }
    }
    BookMenu(book, menu, { menu = false }) { dialog = it }
  }
  BookDialogs(book, dialog) { dialog = null }
}

@Composable
private fun QuoteCard(quote: Quote?, modifier: Modifier) {
  val p = LocalPalette.current
  val full = quote?.text ?: "Import a book to start collecting quotes."
  var shown by remember(full) { mutableStateOf("") }
  LaunchedEffect(full) {
    for (i in 1..full.length) { shown = full.substring(0, i); delay(22) }
  }
  Row(modifier.fillMaxWidth().height(IntrinsicSize.Min).clip(RoundedCornerShape(16.dp)).background(p.cardBg).border(1.dp, p.border, RoundedCornerShape(16.dp))) {
    Box(Modifier.width(5.dp).fillMaxHeight().background(p.accent))
    Column(Modifier.padding(18.dp)) {
      if (quote != null) Text("❝", fontSize = 34.sp, color = p.accent, lineHeight = 34.sp)
      Text(shown, fontFamily = FontFamily.Serif, fontStyle = FontStyle.Italic, fontSize = 18.sp, lineHeight = 28.sp, color = p.textPrimary)
      if (quote != null && shown.length == full.length && quote.bookTitle != null) {
        Text("— ${quote.bookTitle}", color = p.textSecondary, modifier = Modifier.padding(top = 10.dp))
      }
    }
  }
}

/* ---------- book lists ---------- */

@Composable
fun BookListScreen(kind: String, onOpen: (Book) -> Unit) {
  var query by remember { mutableStateOf("") }
  var debounced by remember { mutableStateOf("") }
  LaunchedEffect(query) { delay(200); debounced = query }
  val books = libraryData(emptyList<Book>(), kind, debounced) {
    when (kind) {
      "continue" -> app.db.getBooksByStatus("reading")
      "favourites" -> app.db.getFavouriteBooks()
      else -> app.db.getBooks(debounced)
    }
  }
  Column(Modifier.fillMaxSize()) {
    if (kind == "all") {
      SearchField(query, { query = it }, "Search title or author", Modifier.padding(horizontal = 12.dp, vertical = 6.dp))
    }
    if (books.isEmpty()) {
      when (kind) {
        "continue" -> EmptyState("Nothing in progress", "Books you start reading show up here.")
        "favourites" -> EmptyState("No favourites yet", "Mark books as favourite from their menu.")
        else -> if (debounced.isNotEmpty()) EmptyState("No matching books", "Try another title or author.")
        else EmptyState("Your library is empty", "Tap + to import EPUB, PDF, MOBI, AZW3, FB2, DOCX, TXT, Markdown, HTML or comic files.")
      }
    } else {
      BookGrid(books, onOpen)
    }
  }
}

/* ---------- quotes, notes, highlights ---------- */

/** Where a saved item points, in the words of the desktop cards. */
fun locationLabel(location: String?, isQuote: Boolean): String {
  if (isQuote) return "Saved quote"
  val j = location?.takeIf { it.startsWith("{") }?.let { runCatching { JSONObject(it) }.getOrNull() }
  return when {
    j?.optString("c")?.isNotEmpty() == true -> "Saved location"
    j?.has("len") == true -> "Position ${j.optInt("s") + 1}"
    !location.isNullOrEmpty() -> "…" + location.take(40)
    else -> ""
  }
}

@Composable
fun AnnotationsScreen(kind: String, onJump: (bookId: String, location: String?, annotationId: String?) -> Unit) {
  val p = LocalPalette.current
  val quotes = if (kind == "quotes") libraryData(emptyList<Quote>()) { app.db.getAllQuotes() } else emptyList()
  val annotations = if (kind != "quotes") libraryData(emptyList<Annotation>(), kind) {
    app.db.getAllAnnotations().filter { if (kind == "notes") it.type == "note" else it.type != "note" }
  } else emptyList()
  var confirm by remember { mutableStateOf<Pair<String, () -> Unit>?>(null) }
  val empty = when (kind) {
    "quotes" -> quotes.isEmpty()
    else -> annotations.isEmpty()
  }
  if (empty) {
    when (kind) {
      "quotes" -> EmptyState("No quotes yet", "Select text while reading and choose Quote to save it here")
      "notes" -> EmptyState("No notes yet", "Highlight text and add a note while reading")
      else -> EmptyState("No highlights yet", "Select text while reading and choose Highlight")
    }
    return
  }
  data class Item(val id: String, val bookId: String, val text: String, val note: String?, val location: String?, val bookTitle: String?, val isQuote: Boolean)
  val items = if (kind == "quotes") quotes.map { Item(it.id, it.bookId, it.text, null, it.location, it.bookTitle, true) }
  else annotations.map { Item(it.id, it.bookId, it.text, it.note, it.location, it.bookTitle, false) }
  val noun = when (kind) { "quotes" -> "quote"; "notes" -> "note"; else -> "highlight" }
  val haptic = LocalHapticFeedback.current
  val selected = remember { mutableStateListOf<String>() }
  var selecting by remember { mutableStateOf(false) }
  // Items deleted elsewhere leave the selection
  LaunchedEffect(items) {
    val ids = items.mapTo(HashSet()) { it.id }
    selected.retainAll { it in ids }
  }
  fun exit() { selecting = false; selected.clear() }
  fun toggle(id: String) {
    if (id in selected) selected.remove(id) else selected.add(id)
    if (selected.isEmpty()) selecting = false
  }
  BackHandler(selecting) { exit() }
  Column(Modifier.fillMaxSize()) {
    SelectionBar(selecting, selected.size, items.size, onClose = ::exit,
      onSelectAll = { selected.clear(); selected.addAll(items.map { it.id }) }, deleteLabel = "Delete selected",
      onDelete = {
        val chosen = items.filter { it.id in selected }
        val n = chosen.size
        confirm = "Delete $n $noun${if (n == 1) "" else "s"}? This cannot be undone." to {
          libraryWrite { chosen.forEach { if (it.isQuote) app.db.deleteQuote(it.id) else app.db.deleteAnnotation(it.id) } }
          exit()
        }
      })
    LazyColumn(contentPadding = PaddingValues(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
      itemsIndexed(items, key = { _, it -> it.id }) { i, item ->
        val isSelected = item.id in selected
        // Long-press starts picking several; while picking, a tap adds or removes
        Card(Modifier.fillMaxWidth().animateItem().appear(i).clip(RoundedCornerShape(12.dp))
          .border(2.dp, if (isSelected) p.accent else Color.Transparent, RoundedCornerShape(12.dp))
          .pressable(
            onClick = { if (selecting) toggle(item.id) },
            onLongClick = { haptic.performHapticFeedback(HapticFeedbackType.LongPress); selecting = true; toggle(item.id) },
          )) {
          Column {
            Row {
              Text("❝ ${item.text} ❞", fontFamily = FontFamily.Serif, fontSize = 16.sp, lineHeight = 24.sp, modifier = Modifier.weight(1f))
              if (selecting) Checkbox(isSelected, { toggle(item.id) })
              else IconButton(onClick = {
                confirm = "Delete this $noun?" to {
                  libraryWrite { if (item.isQuote) app.db.deleteQuote(item.id) else app.db.deleteAnnotation(item.id) }
                }
              }) { Icon(Icons.Default.Delete, "Delete", tint = p.textSecondary) }
            }
            if (!item.note.isNullOrBlank()) Text(item.note, color = p.textPrimary, modifier = Modifier.padding(top = 6.dp), fontWeight = FontWeight.Medium)
            Row(Modifier.padding(top = 8.dp), verticalAlignment = Alignment.CenterVertically) {
              Column(Modifier.weight(1f)) {
                Text(item.bookTitle ?: "Unknown book", fontSize = 13.sp, color = p.textSecondary, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val label = locationLabel(item.location, item.isQuote)
                if (label.isNotEmpty()) Text(label, fontSize = 11.sp, color = p.textSecondary)
              }
              TextButton(onClick = { onJump(item.bookId, item.location, if (item.isQuote) null else item.id) }, enabled = !selecting) { Text("➤ Jump to location") }
            }
          }
        }
      }
    }
  }
  confirm?.let { (msg, action) -> ConfirmDialog("Delete", msg, "Delete", onConfirm = action, onDismiss = { confirm = null }) }
}

/* ---------- shelves ---------- */

@Composable
fun ShelvesScreen(onOpenShelf: (Shelf) -> Unit) {
  val shelves = libraryData(emptyList<Shelf>()) { app.db.getShelfsWithBooks(20) }
  val p = LocalPalette.current
  var filter by remember { mutableStateOf("") }
  var selecting by remember { mutableStateOf(false) }
  val selected = remember { mutableStateListOf<String>() }
  var creating by remember { mutableStateOf(false) }
  var confirm by remember { mutableStateOf<Pair<String, () -> Unit>?>(null) }
  Column(Modifier.fillMaxSize()) {
    Row(Modifier.padding(horizontal = 12.dp, vertical = 6.dp), verticalAlignment = Alignment.CenterVertically) {
      SearchField(filter, { filter = it }, "Search shelves", Modifier.weight(1f))
      // Labelled: a bare + here sat next to the top bar's Import + and read as the same action
      TextButton(onClick = { creating = true }) { Text("New shelf") }
    }
    if (shelves.isNotEmpty()) Row(Modifier.padding(horizontal = 12.dp), verticalAlignment = Alignment.CenterVertically) {
      TextButton(onClick = { selecting = !selecting; selected.clear() }) { Text(if (selecting) "Cancel" else "Select") }
      if (selecting && selected.isNotEmpty()) {
        TextButton(onClick = {
          val ids = selected.toList()
          confirm = "Delete ${ids.size} shelf${if (ids.size == 1) "" else "s"}? Books stay in your library." to {
            libraryWrite { ids.forEach { app.db.deleteShelf(it) } }
            selected.clear(); selecting = false
          }
        }) { Text("Delete selected (${selected.size})") }
      }
    }
    val shown = shelves.filter { it.name.contains(filter.trim(), ignoreCase = true) }
    if (shown.isEmpty()) {
      EmptyState(if (shelves.isEmpty()) "No shelves yet" else "No matching shelves", if (shelves.isEmpty()) "Create a shelf to group your books." else "Try another name.")
    }
    LazyColumn(contentPadding = PaddingValues(12.dp), verticalArrangement = Arrangement.spacedBy(10.dp)) {
      items(shown, key = { it.id }) { s ->
        Card(Modifier.fillMaxWidth().clickable { if (selecting) { if (s.id in selected) selected.remove(s.id) else selected.add(s.id) } else onOpenShelf(s) }) {
          Column {
            Row(verticalAlignment = Alignment.CenterVertically) {
              if (selecting) Checkbox(s.id in selected, null)
              Column(Modifier.weight(1f)) {
                Text(s.name, style = MaterialTheme.typography.titleMedium)
                Text("${s.bookCount} book${if (s.bookCount == 1) "" else "s"}", fontSize = 12.sp, color = p.textSecondary)
              }
              if (!selecting) IconButton(onClick = {
                confirm = "Delete the shelf \"${s.name}\"? Books stay in your library." to { libraryWrite { app.db.deleteShelf(s.id) } }
              }) { Icon(Icons.Default.Delete, "Delete shelf", tint = p.textSecondary) }
            }
            if (s.books.isNotEmpty()) {
              LazyRow(horizontalArrangement = Arrangement.spacedBy(6.dp), modifier = Modifier.padding(top = 8.dp)) {
                items(s.books, key = { it.id }) { b -> BookCover(b, Modifier.width(48.dp), maxWidthPx = 120) }
              }
            }
          }
        }
      }
    }
  }
  if (creating) {
    TextFieldDialog("New Shelf", "", "Shelf name", 80, "Create", onConfirm = { name ->
      val n = name.trim()
      if (n.isEmpty()) "Enter a shelf name of 1 to 80 characters" else { libraryWrite { app.db.addShelf(n) }; null }
    }, onDismiss = { creating = false })
  }
  confirm?.let { (msg, action) -> ConfirmDialog("Delete", msg, "Delete", onConfirm = action, onDismiss = { confirm = null }) }
}

@Composable
fun ShelfScreen(shelfId: String, onOpen: (Book) -> Unit) {
  val books = libraryData(emptyList<Book>(), shelfId) { app.db.getShelfBooks(shelfId) }
  if (books.isEmpty()) EmptyState("This shelf is empty", "Add books from their menu with Add to Shelf.") else BookGrid(books, onOpen)
}

/* ---------- stats ---------- */

@Composable
private fun countUp(target: Long): Long {
  val anim = remember { Animatable(0f) }
  LaunchedEffect(target) {
    anim.snapTo(0f)
    anim.animateTo(1f, tween(900, easing = CubicBezierEasing(0.33f, 1f, 0.68f, 1f)))
  }
  return (target * anim.value).toLong()
}

@Composable
fun StatsScreen() {
  val p = LocalPalette.current
  val stats = libraryData<Stats?>(null) { app.db.getStats() } ?: return
  val week = libraryData(emptyList<DayActivity>()) { app.db.getReadingActivity(7) }
  Column(Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp)) {
    SectionTitle("Library")
    Row(verticalAlignment = Alignment.CenterVertically) {
      Column(Modifier.weight(1f)) {
        StatLine("Total Books", countUp(stats.totalBooks.toLong()).toString())
        StatLine("Currently Reading", countUp(stats.totalReading.toLong()).toString())
        StatLine("Finished", countUp(stats.totalFinished.toLong()).toString())
        StatLine("Favourites", countUp(stats.totalFavourites.toLong()).toString())
      }
      val fraction = if (stats.totalBooks == 0) 0f else stats.totalFinished / stats.totalBooks.toFloat()
      Box(Modifier.size(110.dp), contentAlignment = Alignment.Center) {
        Canvas(Modifier.fillMaxSize().padding(8.dp)) {
          drawArc(p.bgTertiary, 0f, 360f, false, style = Stroke(12.dp.toPx()))
          drawArc(p.statAccent, -90f, 360f * fraction, false, style = Stroke(12.dp.toPx(), cap = StrokeCap.Round))
        }
        Text("${stats.totalFinished}/${stats.totalBooks}", fontWeight = FontWeight.SemiBold)
      }
    }
    Spacer(Modifier.height(16.dp))
    SectionTitle("Activity")
    StatLine("Total Reading Time", formatTime(countUp(stats.totalTimeSeconds)))
    StatLine("Quotes", countUp(stats.totalQuotes.toLong()).toString())
    StatLine("Highlights & Notes", countUp(stats.totalAnnotations.toLong()).toString())
    StatLine("Shelves", countUp(stats.totalShelfs.toLong()).toString())
    Spacer(Modifier.height(16.dp))
    Text("Last 7 days", color = p.textSecondary)
    val max = (week.maxOfOrNull { it.seconds } ?: 0L).coerceAtLeast(60)
    Row(Modifier.fillMaxWidth().height(160.dp).padding(top = 8.dp), horizontalArrangement = Arrangement.SpaceEvenly, verticalAlignment = Alignment.Bottom) {
      week.forEach { d ->
        Column(horizontalAlignment = Alignment.CenterHorizontally, modifier = Modifier.weight(1f)) {
          Text(if (d.seconds > 0) formatTime(d.seconds) else "", fontSize = 10.sp, color = p.textSecondary)
          Canvas(Modifier.width(22.dp).height(110.dp)) {
            val h = size.height * (d.seconds / max.toFloat())
            drawRoundRect(p.bgTertiary, size = size, cornerRadius = CornerRadius(6f, 6f))
            drawRoundRect(p.statAccent, topLeft = Offset(0f, size.height - h), size = Size(size.width, h), cornerRadius = CornerRadius(6f, 6f))
          }
          Text(d.label, fontSize = 11.sp, color = p.textSecondary)
        }
      }
    }
  }
}

@Composable
private fun StatLine(label: String, value: String) {
  Row(Modifier.fillMaxWidth().padding(vertical = 6.dp)) {
    Text(label, color = LocalPalette.current.textSecondary, modifier = Modifier.weight(1f))
    Text(value, fontWeight = FontWeight.SemiBold, fontSize = 18.sp)
  }
}
