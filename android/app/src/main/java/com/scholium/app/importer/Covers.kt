package com.scholium.app.importer

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.pdf.PdfRenderer
import android.os.ParcelFileDescriptor
import java.io.ByteArrayOutputStream
import java.io.File

/* Cover rules of src/utils/images.js and src/utils/pdf.js: a real JPEG, at most 600x900 and
   300 KiB (quality 82 stepping down to 45, then shrinking while both edges exceed 160 px). */
object Covers {
  private const val MAX_W = 600
  private const val MAX_H = 900
  private const val MAX_BYTES = 300 * 1024
  private const val QUALITY = 82
  private const val MIN_QUALITY = 45
  private const val MIN_EDGE = 160
  private const val MAX_INPUT_PIXELS = 80_000_000L
  private const val PDF_DPI = 160f

  /** Decodes any image bytes into a bounded JPEG, or null when they are not a usable image. */
  fun normalize(bytes: ByteArray): ByteArray? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    val w = bounds.outWidth
    val h = bounds.outHeight
    if (w <= 0 || h <= 0 || w.toLong() * h > MAX_INPUT_PIXELS || w > 20000 || h > 20000) return null
    var sample = 1
    while (w / (sample * 2) >= MAX_W && h / (sample * 2) >= MAX_H) sample *= 2
    val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, BitmapFactory.Options().apply { inSampleSize = sample }) ?: return null
    return try { encode(bmp) } finally { bmp.recycle() }
  }

  private fun encode(src: Bitmap): ByteArray {
    val scale = minOf(1f, MAX_W.toFloat() / src.width, MAX_H.toFloat() / src.height)
    var width = maxOf(1, (src.width * scale).toInt())
    var height = maxOf(1, (src.height * scale).toInt())
    var quality = QUALITY
    var out = render(src, width, height, quality)
    while (out.size > MAX_BYTES && quality - 7 >= MIN_QUALITY) {
      quality -= 7
      out = render(src, width, height, quality)
    }
    while (out.size > MAX_BYTES && width > MIN_EDGE && height > MIN_EDGE) {
      width = (width * 0.85f).toInt()
      height = (height * 0.85f).toInt()
      out = render(src, width, height, quality)
    }
    return out
  }

  // Drawn on white so transparent PNG covers do not turn black in the JPEG.
  private fun render(src: Bitmap, w: Int, h: Int, quality: Int): ByteArray {
    val dst = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888)
    Canvas(dst).apply {
      drawColor(Color.WHITE)
      drawBitmap(src, null, android.graphics.Rect(0, 0, w, h), android.graphics.Paint(android.graphics.Paint.FILTER_BITMAP_FLAG))
    }
    return ByteArrayOutputStream().use { bos ->
      dst.compress(Bitmap.CompressFormat.JPEG, quality, bos)
      dst.recycle()
      bos.toByteArray()
    }
  }

  // PdfRenderer allows one open page per document and is not thread-safe; covers render one at a time.
  val pdfLock = Any()

  fun pdfPageCount(file: File): Int? = synchronized(pdfLock) {
    runCatching {
      ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { fd -> PdfRenderer(fd).use { it.pageCount } }
    }.getOrNull()?.takeIf { it > 0 }
  }

  /** First non-blank page of the first three, at 160 dpi (capped), as a cover JPEG. */
  fun renderPdfCover(file: File): ByteArray? = synchronized(pdfLock) {
    runCatching {
      ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY).use { fd ->
        PdfRenderer(fd).use { pdf ->
          val probe = minOf(3, pdf.pageCount)
          for (i in 0 until probe) {
            val bmp = pdf.openPage(i).use { page ->
              val scale = minOf(PDF_DPI / 72f, 4096f / page.width, 4096f / page.height, kotlin.math.sqrt(30_000_000f / (page.width * page.height)))
              val w = maxOf(1, (page.width * scale).toInt())
              val h = maxOf(1, (page.height * scale).toInt())
              Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also {
                it.eraseColor(Color.WHITE)
                page.render(it, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
              }
            }
            try {
              if (i < probe - 1 && nearlyBlank(bmp)) continue
              return@runCatching encode(bmp)
            } finally {
              bmp.recycle()
            }
          }
          null
        }
      }
    }.getOrNull()
  }

  private fun nearlyBlank(bmp: Bitmap): Boolean {
    val thumb = Bitmap.createScaledBitmap(bmp, 48, 48, true)
    val px = IntArray(48 * 48)
    thumb.getPixels(px, 0, 48, 0, 0, 48, 48)
    if (thumb !== bmp) thumb.recycle()
    val white = px.count { Color.red(it) > 246 && Color.green(it) > 246 && Color.blue(it) > 246 }
    return white / px.size.toFloat() >= 0.995f
  }

  /** True when the file decodes as an image (covers written by the importer are checked this way). */
  fun isValidImage(file: File): Boolean {
    val o = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(file.path, o)
    return o.outWidth > 0 && o.outHeight > 0
  }
}
