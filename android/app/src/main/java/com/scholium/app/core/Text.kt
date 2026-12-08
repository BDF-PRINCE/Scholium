package com.scholium.app.core

import java.nio.charset.Charset
import java.text.Collator
import java.text.Normalizer
import java.util.Calendar
import java.util.Locale

/* Ports of the desktop helpers in src/core/{clean,sorts,isbn,bidi}.js and the filename
   rules of src/core/bookinfo.js. Stored values (sort keys, identifiers) must match the
   desktop app so a backup reads the same on both. */

const val TITLE_MAX = 500
const val AUTHOR_MAX = 200
const val DESCRIPTION_RAW_CAP = 20000
const val DESCRIPTION_DB_CAP = 2000

private const val WS = "[\\s\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF]"
private val WS_RUN = Regex("$WS+")
private val CONTROL = Regex("[\\u0000-\\u0008\\u000B\\u000C\\u000E-\\u001F\\u007F]")
private val BIDI = Regex("[\\u202A-\\u202E\\u2066-\\u2069]")
private val MOJIBAKE_MARKERS = Regex("Ã[\\u0080-\\u00BF]|Â[\\u0080-\\u00BF]|â€")
private val SUSPICIOUS = Regex("[ÃÂâ€�]")

private val NAMED_ENTITIES = mapOf(
  "amp" to "&", "lt" to "<", "gt" to ">", "quot" to "\"", "apos" to "'", "nbsp" to " ",
  "copy" to "©", "reg" to "®", "trade" to "™", "hellip" to "…", "mdash" to "—", "ndash" to "–",
  "lsquo" to "‘", "rsquo" to "’", "ldquo" to "“", "rdquo" to "”", "eacute" to "é", "egrave" to "è",
  "agrave" to "à", "ccedil" to "ç", "uuml" to "ü", "ouml" to "ö", "auml" to "ä", "szlig" to "ß"
)
private val ENTITY = Regex("&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z]{2,8});")
private val XML_ENTITY = Regex("&(#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|amp|lt|gt|quot|apos);")

private fun codePointText(ref: String): String? {
  val cp = try {
    if (ref.startsWith("#x") || ref.startsWith("#X")) ref.substring(2).toInt(16) else ref.substring(1).toInt()
  } catch (e: NumberFormatException) {
    return null
  }
  if (cp <= 0 || cp > 0x10FFFF || cp in 0xD800..0xDFFF) return null
  return String(Character.toChars(cp))
}

/** HTML entity decode (numeric + the common named set), like clean.decodeHtmlEntities. */
fun decodeHtmlEntities(s: String): String = ENTITY.replace(s) { m ->
  val ref = m.groupValues[1]
  if (ref.startsWith("#")) codePointText(ref) ?: m.value else NAMED_ENTITIES[ref] ?: m.value
}

/** XML-only entity decode (built-ins and numeric), like xmlsafe.decodeEntitiesText. */
fun decodeXmlEntities(s: String): String = XML_ENTITY.replace(s) { m ->
  val ref = m.groupValues[1]
  if (ref.startsWith("#")) codePointText(ref) ?: m.value else NAMED_ENTITIES[ref] ?: m.value
}

fun stripBidiOverrides(s: String): String = BIDI.replace(s, "")

private fun repairMojibake(s: String): String {
  if (!MOJIBAKE_MARKERS.containsMatchIn(s)) return s
  if (s.any { it.code > 0xFF && it != '€' && it != '™' && it != '‚' && it != '“' && it != '”' && it != '‘' && it != '’' && it != '–' && it != '—' }) return s
  return try {
    val bytes = s.toByteArray(Charset.forName("windows-1252"))
    val fixed = String(bytes, Charsets.UTF_8)
    if (SUSPICIOUS.findAll(fixed).count() < SUSPICIOUS.findAll(s).count()) fixed else s
  } catch (e: Exception) {
    s
  }
}

