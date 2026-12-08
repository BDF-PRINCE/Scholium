package com.scholium.app.ui

import android.net.Uri
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.enableEdgeToEdge
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.focusable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.filled.ArrowBack
import androidx.compose.material.icons.automirrored.filled.List
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.DateRange
import androidx.compose.material.icons.filled.Favorite
import androidx.compose.material.icons.filled.Home
import androidx.compose.material.icons.filled.Menu
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Settings
import androidx.compose.material.icons.filled.Star
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Badge
import androidx.compose.material3.DrawerValue
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.ModalDrawerSheet
import androidx.compose.material3.ModalNavigationDrawer
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.NavigationDrawerItem
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.SnackbarResult
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.material3.rememberDrawerState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateListOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.scholium.app.R
import com.scholium.app.data.Book
import com.scholium.app.importer.IMPORT_STAGE_LABELS
import com.scholium.app.importer.ImportSummary
import com.scholium.app.reader.ReaderScreen
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull

data class Route(val page: String, val arg: String? = null, val arg2: String? = null, val arg3: String? = null)

private val PAGE_TITLES = mapOf(
  "home" to "Home", "continue" to "Continue Reading", "favourites" to "Favourites", "quotes" to "Quotes", "notes" to "Notes",
  "highlights" to "Highlights", "all-books" to "All Books", "shelfs" to "Shelves", "settings" to "Settings", "stats" to "Stats",
)

private class Tab(val page: String, val label: String, val icon: ImageVector)

/** Bottom bar, left to right, with Home in the middle. */
private val TABS = listOf(
  Tab("highlights", "Highlights", ScholiumIcons.Highlights),
  Tab("shelfs", "Shelves", ScholiumIcons.Shelves),
  Tab("home", "Home", Icons.Default.Home),
  Tab("continue", "Continue", Icons.Default.PlayArrow),
  Tab("notes", "Notes", ScholiumIcons.Notes),
)

private fun tabIndex(page: String) = TABS.indexOfFirst { it.page == page }

/** Files handed in by "Open with" / "Share", imported by the shell. */
object PendingImports {
  val uris = mutableStateListOf<Uri>()
}

/** The intro plays once per process, not on every rotation or theme change. */
private var introPlayed = false

@Composable
fun AppShell() {
  val s = app.state
  val scale = (s.setting("uiScale").toIntOrNull() ?: 100).coerceIn(90, 150) / 100f
  val base = LocalDensity.current
  CompositionLocalProvider(LocalDensity provides Density(base.density * scale, base.fontScale)) {
    ScholiumTheme(s.setting("theme"), s.setting("userAccent")) {
      // Status and navigation bar icons follow the app theme, not the system's dark mode
      val dark = LocalPalette.current.dark
      val activity = LocalContext.current as? ComponentActivity
      LaunchedEffect(dark) {
        val style = if (dark) SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
        else SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
        activity?.enableEdgeToEdge(style, style)
      }
      var intro by remember { mutableStateOf(!introPlayed) }
      Box(Modifier.fillMaxSize()) {
        ShellContent()
        AnimatedVisibility(intro, enter = fadeIn(), exit = fadeOut(tween(450)) + scaleOut(targetScale = 1.08f, animationSpec = tween(450))) {
          Intro { introPlayed = true; intro = false }
        }
      }
    }
  }
}

