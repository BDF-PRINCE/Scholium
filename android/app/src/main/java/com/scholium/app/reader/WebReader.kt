package com.scholium.app.reader

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.ApplicationInfo
import android.graphics.Rect
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.util.Log
import android.view.ActionMode
import android.view.Menu
import android.view.MenuItem
import android.view.View
import android.webkit.ConsoleMessage
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowLeft
import androidx.compose.material.icons.automirrored.filled.KeyboardArrowRight
import androidx.compose.material.icons.filled.Check
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.scholium.app.READER_FONT_SIZE_DEFAULT
import com.scholium.app.data.Book
import com.scholium.app.importer.MobiFile
import com.scholium.app.ui.LocalPalette
import com.scholium.app.ui.TextFieldDialog
import com.scholium.app.ui.app
import com.scholium.app.ui.copyToClipboard
import com.scholium.app.ui.openExternal
import com.scholium.app.ui.toHex
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.io.FileInputStream

private const val READER_HOST = "appassets.androidplatform.net"
private const val READER_URL = "https://$READER_HOST/reader/reader.html"
private const val MAX_SELECTION_TEXT = 100_000 // main.js requireText

/** Selection menu entries (the desktop right-click menu), in order: action and label. */
private val SELECTION_ACTIONS = listOf(
  "highlight" to "Highlight", "note" to "Note", "quote" to "Quote", "copy" to "Copy",
  "define" to "Define", "translate" to "Translate", "search" to "Search", "share" to "Share",
)
private const val MENU_GROUP = 0x5C401

/** A WebView whose text-selection menu is Scholium's instead of the system one. */
@SuppressLint("ViewConstructor")
class ReaderWebView(context: Context) : WebView(context) {
  private var mode: ActionMode? = null
  private var shown: List<String> = emptyList()

  /** Set from reader.js: the selection sits inside a highlight, so offer Unhighlight. */
  @Volatile var insideHighlight = false
    set(value) {
      field = value
      post { mode?.invalidate() }
    }

  private val probe = Runnable { probeSelection() }
  private fun probeSelection() = evaluateJavascript("window.Reader && Reader.probe()", null)

  private var touchY = 0f

  /** EPUB section turns by swiping past an edge; the section frame cannot hear touches itself. */
  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: android.view.MotionEvent): Boolean {
    when (event.actionMasked) {
      android.view.MotionEvent.ACTION_DOWN -> {
        touchY = event.y
        evaluateJavascript("window.Reader && Reader.touchStart()", null)
      }
      android.view.MotionEvent.ACTION_UP -> {
        val dy = (touchY - event.y) / resources.displayMetrics.density
        evaluateJavascript("window.Reader && Reader.touchEnd($dy)", null)
      }
    }
    return super.onTouchEvent(event)
  }

  private fun fill(menu: Menu) {
    menu.clear()
    shown = SELECTION_ACTIONS.map { if (it.first == "highlight" && insideHighlight) "unhighlight" else it.first }
    shown.forEachIndexed { i, action ->
      val label = if (action == "unhighlight") "Unhighlight" else SELECTION_ACTIONS[i].second
      menu.add(MENU_GROUP, i + 1, i, label)
    }
  }

  override fun startActionMode(callback: ActionMode.Callback, type: Int): ActionMode? {
    val wrapped = object : ActionMode.Callback2() {
      override fun onCreateActionMode(m: ActionMode, menu: Menu): Boolean {
        callback.onCreateActionMode(m, menu)
        mode = m
        fill(menu)
        probeSelection()
        return true
      }

      override fun onPrepareActionMode(m: ActionMode, menu: Menu): Boolean {
        callback.onPrepareActionMode(m, menu)
        fill(menu)
        return true
      }

      override fun onActionItemClicked(m: ActionMode, item: MenuItem): Boolean {
        if (item.groupId != MENU_GROUP) return callback.onActionItemClicked(m, item)
        val action = shown.getOrNull(item.itemId - 1) ?: return true
        // Finishing the mode clears the selection, so it waits until the action has read it
        evaluateJavascript("window.Reader && Reader.action(${JSONObject.quote(action)})") { m.finish() }
        return true
      }

      override fun onDestroyActionMode(m: ActionMode) {
        callback.onDestroyActionMode(m)
        if (mode === m) mode = null
      }

      override fun onGetContentRect(m: ActionMode, view: View, outRect: Rect) {
        if (callback is ActionMode.Callback2) callback.onGetContentRect(m, view, outRect) else super.onGetContentRect(m, view, outRect)
        // The selection moved (handle drag): re-check whether it sits in a highlight
        removeCallbacks(probe)
        postDelayed(probe, 150)
      }
    }
    return super.startActionMode(wrapped, type)
  }
}