fun cleanString(value: String?): String {
  if (value == null) return ""
  var s = value.replace('\t', ' ')
  s = CONTROL.replace(s, "")
  s = decodeHtmlEntities(s)
  s = stripBidiOverrides(s)
  s = repairMojibake(s)
  s = WS_RUN.replace(s, " ")
  s = Normalizer.normalize(s, Normalizer.Form.NFC)
  return s.trim()
}

fun capText(s: String, max: Int): String = if (s.length > max) s.substring(0, max) else s

private val BLOCK_BREAK = Regex("(?i)<\\s*(br|/p|/div|/li|/h[1-6]|/tr)\\b[^>]*>")
private val TAG = Regex("<[^>]*>")

fun htmlToPlainText(html: String?): String {
  if (html.isNullOrEmpty()) return ""
  var s = BLOCK_BREAK.replace(html, "\n")
  s = TAG.replace(s, " ")
  s = decodeHtmlEntities(s)
  s = stripBidiOverrides(s)
  val lines = s.split('\n').map { WS_RUN.replace(it, " ").trim() }
  return lines.joinToString("\n").replace(Regex("\n{3,}"), "\n\n").trim()
}

private val JUNK_AUTHORS = setOf(
  "unknown", "admin", "user", "administrator", "author", "calibre", "untitled", "n/a", "none",
  "generic", "default", "reader", "unknown author"
)

fun isJunkAuthor(name: String?): Boolean = name == null || cleanString(name).lowercase(Locale.ROOT) in JUNK_AUTHORS

/* ---------- sorts.js ---------- */

private val LATIN_PARTICLES = setOf(
  "the", "a", "an", "de", "den", "der", "des", "das", "la", "le", "les", "el", "los", "las",
  "’t", "'t", "’s", "'s"
)
private val AUTHOR_PARTICLES = setOf(
  "van", "von", "de", "del", "della", "der", "den", "des", "di", "da", "dos", "du", "la", "le",
  "les", "vander", "vom", "zu", "zur", "ten", "ter", "van de"
)
private val NAME_SUFFIX = Regex("(?i)^(jr|sr)\\.?$")
private val ROMAN_SUFFIX = Regex("(?i)^(i{1,3}|iv|v|vi{1,3}|ix|x)$")
private val LATIN_SCRIPT = Regex("^[A-Za-z\\u00C0-\\u024F'\\u2019.\\-\\u00A0\\s]+$")

fun authorSortName(author: String?, fileAs: String? = null): String {
  if (author == null) return ""
  val raw = WS_RUN.replace(stripBidiOverrides(cleanString(author)), " ").trim()
  if (raw.isEmpty()) return ""
  if (raw.contains(',')) return raw
  if (fileAs != null && fileAs.contains(',')) return stripBidiOverrides(cleanString(fileAs)).trim()
  if (!LATIN_SCRIPT.matches(raw)) return raw
  val words = raw.split(' ').filter { it.isNotEmpty() }
  if (words.size == 1) return raw
  var end = words.size
  val suffix = ArrayList<String>()
  while (end > 1 && (NAME_SUFFIX.matches(words[end - 1]) || ROMAN_SUFFIX.matches(words[end - 1]))) {
    suffix.add(0, words[end - 1])
    end--
  }
  var start = end - 1
  var i = end - 2
  while (i > 0 && words[i].lowercase(Locale.ROOT) in AUTHOR_PARTICLES) {
    start = i--
  }
  val family = words.subList(start, end).joinToString(" ")
  val given = (words.subList(0, start) + suffix).joinToString(" ")
  return if (given.isBlank()) family else "$family, $given"
}

fun splitAuthors(str: String?): List<String> {
  if (str.isNullOrEmpty()) return emptyList()
  return str.split(Regex("\\s*[;&]\\s*"))
    .flatMap { it.split(Regex("(?i)\\s+and\\s+")) }
    .map { stripBidiOverrides(cleanString(it)).trim() }
    .filter { it.isNotEmpty() }
}

private val SORT_STRIP = Regex(
  "[^0-9a-z\\u00C0-\\u024F\\u0370-\\u03ff\\u0590-\\u08ff\\u0400-\\u04ff\\u0600-\\u06ff\\u3040-\\u30ff\\u4e00-\\u9fff\\uac00-\\ud7af\\u00a0\\s]"
)

