package com.scholium.app

import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import com.scholium.app.ui.AppShell
import com.scholium.app.ui.PendingImports

class MainActivity : ComponentActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    enableEdgeToEdge()
    if (savedInstanceState == null) handleIntent(intent)
    setContent { AppShell() }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    handleIntent(intent)
  }

  /** "Open with" and "Share" hand files in; the shell imports them and shows All Books. */
  @Suppress("DEPRECATION")
  private fun handleIntent(intent: Intent?) {
    val uris: List<Uri> = when (intent?.action) {
      Intent.ACTION_VIEW -> listOfNotNull(intent.data)
      Intent.ACTION_SEND -> listOfNotNull(
        if (Build.VERSION.SDK_INT >= 33) intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableExtra(Intent.EXTRA_STREAM)
      )
      Intent.ACTION_SEND_MULTIPLE -> (
        if (Build.VERSION.SDK_INT >= 33) intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java) else intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
      ).orEmpty()
      else -> emptyList()
    }
    PendingImports.uris.addAll(uris.filter { it.scheme == "content" })
  }
}
