package com.scholium.app.importer

import android.content.Context
import android.net.Uri
import android.provider.MediaStore
import android.provider.OpenableColumns
import android.util.Log
import com.scholium.app.core.AUTHOR_MAX
import com.scholium.app.core.TITLE_MAX
import com.scholium.app.core.authorSortName
import com.scholium.app.core.cleanString
import com.scholium.app.core.extensionOf
import com.scholium.app.core.titleFromFilename
import com.scholium.app.core.titleSortKey
import com.scholium.app.data.Book
import com.scholium.app.data.Db
import com.scholium.app.data.nowSeconds
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.File
import java.io.IOException
import java.security.MessageDigest
import java.util.Locale
import java.util.UUID

/** Stage labels of the desktop import UI, keyed by journal state. */
val IMPORT_STAGE_LABELS = mapOf(
  "queued" to "Queued", "hashing" to "Hashing", "parsing" to "Reading metadata", "generating_cover" to "Generating cover",
  "copying" to "Copying file", "ready" to "Imported", "duplicate" to "Already in library", "failed" to "Failed"
)

val IMPORT_EXTENSIONS = setOf("epub", "pdf", "txt", "mobi", "azw3", "azw", "htm", "html", "xml", "xhtml", "docx", "md", "fb2", "cbz", "cbt")

data class ImportProgress(val index: Int, val total: Int, val name: String, val state: String)
data class ImportSummary(
  val total: Int, val imported: Int, val duplicates: Int, val failed: Int, val covers: Int, val placeholders: Int,
  val rejected: List<String>, val failures: List<Pair<String, String>>, val lastBookId: String?,
)

/** utils/metadata.getFormat: the reader is chosen from the extension. */
fun formatForExtension(ext: String): String = when (ext.lowercase(Locale.ROOT)) {
  "epub" -> "epub"
  "mobi", "azw" -> "mobi"
  "azw3" -> "azw3"
  "fb2" -> "fb2"
  "pdf" -> "pdf"
  "cbz", "cbt" -> "comic"
  else -> "text"
}

private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }

class Library(private val context: Context, val db: Db) {
  val root: File = context.filesDir
  val booksDir = File(root, "books")
  val coversDir = File(root, "covers")
  val tmpDir = File(root, "imports-tmp")
  private val ops = kotlinx.coroutines.sync.Mutex()

  init {
    listOf(booksDir, coversDir, tmpDir).forEach { it.mkdirs() }
  }

  /** Library operations (import, backup, reset) never overlap, like the desktop's exclusive operation lock. */
  suspend fun <T> exclusive(block: suspend () -> T): T = ops.withLock { block() }

  /** The file name a provider reports; Android 8 media-store rows can lack one but still carry the path. */
  @Suppress("DEPRECATION")
  fun displayName(uri: Uri): String {
    for (column in arrayOf(OpenableColumns.DISPLAY_NAME, MediaStore.MediaColumns.DATA)) {
      runCatching {
        context.contentResolver.query(uri, arrayOf(column), null, null, null)?.use { c ->
          if (c.moveToFirst() && !c.isNull(0)) return c.getString(0).substringAfterLast('/')
        }
      }
    }
    return uri.lastPathSegment?.substringAfterLast('/') ?: "book"
  }

  suspend fun importUris(uris: List<Uri>, onProgress: (ImportProgress) -> Unit): ImportSummary = exclusive {
    withContext(Dispatchers.IO) { runImport(uris.take(5000), onProgress) }
  }

  private class Outcome(val state: String, val bookId: String? = null, val cover: Boolean = false, val error: String? = null)

