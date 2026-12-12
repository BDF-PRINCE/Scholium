package com.scholium.app.importer

import com.scholium.app.core.DESCRIPTION_DB_CAP
import com.scholium.app.core.DESCRIPTION_RAW_CAP
import com.scholium.app.core.Identifier
import com.scholium.app.core.authorSortName
import com.scholium.app.core.capText
import com.scholium.app.core.cleanString
import com.scholium.app.core.decodeXmlEntities
import com.scholium.app.core.htmlToPlainText
import com.scholium.app.core.isJunkAuthor
import com.scholium.app.core.naturalCompare
import com.scholium.app.core.normalizePartialDate
import com.scholium.app.core.parseIdentifier
import com.scholium.app.core.seriesIndexNum
import com.scholium.app.core.splitAuthors
import com.scholium.app.core.titleSortKey
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.InputStream
import java.io.RandomAccessFile
import java.nio.charset.Charset
import java.util.Locale
import java.util.zip.ZipFile

/* Port of src/core/extractors/index.js: same record, same choices, same JSON. */

class Person(val name: String, val role: String?, val fileAs: String?, val sortName: String)
class Series(val name: String, val indexNum: Double?, val indexText: String?)

class Extraction(var format: String) {
  var title = ""
  var subtitle = ""
  val authors = ArrayList<Person>()
  val contributors = ArrayList<Person>()
  var publisher = ""
  var pubDate = ""
  var language = ""
  var description = ""
  val subjects = ArrayList<String>()
  val series = ArrayList<Series>()
  val identifiers = ArrayList<Identifier>()
  var drm = false
  var cover: ByteArray? = null
  var pageCount: Int? = null
  var parseStatus = "ok"
  var errorReason: String? = null

  fun fail(reason: String) = apply { parseStatus = "error"; errorReason = reason }

  fun addSubject(s: String) { if (s.isNotEmpty() && s !in subjects) subjects += s }

  fun addAuthorsFrom(text: String, role: String = "aut", into: MutableList<Person> = authors) {
    for (name in splitAuthors(cleanString(text))) {
      if (!isJunkAuthor(name)) into += Person(name, role, null, authorSortName(name))
    }
  }

  fun pushIdentifier(raw: String?) {
    if (raw.isNullOrBlank()) return
    identifiers += parseIdentifier(raw.trim())
  }

  private fun people(list: List<Person>) = JSONArray().apply {
    list.forEach { p ->
      put(JSONObject().apply {
        put("name", p.name)
        p.role?.let { put("role", it) }
        p.fileAs?.let { put("fileAs", it) }
        put("sortName", p.sortName)
      })
    }
  }

  /** extracted_json, shaped like database.js writeExtractedResult. */
  fun toJson(): JSONObject {
    fun orNull(s: String): Any = s.ifEmpty { JSONObject.NULL }
    return JSONObject().apply {
      put("title", orNull(title))
      put("subtitle", orNull(subtitle))
      put("authors", people(authors))
      put("contributors", people(contributors))
      put("series", JSONArray().apply {
        series.forEach { s ->
          put(JSONObject().apply {
            put("name", s.name)
            put("indexNum", s.indexNum ?: JSONObject.NULL)
            put("indexText", s.indexText ?: JSONObject.NULL)
            put("sortKey", titleSortKey(s.name))
          })
        }
      })
      put("language", orNull(language))
      put("publisher", orNull(publisher))
      put("pubDate", orNull(pubDate))
      put("subjects", JSONArray(subjects))
      put("identifiers", JSONArray().apply {
        identifiers.forEach { i ->
          put(JSONObject().apply {
            put("scheme", i.scheme)
            put("raw", i.raw)
            i.value?.let { put("value", it) }
            put("value13", i.value13 ?: JSONObject.NULL)
            put("valid", i.valid)
          })
        }
      })
      put("descriptionShort", if (description.isEmpty()) JSONObject.NULL else description.take(DESCRIPTION_DB_CAP))
      put("drm", if (drm) true else JSONObject.NULL)
      put("format", format)
      put("pageCount", pageCount?.takeIf { it > 0 } ?: JSONObject.NULL)
    }
  }
}

/* ---------- shared byte / text helpers ---------- */

fun readCapped(input: InputStream, cap: Long): ByteArray? {
  val out = java.io.ByteArrayOutputStream()
  val buf = ByteArray(64 * 1024)
  var total = 0L
  while (true) {
    val n = input.read(buf)
    if (n < 0) break
    total += n
    if (total > cap) return null
    out.write(buf, 0, n)
  }
  return out.toByteArray()
}

fun ZipFile.readEntry(name: String, cap: Long): ByteArray? {
  val e = getEntry(name) ?: return null
  return getInputStream(e).use { readCapped(it, cap) }
}