/** Logo springs in inside a widening ring, then the wordmark rises under it. */
@Composable
private fun Intro(onDone: () -> Unit) {
  val p = LocalPalette.current
  val logo = remember { Animatable(0f) }
  val ring = remember { Animatable(0f) }
  val word = remember { Animatable(0f) }
  LaunchedEffect(Unit) {
    // A slow first frame must not hold the library back: the intro never runs past 1.8 s
    withTimeoutOrNull(1800) {
      launch { ring.animateTo(1f, tween(900, easing = FastOutSlowInEasing)) }
      logo.animateTo(1f, spring(dampingRatio = 0.5f, stiffness = Spring.StiffnessMediumLow))
      word.animateTo(1f, tween(300))
      delay(250)
    }
    onDone()
  }
  Box(Modifier.fillMaxSize().background(p.bgPrimary), contentAlignment = Alignment.Center) {
    Canvas(Modifier.size(240.dp)) {
      val r = size.minDimension / 2 * ring.value
      drawCircle(p.accent.copy(alpha = 0.35f * (1f - ring.value)), radius = r, style = Stroke(width = 10.dp.toPx() * (1f - ring.value) + 1f))
      drawCircle(p.accent.copy(alpha = 0.12f * (1f - ring.value)), radius = r * 0.7f)
    }
    Column(horizontalAlignment = Alignment.CenterHorizontally) {
      Image(painterResource(R.drawable.logo), contentDescription = null, modifier = Modifier.size(96.dp).graphicsLayer {
        scaleX = 0.4f + 0.6f * logo.value; scaleY = scaleX; rotationZ = (1f - logo.value) * -20f; alpha = logo.value.coerceIn(0f, 1f)
      })
      Text("Scholium", fontFamily = FontFamily.Serif, fontSize = 30.sp, fontWeight = FontWeight.SemiBold, color = p.textPrimary,
        modifier = Modifier.padding(top = 18.dp).graphicsLayer { alpha = word.value; translationY = (1f - word.value) * 30f })
    }
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ShellContent() {
  val s = app.state
  val p = LocalPalette.current
  val stack = remember { mutableStateListOf(Route("home")) }
  val route = stack.last()
  val drawer = rememberDrawerState(DrawerValue.Closed)
  val scope = rememberCoroutineScope()
  val snackbar = remember { SnackbarHostState() }
  var importing by remember { mutableStateOf<Map<String, String>?>(null) }
  var summary by remember { mutableStateOf<ImportSummary?>(null) }

  fun go(r: Route, replace: Boolean = false) {
    if (replace) { stack.clear(); if (r.page != "home") stack.add(Route("home")) }
    stack.add(r)
  }
  fun openBook(book: Book) = go(Route("reader", book.id))

  BackHandler(enabled = stack.size > 1 || drawer.isOpen) {
    if (drawer.isOpen) scope.launch { drawer.close() } else stack.removeAt(stack.lastIndex)
  }

  LaunchedEffect(s.toast) {
    val t = s.toast ?: return@LaunchedEffect
    s.toast = null
    val r = withTimeoutOrNull(if (t.action != null) 6000 else 3500) { snackbar.showSnackbar(t.text, t.action, withDismissAction = t.action != null) }
    if (r == null) snackbar.currentSnackbarData?.dismiss()
    if (r == SnackbarResult.ActionPerformed) t.onAction?.invoke()
  }

  fun runImport(uris: List<Uri>, thenShowAll: Boolean) {
    if (uris.isEmpty()) return
    val progress = mutableStateMapOf<String, String>()
    importing = progress
    app.io.launch {
      val result = runCatching {
        app.library.importUris(uris) { pr -> android.os.Handler(android.os.Looper.getMainLooper()).post { progress[pr.name] = pr.state } }
      }
      withContext(Dispatchers.Main) {
        importing = null
        app.state.bump()
        result.onSuccess { sum ->
          val parts = listOfNotNull(
            "Imported ${sum.imported} book${if (sum.imported == 1) "" else "s"}",
            sum.duplicates.takeIf { it > 0 }?.let { "$it already in library" },
            sum.failed.takeIf { it > 0 }?.let { "$it failed" },
          )
          s.toast(parts.joinToString(", "))
          if (sum.failures.isNotEmpty() || sum.rejected.isNotEmpty()) summary = sum
          if (thenShowAll) go(Route("all-books"), replace = true)
        }.onFailure { s.toast("Import failed: ${it.message}") }
      }
    }
  }

  val picker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments()) { runImport(it, false) }
  LaunchedEffect(PendingImports.uris.size) {
    if (PendingImports.uris.isNotEmpty() && importing == null) {
      val list = PendingImports.uris.toList()
      PendingImports.uris.clear()
      runImport(list, true)
    }
  }

  // Focusable root: when the window (re)gains focus, Compose gives it to the first focusable node, which
  // would otherwise be the Home search field and pop the keyboard up on launch and on leaving the reader
  Box(Modifier.fillMaxSize().background(p.bgPrimary).focusable()) {
    // The reader zooms in over the library; tab and page changes inside the library keep the shell in place
    AnimatedContent(
      targetState = route,
      contentKey = { if (it.page == "reader") "reader:${it.arg}:${it.arg2}:${it.arg3}" else "shell" },
      transitionSpec = {
        (fadeIn(tween(260)) + scaleIn(initialScale = 0.94f, animationSpec = tween(260, easing = FastOutSlowInEasing))) togetherWith fadeOut(tween(200))
      },
      label = "reader",
    ) { r ->
      if (r.page == "reader") {
        ReaderScreen(r.arg!!, r.arg2, r.arg3, onClose = { if (stack.last().page == "reader") stack.removeAt(stack.lastIndex) })
      } else {
        Library(r, drawer, snackbar, importing != null, go = ::go, back = { stack.removeAt(stack.lastIndex) },
          openBook = ::openBook, import = { picker.launch(arrayOf("*/*")) })
      }
    }
    if (route.page == "reader") SnackbarHost(snackbar, Modifier.fillMaxWidth().padding(bottom = 24.dp).align(Alignment.BottomCenter))
  }

  importing?.let { progress ->
    AlertDialog(
      onDismissRequest = {},
      title = { Text("Importing books") },
      text = {
        Column {
          val done = progress.values.count { it == "ready" || it == "duplicate" || it == "failed" }
          LinearProgressIndicator(progress = { if (progress.isEmpty()) 0f else done / progress.size.toFloat() }, modifier = Modifier.fillMaxWidth())
          Spacer(Modifier.height(8.dp))
          LazyColumn(Modifier.height(220.dp)) {
            items(progress.entries.toList(), key = { it.key }) { (name, state) ->
              Row(Modifier.fillMaxWidth().padding(vertical = 3.dp)) {
                Text(name, maxLines = 1, fontSize = 13.sp, modifier = Modifier.weight(1f))
                Text(IMPORT_STAGE_LABELS[state] ?: state, fontSize = 12.sp, color = if (state == "failed") Color(0xFFD13438) else p.textSecondary)
              }
            }
          }
        }
      },
      confirmButton = {},
    )
  }
  summary?.let { sum ->
    AlertDialog(
      onDismissRequest = { summary = null },
      title = { Text("Some files could not be imported") },
      text = {
        LazyColumn(Modifier.height(260.dp)) {
          items(sum.failures) { (name, reason) -> Column(Modifier.padding(vertical = 4.dp)) { Text(name, fontWeight = FontWeight.Medium); Text(reason, fontSize = 12.sp, color = p.textSecondary) } }
          items(sum.rejected) { name -> Column(Modifier.padding(vertical = 4.dp)) { Text(name, fontWeight = FontWeight.Medium); Text("This file type is not supported", fontSize = 12.sp, color = p.textSecondary) } }
        }
      },
      confirmButton = { TextButton(onClick = { summary = null }) { Text("OK") } },
    )
  }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Library(
  route: Route, drawer: androidx.compose.material3.DrawerState, snackbar: SnackbarHostState, importing: Boolean,
  go: (Route, Boolean) -> Unit, back: () -> Unit, openBook: (Book) -> Unit, import: () -> Unit,
) {
  val s = app.state
  val p = LocalPalette.current
  val scope = rememberCoroutineScope()
  val bookCount = libraryData(0) { app.db.countBooks() }
  ModalNavigationDrawer(drawerState = drawer, drawerContent = {
    ModalDrawerSheet(drawerContainerColor = p.bgSidebar, drawerContentColor = p.textPrimary) {
      Column(Modifier.verticalScroll(rememberScrollState())) {
        Row(Modifier.padding(20.dp), verticalAlignment = Alignment.CenterVertically) {
          Image(painterResource(R.drawable.logo), contentDescription = null, modifier = Modifier.size(36.dp))
          Text("Scholium", fontFamily = FontFamily.Serif, fontSize = 26.sp, fontWeight = FontWeight.SemiBold, color = p.textPrimary,
            modifier = Modifier.padding(start = 12.dp))
        }
        listOf(
          Triple("home", Icons.Default.Home, null), Triple("continue", Icons.Default.PlayArrow, null), Triple("favourites", Icons.Default.Favorite, null),
          Triple("quotes", Icons.Default.Star, null), Triple("notes", ScholiumIcons.Notes, null), Triple("highlights", ScholiumIcons.Highlights, null),
          Triple("all-books", Icons.AutoMirrored.Filled.List, bookCount), Triple("shelfs", ScholiumIcons.Shelves, null),
        ).forEach { (page, icon, badge) ->
          NavigationDrawerItem(
            label = { Text(PAGE_TITLES.getValue(page)) }, icon = { Icon(icon, null) }, selected = route.page == page,
            badge = badge?.let { { Badge { Text(it.toString()) } } },
            onClick = { scope.launch { drawer.close() }; go(Route(page), true) }, modifier = Modifier.padding(horizontal = 12.dp),
          )
        }
        HorizontalDivider(Modifier.padding(vertical = 8.dp), color = p.border)
        listOf("stats" to Icons.Default.DateRange, "settings" to Icons.Default.Settings).forEach { (page, icon) ->
          NavigationDrawerItem(label = { Text(PAGE_TITLES.getValue(page)) }, icon = { Icon(icon, null) }, selected = route.page == page,
            onClick = { scope.launch { drawer.close() }; go(Route(page), true) }, modifier = Modifier.padding(horizontal = 12.dp))
        }
        if (s.setting("supportPopupDismissed", "") != "true") {
          val context = LocalContext.current
          Card(Modifier.padding(16.dp)) {
            Column {
              Text("Enjoying Scholium?", fontWeight = FontWeight.SemiBold)
              Text("Scholium is free. If it helps you read, you can support it on Ko-fi.", fontSize = 13.sp, color = p.textSecondary)
              Row {
                TextButton(onClick = { openExternal(context, "https://ko-fi.com/bdf_prince") }) { Text("Support") }
                TextButton(onClick = { s.setSetting("supportPopupDismissed", "true") }) { Text("Dismiss") }
              }
            }
          }
        }
      }
    }
  }) {
    Scaffold(
      containerColor = p.bgPrimary,
      snackbarHost = { SnackbarHost(snackbar) },
      topBar = {
        TopAppBar(
          title = {
            AnimatedContent(if (route.page == "shelf") route.arg2 ?: "Shelf" else PAGE_TITLES[route.page] ?: "Scholium",
              transitionSpec = { (fadeIn() + slideInVertically { it / 2 }) togetherWith (fadeOut() + slideOutVertically { -it / 2 }) }, label = "title") {
              Text(it, maxLines = 1, fontFamily = FontFamily.Serif, fontWeight = FontWeight.SemiBold)
            }
          },
          navigationIcon = {
            if (route.page == "shelf") IconButton(onClick = back) { Icon(Icons.AutoMirrored.Filled.ArrowBack, "Back") }
            else IconButton(onClick = { scope.launch { drawer.open() } }) { Icon(Icons.Default.Menu, "Menu") }
          },
          actions = { IconButton(onClick = import, enabled = !importing) { Icon(Icons.Default.Add, "Import books") } },
          colors = TopAppBarDefaults.topAppBarColors(containerColor = p.bgPrimary),
        )
      },
      bottomBar = {
        NavigationBar(containerColor = p.bgSecondary) {
          TABS.forEach { tab ->
            NavigationBarItem(
              selected = route.page == tab.page || (tab.page == "shelfs" && route.page == "shelf"),
              onClick = { if (route.page != tab.page) go(Route(tab.page), true) },
              icon = { Icon(tab.icon, contentDescription = null) },
              label = { Text(tab.label, fontSize = 11.sp, maxLines = 1) },
              colors = NavigationBarItemDefaults.colors(
                selectedIconColor = p.accent, selectedTextColor = p.accent, indicatorColor = p.accent.copy(alpha = 0.16f),
                unselectedIconColor = p.textSecondary, unselectedTextColor = p.textSecondary,
              ),
            )
          }
        }
      },
    ) { pad ->
      AnimatedContent(
        targetState = route, contentKey = { "${it.page}:${it.arg}" },
        transitionSpec = {
          val from = tabIndex(initialState.page)
          val to = tabIndex(targetState.page)
          if (from >= 0 && to >= 0 && from != to) {
            val dir = if (to > from) 1 else -1
            (slideInHorizontally(tween(300, easing = FastOutSlowInEasing)) { dir * it / 4 } + fadeIn(tween(300))) togetherWith
              (slideOutHorizontally(tween(300, easing = FastOutSlowInEasing)) { -dir * it / 4 } + fadeOut(tween(200)))
          } else {
            (fadeIn(tween(260)) + slideInVertically(tween(260)) { it / 12 }) togetherWith fadeOut(tween(180))
          }
        },
        modifier = Modifier.padding(pad).fillMaxSize(), label = "page",
      ) { r ->
        Box(Modifier.fillMaxSize()) {
          when (r.page) {
            "home" -> HomeScreen(openBook)
            "continue", "favourites", "all-books" -> BookListScreen(if (r.page == "all-books") "all" else r.page, openBook)
            "quotes", "notes", "highlights" -> AnnotationsScreen(r.page) { bookId, location, annId -> go(Route("reader", bookId, location ?: "", annId), false) }
            "shelfs" -> ShelvesScreen { go(Route("shelf", it.id, it.name), false) }
            "shelf" -> ShelfScreen(r.arg!!, openBook)
            "stats" -> StatsScreen()
            "settings" -> SettingsScreen()
          }
        }
      }
    }
  }
}
