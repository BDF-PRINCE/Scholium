package com.scholium.app.reader

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.LifecycleStartEffect
import com.scholium.app.data.Book
import com.scholium.app.ui.LocalPalette
import com.scholium.app.ui.app
import com.scholium.app.ui.markOpened
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** Reader font choices (reader/fonts.mjs READER_FONTS): setting key and label. */
val READER_FONTS = listOf("serif" to "Serif", "sans" to "Sans-serif", "mono" to "Monospace", "comic" to "Comic", "palatino" to "Palatino", "print" to "Print")

/** readerFontKey: a stored key, or a font stack an older desktop version saved, as a key. */
fun readerFontKey(value: String): String {
  READER_FONTS.firstOrNull { it.first == value }?.let { return it.first }
  return when {
    "Scholium Sans" in value || "Segoe UI" in value -> "sans"
    "Mono" in value -> "mono"
    "Comic" in value -> "comic"
    "Palatino" in value -> "palatino"
    "Print" in value -> "print"
    else -> "serif"
  }
}

private class Opened(val book: Book?, val error: String?, val jumpText: String?)

@Composable
fun ReaderScreen(bookId: String, jump: String?, annotationId: String?, onClose: () -> Unit) {
  var opened by remember(bookId) { mutableStateOf<Opened?>(null) }
  LaunchedEffect(bookId) {
    opened = withContext(Dispatchers.IO) {
      val book = app.db.getBook(bookId)
      when {
        book == null -> Opened(null, "Book not found", null)
        !File(book.path).isFile -> Opened(book, "The book file is missing. Remove the book and import it again.", null)
        else -> {
          // The jump target's text is the last-resort lookup when its anchor no longer matches
          val jumpText = annotationId?.takeIf { it.isNotEmpty() }?.let { id ->
            app.db.getAnnotations(bookId).firstOrNull { it.id == id }?.text ?: app.db.getAllQuotes().firstOrNull { it.id == id }?.text
          }
          markOpened(book)
          Opened(book, null, jumpText)
        }
      }
    }
  }
  val o = opened ?: return
  val book = o.book
  if (book == null || o.error != null) {
    ReaderFrame(book?.displayTitle ?: "", onClose, LocalPalette.current.readerBg) { ReaderMessage(o.error ?: "") }
    return
  }

  val session = remember(book.id) { ReadingSession(book) }
  // Reading time counts only while the reader is on screen; a crash loses at most 30 s
  LifecycleStartEffect(session) {
    session.start()
    onStopOrDispose { session.stop() }
  }
  LaunchedEffect(session) {
    while (true) {
      delay(30_000)
      session.flushTime()
      session.persist()
    }
  }

  when (book.format) {
    "pdf" -> PdfReader(book, session, onClose)
    "comic" -> ComicReader(book, session, onClose)
    else -> {
      WebReader(book, jump, annotationId, o.jumpText, session, LocalPalette.current.readerBg, onClose)
    }
  }
}

/** Toolbar (Back, title, format controls) above the reading surface. */
@Composable
fun ReaderFrame(title: String, onClose: () -> Unit, surface: Color, actions: @Composable RowScope.() -> Unit = {}, content: @Composable BoxScope.() -> Unit) {
  val p = LocalPalette.current
  Column(Modifier.fillMaxSize()) {
    Row(Modifier.fillMaxWidth().background(p.bgSecondary).statusBarsPadding().height(52.dp).padding(end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
      IconButton(onClick = onClose) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back", tint = p.textPrimary) }
      Text(title, Modifier.weight(1f), color = p.textPrimary, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
      actions()
    }
    Box(Modifier.fillMaxWidth().weight(1f).background(surface).navigationBarsPadding(), content = content)
  }
}

@Composable
fun BoxScope.ReaderMessage(text: String) {
  Text(text, Modifier.align(Alignment.Center).padding(32.dp), color = LocalPalette.current.textSecondary, textAlign = TextAlign.Center)
}

/**
 * Reading time and progress of one open book (app.js flushReadingTime,
 * persistLiveProgress, saveReadingProgress). The furthest point read wins, so
 * revisiting early pages never shrinks the bar. [report] may come from the
 * WebView's bridge thread; everything else runs on the main thread.
 */
class ReadingSession(private val book: Book) {
  private val main = Handler(Looper.getMainLooper())
  private var flushedAt = 0L // 0 while the reader is off screen
  private var savedProgress = book.progressPercent
  private var savedLocation = book.currentLocation
  @Volatile private var percent = -1
  @Volatile private var location: String? = null
  private val persistLater = Runnable { persist() }

  fun start() {
    if (flushedAt == 0L) flushedAt = SystemClock.elapsedRealtime()
  }

  fun stop() {
    flushTime()
    flushedAt = 0L
    main.removeCallbacks(persistLater)
    persist()
    app.state.bump()
  }

  /** Records the whole seconds read since the last flush; each second is counted once. */
  fun flushTime() {
    if (flushedAt == 0L) return
    val seconds = (SystemClock.elapsedRealtime() - flushedAt) / 1000
    if (seconds <= 0) return
    flushedAt += seconds * 1000
    app.io.launch { runCatching { app.db.upsertReadingSession(book.id, seconds) } }
  }

  /** [newLocation] null keeps the stored resume point; [newPercent] < 0 is unknown. */
  fun report(newLocation: String?, newPercent: Int) {
    if (newPercent >= 0) percent = maxOf(percent, newPercent.coerceAtMost(100))
    if (newLocation != null) location = newLocation
    main.removeCallbacks(persistLater)
    main.postDelayed(persistLater, 800)
  }

  fun persist() {
    val updates = HashMap<String, Any?>()
    val pct = percent
    if (pct >= 0 && pct > savedProgress) {
      updates["progress_percent"] = pct
      savedProgress = pct.toDouble()
    }
    val loc = location
    if (loc != null && loc != savedLocation) {
      updates["current_location"] = loc
      savedLocation = loc
    }
    if (updates.isNotEmpty()) app.io.launch { runCatching { app.db.updateBook(book.id, updates) } }
  }
}