/** Text that may carry a BOM or a declared encoding (smartBomDecode). */
fun smartDecode(b: ByteArray): String {
  if (b.isEmpty()) return ""
  if (b.size >= 3 && b[0] == 0xEF.toByte() && b[1] == 0xBB.toByte() && b[2] == 0xBF.toByte()) return String(b, 3, b.size - 3, Charsets.UTF_8)
  if (b.size >= 2 && b[0] == 0xFF.toByte() && b[1] == 0xFE.toByte()) return String(b, 2, b.size - 2, Charsets.UTF_16LE)
  if (b.size >= 2 && b[0] == 0xFE.toByte() && b[1] == 0xFF.toByte()) return String(b, 2, b.size - 2, Charsets.UTF_16BE)
  val head = String(b, 0, minOf(256, b.size), Charsets.ISO_8859_1)
  Regex("(?i)<\\?xml[^>]*encoding=[\"']([^\"']+)[\"']").find(head)?.let { m ->
    runCatching { return String(b, Charset.forName(m.groupValues[1])) }
  }
  return decodeUtf8OrCp1252(b)
}

fun decodeUtf8OrCp1252(b: ByteArray): String = try {
  Charsets.UTF_8.newDecoder().decode(java.nio.ByteBuffer.wrap(b)).toString()
} catch (e: java.nio.charset.CharacterCodingException) {
  String(b, Charset.forName("windows-1252"))
}

private fun stripTags(s: String) = s.replace(Regex("<[^>]*>"), " ")

/* ---------- sniffing ---------- */

private const val MAX_XML_BYTES = 8L * 1024 * 1024

/** Format by content first, extension second (extractors.sniff). */
fun sniffFormat(file: File, ext: String): String {
  val head = ByteArray(4096)
  val n = file.inputStream().use { it.read(head) }.coerceAtLeast(0)
  val e = ext.lowercase(Locale.ROOT)
  if (n >= 4 && head[0] == 'P'.code.toByte() && head[1] == 'K'.code.toByte() && head[2] == 3.toByte() && head[3] == 4.toByte()) {
    return runCatching {
      ZipFile(file).use { z ->
        when {
          z.getEntry("META-INF/container.xml") != null -> "epub"
          z.getEntry("word/document.xml") != null -> "docx"
          e == "epub" -> "epub"
          e == "docx" -> "docx"
          else -> "comic"
        }
      }
    }.getOrDefault(if (e == "cbz") "comic" else "text")
  }
  if (n >= 263 && String(head, 257, 5, Charsets.ISO_8859_1) == "ustar") return "comic"
  if (n >= 68 && String(head, 60, 8, Charsets.ISO_8859_1) == "BOOKMOBI") return if (e == "azw3") "azw3" else "mobi"
  val latin = String(head, 0, n, Charsets.ISO_8859_1)
  if (latin.indexOf("%PDF-").let { it in 0..2047 }) return "pdf"
  if (Regex("<FictionBook[\\s>]", RegexOption.IGNORE_CASE).containsMatchIn(latin)) return "fb2"
  return when (e) {
    "epub" -> "epub"
    "pdf" -> "pdf"
    "mobi", "azw", "prc" -> "mobi"
    "azw3" -> "azw3"
    "fb2" -> "fb2"
    "cbz", "cbt" -> "comic"
    "docx" -> "docx"
    else -> "text"
  }
}

fun extractMetadata(file: File, ext: String): Extraction {
  val kind = sniffFormat(file, ext)
  return try {
    when (kind) {
      "epub" -> extractEpub(file)
      "mobi", "azw3" -> extractMobi(file)
      "fb2" -> extractFb2(file)
      "comic" -> extractComic(file)
      "docx" -> extractDocx(file)
      "pdf" -> extractPdf(file)
      else -> Extraction("text")
    }
  } catch (e: OutOfMemoryError) {
    Extraction(kind).fail("out_of_memory")
  } catch (e: Exception) {
    Extraction(kind).fail("exception: " + (e.message ?: e.javaClass.simpleName))
  }
}

/* ---------- EPUB ---------- */

private val ATTR = Regex("([A-Za-z_:][\\w:.-]*)\\s*=\\s*(\"([^\"]*)\"|'([^']*)')")

private fun tagAttrs(tag: String): Map<String, String> {
  val out = LinkedHashMap<String, String>()
  for (m in ATTR.findAll(tag)) {
    if (out.size >= 16) break
    out[m.groupValues[1]] = m.groups[3]?.value ?: m.groupValues[4]
  }
  return out
}

private class Meta(val attrs: Map<String, String>, val text: String)

private fun opfMetas(xml: String): List<Meta> {
  val out = ArrayList<Meta>()
  val re = Regex("(?i)<meta\\b([^>]*)>")
  val endRe = Regex("(?i)</meta\\s*>|<meta\\b")
  for (m in re.findAll(xml)) {
    if (out.size >= 2000) break
    var text = ""
    if (!Regex("/\\s*$").containsMatchIn(m.groupValues[1])) {
      val end = endRe.find(xml, m.range.last + 1)
      if (end != null && end.value[1] == '/' && end.range.first - (m.range.last + 1) <= 4096) {
        text = xml.substring(m.range.last + 1, end.range.first)
      }
    }
    out += Meta(tagAttrs(m.groupValues[1]), text)
  }
  return out
}

