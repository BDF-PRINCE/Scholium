package com.scholium.app.backup

import android.content.Context
import android.net.Uri
import android.os.StatFs
import android.provider.OpenableColumns
import com.scholium.app.data.Db
import com.scholium.app.data.MergeResult
import com.scholium.app.importer.IMPORT_EXTENSIONS
import com.scholium.app.importer.Library
import com.scholium.app.importer.safeEntryName
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.zip.ZipEntry
import java.util.zip.ZipInputStream
import java.util.zip.ZipOutputStream

/* Port of src/backup/{export,import,reset}.js and src/core/backup.js. Same archive layout, so
   backups move between the desktop and Android apps in both directions. */

data class BackupProgress(val phase: String, val stage: String, val done: Int, val total: Int)

class StagedBackup(val dir: File, val manifest: JSONObject) {
  val counts: JSONObject get() = manifest.optJSONObject("counts") ?: JSONObject()
}

private const val BACKUP_VERSION = 2
private const val DB_ENTRY = "database/scholium.db"
private const val MAX_DB_BYTES = 1024L * 1024 * 1024
private const val MAX_ENTRIES = 500_000
private val HASH_RE = Regex("^[0-9a-f]{64}$")
private val COVER_NAME_RE = Regex("(?i)^[A-Za-z0-9_.-]{1,120}\\.(?:jpe?g|png|webp|gif|avif)$")
private val COVER_FILE_NAME = Regex("(?i)^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\\.(?:jpe?g|png|webp|gif|avif)$")
val BACKGROUND_NAME_RE = Regex("(?i)^[0-9a-f]{64}(?:\\.json|\\.poster\\.jpg|\\.thumb\\.jpg|\\.(?:jpe?g|png|webp|gif|avif|mp4|webm|mov|mkv))$")
private val SQLITE_HEADER = "SQLite format 3\u0000".toByteArray(Charsets.ISO_8859_1)

class Backup(private val context: Context, private val library: Library, private val backgroundsDir: File, private val appVersion: String) {
  private val db: Db get() = library.db

