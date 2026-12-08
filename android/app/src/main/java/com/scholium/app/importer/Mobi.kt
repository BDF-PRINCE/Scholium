package com.scholium.app.importer

import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile
import java.nio.charset.Charset

/* Port of src/utils/mobi.js plus the MOBI half of the extractor: record table, EXTH, cover record,
   PalmDOC text. HUFF/CDIC and DRM books are reported, not decoded, as on the desktop. */
class MobiFile private constructor(private val data: ByteArray, private val offsets: LongArray) {
  private val base = offsets[0].toInt()

  private fun u16(o: Int): Int = if (base + o + 2 <= data.size) ((data[base + o].toInt() and 0xFF) shl 8) or (data[base + o + 1].toInt() and 0xFF) else 0
  private fun u32(o: Int): Long = if (base + o + 4 <= data.size) be32(data, base + o) else NO_RECORD

  val compression get() = u16(0)
  private val textRecordCount get() = u16(8)
  val encryption get() = u16(12)
  private val cp1252 get() = u32(28) == 1252L
  private val headerLength get() = u32(20)
  val fileVersion: Long get() = u32(36)
  private val formatVersion get() = u32(104)
  private val extraFlags get() = if (headerLength >= 0xE4 && formatVersion >= 5 && formatVersion != NO_RECORD) u16(0xF2) else 0

  private fun decode(start: Int, end: Int): String =
    if (cp1252) String(data, start, end - start, Charset.forName("windows-1252")) else String(data, start, end - start, Charsets.UTF_8)

  fun fullName(): String? {
    val ofs = u32(84)
    val len = u32(88)
    if (len <= 0 || len >= 1024 || base + ofs + len > data.size) return null
    return decode((base + ofs).toInt(), (base + ofs + len).toInt()).trimEnd('\u0000').ifEmpty { null }
  }

  /** EXTH records by type; numeric types (cover/thumb record) come back as decimal strings. */
  fun exth(): Map<Int, List<String>> {
    val out = HashMap<Int, MutableList<String>>()
    val start = base + 16 + headerLength.toInt()
    if (headerLength == NO_RECORD || start < 0 || start + 12 > data.size || String(data, start, 4, Charsets.ISO_8859_1) != "EXTH") return out
    val count = be32(data, start + 8)
    var p = start + 12
    var i = 0
    while (i < count && i < 4096) {
      if (p + 8 > data.size) break
      val type = be32(data, p).toInt()
      val len = be32(data, p + 4).toInt()
      if (len < 8 || p + len > data.size) break
      val value = if (type == 201 || type == 202) (if (len >= 12) be32(data, p + 8).toString() else "") else decode(p + 8, p + len).trimEnd('\u0000')
      out.getOrPut(type) { ArrayList() }.add(value)
      p += len
      i++
    }
    return out
  }

  private fun record(i: Int): Pair<Int, Int>? {
    if (i < 0 || i >= offsets.size) return null
    val start = offsets[i]
    val end = if (i + 1 < offsets.size) offsets[i + 1] else data.size.toLong()
    if (start >= data.size || end <= start) return null
    return start.toInt() to minOf(end, data.size.toLong()).toInt()
  }

  private fun imageAt(i: Int): ByteArray? {
    val (s, e) = record(i) ?: return null
    val b0 = data[s].toInt() and 0xFF
    val b1 = if (s + 1 < e) data[s + 1].toInt() and 0xFF else 0
    return if ((b0 == 0xFF && b1 == 0xD8) || (b0 == 0x89 && b1 == 0x50)) data.copyOfRange(s, e) else null
  }

  fun coverImage(coverRec: Long?, thumbRec: Long?): ByteArray? {
    val first = u32(108)
    val hasImages = first != NO_RECORD && first < offsets.size
    fun rec(n: Long?) = if (hasImages && n != null && n != NO_RECORD) (first + n).toInt() else null
    val idx = rec(coverRec) ?: rec(thumbRec) ?: (if (hasImages) first.toInt() else null)
    imageAt(idx ?: -1)?.let { return it }
    val from = if (hasImages) first.toInt() else 1
    for (i in from until minOf(offsets.size, from + 4096)) imageAt(i)?.let { return it }
    return null
  }