private fun refinesMap(metas: List<Meta>, property: String): Map<String, String> {
  val out = HashMap<String, String>()
  for (meta in metas) {
    val target = Regex("^#([\\w.-]+)$").find(meta.attrs["refines"] ?: "") ?: continue
    if ((meta.attrs["property"] ?: "").lowercase(Locale.ROOT) == property) {
      out[target.groupValues[1]] = decodeXmlEntities(meta.text.replace(Regex("<[^>]*>"), "")).trim()
    }
  }
  return out
}

private class DcTag(val id: String?, val attrs: Map<String, String>, val text: String)

private fun dcTags(xml: String, local: String): List<DcTag> {
  val re = Regex("(?i)<(?:dc:)?$local(?:\\s[^>]*)?(?:\\s*)>([\\s\\S]{0,4096}?)<\\s*/\\s*(?:dc:)?$local\\s*>")
  return re.findAll(xml).take(200).map { m ->
    val attrs = tagAttrs(m.value.substring(0, m.value.indexOf('>')))
    DcTag(attrs["id"] ?: attrs["xml:id"], attrs, m.groupValues[1])
  }.toList()
}

private fun authorEntry(name: String, role: String?, fileAs: String?): Person? {
  val clean = cleanString(decodeXmlEntities(stripTags(name)))
  if (clean.isEmpty()) return null
  val sort = if (fileAs != null && fileAs.contains(',')) cleanString(fileAs) else authorSortName(clean, fileAs)
  return Person(clean, role, fileAs?.let { cleanString(it) }, sort)
}

private fun resolveRel(base: String, hrefIn: String?): String? {
  if (hrefIn.isNullOrEmpty() || hrefIn.startsWith("data:")) return null
  val h = hrefIn.substringBefore('#')
  if (h.isEmpty() || Regex("(?i)^[a-z]+://").containsMatchIn(h)) return null
  val full = if (h.startsWith("/")) h.trimStart('/') else base.substring(0, base.lastIndexOf('/') + 1) + h
  val parts = ArrayList<String>()
  for (p in full.split('/')) {
    when (p) {
      "", "." -> {}
      ".." -> if (parts.isNotEmpty()) parts.removeAt(parts.size - 1)
      // A stray % (e.g. "100%.jpg") is not an escape: keep the part as written instead of failing the whole book
      else -> parts += runCatching { java.net.URLDecoder.decode(p.replace("+", "%2B"), "UTF-8") }.getOrDefault(p)
    }
  }
  return parts.joinToString("/")
}

private val FONT_OBF = listOf("idpf.org/2008/embedding", "adobe.com/pdf/enc#rc", "adobe.com/2006/font", "adobe.com/2006/enc")