/** What reader.js may call as window.ScholiumBridge. Runs on the WebView's bridge thread. */
class ReaderBridge(
  private val context: Context,
  private val book: Book,
  private val config: String,
  private val session: ReadingSession,
  private val onSelectionInfo: (Boolean) -> Unit,
  private val onNote: (String, String) -> Unit,
) {
  private val main = Handler(Looper.getMainLooper())

  /** main.js requireText: non-blank and at most 100 000 characters. */
  private fun validText(text: String, label: String): Boolean {
    val ok = text.isNotBlank() && text.length <= MAX_SELECTION_TEXT
    if (!ok) app.state.toast("$label is missing or too long")
    return ok
  }

  @JavascriptInterface fun config(): String = config

  @JavascriptInterface fun getAnnotations(): String = JSONArray(
    app.db.getAnnotations(book.id).map {
      JSONObject().put("id", it.id).put("book_id", it.bookId).put("text", it.text).put("type", it.type)
        .put("page_or_location", it.location ?: "").put("note", it.note ?: "")
    }
  ).toString()

  @JavascriptInterface fun addAnnotation(text: String, type: String, location: String, note: String): String {
    if (!validText(text, "Highlighted text")) return ""
    return app.db.addAnnotation(book.id, text, if (type == "note") "note" else "highlight", location, note)
  }

  @JavascriptInterface fun deleteAnnotation(id: String) {
    app.db.deleteAnnotation(id)
  }

  @JavascriptInterface fun addQuote(text: String, location: String) {
    if (validText(text, "Quote text")) app.db.addQuote(book.id, text, location)
  }

  @JavascriptInterface fun relocated(location: String, percent: Int) = session.report(location.ifEmpty { null }, percent)

  @JavascriptInterface fun selectionInfo(insideHighlight: Boolean) = onSelectionInfo(insideHighlight)

  @JavascriptInterface fun copy(text: String) {
    main.post { copyToClipboard(context, text) }
  }

  @JavascriptInterface fun share(text: String) {
    main.post {
      val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text.take(MAX_SELECTION_TEXT))
      runCatching { context.startActivity(Intent.createChooser(send, null).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) }
        .onFailure { app.state.toast("No app can share this text") }
    }
  }

  @JavascriptInterface fun openUrl(url: String) {
    main.post { openExternal(context, url) }
  }

  @JavascriptInterface fun toast(text: String) {
    app.state.toast(text.take(300))
  }

  @JavascriptInterface fun requestNote(text: String, anchor: String) {
    main.post { onNote(text, anchor) }
  }
}

private val MIME = mapOf(
  "html" to "text/html", "js" to "application/javascript", "css" to "text/css", "json" to "application/json", "woff2" to "font/woff2",
)

private fun notFound() = WebResourceResponse("text/plain", "utf-8", 404, "Not Found", emptyMap(), ByteArrayInputStream(ByteArray(0)))

/** The reader page, its scripts and fonts from assets/reader, and this one book: nothing else loads. */
private fun serve(context: Context, book: Book, url: Uri): WebResourceResponse {
  val path = url.path.orEmpty()
  if (url.host != READER_HOST) return notFound()
  return when {
    path == "/book" -> File(book.path).takeIf { it.isFile }?.let { WebResourceResponse("application/octet-stream", null, FileInputStream(it)) } ?: notFound()
    path == "/content" -> {
      // mobi-get-text: the book as HTML, or why it cannot be opened
      val result = runCatching {
        val mobi = MobiFile.parse(File(book.path).readBytes())
        val html = mobi?.html()
        when {
          mobi == null -> JSONObject().put("success", false).put("error", "Could not read MOBI")
          html == null -> JSONObject().put("unsupported", true).put("error", mobi.unsupportedReason)
          else -> JSONObject().put("success", true).put("html", html)
        }
      }.getOrElse { JSONObject().put("success", false).put("error", "Could not read MOBI") }
      WebResourceResponse("application/json", "utf-8", ByteArrayInputStream(result.toString().toByteArray()))
    }
    path.startsWith("/reader/") -> {
      val asset = path.removePrefix("/")
      if (asset.split('/').any { it.isEmpty() || it == "." || it == ".." }) return notFound()
      val ext = asset.substringAfterLast('.', "")
      runCatching { context.assets.open(asset) }.getOrNull()
        ?.let { WebResourceResponse(MIME[ext] ?: "application/octet-stream", if (ext == "woff2") null else "utf-8", it) } ?: notFound()
    }
    else -> notFound()
  }
}