private fun foldForSort(raw: String?): String {
  var s = decodeHtmlEntities(raw ?: "")
  s = stripBidiOverrides(s)
  var folded = Normalizer.normalize(s, Normalizer.Form.NFC).lowercase(Locale.ROOT)
  folded = WS_RUN.replace(folded, " ").trim()
  folded = SORT_STRIP.replace(folded, " ")
  return WS_RUN.replace(folded, " ").trim()
}

fun titleSortKey(raw: String?): String {
  val words = foldForSort(raw).split(' ').filter { it.isNotEmpty() }.toMutableList()
  while (words.size > 1 && words[0] in LATIN_PARTICLES && !words[0][0].isDigit()) words.removeAt(0)
  return words.joinToString(" ")
}

fun authorSortKey(author: String?): String = foldForSort(authorSortName(author))

fun seriesIndexNum(v: String?): Double? {
  val s = v?.trim() ?: return null
  if (s.isEmpty()) return null
  if (Regex("^[0-9]+(\\.[0-9]+)?$").matches(s)) return s.toDouble()
  Regex("(\\d+(?:\\.\\d+)?)\\s*$").find(s)?.let { return it.groupValues[1].toDouble() }
  Regex("^#?\\s*(\\d+(?:\\.\\d+)?)").find(s)?.let { return it.groupValues[1].toDouble() }
  return null
}

/* ---------- bidi.js naturalCompare ---------- */

private val collator: Collator = Collator.getInstance().apply { strength = Collator.PRIMARY }
private val DIACRITICS = Regex("\\p{Mn}+")
private val CHUNK = Regex("\\d+|\\D+")

private fun foldNatural(s: String) = DIACRITICS.replace(Normalizer.normalize(s, Normalizer.Form.NFKD), "").lowercase(Locale.ROOT)

fun naturalCompare(a: String, b: String): Int {
  val ca = CHUNK.findAll(foldNatural(a)).map { it.value }.toList()
  val cb = CHUNK.findAll(foldNatural(b)).map { it.value }.toList()
  for (i in 0 until minOf(ca.size, cb.size)) {
    val x = ca[i]
    val y = cb[i]
    val c = if (x[0].isDigit() && y[0].isDigit()) {
      val nx = x.trimStart('0')
      val ny = y.trimStart('0')
      if (nx.length != ny.length) nx.length - ny.length else nx.compareTo(ny)
    } else {
      collator.compare(x, y)
    }
    if (c != 0) return c
  }
  return ca.size - cb.size
}

/* ---------- isbn.js ---------- */

data class Identifier(val scheme: String, val raw: String, val value: String?, val value13: String?, val valid: Boolean)

private fun digitsOnly(raw: String): String =
  raw.replace(Regex("(?i)^(urn:isbn:|urn:uuid:|urn:doi:|urn:calibre:|isbn:)"), "")
    .replace(Regex("[^0-9Xx]"), "").uppercase(Locale.ROOT)

private fun isValidIsbn10(s: String): Boolean {
  if (!Regex("^[0-9]{9}[0-9X]$").matches(s)) return false
  var sum = 0
  for (i in 0 until 10) sum += (if (i == 9 && s[i] == 'X') 10 else s[i] - '0') * (10 - i)
  return sum % 11 == 0
}

private fun isValidIsbn13(s: String): Boolean {
  if (!Regex("^[0-9]{13}$").matches(s)) return false
  var sum = 0
  for (i in 0 until 13) sum += (s[i] - '0') * (if (i % 2 == 1) 3 else 1)
  return sum % 10 == 0
}

private fun isbn10to13(s: String): String {
  val core = "978" + s.substring(0, 9)
  var sum = 0
  for (i in 0 until 12) sum += (core[i] - '0') * (if (i % 2 == 1) 3 else 1)
  return core + ((10 - sum % 10) % 10)
}

fun normalizeIsbn(raw: String): String? {
  val s = digitsOnly(raw)
  return when (s.length) {
    13 -> if (isValidIsbn13(s)) s else null
    10 -> if (isValidIsbn10(s)) isbn10to13(s) else null
    else -> null
  }
}

