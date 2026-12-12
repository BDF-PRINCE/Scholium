package com.scholium.app

import android.app.Application
import android.os.Handler
import android.os.Looper
import android.util.Log
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue
import com.scholium.app.backup.Backup
import com.scholium.app.data.Db
import com.scholium.app.importer.Library
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import java.io.File

const val APP_VERSION = "0.2.2"

/** Defaults that Reset to Defaults restores (ipc-security SETTING_DEFAULTS). */
val SETTING_DEFAULTS = linkedMapOf("theme" to "light", "userAccent" to "#0063B1", "uiScale" to "100", "sidebarOpen" to "true", "readerFontFamily" to "")
const val READER_FONT_SIZE_DEFAULT = "16"
val READER_SIZE_FORMATS = listOf("epub", "text", "mobi", "azw3", "fb2")

private val SAFE_SETTING_KEY = Regex("^[A-Za-z0-9_.-]{1,80}$")
private val READER_SIZE_KEY = Regex("^readerFontSize\\.[a-z0-9]{2,12}$")

class ToastMsg(val text: String, val action: String?, val onAction: (() -> Unit)?)

/** Compose-observable app state. Every write happens on the main thread; the database write follows on IO. */
class AppState(private val app: ScholiumApp) {
  val settings = mutableStateMapOf<String, String>()
  /** Bumped after any library change so lists reload. */
  var version by mutableIntStateOf(0)
    private set
  var toast by mutableStateOf<ToastMsg?>(null)
  private val main = Handler(Looper.getMainLooper())
  @OptIn(ExperimentalCoroutinesApi::class)
  private val settingsWriter = Dispatchers.IO.limitedParallelism(1)

  fun reloadSettings() {
    val all = app.db.getAllSettings()
    main.post { settings.clear(); settings.putAll(all); version++ }
  }

  fun bump() = main.post { version++ }
  fun toast(message: String, action: String? = null, onAction: (() -> Unit)? = null) = main.post { toast = ToastMsg(message, action, onAction) }

  fun setting(key: String, default: String = SETTING_DEFAULTS[key] ?: "") = settings[key] ?: default

  /** isAllowedSettingKey + sanitizeSettingValue. */
  fun setSetting(key: String, rawValue: String) {
    if (!SAFE_SETTING_KEY.matches(key)) return
    val allowed = key in SETTING_DEFAULTS || key == "supportPopupDismissed" || READER_SIZE_KEY.matches(key)
    if (!allowed || rawValue.length > 2048 || '\u0000' in rawValue) return
    main.post { settings[key] = rawValue }
    // One writer, in call order: a dragged slider must not leave an older value as the stored one
    app.io.launch(settingsWriter) { app.db.setSetting(key, rawValue) }
  }

  fun resetSettings() {
    SETTING_DEFAULTS.forEach { (k, v) -> setSetting(k, v) }
    settings.keys.filter { READER_SIZE_KEY.matches(it) }.ifEmpty { READER_SIZE_FORMATS.map { "readerFontSize.$it" } }
      .forEach { setSetting(it, READER_FONT_SIZE_DEFAULT) }
  }
}

class ScholiumApp : Application() {
  lateinit var db: Db
  lateinit var library: Library
  lateinit var backup: Backup
  lateinit var state: AppState
  val io = CoroutineScope(SupervisorJob() + Dispatchers.IO)

  override fun onCreate() {
    super.onCreate()
    instance = this
    db = Db(filesDir).also { it.open() }
    library = Library(this, db)
    // Backgrounds are off for now; backups still carry their files so a desktop backup round-trips intact
    backup = Backup(this, library, File(filesDir, "backgrounds"), APP_VERSION)
    state = AppState(this)
    state.settings.putAll(db.getAllSettings())
    io.launch {
      runCatching { library.exclusive { library.maintenance() } }.onFailure { Log.e("Scholium", "startup maintenance failed", it) }
      state.bump()
    }
  }

  companion object {
    lateinit var instance: ScholiumApp
      private set
  }
}