fun extractEpub(file: File): Extraction {
  val rec = Extraction("epub")
  ZipFile(file).use { z ->
    val container = z.readEntry("META-INF/container.xml", 512 * 1024) ?: return rec.fail("no_container_xml")
    val containerText = decodeXmlEntities(smartDecode(container))
    val rootM = Regex("full-path\\s*=\\s*[\"']([^\"']+)[\"']").find(containerText) ?: return rec.fail("no_rootfile")
    val rootPath = resolveRel("", decodeXmlEntities(rootM.groupValues[1])) ?: return rec.fail("opf_missing")
    if (z.getEntry(rootPath) == null) return rec.fail("opf_missing")
    val opf = smartDecode(z.readEntry(rootPath, MAX_XML_BYTES) ?: return rec.fail("opf_read_failed"))
    val metas = opfMetas(opf)

    val typeMap = refinesMap(metas, "title-type")
    class T(val text: String, val type: String?)
    val titles = dcTags(opf, "title").mapNotNull { t ->
      val text = cleanString(decodeXmlEntities(stripTags(t.text)))
      if (text.isEmpty()) null else T(text, typeMap[t.id]?.ifEmpty { null })
    }
    (titles.firstOrNull { it.type == "main" } ?: titles.firstOrNull { it.type == null } ?: titles.firstOrNull())?.let { rec.title = it.text }
    titles.firstOrNull { it.type?.contains("subtitle", ignoreCase = true) == true }?.let { rec.subtitle = it.text }

    val roleMap = refinesMap(metas, "role")
    val fileAsMap = refinesMap(metas, "file-as")
    for (c in dcTags(opf, "creator")) {
      val fileAs = fileAsMap[c.id] ?: c.attrs["opf:file-as"]
      authorEntry(c.text, roleMap[c.id] ?: c.attrs["opf:role"], fileAs)?.let { rec.authors += it }
    }
    for (c in dcTags(opf, "contributor")) {
      authorEntry(c.text, roleMap[c.id] ?: c.attrs["opf:role"], fileAsMap[c.id] ?: c.attrs["opf:file-as"])?.let { rec.contributors += it }
    }
    dcTags(opf, "language").firstOrNull()?.let { rec.language = cleanString(decodeXmlEntities(it.text)).lowercase(Locale.ROOT) }
    dcTags(opf, "publisher").firstOrNull()?.let { rec.publisher = cleanString(decodeXmlEntities(it.text)) }
    for (dt in dcTags(opf, "date")) {
      val norm = normalizePartialDate(decodeXmlEntities(stripTags(dt.text)))
      if (norm.isNotEmpty()) { rec.pubDate = norm; break }
    }
    dcTags(opf, "description").firstOrNull()?.let {
      rec.description = capText(htmlToPlainText(decodeXmlEntities(it.text)), DESCRIPTION_RAW_CAP)
    }
    for (s in dcTags(opf, "subject")) rec.addSubject(cleanString(decodeXmlEntities(s.text)))
    for (idTag in dcTags(opf, "identifier")) {
      val scheme = (idTag.attrs["opf:scheme"] ?: idTag.attrs["scheme"] ?: "").uppercase(Locale.ROOT)
      val value = decodeXmlEntities(idTag.text).replace(Regex("<[^>]*>"), "").trim()
      if (value.isEmpty()) continue
      if (scheme == "ISBN") {
        val parsed = parseIdentifier(value)
        if (parsed.valid) rec.identifiers += parsed
      } else {
        rec.pushIdentifier(value)
      }
    }

    // Series: EPUB3 collections first, then calibre's meta pair.
    val ctype = refinesMap(metas, "collection-type")
    val group = refinesMap(metas, "group-position")
    for (meta in metas.filter { (it.attrs["property"] ?: "").lowercase(Locale.ROOT) == "belongs-to-collection" && Regex("^[\\w.-]+$").matches(it.attrs["id"] ?: "") }.take(50)) {
      val name = decodeXmlEntities(meta.text.replace(Regex("<[^>]*>"), "")).trim()
      if (name.isEmpty()) continue
      val id = meta.attrs["id"]!!
      val n = group[id]?.let { seriesIndexNum(it) }
      val type = ctype[id]
      if (type == null || type.contains("series", ignoreCase = true)) rec.series += Series(name, n, if (n == null) group[id] else null)
    }
    if (rec.series.isEmpty()) {
      fun named(name: String) = metas.firstOrNull { it.attrs["name"] == name && it.attrs.containsKey("content") }?.attrs?.get("content")
      val calibre = named("calibre:series")
      if (!calibre.isNullOrBlank()) {
        val idxText = named("calibre:series_index")?.let { decodeXmlEntities(it).trim() } ?: ""
        val n = if (idxText.isNotEmpty()) seriesIndexNum(idxText) else null
        rec.series += Series(decodeXmlEntities(calibre).trim(), n, if (n == null && idxText.isNotEmpty()) idxText else null)
      }
    }

    z.readEntry("META-INF/encryption.xml", 256 * 1024)?.let { enc ->
      val blocks = Regex("(?i)<(?:[A-Za-z_][\\w.-]*:)?EncryptedData[\\s\\S]{0,4096}?</(?:[A-Za-z_][\\w.-]*:)?EncryptedData>")
        .findAll(String(enc, Charsets.UTF_8)).take(2048).toList()
      rec.drm = blocks.any { b ->
        val algo = Regex("(?i)<(?:[A-Za-z_][\\w.-]*:)?EncryptionMethod[^>]*Algorithm=[\"']([^\"']+)[\"']").find(b.value)?.groupValues?.get(1)?.lowercase(Locale.ROOT) ?: ""
        FONT_OBF.none { algo.contains(it) }
      }
    }

    // Cover: properties=cover-image, then <meta name="cover">, then guide type=cover, then any image item.
    val candidates = ArrayList<String?>()
    for (m in Regex("(?i)<item\\b[^>]*properties=[\"'][^\"']*cover-image[^\"']*[\"'][^>]*>").findAll(opf).take(8)) {
      Regex("href\\s*=\\s*[\"']([^\"']+)[\"']").find(m.value)?.let { candidates += resolveRel(rootPath, decodeXmlEntities(it.groupValues[1])) }
    }
    if (candidates.isEmpty()) {
      metas.firstOrNull { it.attrs["name"] == "cover" && !it.attrs["content"].isNullOrEmpty() }?.let { mc ->
        val id = Regex.escape(decodeXmlEntities(mc.attrs["content"]!!))
        Regex("(?i)<item\\b[^>]*id=[\"']$id[\"'][^>]*>").find(opf)?.let { im ->
          Regex("href\\s*=\\s*[\"']([^\"']+)[\"']").find(im.value)?.let { candidates += resolveRel(rootPath, decodeXmlEntities(it.groupValues[1])) }
        }
      }
    }
    if (candidates.isEmpty()) {
      for (rm in Regex("(?i)<reference\\b([^>]*)>").findAll(opf)) {
        val a = tagAttrs(rm.groupValues[1])
        if ((a["type"] ?: "").lowercase(Locale.ROOT) == "cover" && a["href"] != null) {
          candidates += resolveRel(rootPath, decodeXmlEntities(a["href"]!!)); break
        }
      }
    }
    var coverName: String? = null
    for (cand in candidates.filterNotNull()) {
      if (z.getEntry(cand) == null || cand.endsWith(".svg", true)) continue
      if (Regex("(?i)\\.(xhtml|html)$").containsMatchIn(cand)) {
        val page = z.readEntry(cand, 512 * 1024)?.let { String(it, Charsets.UTF_8) } ?: continue
        val img = Regex("(?i)<img[^>]+src=[\"']([^\"']+)[\"']").findAll(page).take(20)
          .mapNotNull { resolveRel(cand, decodeXmlEntities(it.groupValues[1])) }.firstOrNull { z.getEntry(it) != null }
        if (img != null) { coverName = img; break }
        continue
      }
      if (Regex("(?i)\\.(jpe?g|png|gif|webp)$").containsMatchIn(cand)) { coverName = cand; break }
    }
    if (coverName == null) {
      for (im in Regex("(?i)<item\\b[^>]*media-type=[\"']image/(jpe?g|png|gif|webp)[\"'][^>]*/?>").findAll(opf)) {
        val href = Regex("href\\s*=\\s*[\"']([^\"']+)[\"']").find(im.value) ?: continue
        val target = resolveRel(rootPath, decodeXmlEntities(href.groupValues[1]))
        if (target != null && z.getEntry(target) != null) { coverName = target; break }
      }
    }
    coverName?.let { rec.cover = z.readEntry(it, 30L * 1024 * 1024) }
  }
  return rec
}