  private fun stripTrailing(s: Int, eIn: Int): Int {
    var end = eIn
    var f = extraFlags shr 1
    while (f != 0 && end > s) {
      if (f and 1 != 0) {
        var size = 0
        for (i in maxOf(s, end - 4) until end) {
          if (data[i].toInt() and 0x80 != 0) size = 0
          size = (size shl 7) or (data[i].toInt() and 0x7F)
        }
        end -= minOf(end - s, size)
      }
      f = f shr 1
    }
    if (extraFlags and 1 != 0 && end > s) end -= minOf(end - s, (data[end - 1].toInt() and 0x3) + 1)
    return end
  }

  private fun palmdoc(s: Int, e: Int, out: ByteArrayOutputStream) {
    val startLen = out.size()
    val buf = ArrayList<Byte>(4096)
    var i = s
    while (i < e) {
      val b = data[i++].toInt() and 0xFF
      when {
        b == 0 -> buf.add(0)
        b <= 8 -> { var n = 0; while (n < b && i < e) { buf.add(data[i++]); n++ } }
        b <= 0x7F -> buf.add(b.toByte())
        b <= 0xBF -> {
          if (i >= e) break
          val b2 = data[i++].toInt() and 0xFF
          val distance = (((b shl 8) or b2) shr 3) and 0x7FF
          val length = (b2 and 0x7) + 3
          var src = buf.size - distance
          if (src < 0) break
          repeat(length) { buf.add(if (src < buf.size) buf[src] else 0); src++ }
        }
        else -> { buf.add(0x20); buf.add((b xor 0x80).toByte()) }
      }
    }
    out.write(buf.toByteArray(), 0, buf.size)
    check(out.size() >= startLen)
  }

  /** The book as HTML (script, style and title removed), or null with [unsupportedReason] set. */
  fun html(): String? {
    if (encryption != 0) { unsupportedReason = "This book is DRM-protected, so it cannot be opened."; return null }
    if (compression == 0x4448) { unsupportedReason = "This book uses HUFF/CDIC compression, which is not supported. Convert it to EPUB."; return null }
    if (compression != 2 && compression != 1) { unsupportedReason = "This book uses an unknown compression type and cannot be opened."; return null }
    val out = ByteArrayOutputStream()
    val last = minOf(textRecordCount, offsets.size - 1)
    for (r in 1..last) {
      val (s, e) = record(r) ?: break
      val end = stripTrailing(s, e)
      if (compression == 2) palmdoc(s, end, out) else out.write(data, s, end - s)
    }
    var raw = out.toByteArray()
    if (fileVersion == 8L) {
      val fdstCount = u32(0xC4)
      if (fdstCount > 1 && fdstCount != NO_RECORD) {
        record(u32(0xC0).toInt())?.let { (s, e) ->
          if (e - s >= 20 && String(data, s, 4, Charsets.ISO_8859_1) == "FDST") {
            val sections = be32(data, s + 8)
            if (sections >= 2 && 12 + sections * 8 <= e - s) {
              val second = be32(data, s + 12 + 8)
              if (second > 0 && second < raw.size) raw = raw.copyOf(second.toInt())
            }
          }
        }
      }
    }
    val text = if (cp1252) String(raw, Charset.forName("windows-1252")) else String(raw, Charsets.UTF_8)
    val body = Regex("(?is)<body[^>]*>(.*)</body>").find(text)?.groupValues?.get(1) ?: text
    return body.replace(Regex("(?is)<(script|style|title)\\b.*?</\\1\\s*>"), "")
  }

  var unsupportedReason: String? = null
    private set

