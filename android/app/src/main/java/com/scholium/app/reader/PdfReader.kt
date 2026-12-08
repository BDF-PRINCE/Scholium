package com.scholium.app.reader

import android.graphics.Bitmap
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import android.util.LruCache
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.DragInteraction
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.produceState
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.runtime.snapshotFlow
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.dp
import com.scholium.app.data.Book
import com.scholium.app.importer.Covers
import com.scholium.app.ui.LocalPalette
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.withContext
import java.io.File
import kotlin.math.roundToInt
import kotlin.math.sqrt

/** One render at a time, and a page scrolled past before its turn is never rendered. */
@OptIn(ExperimentalCoroutinesApi::class)
private val pdfDispatcher = Dispatchers.IO.limitedParallelism(1)
private const val MAX_PAGE_PIXELS = 12_000_000

/** PdfRenderer allows one open page and is not thread-safe; it shares the cover lock. */
private class PdfDoc(file: File) : AutoCloseable {
  private val fd = ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY)
  private val renderer = try {
    synchronized(Covers.pdfLock) { PdfRenderer(fd) }
  } catch (e: Exception) {
    fd.close()
    throw e
  }
  val pageCount = renderer.pageCount
  val aspect: Float = runCatching { synchronized(Covers.pdfLock) { renderer.openPage(0).use { it.width.toFloat() / it.height } } }
    .getOrNull()?.takeIf { it > 0f } ?: (1 / 1.4f)

  fun render(index: Int, widthPx: Int): Bitmap = synchronized(Covers.pdfLock) {
    renderer.openPage(index).use { page ->
      var w = widthPx.coerceAtLeast(1)
      var h = (w.toFloat() * page.height / page.width).roundToInt().coerceAtLeast(1)
      if (w.toLong() * h > MAX_PAGE_PIXELS) {
        val k = sqrt(MAX_PAGE_PIXELS.toDouble() / (w.toLong() * h))
        w = (w * k).toInt().coerceAtLeast(1)
        h = (h * k).toInt().coerceAtLeast(1)
      }
      Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also {
        it.eraseColor(android.graphics.Color.WHITE) // pages are transparent where nothing is drawn
        page.render(it, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
      }
    }
  }

  override fun close() {
    synchronized(Covers.pdfLock) { renderer.close() }
    fd.close()
  }
}

@Composable
fun PdfReader(book: Book, session: ReadingSession, onClose: () -> Unit) {
  val p = LocalPalette.current
  val opened by produceState<Result<PdfDoc>?>(null, book.id) {
    val doc = withContext(Dispatchers.IO) { runCatching { PdfDoc(File(book.path)) } }
    value = doc
    awaitDispose { doc.getOrNull()?.let { d -> runCatching { d.close() } } }
  }
  var zoom by rememberSaveable { mutableFloatStateOf(1f) }

  ReaderFrame(book.displayTitle, onClose, p.readerBg, actions = {
    TextButton(onClick = { zoom = (zoom - 0.5f).coerceAtLeast(1f) }, enabled = zoom > 1f) { Text("−") }
    Text("${(zoom * 100).roundToInt()}%", color = p.textSecondary)
    TextButton(onClick = { zoom = (zoom + 0.5f).coerceAtMost(3f) }, enabled = zoom < 3f) { Text("+") }
  }) {
    val result = opened ?: return@ReaderFrame
    val doc = result.getOrElse {
      ReaderMessage("Failed to render PDF: ${it.message ?: "Could not read the document"}")
      return@ReaderFrame
    }
    if (doc.pageCount == 0) ReaderMessage("This PDF has no pages") else PdfPages(book, doc, zoom, session)
  }
}

@Composable
private fun PdfPages(book: Book, doc: PdfDoc, zoom: Float, session: ReadingSession) {
  val saved = book.currentLocation.orEmpty()
  val startPage = if (saved.startsWith("pdf:")) ((saved.removePrefix("pdf:").toIntOrNull() ?: 1) - 1).coerceIn(0, doc.pageCount - 1) else 0
  val list = rememberLazyListState(initialFirstVisibleItemIndex = startPage)
  var userScrolled by remember { mutableStateOf(false) }
  val cache = remember { object : LruCache<Int, Bitmap>((Runtime.getRuntime().maxMemory() / 6).toInt()) {
    override fun sizeOf(key: Int, value: Bitmap) = value.byteCount
  } }
  val pageGap = 12.dp

  // Only real navigation moves the resume point (app.js readerUserScrolled)
  LaunchedEffect(list) {
    list.interactionSource.interactions.collect { if (it is DragInteraction.Start) userScrolled = true }
  }
  LaunchedEffect(list, doc) {
    snapshotFlow { list.layoutInfo }.collect { info ->
      val first = info.visibleItemsInfo.firstOrNull() ?: return@collect
      val perScreen = info.viewportSize.height.toFloat() / first.size.coerceAtLeast(1)
      val frac = if (!list.canScrollForward) 1f
      else ((first.index + (-first.offset).toFloat() / first.size.coerceAtLeast(1)) / (doc.pageCount - perScreen).coerceAtLeast(1f)).coerceIn(0f, 1f)
      session.report(if (userScrolled) "pdf:${first.index + 1}" else null, (frac * 100).roundToInt())
    }
  }

  BoxWithConstraints(Modifier.fillMaxSize()) {
    val density = LocalDensity.current
    val pageWidth = maxWidth * zoom
    val widthPx = with(density) { (pageWidth - pageGap * 2).roundToPx() }
    Box(Modifier.fillMaxSize().horizontalScroll(rememberScrollState())) {
      LazyColumn(
        state = list,
        modifier = Modifier.width(pageWidth).fillMaxHeight(),
        contentPadding = PaddingValues(pageGap),
        verticalArrangement = Arrangement.spacedBy(pageGap),
      ) {
        items(doc.pageCount) { index ->
          val key = index * 10_000 + widthPx
          val bitmap by produceState(cache.get(key), index, widthPx) {
            if (value == null) value = runCatching {
              withContext(pdfDispatcher) {
                ensureActive()
                doc.render(index, widthPx)
              }
            }.getOrNull()?.also { cache.put(key, it) }
          }
          val page = bitmap
          if (page == null) {
            Box(Modifier.fillMaxWidth().aspectRatio(doc.aspect).background(Color.White))
          } else {
            Image(page.asImageBitmap(), "Page ${index + 1}", Modifier.fillMaxWidth().aspectRatio(page.width.toFloat() / page.height), contentScale = ContentScale.FillWidth)
          }
        }
      }
    }
  }
}