  private suspend fun runImport(uris: List<Uri>, onProgress: (ImportProgress) -> Unit): ImportSummary = coroutineScope {
    val rejected = ArrayList<String>()
    val accepted = ArrayList<Pair<Uri, String>>()
    for (uri in uris) {
      val name = displayName(uri)
      if (extensionOf(name) in IMPORT_EXTENSIONS) accepted += uri to name else rejected += name
    }
    val gate = Semaphore(2)
    val results = accepted.mapIndexed { i, (uri, name) ->
        async {
          gate.withPermit {
            ensureActive()
            val outcome = try {
              importOne(uri, name) { state -> onProgress(ImportProgress(i, accepted.size, name, state)) }
            } catch (e: Exception) {
              Log.e("Scholium", "import failed: $name", e)
              Outcome("failed", error = e.message ?: e.javaClass.simpleName)
            }
            onProgress(ImportProgress(i, accepted.size, name, outcome.state))
            name to outcome
          }
        }
      }.awaitAll()
    val imported = results.filter { it.second.state == "ready" }
    ImportSummary(
      total = accepted.size,
      imported = imported.size,
      duplicates = results.count { it.second.state == "duplicate" },
      failed = results.count { it.second.state == "failed" },
      covers = imported.count { it.second.cover },
      placeholders = imported.count { !it.second.cover },
      rejected = rejected,
      failures = results.filter { it.second.state == "failed" }.map { it.first to (it.second.error ?: "Unknown error") },
      lastBookId = results.lastOrNull { it.second.bookId != null }?.second?.bookId,
    )
  }

  private suspend fun importOne(uri: Uri, name: String, stage: (String) -> Unit): Outcome {
    val ext = extensionOf(name)
    val importId = db.addImport(name)
    fun set(state: String) { db.updateImport(importId, state = state); stage(state) }
    val tmp = File(tmpDir, UUID.randomUUID().toString() + ".part")
    try {
      set("hashing")
      var hash = ""
      var attempt = 0
      while (true) {
        try {
          hash = copyHashing(uri, tmp)
          break
        } catch (e: IOException) {
          if (++attempt >= 3) throw e
          db.updateImport(importId, attempts = attempt)
          delay(200L shl (attempt - 1))
        }
      }
      db.updateImport(importId, hash = hash)

      db.getBookByHash(hash)?.let { existing ->
        repairManagedCopy(existing, tmp)
        db.updateImport(importId, state = "duplicate", bookId = existing.id)
        return Outcome("duplicate", existing.id)
      }

      set("parsing")
      val x = extractMetadata(tmp, ext)

      set("generating_cover")
      val coverFile = File(coversDir, "$hash.jpg")
      val coverBytes = x.cover?.let { runCatching { Covers.normalize(it) }.getOrNull() }
        ?: if (formatForExtension(ext) == "pdf") Covers.renderPdfCover(tmp) else null
      x.cover = null
      val hasCover = coverBytes != null && writeAtomic(coverFile, coverBytes) && Covers.isValidImage(coverFile)
      if (!hasCover) coverFile.delete()

      set("copying")
      val dest = File(booksDir, hash + (if (ext.isNotEmpty()) ".$ext" else ""))
      if (dest.exists() && dest.length() == tmp.length()) tmp.delete() else if (!tmp.renameTo(dest)) throw IOException("Could not store the book file")

      val titleFallback = titleFromFilename(name)
      val title = x.title.ifEmpty { titleFallback }
      val author = x.authors.firstOrNull()?.name ?: ""
      val bookId = "book_" + UUID.randomUUID()
      val inserted = db.tx {
        val added = db.addBook(
          mapOf(
            "id" to bookId, "path" to dest.path, "format" to formatForExtension(ext), "title" to title, "author" to author,
            "cover_path" to (if (hasCover) coverFile.path else null), "cover_status" to (if (hasCover) "generated" else "placeholder"),
            "content_hash" to hash, "file_size" to dest.length(), "managed" to 1, "original_path" to name,
            "metadata_source" to (if (x.title.isEmpty()) "filename" else if (ext == "epub") "epub-opf" else "embedded"),
            "date_added" to nowSeconds(), "location" to dest.path,
          )
        )
        if (added) {
          if (x.parseStatus == "error") db.markExtractError(bookId, x.errorReason)
          else db.writeExtractedResult(bookId, x, fingerprint(dest), dest.length(), dest.lastModified() * 1_000_000)
        }
        added
      }
      if (!inserted) {
        // The same file twice in one batch: the other copy's row won the unique content hash
        val existing = db.getBookByHash(hash)
        db.updateImport(importId, state = "duplicate", bookId = existing?.id)
        stage("duplicate")
        return Outcome("duplicate", existing?.id)
      }
      db.updateImport(importId, state = "ready", bookId = bookId, dest = dest.path)
      stage("ready")
      return Outcome("ready", bookId, hasCover)
    } catch (e: Exception) {
      db.updateImport(importId, state = "failed", error = e.message ?: e.javaClass.simpleName)
      throw e
    } finally {
      tmp.delete()
    }
  }