fun parseIdentifier(raw: String): Identifier {
  val trimmed = raw.trim()
  val schemes = listOf(
    "uuid" to Regex("(?i)^urn:uuid:"), "doi" to Regex("(?i)^(doi:|urn:doi:)"),
    "isbn" to Regex("(?i)^(urn:isbn:|isbn:)"), "calibre" to Regex("(?i)^urn:calibre:")
  )
  var stripped = trimmed
  for ((scheme, re) in schemes) {
    if (re.containsMatchIn(trimmed)) {
      if (scheme == "isbn") {
        normalizeIsbn(trimmed)?.let { return Identifier("isbn", raw, null, it, true) }
      } else {
        return Identifier(scheme, raw, trimmed, null, false)
      }
      stripped = ""
      break
    }
  }
  if (stripped.length == 10 && Regex("^B[A-Z0-9]{9}$").matches(stripped.uppercase(Locale.ROOT))) {
    return Identifier("asin", raw, stripped, null, true)
  }
  normalizeIsbn(trimmed)?.let { return Identifier("isbn", raw, null, it, true) }
  if (Regex("^[A-Za-z_][\\w-]{8,11}$").matches(trimmed) && !Regex("^[0-9]+$").matches(trimmed)) {
    return Identifier("google", raw, trimmed, null, false)
  }
  if (Regex("^10\\.\\d{4,9}/\\S+$").matches(trimmed)) return Identifier("doi", raw, trimmed, null, false)
  if (Regex("(?i)^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$").matches(trimmed)) {
    return Identifier("uuid", raw, trimmed, null, false)
  }
  return Identifier("other", raw, trimmed, null, false)
}

/* ---------- dates ---------- */

fun normalizePartialDate(text: String?): String {
  val s = text?.trim() ?: return ""
  val m = Regex("^(\\d{4})(?:-(\\d{1,2}))?(?:-(\\d{1,2}))?").find(s) ?: return ""
  val y = m.groupValues[1].toInt()
  if (y < 1000 || y > Calendar.getInstance().get(Calendar.YEAR) + 1) return ""
  var out = y.toString().padStart(4, '0')
  val mo = m.groupValues[2]
  if (mo.isNotEmpty()) {
    val month = mo.toInt()
    if (month !in 1..12) return out
    out += "-" + month.toString().padStart(2, '0')
    val d = m.groupValues[3]
    if (d.isNotEmpty()) {
      val day = d.toInt()
      if (day !in 1..31) return out
      out += "-" + day.toString().padStart(2, '0')
    }
  }
  return out
}

/* ---------- filenames (bookinfo.js) ---------- */

val KNOWN_EXTENSIONS = listOf(
  "epub", "pdf", "txt", "mobi", "azw3", "azw", "htm", "html", "xml", "xhtml", "mhtml", "docx", "md",
  "fb2", "cbz", "cbt", "hwp"
)

fun basenameOf(path: String?): String = (path ?: "").trim().split('/', '\\').lastOrNull { it.isNotEmpty() } ?: ""

fun extensionOf(name: String?): String {
  val base = basenameOf(name)
  val dot = base.lastIndexOf('.')
  if (dot <= 0) return ""
  val ext = base.substring(dot + 1).lowercase(Locale.ROOT)
  return if (Regex("^[a-z0-9]{1,10}$").matches(ext)) ext else ""
}

private fun stripKnownExtension(base: String): String {
  val ext = extensionOf(base)
  return if (ext in KNOWN_EXTENSIONS) base.substring(0, base.length - ext.length - 1) else base
}

fun titleFromFilename(name: String?): String {
  val base = basenameOf(name)
  if (base.isEmpty()) return "Untitled"
  val stem = stripKnownExtension(base)
  val cleaned = WS_RUN.replace(stem.replace(Regex("_+"), " "), " ").trim()
  return cleaned.ifEmpty { stem.trim().ifEmpty { "Untitled" } }
}

