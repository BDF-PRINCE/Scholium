package com.scholium.app.reader

import android.graphics.BitmapFactory
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scholium.app.data.Book
import com.scholium.app.importer.ComicArchive
import com.scholium.app.ui.LocalPalette
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.roundToInt

private const val MAX_COMIC_PAGE_BYTES = 64L * 1024 * 1024 // main.js
private const val MAX_PAGE_SIDE = 2560

/** Decodes a page no larger than needed: phones cannot hold a 60 MP scan in memory. */
private fun decodePage(bytes: ByteArray): ImageBitmap? {
  val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
  BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
  if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null
  var sample = 1
  while (maxOf(bounds.outWidth, bounds.outHeight) / (sample * 2) >= MAX_PAGE_SIDE) sample *= 2
  return BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample })?.asImageBitmap()
}

@Composable
fun ComicReader(book: Book, session: ReadingSession, onClose: () -> Unit) {
  val p = LocalPalette.current
  val opened by produceState<Result<ComicArchive>?>(null, book.id) {
    val archive = withContext(Dispatchers.IO) { runCatching { ComicArchive.open(File(book.path)) } }
    value = archive
    awaitDispose { archive.getOrNull()?.let { runCatching { it.close() } } }
  }

  ReaderFrame(book.displayTitle, onClose, p.readerBg) {
    val result = opened ?: run {
      CircularProgressIndicator(Modifier.align(Alignment.Center))
      return@ReaderFrame
    }
    val archive = result.getOrElse {
      ReaderMessage("Failed to load comic: ${it.message ?: "unknown error"}")
      return@ReaderFrame
    }
    val total = archive.pages.size
    if (total == 0) {
      ReaderMessage("No images found in comic archive")
      return@ReaderFrame
    }
    val saved = book.currentLocation.orEmpty()
    var index by rememberSaveable { mutableIntStateOf(if (saved.startsWith("comic:")) (saved.removePrefix("comic:").toIntOrNull() ?: 0).coerceIn(0, total - 1) else 0) }
    val page by produceState<Result<ImageBitmap?>?>(null, index) {
      value = null
      value = withContext(Dispatchers.IO) { runCatching { archive.read(archive.pages[index], MAX_COMIC_PAGE_BYTES)?.let(::decodePage) } }
    }
    // Comics save the page on every turn (comic.js showComicPage)
    LaunchedEffect(index) { session.report("comic:$index", ((index + 1) * 100f / total).roundToInt()) }

    fun go(to: Int) {
      if (to in 0 until total) index = to
    }

    Column(Modifier.fillMaxSize()) {
      Box(
        Modifier.fillMaxWidth().weight(1f).pointerInput(total) {
          // Tap the left or right third to turn the page, like the arrow keys on the desktop
          detectTapGestures { offset ->
            when {
              offset.x < size.width / 3f -> go(index - 1)
              offset.x > size.width * 2 / 3f -> go(index + 1)
            }
          }
        },
      ) {
        when (val r = page) {
          null -> CircularProgressIndicator(Modifier.align(Alignment.Center))
          else -> r.getOrNull()?.let { Image(it, "Page ${index + 1}", Modifier.fillMaxSize().padding(8.dp), contentScale = ContentScale.Fit) }
            ?: ReaderMessage("Page not found")
        }
      }
      Row(Modifier.fillMaxWidth().padding(8.dp), horizontalArrangement = Arrangement.spacedBy(16.dp, Alignment.CenterHorizontally), verticalAlignment = Alignment.CenterVertically) {
        OutlinedButton(onClick = { go(index - 1) }, enabled = index > 0) { Text("← Prev") }
        Text("${index + 1} / $total", color = p.textSecondary, fontSize = 13.sp)
        OutlinedButton(onClick = { go(index + 1) }, enabled = index < total - 1) { Text("Next →") }
      }
    }
  }
}