  private fun copyHashing(uri: Uri, dest: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    val input = context.contentResolver.openInputStream(uri) ?: throw IOException("Cannot open the file")
    input.use { ins ->
      dest.outputStream().use { out ->
        val buf = ByteArray(1 shl 20)
        while (true) {
          val n = ins.read(buf)
          if (n < 0) break
          md.update(buf, 0, n)
          out.write(buf, 0, n)
        }
        out.fd.sync()
      }
    }
    return md.digest().hex()
  }

  private fun hashFile(f: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    f.inputStream().use { ins ->
      val buf = ByteArray(1 shl 20)
      while (true) { val n = ins.read(buf); if (n < 0) break; md.update(buf, 0, n) }
    }
    return md.digest().hex()
  }

  /** 'fp1:' + sha256(first 128 KiB + last 128 KiB), first 32 hex chars. */
  private fun fingerprint(f: File): String? = runCatching {
    val chunk = 128 * 1024
    val md = MessageDigest.getInstance("SHA-256")
    java.io.RandomAccessFile(f, "r").use { raf ->
      val len = raf.length()
      val head = ByteArray(minOf(len, chunk.toLong()).toInt())
      raf.readFully(head)
      val tail = ByteArray(minOf(len, chunk.toLong()).toInt())
      raf.seek(len - tail.size); raf.readFully(tail)
      md.update(head); md.update(tail)
    }
    "fp1:" + md.digest().hex().take(32)
  }.getOrNull()

  private fun writeAtomic(target: File, bytes: ByteArray): Boolean = runCatching {
    // A unique part name: two imports of the same file write the same cover at once
    val part = File(target.path + "." + UUID.randomUUID().toString().take(8) + ".part")
    try {
      part.outputStream().use { it.write(bytes); it.fd.sync() }
      part.renameTo(target)
    } finally {
      part.delete() // no-op after a successful rename
    }
  }.getOrDefault(false)

  /** A duplicate whose managed file went missing gets the new copy (pipeline repairDuplicatePath). */
  private fun repairManagedCopy(book: Book, tmp: File) {
    if (!book.managed || File(book.path).exists()) return
    val dest = File(booksDir, (book.contentHash ?: return) + extensionOf(book.path).let { if (it.isEmpty()) "" else ".$it" })
    if (tmp.renameTo(dest)) db.updateBook(book.id, mapOf("path" to dest.path, "location" to dest.path))
  }

  /* ---------- library edits ---------- */

  fun removeBook(book: Book) {
    db.deleteBook(book.id)
    if (book.managed && book.path.startsWith(booksDir.path)) {
      // The managed copy is ours; another row may share it only through the same hash, which is unique.
      File(book.path).delete()
    }
    coverCandidates(book).forEach { it.delete() }
  }

  fun coverCandidates(book: Book): List<File> = listOfNotNull(
    book.coverPath?.let { File(coversDir, File(it).name) },
    book.contentHash?.let { File(coversDir, "$it.jpg") },
    File(coversDir, "${book.id}.jpg"),
  ).filter { it.parentFile == coversDir }

  fun deleteCover(book: Book) {
    coverCandidates(book).forEach { it.delete() }
    db.updateBook(book.id, mapOf("cover_path" to null, "cover_status" to "none"))
  }

  data class EditResult(val error: String? = null, val undo: (() -> Unit)? = null)

  private fun normalizeLabel(s: String) = cleanString(s.replace(Regex("[\\u200B-\\u200D\\u2060\\uFEFF]"), "").replace(Regex("[\\r\\n]+"), " "))