  private fun isoNow(): String = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US).apply { timeZone = TimeZone.getTimeZone("UTC") }.format(Date())

  private fun sha256(f: File): String {
    val md = MessageDigest.getInstance("SHA-256")
    f.inputStream().use { ins -> val b = ByteArray(1 shl 20); while (true) { val n = ins.read(b); if (n < 0) break; md.update(b, 0, n) } }
    return md.digest().joinToString("") { "%02x".format(it) }
  }

  /* ---------- export ---------- */

  fun export(out: OutputStream, onProgress: (BackupProgress) -> Unit) {
    onProgress(BackupProgress("export", "preparing", 0, 0))
    val books = db.getBooks()
    data class Entry(val name: String, val source: File)
    val bookEntries = LinkedHashMap<String, Entry>()
    val manifestBooks = JSONArray()
    var missing = 0
    for (b in books) {
      val f = File(b.path)
      if (!f.isFile) { missing++; continue }
      val hash = b.contentHash?.takeIf { HASH_RE.matches(it) } ?: sha256(f)
      val ext = f.name.substringAfterLast('.', "").lowercase(Locale.ROOT).let { if (Regex("^[a-z0-9]{1,10}$").matches(it)) ".$it" else "" }
      val entry = bookEntries.getOrPut(hash) { Entry("books/$hash$ext", f) }
      manifestBooks.put(JSONObject().put("id", b.id).put("hash", hash).put("name", entry.name).put("title", b.title ?: "").put("format", b.format).put("size", f.length()))
    }
    val covers = library.coversDir.listFiles()?.filter { it.isFile && COVER_NAME_RE.matches(it.name) }?.sortedBy { it.name }.orEmpty()
    val backgrounds = backgroundsDir.listFiles()?.filter { it.isFile && BACKGROUND_NAME_RE.matches(it.name) }?.sortedBy { it.name }.orEmpty()
    val annotations = db.getAllAnnotations()
    val counts = JSONObject()
      .put("books", books.size).put("bookFiles", bookEntries.size).put("bookRecords", books.size).put("missingBooks", missing)
      .put("covers", covers.size).put("backgrounds", backgrounds.count { !Regex("(?i)\\.(json|poster\\.jpg|thumb\\.jpg)$").containsMatchIn(it.name) })
      .put("backgroundFiles", backgrounds.size).put("shelves", db.getShelfs().size).put("quotes", db.getAllQuotes().size)
      .put("annotations", annotations.size).put("highlights", annotations.count { it.type == "highlight" })
      .put("notes", annotations.count { it.type == "note" }).put("favourites", books.count { it.favourite })
      .put("settings", db.getAllSettings().size)
    val manifest = JSONObject().put("app", "scholium").put("appVersion", appVersion).put("backupVersion", BACKUP_VERSION)
      .put("exportedAt", isoNow()).put("counts", counts).put("books", manifestBooks)

    val snapshot = File(library.tmpDir, "export-" + UUID.randomUUID() + ".db")
    try {
      db.exportSnapshot(snapshot)
      val total = 2 + covers.size + backgrounds.size + bookEntries.size
      var done = 0
      var last = 0L
      fun tick() {
        done++
        val now = System.currentTimeMillis()
        if (now - last >= 100 || done == total) { last = now; onProgress(BackupProgress("export", "writing", done, total)) }
      }
      ZipOutputStream(out.buffered(1 shl 16)).use { zip ->
        zip.setLevel(6)
        fun add(name: String, f: File) {
          zip.putNextEntry(ZipEntry(name).apply { time = f.lastModified() })
          f.inputStream().use { it.copyTo(zip, 1 shl 16) }
          zip.closeEntry()
          tick()
        }
        add(DB_ENTRY, snapshot)
        covers.forEach { add("covers/${it.name}", it) }
        backgrounds.forEach { add("backgrounds/${it.name}", it) }
        bookEntries.values.forEach { if (it.source.isFile) add(it.name, it.source) }
        zip.putNextEntry(ZipEntry("manifest.json"))
        zip.write(manifest.toString(2).toByteArray(Charsets.UTF_8))
        zip.closeEntry()
        tick()
      }
    } finally {
      snapshot.delete()
    }
  }

  /* ---------- import: stage, confirm, apply ---------- */

  /** Extracts a backup into imports-tmp with every entry checked; nothing live changes yet. */
  fun stage(uri: Uri, onProgress: (BackupProgress) -> Unit): StagedBackup {
    val size = context.contentResolver.query(uri, arrayOf(OpenableColumns.SIZE), null, null, null)?.use { c ->
      if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else null
    }
    val free = StatFs(library.root.path).availableBytes
    if (size != null && free < size * 2 + 200L * 1024 * 1024) {
      throw IOException("Not enough storage to restore this backup: it needs about ${formatBytes(size * 2)}, and ${formatBytes(free)} is free.")
    }
    val dir = File(library.tmpDir, "restore-" + UUID.randomUUID().toString().replace("-", "").take(16))
    dir.mkdirs()
    try {
      var entries = 0
      val input: InputStream = context.contentResolver.openInputStream(uri) ?: throw IOException("Cannot open the backup file")
      ZipInputStream(input.buffered(1 shl 16)).use { zip ->
        while (true) {
          val e = zip.nextEntry ?: break
          if (++entries > MAX_ENTRIES) throw IOException("Backup has too many entries")
          val name = e.name
          if (e.isDirectory || !safeEntryName(name)) continue
          val base = name.substringAfterLast('/')
          val (target, cap) = when {
            name == "manifest.json" -> File(dir, "manifest.json") to 64L * 1024 * 1024
            name == DB_ENTRY -> File(dir, "scholium.db") to MAX_DB_BYTES
            name.startsWith("books/") && base.substringAfterLast('.', "").lowercase(Locale.ROOT) in IMPORT_EXTENSIONS + "hwp" + "mhtml" ->
              File(dir, "books/$base") to 8L * 1024 * 1024 * 1024
            name.startsWith("covers/") && COVER_NAME_RE.matches(base) -> File(dir, "covers/$base") to 32L * 1024 * 1024
            name.startsWith("backgrounds/") && BACKGROUND_NAME_RE.matches(base) -> File(dir, "backgrounds/$base") to 256L * 1024 * 1024
            else -> continue
          }
          target.parentFile?.mkdirs()
          var written = 0L
          target.outputStream().use { out ->
            val buf = ByteArray(1 shl 16)
            while (true) {
              val n = zip.read(buf)
              if (n < 0) break
              written += n
              if (written > cap) throw IOException("Backup entry is too large: ${base.take(160)}")
              out.write(buf, 0, n)
            }
          }
          if (entries % 10 == 0) onProgress(BackupProgress("import", "extracting", entries, 0))
        }
      }
      val manifestFile = File(dir, "manifest.json")
      if (!manifestFile.isFile) throw IOException("This file is not a Scholium backup")
      val manifest = parseManifest(manifestFile.readText())
      val dbFile = File(dir, "scholium.db")
      if (!dbFile.isFile || !dbFile.inputStream().use { s -> ByteArray(16).also { s.read(it) } }.contentEquals(SQLITE_HEADER)) {
        throw IOException("Backup database is missing or corrupted")
      }
      return StagedBackup(dir, manifest)
    } catch (e: Exception) {
      dir.deleteRecursively()
      throw e
    }
  }

  private fun parseManifest(text: String): JSONObject {
    val m = runCatching { JSONObject(text) }.getOrNull() ?: throw IOException("Backup manifest is invalid or corrupted")
    if (m.has("app") && m.optString("app") != "scholium") throw IOException("Not a Scholium backup")
    val version = m.optInt("backupVersion", 1)
    if (version < 1) throw IOException("Backup manifest is invalid or corrupted")
    if (version > BACKUP_VERSION) {
      throw IOException("Backup format $version is newer than this version of Scholium supports ($BACKUP_VERSION). Update Scholium and try again.")
    }
    return m
  }

  /** hash -> staged book file; hash-named entries as exported, anything else hashed. */
  private fun stagedBooks(dir: File): Map<String, File> =
    File(dir, "books").listFiles()?.filter { it.isFile }?.associateBy { f ->
      f.name.substringBefore('.').takeIf { HASH_RE.matches(it) } ?: sha256(f)
    }.orEmpty()

  fun discard(staged: StagedBackup) { staged.dir.deleteRecursively() }

  /** Applies a staged backup; returns (relinked rows, merge counts when merging). */
  fun apply(staged: StagedBackup, mode: String, onProgress: (BackupProgress) -> Unit): Pair<Int, MergeResult?> {
    require(mode == "replace" || mode == "merge") { "Unknown import mode" }
    try {
      onProgress(BackupProgress("import", "applying", 0, 1))
      val books = stagedBooks(staged.dir)
      val manifestHashes = HashMap<String, String>()
      staged.manifest.optJSONArray("books")?.let { arr ->
        for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { b -> if (HASH_RE.matches(b.optString("hash"))) manifestHashes[b.optString("id")] = b.optString("hash") } }
      val merged = if (mode == "replace") replace(staged.dir) else merge(staged.dir)
      db.clearImportJournal()
      val relinked = relinkBooks(books, manifestHashes) + relinkCovers()
      onProgress(BackupProgress("import", "done", 1, 1))
      return relinked to merged
    } finally {
      staged.dir.deleteRecursively()
    }
  }

  private fun replace(stagingDir: File): MergeResult? {
    val old = File(library.tmpDir, "previous-" + UUID.randomUUID().toString().take(8))
    old.mkdirs()
    val dirs = listOf(library.booksDir, library.coversDir, backgroundsDir)
    val movedIn = HashSet<File>()
    try {
      for (live in dirs) {
        if (live.exists() && !live.renameTo(File(old, live.name))) throw IOException("Could not move ${live.name} aside")
        val staged = File(stagingDir, live.name)
        if (staged.exists()) { if (!staged.renameTo(live)) throw IOException("Could not move ${live.name} into place"); movedIn += live }
        live.mkdirs()
      }
      db.replaceWith(File(stagingDir, "scholium.db"), File(old, "scholium.db"))
      return null
    } catch (e: Exception) {
      for (live in dirs) {
        val prev = File(old, live.name)
        if (prev.exists()) { live.deleteRecursively(); prev.renameTo(live) } else if (live in movedIn) live.deleteRecursively()
        live.mkdirs()
      }
      throw e
    } finally {
      old.deleteRecursively()
    }
  }

  private fun merge(stagingDir: File): MergeResult {
    val created = ArrayList<File>()
    try {
      for (live in listOf(library.booksDir, library.coversDir, backgroundsDir)) {
        live.mkdirs()
        File(stagingDir, live.name).listFiles()?.forEach { f ->
          val dest = File(live, f.name)
          if (!dest.exists() && f.renameTo(dest)) created += dest
        }
      }
      return db.mergeFrom(File(stagingDir, "scholium.db"))
    } catch (e: Exception) {
      created.forEach { it.delete() }
      throw e
    }
  }

  private fun relinkBooks(files: Map<String, File>, manifestHashes: Map<String, String>): Int {
    var n = 0
    for (b in db.getBooks()) {
      val hash = b.contentHash?.takeIf { it in files } ?: manifestHashes[b.id]?.takeIf { it in files } ?: continue
      val target = File(library.booksDir, files.getValue(hash).name).path
      val updates = HashMap<String, Any?>(mapOf("path" to target, "location" to target, "managed" to 1))
      if (b.contentHash != hash) updates["content_hash"] = hash
      if (b.path == target && b.managed && b.contentHash == hash) continue
      if (db.updateBook(b.id, updates)) n++
    }
    return n
  }

  private fun relinkCovers(): Int {
    var n = 0
    for (b in db.getBooks()) {
      val names = listOfNotNull(b.coverPath?.split('/', '\\')?.last(), b.contentHash?.takeIf { HASH_RE.matches(it) }?.let { "$it.jpg" }, "${b.id}.jpg")
      val live = names.filter { COVER_FILE_NAME.matches(it) }.map { File(library.coversDir, it) }.firstOrNull { it.isFile }
      val updates = HashMap<String, Any?>()
      if (live != null) {
        if (b.coverPath != live.path) updates["cover_path"] = live.path
        if (b.coverStatus.isNullOrEmpty() || b.coverStatus == "none") updates["cover_status"] = "generated"
      } else if (b.coverPath != null) {
        updates["cover_path"] = null
        updates["cover_status"] = "none"
      }
      if (updates.isNotEmpty() && db.updateBook(b.id, updates)) n++
    }
    return n
  }

  /* ---------- factory reset (reset.js) ---------- */

  fun factoryReset(): List<String> {
    val failures = ArrayList<String>()
    for (dir in listOf(library.booksDir, library.coversDir, backgroundsDir, library.tmpDir)) {
      if (!dir.deleteRecursively()) failures += dir.name
      dir.mkdirs()
    }
    db.factoryReset()
    return failures
  }

  companion object {
    fun formatBytes(n: Long): String {
      if (n < 1024) return "$n B"
      val units = listOf("KB", "MB", "GB", "TB")
      var v = n / 1024.0
      var i = 0
      while (v >= 1024 && i < units.size - 1) { v /= 1024; i++ }
      return String.format(Locale.US, if (v >= 10) "%.0f %s" else "%.1f %s", v, units[i])
    }
  }
}