/* ---------- MOBI / AZW3 ---------- */

fun extractMobi(file: File): Extraction {
  val rec = Extraction("mobi")
  if (file.length() > 512L * 1024 * 1024) return rec.fail("too_large")
  val buf = file.readBytes()
  val book = MobiFile.parse(buf) ?: return rec.fail("not_mobi")
  if (book.fileVersion >= 8) rec.format = "azw3"
  rec.drm = book.encryption != 0
  val exth = book.exth()
  val title = book.fullName() ?: exth[503]?.firstOrNull() ?: ""
  if (title.isNotEmpty()) rec.title = cleanString(title)
  exth[100]?.firstOrNull()?.let { rec.addAuthorsFrom(it) }
  exth[101]?.firstOrNull()?.let { rec.publisher = cleanString(it) }
  exth[103]?.firstOrNull()?.let { rec.description = capText(htmlToPlainText(decodeXmlEntities(it)), DESCRIPTION_RAW_CAP) }
  exth[104]?.firstOrNull()?.let { rec.pushIdentifier(it) }
  exth[105]?.forEach { rec.addSubject(cleanString(it)) }
  exth[106]?.firstOrNull()?.let { d ->
    rec.pubDate = normalizePartialDate(d.take(10)).ifEmpty { if (Regex("(19|20)\\d{2}").containsMatchIn(d)) d.take(10) else "" }
  }
  exth[524]?.firstOrNull()?.let { rec.language = cleanString(it).lowercase(Locale.ROOT) }
  rec.cover = book.coverImage(exth[201]?.firstOrNull()?.toLongOrNull(), exth[202]?.firstOrNull()?.toLongOrNull())
  return rec
}

/* ---------- FB2 ---------- */

private fun tagTexts(xml: String, name: String, max: Int = 50): List<String> =
  Regex("(?i)<(?:[\\w-]+:)?$name(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[\\w-]+:)?$name\\s*>").findAll(xml).take(max).map { it.groupValues[1] }.toList()