@SuppressLint("SetJavaScriptEnabled", "JavascriptInterface")
@Composable
fun WebReader(book: Book, jump: String?, jumpId: String?, jumpText: String?, session: ReadingSession, surface: Color, onClose: () -> Unit) {
  val context = LocalContext.current
  val s = app.state
  val p = LocalPalette.current
  val sizeKey = "readerFontSize." + book.format
  val size = (s.setting(sizeKey, READER_FONT_SIZE_DEFAULT).toIntOrNull() ?: 16).coerceIn(12, 48)
  val family = s.setting("readerFontFamily")
  var note by remember { mutableStateOf<Pair<String, String>?>(null) }
  var crashed by remember { mutableStateOf(false) }
  var fontMenu by remember { mutableStateOf(false) }

  val webView = remember {
    val config = JSONObject()
      .put("format", book.format)
      .put("ext", book.path.substringAfterLast('.', "").lowercase())
      .put("location", book.currentLocation ?: "")
      .put("jump", jump ?: "").put("jumpId", jumpId ?: "").put("jumpText", jumpText ?: "")
      .put("bg", p.readerBg.toHex()).put("text", p.readerText.toHex()).put("accent", p.accent.toHex())
      .put("size", size).put("family", family)
      .toString()
    ReaderWebView(context).apply {
      // With Compose's default wrap_content params a WebView resolves the page's 100% height to 0
      layoutParams = android.view.ViewGroup.LayoutParams(android.view.ViewGroup.LayoutParams.MATCH_PARENT, android.view.ViewGroup.LayoutParams.MATCH_PARENT)
      setBackgroundColor(android.graphics.Color.TRANSPARENT)
      settings.javaScriptEnabled = true
      settings.allowFileAccess = false
      settings.allowContentAccess = false
      settings.setSupportZoom(false)
      settings.setGeolocationEnabled(false)
      settings.mediaPlaybackRequiresUserGesture = true
      if ((context.applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0) WebView.setWebContentsDebuggingEnabled(true)
      val view = this
      addJavascriptInterface(
        ReaderBridge(context, book, config, session, onSelectionInfo = { view.insideHighlight = it }, onNote = { text, anchor -> note = text to anchor }),
        "ScholiumBridge",
      )
      webViewClient = object : WebViewClient() {
        override fun shouldInterceptRequest(v: WebView, request: WebResourceRequest) = serve(context, book, request.url)
        // Books never navigate the reader away (main.js will-navigate / window-open rules)
        override fun shouldOverrideUrlLoading(v: WebView, request: WebResourceRequest) = true
        override fun onRenderProcessGone(v: WebView, detail: RenderProcessGoneDetail): Boolean {
          crashed = true
          return true
        }
      }
      webChromeClient = object : WebChromeClient() {
        override fun onConsoleMessage(message: ConsoleMessage): Boolean {
          Log.d("ScholiumReader", "${message.message()} (${message.sourceId()}:${message.lineNumber()})")
          return true
        }
      }
      loadUrl(READER_URL)
    }
  }

  fun js(code: String) = webView.evaluateJavascript("window.Reader && $code", null)
  LaunchedEffect(size, family) { js("Reader.setTypography($size, ${JSONObject.quote(family)})") }

  ReaderFrame(book.displayTitle, onClose, surface, actions = {
    if (book.format == "epub") {
      IconButton(onClick = { js("Reader.turn(-1)") }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowLeft, "Previous chapter", tint = p.textPrimary) }
      IconButton(onClick = { js("Reader.turn(1)") }) { Icon(Icons.AutoMirrored.Filled.KeyboardArrowRight, "Next chapter", tint = p.textPrimary) }
    }
    Box {
      TextButton(onClick = { fontMenu = true }) { Text("Aa", color = p.textPrimary, fontSize = 17.sp) }
      DropdownMenu(expanded = fontMenu, onDismissRequest = { fontMenu = false }) {
        Row(verticalAlignment = Alignment.CenterVertically) {
          TextButton(onClick = { s.setSetting(sizeKey, (size - 2).coerceIn(12, 48).toString()) }) { Text("A-") }
          Text("${size}px", fontSize = 13.sp)
          TextButton(onClick = { s.setSetting(sizeKey, (size + 2).coerceIn(12, 48).toString()) }) { Text("A+") }
        }
        val current = readerFontKey(family)
        READER_FONTS.forEach { (key, label) ->
          DropdownMenuItem(
            text = { Text(label) },
            onClick = { s.setSetting("readerFontFamily", key); fontMenu = false },
            trailingIcon = { if (key == current) Icon(Icons.Filled.Check, null) },
          )
        }
      }
    }
  }) {
    if (crashed) ReaderMessage("The reader stopped unexpectedly. Go back and open the book again.")
    else AndroidView(factory = { webView }, modifier = Modifier.fillMaxSize(), onRelease = { it.destroy() })
  }

  note?.let { (text, anchor) ->
    TextFieldDialog(
      title = "Add Note", initial = "", label = "Write your note...", maxLength = 10_000, confirm = "Save", singleLine = false,
      onConfirm = { value ->
        if (value.isNotBlank()) {
          app.io.launch {
            runCatching { app.db.addAnnotation(book.id, text.take(MAX_SELECTION_TEXT), "note", anchor, value) }
              .onSuccess {
                webView.post { js("Reader.reloadAnnotations()") }
                app.state.toast("Note saved")
              }
              .onFailure { app.state.toast(it.message ?: "Could not save the note") }
          }
        }
        null
      },
      onDismiss = { note = null },
    )
  }
}