  /** bookedits.applyBookEdits: display title / author only; the file is never renamed. */
  fun applyBookEdits(book: Book, newTitle: String?, newAuthor: String?): EditResult {
    val updates = HashMap<String, Any?>()
    val meta = db.getMetadataJson(book.id)
    val originalTitle = meta?.optString("title")?.takeIf { it.isNotEmpty() && it != "null" } ?: titleFromFilename(book.originalPath)
    var title = book.title ?: ""
    var author = book.author ?: ""
    val before = Triple(book.title, book.author, listOf("title", "author").associateWith { db.getOverride(book.id, it) as? String })
    if (newTitle != null) {
      val t = normalizeLabel(newTitle)
      if (t.isEmpty()) return EditResult("title-empty")
      if (t.length > TITLE_MAX) return EditResult("title-too-long")
      title = t
      updates["title"] = t
      updates["sort_title"] = titleSortKey(t)
    }
    if (newAuthor != null) {
      val a = normalizeLabel(newAuthor)
      if (a.length > AUTHOR_MAX) return EditResult("author-too-long")
      author = a.ifEmpty { meta?.optJSONArray("authors")?.optJSONObject(0)?.optString("name") ?: "" }
      updates["author"] = author
      updates["sort_author"] = if (author.isEmpty()) null else authorSortName(author)
    }
    updates["search_index"] = "$title $author".lowercase(Locale.ROOT)
    db.tx {
      db.updateBook(book.id, updates)
      if (newTitle != null) { if (title == originalTitle) db.clearOverride(book.id, "title") else db.setOverride(book.id, "title", title) }
      if (newAuthor != null) { if (normalizeLabel(newAuthor).isEmpty()) db.clearOverride(book.id, "author") else db.setOverride(book.id, "author", author) }
    }
    return EditResult(undo = {
      db.tx {
        val t = before.first ?: ""
        val a = before.second ?: ""
        db.updateBook(book.id, mapOf("title" to before.first, "author" to before.second, "sort_title" to titleSortKey(t),
          "sort_author" to if (a.isEmpty()) null else authorSortName(a), "search_index" to "$t $a".lowercase(Locale.ROOT)))
        for ((field, value) in before.third) if (value == null) db.clearOverride(book.id, field) else db.setOverride(book.id, field, value)
      }
    })
  }

  /* ---------- startup maintenance (main.js) ---------- */

  fun maintenance() {
    runCatching { db.failUnfinishedImports() }
    val dayAgo = System.currentTimeMillis() - 24 * 3600 * 1000L
    tmpDir.listFiles()?.filter { it.isFile && it.lastModified() < dayAgo }?.forEach { it.delete() }
    // A restore cut short leaves its staging folder (a copy of a backup file the user still has).
    // previous-* folders are left alone: after a crash mid-replace they may hold the only copy of the old library.
    tmpDir.listFiles()?.filter { it.isDirectory && it.name.startsWith("restore-") && it.lastModified() < dayAgo }?.forEach { it.deleteRecursively() }
    runCatching { db.pruneOperationalData() }
    // Orphan sweep: managed copies no row points at, only once they are a day old.
    val known = db.allBookPaths()
    booksDir.listFiles()?.filter { it.isFile && it.path !in known && it.lastModified() < dayAgo }?.forEach { it.delete() }
    for (b in db.getBooksWithoutHash(200)) {
      val f = File(b.path)
      if (!f.isFile) continue
      val h = runCatching { hashFile(f) }.getOrNull() ?: continue
      if (db.getBookByHash(h) == null) db.updateBook(b.id, mapOf("content_hash" to h, "file_size" to f.length()))
    }
    for (b in db.getBooksMissingCovers(15)) {
      val f = File(b.path)
      if (!f.isFile) continue
      val bytes = runCatching { extractMetadata(f, extensionOf(f.name)).cover?.let { Covers.normalize(it) } ?: if (b.format == "pdf") Covers.renderPdfCover(f) else null }.getOrNull()
      val target = File(coversDir, (b.contentHash ?: b.id) + ".jpg")
      if (bytes != null && writeAtomic(target, bytes)) db.updateBook(b.id, mapOf("cover_path" to target.path, "cover_status" to "generated"))
      else db.updateBook(b.id, mapOf("cover_status" to "placeholder"))
    }
    for (b in db.getPendingExtractBooks(200)) {
      val f = File(b.path)
      if (!f.isFile) { db.markExtractError(b.id, "file_missing"); continue }
      val x = runCatching { extractMetadata(f, extensionOf(f.name)) }.getOrElse { Extraction(b.format).fail("exception: ${it.message}") }
      x.cover = null
      if (x.parseStatus == "error") db.markExtractError(b.id, x.errorReason) else db.writeExtractedResult(b.id, x, fingerprint(f), f.length(), f.lastModified() * 1_000_000)
    }
  }
}