fun extractFb2(file: File): Extraction {
  val rec = Extraction("fb2")
  if (file.length() > 256L * 1024 * 1024) return rec.fail("too_large")
  val xml = smartDecode(file.readBytes())
  if (!Regex("(?i)<FictionBook[\\s>]").containsMatchIn(xml.take(4096))) return rec.fail("not_fb2")
  val descEnd = xml.indexOf("</description>").let { if (it < 0) minOf(xml.length, 256 * 1024) else it }
  val head = xml.substring(0, descEnd)
  fun one(list: List<String>) = list.firstOrNull()?.let { cleanString(decodeXmlEntities(stripTags(it))) } ?: ""
  one(tagTexts(head, "book-title", 1)).let { if (it.isNotEmpty()) rec.title = it }
  val titleInfo = Regex("(?i)<title-info[\\s>][\\s\\S]*?</title-info\\s*>").find(head)?.value ?: head
  for (block in Regex("(?i)<author>([\\s\\S]{0,2048}?)</author>").findAll(titleInfo).take(64)) {
    val b = block.groupValues[1]
    fun field(n: String) = one(listOfNotNull(Regex("(?i)<$n>([^<]*)</$n>").find(b)?.groupValues?.get(1)))
    val last = field("last-name")
    var name = if (last.isNotEmpty()) last + ", " + listOf(field("first-name"), field("middle-name")).filter { it.isNotEmpty() }.joinToString(" ") else field("nickname")
    name = name.trim().removeSuffix(",")
    if (name.isEmpty() || isJunkAuthor(name)) continue
    rec.authors += Person(name, "aut", null, authorSortName(name))
  }
  tagTexts(titleInfo, "annotation", 1).firstOrNull()?.let { rec.description = capText(htmlToPlainText(decodeXmlEntities(it)), DESCRIPTION_RAW_CAP) }
  for (g in tagTexts(titleInfo, "genre")) rec.addSubject(cleanString(decodeXmlEntities(g)))
  one(tagTexts(titleInfo, "lang", 1)).let { if (it.isNotEmpty()) rec.language = it.lowercase(Locale.ROOT) }
  Regex("(?i)<sequence\\s+[^>]*>").find(head)?.let { seq ->
    val name = Regex("(?i)name\\s*=\\s*[\"']([^\"']+)[\"']").find(seq.value)?.groupValues?.get(1)
    val num = Regex("(?i)number\\s*=\\s*[\"']([^\"']*)[\"']").find(seq.value)?.groupValues?.get(1)
    if (!name.isNullOrBlank()) {
      val n = num?.let { seriesIndexNum(it) }
      rec.series += Series(decodeXmlEntities(name).trim(), n, if (n == null) num else null)
    }
  }
  val pubIdx = head.indexOf("<publish-info")
  if (pubIdx >= 0) {
    val block = head.substring(pubIdx, minOf(pubIdx + 8192, head.length))
    Regex("(?i)<publisher[^>]*>([^<]{0,512}?)<\\s*/\\s*publisher>").find(block)?.let { rec.publisher = cleanString(decodeXmlEntities(it.groupValues[1])) }
    val chosen = Regex("(?i)<year[^>]*>([^<]{0,64}?)<\\s*/\\s*year>").find(block)?.groupValues?.get(1)
      ?: Regex("(?i)<date[^>]*>([^<]{0,64}?)<\\s*/\\s*date>").find(block)?.groupValues?.get(1) ?: ""
    Regex("(19|20)\\d{2}").find(chosen)?.let { rec.pubDate = it.value + "-01-01" }
  }
  Regex("(?i)<coverpage>[\\s\\S]{0,1024}?<image\\s+[^>]*href=[\"']#([^\"']+)[\"']").find(head)?.let { m ->
    val id = Regex.escape(m.groupValues[1])
    Regex("(?i)<binary\\s+[^>]*id=[\"']$id[\"'][^>]*>([\\s\\S]*?)</binary>").find(xml)?.let { bin ->
      rec.cover = runCatching { java.util.Base64.getMimeDecoder().decode(bin.groupValues[1].trim()) }.getOrNull()
    }
  }
  return rec
}

/* ---------- comics (CBZ / CBT) ---------- */

private val PAGE_EXT = Regex("(?i)\\.(jpe?g|png|gif|webp|bmp|avif)$")

fun safeEntryName(name: String): Boolean =
  name.isNotEmpty() && '\\' !in name && !name.startsWith("/") && !Regex("^[A-Za-z]:").containsMatchIn(name) &&
    '\u0000' !in name && name.split('/').none { it == ".." }

private fun isPageName(name: String): Boolean {
  if (!safeEntryName(name) || name.endsWith("/")) return false
  val base = name.substringAfterLast('/')
  if (base.startsWith("._") || name.split('/').any { it == "__MACOSX" }) return false
  return PAGE_EXT.containsMatchIn(base)
}

/** Random access to the pages of a CBZ or CBT, naturally sorted (comicarchive.js). */
class ComicArchive private constructor(private val file: File, private val zip: ZipFile?, private val tar: Map<String, Tar.Entry>?) : AutoCloseable {
  val pages: List<String> = (zip?.entries()?.asSequence()?.map { it.name } ?: tar!!.keys.asSequence())
    .filter { isPageName(it) }.sortedWith { a, b -> naturalCompare(a, b) }.take(2000).toList()

  fun read(name: String, cap: Long = 64L * 1024 * 1024): ByteArray? =
    if (zip != null) zip.readEntry(name, cap) else tar!![name]?.let { e -> if (e.size > cap) null else Tar.read(file, e) }

  fun readNamed(name: String, cap: Long): ByteArray? {
    val key = (zip?.entries()?.asSequence()?.map { it.name } ?: tar!!.keys.asSequence())
      .firstOrNull { it.substringAfterLast('/').equals(name, true) && safeEntryName(it) } ?: return null
    return read(key, cap)
  }

  override fun close() { zip?.close() }

  companion object {
    fun open(file: File): ComicArchive {
      val head = ByteArray(4)
      file.inputStream().use { it.read(head) }
      return if (head[0] == 'P'.code.toByte() && head[1] == 'K'.code.toByte()) ComicArchive(file, ZipFile(file), null)
      else ComicArchive(file, null, Tar.index(file))
    }
  }
}