  companion object {
    private const val NO_RECORD = 0xFFFFFFFFL

    private fun be32(b: ByteArray, o: Int): Long =
      ((b[o].toLong() and 0xFF) shl 24) or ((b[o + 1].toLong() and 0xFF) shl 16) or ((b[o + 2].toLong() and 0xFF) shl 8) or (b[o + 3].toLong() and 0xFF)

    fun parse(data: ByteArray): MobiFile? {
      if (data.size < 132 || String(data, 60, 8, Charsets.ISO_8859_1) != "BOOKMOBI") return null
      val n = ((data[76].toInt() and 0xFF) shl 8) or (data[77].toInt() and 0xFF)
      if (n < 1) return null
      val offsets = LongArray(n)
      for (i in 0 until n) {
        val off = 78 + i * 8
        if (off + 4 > data.size) return null
        offsets[i] = be32(data, off)
      }
      val base = offsets[0]
      if (base + 40 > data.size || String(data, base.toInt() + 16, 4, Charsets.ISO_8859_1) != "MOBI") return null
      return MobiFile(data, offsets)
    }
  }
}

/** Minimal ustar / GNU / pax reader for CBT comics (port of taropen.js): an index of regular files. */
object Tar {
  class Entry(val name: String, val offset: Long, val size: Long)

  private fun octal(b: ByteArray, off: Int, len: Int): Long {
    if (b[off].toInt() and 0x80 != 0) {
      var v = 0L
      for (i in off + 1 until off + len) v = (v shl 8) or (b[i].toLong() and 0xFF)
      return v
    }
    val s = String(b, off, len, Charsets.ISO_8859_1).trim { it <= ' ' || it == '\u0000' }
    return if (s.isEmpty()) 0 else s.toLong(8)
  }

  private fun checksumOk(h: ByteArray): Boolean {
    var sum = 0L
    for (i in 0 until 512) sum += if (i in 148 until 156) 32 else (h[i].toLong() and 0xFF)
    return sum == octal(h, 148, 8)
  }

  private fun cstr(b: ByteArray, off: Int, len: Int): String {
    var end = off
    while (end < off + len && b[end].toInt() != 0) end++
    return String(b, off, end - off, Charsets.UTF_8)
  }

  fun index(file: File): Map<String, Entry> {
    val out = LinkedHashMap<String, Entry>()
    RandomAccessFile(file, "r").use { raf ->
      val h = ByteArray(512)
      var pos = 0L
      var longName: String? = null
      var paxPath: String? = null
      var paxSize: Long? = null
      while (pos + 512 <= raf.length() && out.size < 100000) {
        raf.seek(pos)
        raf.readFully(h)
        if (h.all { it.toInt() == 0 }) break
        if (!checksumOk(h)) break
        val type = h[156].toInt().toChar()
        var size = octal(h, 124, 12)
        val dataStart = pos + 512
        if (type == 'x' || type == 'g' || type == 'L') {
          val bytes = ByteArray(minOf(size, 1L shl 20).toInt())
          raf.seek(dataStart); raf.readFully(bytes)
          if (type == 'L') longName = cstr(bytes, 0, bytes.size)
          if (type == 'x') {
            for (line in String(bytes, Charsets.UTF_8).split('\n')) {
              val kv = line.substringAfter(' ', "")
              if (kv.startsWith("path=")) paxPath = kv.removePrefix("path=")
              if (kv.startsWith("size=")) paxSize = kv.removePrefix("size=").toLongOrNull()
            }
          }
        } else {
          paxSize?.let { size = it }
          var name = paxPath ?: longName ?: run {
            val prefix = if (String(h, 257, 5, Charsets.ISO_8859_1) == "ustar") cstr(h, 345, 155) else ""
            val n = cstr(h, 0, 100)
            if (prefix.isNotEmpty()) "$prefix/$n" else n
          }
          name = name.removePrefix("./")
          if ((type == '0' || type == '\u0000' || type == '7') && name.isNotEmpty()) out[name] = Entry(name, dataStart, size)
          longName = null; paxPath = null; paxSize = null
        }
        pos = dataStart + ((size + 511) / 512) * 512
      }
    }
    return out
  }

  fun read(file: File, e: Entry): ByteArray = RandomAccessFile(file, "r").use { raf ->
    ByteArray(e.size.toInt()).also { raf.seek(e.offset); raf.readFully(it) }
  }
}
