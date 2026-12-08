package com.scholium.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathFillType
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.PathBuilder
import androidx.compose.ui.unit.dp

/** Icons the core Material set lacks; drawn on the usual 24-unit grid and tinted by Icon(). */
private fun icon(name: String, block: PathBuilder.() -> Unit) =
  ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).addPath(pathData = PathBuilder().apply(block).nodes, pathFillType = PathFillType.EvenOdd, fill = SolidColor(Color.Black)).build()

private fun PathBuilder.rect(l: Float, t: Float, r: Float, b: Float) {
  moveTo(l, t); lineTo(r, t); lineTo(r, b); lineTo(l, b); close()
}

object ScholiumIcons {
  /** Three spines on a plank. */
  val Shelves = icon("Shelves") {
    rect(4f, 4f, 7.5f, 18f)
    rect(8.5f, 6f, 12f, 18f)
    rect(13f, 3f, 16.5f, 18f)
    // a leaning book
    moveTo(17.2f, 7.2f); lineTo(20.4f, 6.4f); lineTo(23f, 17.2f); lineTo(19.8f, 18f); close()
    rect(2f, 19f, 22f, 21f)
  }

  /** A line of text under a marker stroke. */
  val Highlights = icon("Highlights") {
    rect(3f, 4f, 16f, 6f)
    rect(2f, 9f, 22f, 15f)
    rect(5f, 11f, 19f, 13f) // the highlighted words, cut out of the stroke
    rect(3f, 18f, 18f, 20f)
  }

  /** A page with a folded corner and three lines. */
  val Notes = icon("Notes") {
    moveTo(5f, 2f); lineTo(14f, 2f); lineTo(20f, 8f); lineTo(20f, 22f); lineTo(5f, 22f); close()
    rect(8f, 7f, 12f, 8.6f)
    rect(8f, 11.5f, 17f, 13.1f)
    rect(8f, 16f, 17f, 17.6f)
  }
}