fun extractComic(file: File): Extraction {
  val rec = Extraction("comic")
  ComicArchive.open(file).use { c ->
    if (c.pages.isEmpty()) return rec.fail("no_pages")
    rec.pageCount = c.pages.size
    c.readNamed("ComicInfo.xml", 1024 * 1024)?.let { bytes ->
      val xml = smartDecode(bytes)
      fun f(n: String) = tagTexts(xml, n, 1).firstOrNull()?.let { cleanString(decodeXmlEntities(stripTags(it))) } ?: ""
      val series = f("Series")
      val number = f("Number")
      rec.title = f("Title").ifEmpty { if (series.isNotEmpty()) series + (if (number.isNotEmpty()) " #$number" else "") else "" }
      if (series.isNotEmpty()) {
        val n = seriesIndexNum(number)
        rec.series += Series(series, n, if (n == null && number.isNotEmpty()) number else null)
      }
      for (part in f("Writer").split(',')) if (part.isNotBlank()) rec.addAuthorsFrom(part)
      for ((tag, role) in listOf("Penciller" to "art", "Inker" to "ink", "Colorist" to "clr", "Letterer" to "ltr", "CoverArtist" to "cov")) {
        for (part in f(tag).split(',')) if (part.isNotBlank()) rec.addAuthorsFrom(part, role, rec.contributors)
      }
      rec.publisher = f("Publisher")
      val y = f("Year")
      if (y.isNotEmpty()) rec.pubDate = normalizePartialDate(listOf(y, f("Month"), f("Day")).filter { it.isNotEmpty() }.joinToString("-") { it.padStart(2, '0') })
      rec.description = capText(f("Summary"), DESCRIPTION_RAW_CAP)
      rec.language = f("LanguageISO").lowercase(Locale.ROOT)
    }
    rec.cover = c.read(c.pages.first(), 30L * 1024 * 1024)
  }
  return rec
}

/* ---------- DOCX ---------- */

fun extractDocx(file: File): Extraction {
  val rec = Extraction("text")
  ZipFile(file).use { z ->
    z.readEntry("docProps/core.xml", 1024 * 1024)?.let { bytes ->
      val xml = smartDecode(bytes)
      fun f(n: String) = tagTexts(xml, n, 1).firstOrNull()?.let { cleanString(decodeXmlEntities(stripTags(it))) } ?: ""
      rec.title = f("title")
      f("creator").let { if (it.isNotEmpty()) rec.addAuthorsFrom(it) }
      rec.description = capText(f("description"), DESCRIPTION_RAW_CAP)
      f("subject").let { rec.addSubject(it) }
      for (k in f("keywords").split(Regex("\\s*[,;]\\s*"))) rec.addSubject(cleanString(k))
      rec.language = f("language").lowercase(Locale.ROOT)
      rec.pubDate = normalizePartialDate(f("created").take(10))
    }
    rec.cover = z.readEntry("docProps/thumbnail.jpeg", 8L * 1024 * 1024) ?: z.readEntry("docProps/thumbnail.png", 8L * 1024 * 1024)
  }
  return rec
}

/* ---------- PDF (Info dictionary + XMP; pages come from PdfRenderer) ---------- */

fun extractPdf(file: File): Extraction {
  val rec = Extraction("pdf")
  val info = PdfInfo.read(file)
  val title = info["Title"].orEmpty()
  if (title.isNotEmpty()) rec.title = title
  info["Author"]?.let { rec.addAuthorsFrom(it) }
  info["Subject"]?.let { rec.description = capText(it, DESCRIPTION_RAW_CAP) }
  info["Keywords"]?.split(Regex("\\s*[,;]\\s*"))?.forEach { rec.addSubject(cleanString(it)) }
  info["Language"]?.let { rec.language = it.lowercase(Locale.ROOT) }
  info["CreationDate"]?.let { d ->
    Regex("^(?:D:)?(\\d{4})(\\d{2})?(\\d{2})?").find(d)?.let { m ->
      rec.pubDate = normalizePartialDate(listOf(m.groupValues[1], m.groupValues[2], m.groupValues[3]).filter { it.isNotEmpty() }.joinToString("-"))
    }
  }
  rec.pageCount = Covers.pdfPageCount(file)
  if (rec.pageCount == null) rec.fail("pdf_unreadable")
  return rec
}