private val SITE_JUNK = listOf(
  Regex("(?i)\\bwww\\.z-lib\\.org\\b"), Regex("(?i)\\bz-lib\\.org\\b"), Regex("(?i)\\bz-lib\\b"),
  Regex("(?i)\\boceanofpdf(?:\\.com)?\\b")
)
private const val FORMAT_ALT = "retail|ebook|e-book|epub|pdf|mobi|azw|azw3|kf8|fb2|djvu|lit|kfx|prc"
private val BRACKETED_JUNK = Regex("(?i)[\\[({]\\s*(?:$FORMAT_ALT)\\s*[\\])}]")
private val TRAILING_JUNK = Regex("(?i)[\\s_.:,-]*\\b(?:$FORMAT_ALT)\\b\\s*$")
private val LEADING_JUNK = Regex("(?i)^(?:epub|pdf|mobi|azw3?|kf8|fb2|djvu|lit|kfx|prc)\\s*[\\-_.:,]+\\s*")
private val COPY_MARKER = Regex("[(\\[]\\s*\\d{1,3}\\s*[)\\]]\\s*$")
// ICU (Android) rejects a bare } or ] that the desktop JVM reads as a literal
private val EMPTY_BRACKETS = Regex("\\(\\s*\\)|\\[\\s*\\]|\\{\\s*\\}")
private val LONG_NUMBER_PREFIX = Regex("^\\d{6,}[\\s\\-_.:]+")

private fun tidyName(s: String) = WS_RUN.replace(s, " ").replace(Regex("^[\\s\\-_.:;,]+"), "").replace(Regex("[\\s\\-_.:;,]+$"), "")

fun cleanFilenameTitle(name: String?): String {
  val base = basenameOf(name).trim()
  if (base.isEmpty()) return ""
  val hadExtension = extensionOf(base) in KNOWN_EXTENSIONS
  var s = WS_RUN.replace(stripKnownExtension(base).replace(Regex("_+"), " "), " ").trim()
  val before = s
  repeat(2) {
    for (re in SITE_JUNK) s = re.replace(s, " ")
    s = BRACKETED_JUNK.replace(s, " ")
    s = LEADING_JUNK.replace(s, "")
    s = TRAILING_JUNK.replace(s, "")
    s = COPY_MARKER.replace(s, "")
    s = EMPTY_BRACKETS.replace(s, " ")
    s = LONG_NUMBER_PREFIX.replace(s, "")
    s = tidyName(s)
  }
  if (s.isEmpty() && !hadExtension) return before
  return s
}

private val PERSON_TOKEN = Regex("^[A-Z\\u00C0-\\u024F][A-Za-z\\u00C0-\\u024F.'\\u2019-]*$")

/** "First Last - Title" filenames: a low-confidence author/title split. */
fun suggestAuthorTitle(cleaned: String): Pair<String, String>? {
  val parts = cleaned.split(" - ")
  if (parts.size != 2) return null
  val left = parts[0].trim()
  val right = parts[1].trim()
  if (left.isEmpty() || right.isEmpty()) return null
  val words = left.split(' ').filter { it.isNotEmpty() }
  if (words.size !in 2..4) return null
  if (!Regex("[a-z\\u00E0-\\u00FF]").containsMatchIn(left)) return null
  if (words.any { !PERSON_TOKEN.matches(it) }) return null
  return left to right
}

private val HASH_LIKE = Regex("(?i)^[0-9a-f]{32,64}(?:\\.[a-z0-9]{1,10})?$")

fun isHashLike(s: String?) = s != null && HASH_LIKE.matches(s)

/** renderer bookDisplayTitle: stored title unless empty or a bare hash, then the original file name. */
fun bookDisplayTitle(title: String?, originalPath: String?): String {
  val t = title?.trim().orEmpty()
  if (t.isNotEmpty() && !isHashLike(t)) return t
  val base = basenameOf(originalPath)
  if (base.isNotEmpty() && !isHashLike(base)) return base
  return "Untitled book"
}

fun abbreviateSha256(hash: String?): String {
  val h = hash?.trim().orEmpty()
  return if (h.length < 14) h else h.substring(0, 8) + "..." + h.substring(h.length - 6)
}
