package com.scholium.app.ui

import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.gestures.awaitEachGesture
import androidx.compose.foundation.gestures.awaitFirstDown
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxWithConstraints
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.navigationBars
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

class BarTab(val label: String, val icon: ImageVector)

private val BAR_SHAPE = RoundedCornerShape(26.dp)
private val PILL_SHAPE = RoundedCornerShape(21.dp)

/**
 * Floating bottom bar. Sliding a finger along it moves the highlight from tab to tab;
 * [onSelect] fires only when the finger lifts. Dragging well above the bar before
 * lifting cancels. [selected] is -1 when the current page has no tab.
 */
@Composable
fun SlidingTabBar(tabs: List<BarTab>, selected: Int, onSelect: (Int) -> Unit, modifier: Modifier = Modifier) {
  val p = LocalPalette.current
  val haptic = LocalHapticFeedback.current
  val commit by rememberUpdatedState(onSelect)
  // Tab under the finger while it is down; null when no finger, or when the drag is cancelled
  var hover by remember { mutableStateOf<Int?>(null) }
  var pressed by remember { mutableStateOf(false) }
  val shown = hover ?: selected
  // Where the pill rests while the page has no tab of its own (it fades out there)
  var lastShown by remember { mutableIntStateOf(if (selected >= 0) selected else tabs.size / 2) }
  LaunchedEffect(shown) { if (shown >= 0) lastShown = shown }
  val shadowTint = Color.Black.copy(alpha = if (p.dark) 0.35f else 0.16f)

  Box(
    modifier.fillMaxWidth().windowInsetsPadding(WindowInsets.navigationBars)
      .padding(start = 14.dp, end = 14.dp, top = 6.dp, bottom = 10.dp),
  ) {
    BoxWithConstraints(
      Modifier.fillMaxWidth().height(72.dp)
        .shadow(if (p.dark) 16.dp else 10.dp, BAR_SHAPE, ambientColor = shadowTint, spotColor = shadowTint)
        .clip(BAR_SHAPE)
        .background(p.bgSecondary)
        .border(1.dp, p.border, BAR_SHAPE)
        .pointerInput(tabs.size) {
          val cancelAbove = -56.dp.toPx()
          fun indexAt(x: Float) = (x / (size.width / tabs.size.toFloat())).toInt().coerceIn(0, tabs.size - 1)
          awaitEachGesture {
            val down = awaitFirstDown(requireUnconsumed = false)
            down.consume()
            var current: Int? = indexAt(down.position.x)
            var lifted = false
            hover = current
            pressed = true
            try {
              while (true) {
                val change = awaitPointerEvent().changes.firstOrNull { it.id == down.id } ?: break
                if (!change.pressed) { change.consume(); lifted = true; break }
                val next = if (change.position.y < cancelAbove) null else indexAt(change.position.x)
                if (next != current) {
                  if (next != null) haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                  current = next
                  hover = next
                }
                change.consume()
              }
            } finally {
              hover = null
              pressed = false
            }
            if (lifted) current?.let { commit(it) }
          }
        },
    ) {
      val cell = maxWidth / tabs.size
      val pillX by animateDpAsState(cell * (if (shown >= 0) shown else lastShown), spring(dampingRatio = 0.72f, stiffness = 520f), label = "pillX")
      val pillAlpha by animateFloatAsState(if (shown >= 0) 1f else 0f, tween(200), label = "pillAlpha")
      val pillScale by animateFloatAsState(if (pressed) 1.06f else 1f, spring(dampingRatio = 0.55f, stiffness = 600f), label = "pillScale")
      Box(
        Modifier.offset(x = pillX).width(cell).fillMaxHeight().padding(5.dp)
          .graphicsLayer { alpha = pillAlpha; scaleX = pillScale; scaleY = pillScale }
          .clip(PILL_SHAPE)
          .background(Brush.verticalGradient(listOf(p.accent.copy(alpha = 0.24f), p.accent.copy(alpha = 0.10f))))
          .border(1.dp, p.accent.copy(alpha = 0.32f), PILL_SHAPE),
      )
      Row(Modifier.fillMaxSize()) {
        tabs.forEachIndexed { i, tab ->
          TabCell(
            tab, active = i == shown,
            modifier = Modifier.weight(1f).fillMaxHeight().semantics(mergeDescendants = true) {
              role = Role.Tab
              this.selected = i == selected
              onClick(label = tab.label) { commit(i); true }
            },
          )
        }
      }
    }
  }
}

@Composable
private fun TabCell(tab: BarTab, active: Boolean, modifier: Modifier) {
  val p = LocalPalette.current
  val tint by animateColorAsState(if (active) p.accent else p.textSecondary, tween(220), label = "tint")
  val scale by animateFloatAsState(if (active) 1.1f else 1f, spring(dampingRatio = 0.45f, stiffness = 420f), label = "iconScale")
  val lift by animateDpAsState(if (active) (-1).dp else 0.dp, spring(dampingRatio = 0.6f, stiffness = 420f), label = "iconLift")
  Column(modifier, horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.Center) {
    Icon(
      tab.icon, contentDescription = null, tint = tint,
      modifier = Modifier.size(24.dp).graphicsLayer { scaleX = scale; scaleY = scale; translationY = lift.toPx() },
    )
    Spacer(Modifier.height(3.dp))
    Text(
      tab.label, color = tint, fontSize = 11.sp, maxLines = 1,
      fontWeight = if (active) FontWeight.SemiBold else FontWeight.Medium,
    )
  }
}