/** Reads the classic-xref Info dictionary and an uncompressed XMP packet. Compressed object streams are not parsed. */
object PdfInfo {
  fun read(file: File): Map<String, String> {
    val out = HashMap<String, String>()
    runCatching {
      RandomAccessFile(file, "r").use { raf ->
        val len = raf.length()
        val tailLen = minOf(len, 1024L * 1024).toInt()
        val tail = ByteArray(tailLen)
        raf.seek(len - tailLen); raf.readFully(tail)
        val tailText = String(tail, Charsets.ISO_8859_1)
        val ref = Regex("/Info\\s+(\\d+)\\s+(\\d+)\\s+R").findAll(tailText).lastOrNull()
        if (ref != null) {
          val num = ref.groupValues[1]
          val dict = findObject(raf, len, tailText, num)
          if (dict != null) {
            for (key in listOf("Title", "Author", "Subject", "Keywords", "CreationDate", "Language")) {
              pdfString(dict, key)?.let { v -> cleanString(v).takeIf { it.isNotEmpty() }?.let { out[key] = it } }
            }
          }
        }
        if (out["Title"] == null || out["Author"] == null) {
          val headLen = minOf(len, 1024L * 1024).toInt()
          val head = ByteArray(headLen)
          raf.seek(0); raf.readFully(head)
          for (chunk in listOf(String(head, Charsets.UTF_8), String(tail, Charsets.UTF_8))) {
            val xmp = Regex("<x:xmpmeta[\\s\\S]*?</x:xmpmeta>").find(chunk)?.value ?: continue
            fun alt(tag: String) = Regex("<dc:$tag>[\\s\\S]*?<rdf:li[^>]*>([\\s\\S]*?)</rdf:li>").find(xmp)?.groupValues?.get(1)
              ?.let { cleanString(decodeXmlEntities(it)) }?.takeIf { it.isNotEmpty() }
            if (out["Title"] == null) alt("title")?.let { out["Title"] = it }
            if (out["Author"] == null) alt("creator")?.let { out["Author"] = it }
            if (out["Subject"] == null) alt("description")?.let { out["Subject"] = it }
            break
          }
        }
      }
    }
    return out
  }

  private fun findObject(raf: RandomAccessFile, len: Long, tailText: String, num: String): String? {
    val objRe = Regex("(?<![0-9])$num\\s+\\d+\\s+obj([\\s\\S]{0,8192}?)endobj")
    objRe.find(tailText)?.let { return it.groupValues[1] }
    val startxref = Regex("startxref\\s+(\\d+)").findAll(tailText).lastOrNull()?.groupValues?.get(1)?.toLongOrNull() ?: return null
    if (startxref !in 0 until len) return null
    val xref = ByteArray(minOf(len - startxref, 256L * 1024).toInt())
    raf.seek(startxref); raf.readFully(xref)
    val text = String(xref, Charsets.ISO_8859_1)
    if (!text.startsWith("xref")) return null
    val target = num.toLong()
    for (sec in Regex("(\\d+)\\s+(\\d+)\\s*[\\r\\n]+").findAll(text)) {
      val first = sec.groupValues[1].toLong()
      val count = sec.groupValues[2].toLong()
      if (target < first || target >= first + count) continue
      val entryStart = sec.range.last + 1 + ((target - first) * 20).toInt()
      if (entryStart + 18 > text.length) return null
      val offset = text.substring(entryStart, entryStart + 10).trim().toLongOrNull() ?: return null
      if (offset !in 0 until len) return null
      val obj = ByteArray(minOf(len - offset, 16L * 1024).toInt())
      raf.seek(offset); raf.readFully(obj)
      return objRe.find(String(obj, Charsets.ISO_8859_1))?.groupValues?.get(1)
    }
    return null
  }

  /** A literal "(...)" or hex "<...>" string value, decoded from PDFDocEncoding or UTF-16BE. */
  private fun pdfString(dict: String, key: String): String? {
    val at = Regex("/$key\\s*([(<])").find(dict) ?: return null
    val start = at.range.last
    val bytes = java.io.ByteArrayOutputStream()
    if (dict[start] == '<') {
      val end = dict.indexOf('>', start)
      if (end < 0) return null
      val hex = dict.substring(start + 1, end).filter { it.isLetterOrDigit() }.let { if (it.length % 2 == 1) it + "0" else it }
      for (i in hex.indices step 2) bytes.write(hex.substring(i, i + 2).toInt(16))
    } else {
      var depth = 0
      var i = start + 1
      while (i < dict.length) {
        val c = dict[i]
        if (c == '\\' && i + 1 < dict.length) {
          val n = dict[i + 1]
          when (n) {
            'n' -> bytes.write('\n'.code); 'r' -> bytes.write('\r'.code); 't' -> bytes.write('\t'.code)
            'b' -> bytes.write(8); 'f' -> bytes.write(12)
            in '0'..'7' -> {
              var j = i + 1
              var v = 0
              while (j < dict.length && j < i + 4 && dict[j] in '0'..'7') { v = v * 8 + (dict[j] - '0'); j++ }
              bytes.write(v and 0xFF); i = j; continue
            }
            '\r', '\n' -> {}
            else -> bytes.write(n.code)
          }
          i += 2; continue
        }
        if (c == '(') depth++
        if (c == ')') { if (depth == 0) break; depth-- }
        bytes.write(c.code and 0xFF)
        i++
      }
    }
    val b = bytes.toByteArray()
    return if (b.size >= 2 && b[0] == 0xFE.toByte() && b[1] == 0xFF.toByte()) String(b, 2, b.size - 2, Charsets.UTF_16BE)
    else if (b.size >= 3 && b[0] == 0xEF.toByte() && b[1] == 0xBB.toByte() && b[2] == 0xBF.toByte()) String(b, 3, b.size - 3, Charsets.UTF_8)
    else String(b, Charsets.ISO_8859_1)
  }
}
