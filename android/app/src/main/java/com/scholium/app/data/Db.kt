package com.scholium.app.data

import android.content.ContentValues
import android.database.Cursor
import android.database.sqlite.SQLiteDatabase
import com.scholium.app.core.DESCRIPTION_DB_CAP
import com.scholium.app.core.bookDisplayTitle
import com.scholium.app.core.titleSortKey
import com.scholium.app.importer.Extraction
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.text.SimpleDateFormat
import java.util.Calendar
import java.util.Date
import java.util.Locale
import java.util.UUID
import kotlin.random.Random

/* Port of src/db/database.js on the platform SQLite. The schema is the desktop one, column for
   column, so a desktop backup restores here and an Android backup restores on the desktop.
   Android 8 ships SQLite 3.18: no UPSERT, so those statements are INSERT OR IGNORE + UPDATE. */

const val EXTRACTOR_VERSION = 1
private const val SCHEMA_VERSION = 3

data class Book(
  val id: String,
  val path: String,
  val format: String,
  val title: String?,
  val author: String?,
  val coverPath: String?,
  val lastOpened: Long,
  val totalTimeSpent: Long,
  val progressPercent: Double,
  val currentLocation: String?,
  val status: String,
  val favourite: Boolean,
  val dateAdded: Long,
  val contentHash: String?,
  val fileSize: Long?,
  val coverStatus: String?,
  val managed: Boolean,
  val originalPath: String?,
  val seriesName: String?,
  val seriesIndex: Double?,
  val language: String?,
  val isbn13: String?,
) {
  val displayTitle: String get() = bookDisplayTitle(title, originalPath)
}

data class Annotation(
  val id: String,
  val bookId: String,
  val text: String,
  val type: String,
  val location: String?,
  val note: String?,
  val createdAt: Long,
  val bookTitle: String? = null,
  val bookFormat: String? = null,
)

data class Quote(val id: String, val bookId: String, val text: String, val location: String?, val createdAt: Long, val bookTitle: String?)

data class Shelf(val id: String, val name: String, val bookCount: Int = 0, val books: List<Book> = emptyList())

data class DayActivity(val day: String, val seconds: Long, val label: String)

data class Stats(
  val totalBooks: Int, val totalFavourites: Int, val totalReading: Int, val totalFinished: Int,
  val totalTimeSeconds: Long, val totalQuotes: Int, val totalAnnotations: Int, val totalShelfs: Int,
)

data class MergeResult(val books: Int, val booksSkipped: Int, val shelves: Int, val quotes: Int, val annotations: Int)

private val BOOK_COLUMNS = setOf(
  "path", "format", "title", "author", "cover_path", "last_opened", "total_time_spent", "progress_percent",
  "current_location", "status", "favourite", "date_added", "search_index", "content_hash", "file_size",
  "metadata_source", "cover_status", "managed", "original_path", "location", "sort_title", "sort_author",
  "series_name", "series_index", "language", "isbn13"
)

private fun rand36(n: Int): String {
  val chars = "0123456789abcdefghijklmnopqrstuvwxyz"
  return (1..n).map { chars[Random.nextInt(36)] }.joinToString("")
}

fun newRowId(prefix: String) = prefix + System.currentTimeMillis() + "_" + rand36(9)

fun nowSeconds() = System.currentTimeMillis() / 1000

fun localDayKey(date: Date = Date()): String = SimpleDateFormat("yyyy-MM-dd", Locale.US).format(date)

private fun Cursor.str(name: String): String? = getColumnIndex(name).let { if (it < 0 || isNull(it)) null else getString(it) }
private fun Cursor.long(name: String): Long = getColumnIndex(name).let { if (it < 0 || isNull(it)) 0L else getLong(it) }
private fun Cursor.longOrNull(name: String): Long? = getColumnIndex(name).let { if (it < 0 || isNull(it)) null else getLong(it) }
private fun Cursor.dbl(name: String): Double = getColumnIndex(name).let { if (it < 0 || isNull(it)) 0.0 else getDouble(it) }
private fun Cursor.dblOrNull(name: String): Double? = getColumnIndex(name).let { if (it < 0 || isNull(it)) null else getDouble(it) }

private fun Cursor.toBook() = Book(
  id = str("id")!!,
  path = str("path") ?: "",
  format = str("format") ?: "text",
  title = str("title"),
  author = str("author"),
  coverPath = str("cover_path"),
  lastOpened = long("last_opened"),
  totalTimeSpent = long("total_time_spent"),
  progressPercent = dbl("progress_percent"),
  currentLocation = str("current_location"),
  status = str("status") ?: "unread",
  favourite = long("favourite") != 0L,
  dateAdded = long("date_added"),
  contentHash = str("content_hash"),
  fileSize = longOrNull("file_size"),
  coverStatus = str("cover_status"),
  managed = long("managed") != 0L,
  originalPath = str("original_path"),
  seriesName = str("series_name"),
  seriesIndex = dblOrNull("series_index"),
  language = str("language"),
  isbn13 = str("isbn13"),
)

private fun Cursor.toAnnotation() = Annotation(
  id = str("id")!!, bookId = str("book_id") ?: "", text = str("text") ?: "", type = str("type") ?: "highlight",
  location = str("page_or_location"), note = str("note"), createdAt = long("created_at"),
  bookTitle = str("book_title"), bookFormat = str("book_format"),
)

/** Reads one column as the type SQLite stored, for copying rows between databases. */
private fun Cursor.value(i: Int): Any? = when (getType(i)) {
  Cursor.FIELD_TYPE_NULL -> null
  Cursor.FIELD_TYPE_INTEGER -> getLong(i)
  Cursor.FIELD_TYPE_FLOAT -> getDouble(i)
  Cursor.FIELD_TYPE_BLOB -> getBlob(i)
  else -> getString(i)
}

private fun ContentValues.putAny(key: String, v: Any?) {
  when (v) {
    null -> putNull(key)
    is String -> put(key, v)
    is Long -> put(key, v)
    is Int -> put(key, v)
    is Double -> put(key, v)
    is Float -> put(key, v.toDouble())
    is Boolean -> put(key, if (v) 1 else 0)
    is ByteArray -> put(key, v)
    else -> put(key, v.toString())
  }
}

class Db(dataDir: File) {
  val file = File(dataDir, "scholium.db")
  @Volatile private var handle: SQLiteDatabase? = null
  private val db: SQLiteDatabase get() = handle ?: error("Database is closed")

  @Synchronized
  fun open() {
    handle?.let { return }
    val d = openFile(file)
    applySchema(d, migrateBackup = true)
    handle = d
  }

  @Synchronized
  fun close() {
    handle?.close()
    handle = null
  }

  private fun openFile(f: File): SQLiteDatabase {
    // NO_LOCALIZED_COLLATORS keeps android_metadata out of the file, so the desktop sees its own schema.
    val d = SQLiteDatabase.openDatabase(
      f.path, null,
      SQLiteDatabase.CREATE_IF_NECESSARY or SQLiteDatabase.OPEN_READWRITE or SQLiteDatabase.NO_LOCALIZED_COLLATORS
    )
    // Rollback journal, not WAL: the main file is then complete after every commit, which the backup copy relies on.
    d.disableWriteAheadLogging()
    d.setForeignKeyConstraintsEnabled(true)
    return d
  }

  fun <T> tx(block: () -> T): T {
    val d = db
    d.beginTransaction()
    try {
      val r = block()
      d.setTransactionSuccessful()
      return r
    } finally {
      d.endTransaction()
    }
  }

  private fun <T> query(sql: String, args: Array<String?> = emptyArray(), map: (Cursor) -> T): List<T> =
    db.rawQuery(sql, args).use { c -> buildList { while (c.moveToNext()) add(map(c)) } }

  private fun count(sql: String, args: Array<String?> = emptyArray()): Long =
    db.rawQuery(sql, args).use { c -> if (c.moveToFirst() && !c.isNull(0)) c.getLong(0) else 0 }

  private fun exec(sql: String, vararg args: Any?) = db.execSQL(sql, args)

  /* ---------- schema ---------- */

  private fun columns(d: SQLiteDatabase, table: String): Set<String> =
    d.rawQuery("PRAGMA table_info($table)", null).use { c ->
      buildSet { val i = c.getColumnIndex("name"); while (c.moveToNext()) add(c.getString(i)) }
    }

  private fun settingOf(d: SQLiteDatabase, key: String): String? =
    d.rawQuery("SELECT value FROM settings WHERE key = ?", arrayOf(key)).use { c -> if (c.moveToFirst()) c.getString(0) else null }

  private fun applySchema(d: SQLiteDatabase, migrateBackup: Boolean) {
    val statements = listOf(
      """CREATE TABLE IF NOT EXISTS books (id TEXT PRIMARY KEY, path TEXT NOT NULL, format TEXT NOT NULL, title TEXT,
        author TEXT, cover_path TEXT, last_opened INTEGER DEFAULT 0, total_time_spent INTEGER DEFAULT 0,
        progress_percent REAL DEFAULT 0, current_location TEXT, status TEXT DEFAULT 'unread', favourite INTEGER DEFAULT 0,
        date_added INTEGER DEFAULT (strftime('%s', 'now')), search_index TEXT)""",
      "CREATE TABLE IF NOT EXISTS shelfs (id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE)",
      """CREATE TABLE IF NOT EXISTS book_shelfs (book_id TEXT NOT NULL, shelf_id TEXT NOT NULL, PRIMARY KEY (book_id, shelf_id),
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE, FOREIGN KEY (shelf_id) REFERENCES shelfs(id) ON DELETE CASCADE)""",
      """CREATE TABLE IF NOT EXISTS quotes (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, text TEXT NOT NULL, page_or_location TEXT,
        created_at INTEGER DEFAULT (strftime('%s', 'now')), FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE)""",
      """CREATE TABLE IF NOT EXISTS annotations (id TEXT PRIMARY KEY, book_id TEXT NOT NULL, text TEXT NOT NULL,
        type TEXT DEFAULT 'highlight', page_or_location TEXT, note TEXT, created_at INTEGER DEFAULT (strftime('%s', 'now')),
        FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE)""",
      "CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT DEFAULT '')",
      """CREATE TABLE IF NOT EXISTS imports (id INTEGER PRIMARY KEY AUTOINCREMENT, source_path TEXT NOT NULL, book_id TEXT,
        content_hash TEXT, dest_path TEXT, state TEXT NOT NULL DEFAULT 'queued', error TEXT, attempts INTEGER DEFAULT 0,
        created_at INTEGER DEFAULT (strftime('%s', 'now')), updated_at INTEGER DEFAULT (strftime('%s', 'now')))""",
      "INSERT OR IGNORE INTO settings (key, value) VALUES ('theme', 'light')",
      "INSERT OR IGNORE INTO settings (key, value) VALUES ('sidebarOpen', 'true')",
    )
    statements.forEach { d.execSQL(it) }
    val bookCols = columns(d, "books").toMutableSet()
    fun addColumn(name: String, type: String) {
      if (name !in bookCols) {
        d.execSQL("ALTER TABLE books ADD COLUMN $name $type")
        bookCols += name
      }
    }
    addColumn("content_hash", "TEXT")
    addColumn("file_size", "INTEGER")
    addColumn("metadata_source", "TEXT")
    addColumn("cover_status", "TEXT DEFAULT 'none'")
    addColumn("managed", "INTEGER DEFAULT 0")
    addColumn("original_path", "TEXT")
    listOf(
      "CREATE INDEX IF NOT EXISTS idx_books_status ON books(status)",
      "CREATE INDEX IF NOT EXISTS idx_books_favourite ON books(favourite)",
      "CREATE INDEX IF NOT EXISTS idx_books_last_opened ON books(last_opened)",
      "CREATE INDEX IF NOT EXISTS idx_books_title ON books(title)",
      "CREATE INDEX IF NOT EXISTS idx_books_date_added ON books(date_added)",
      "CREATE INDEX IF NOT EXISTS idx_quotes_book_id ON quotes(book_id)",
      "CREATE INDEX IF NOT EXISTS idx_annotations_book_id ON annotations(book_id)",
      "CREATE INDEX IF NOT EXISTS idx_imports_state ON imports(state)",
      "CREATE INDEX IF NOT EXISTS idx_imports_hash ON imports(content_hash)",
    ).forEach { d.execSQL(it) }
    try {
      d.execSQL("CREATE UNIQUE INDEX IF NOT EXISTS idx_books_content_hash ON books(content_hash) WHERE content_hash IS NOT NULL")
    } catch (e: Exception) {
      android.util.Log.e("Scholium", "content_hash unique index creation failed", e)
    }
    if (settingOf(d, "progressHealDone") != "1") {
      d.execSQL("UPDATE books SET progress_percent = 0 WHERE progress_percent >= 100 AND status != 'finished'")
      d.execSQL("INSERT OR REPLACE INTO settings (key, value) VALUES ('progressHealDone', '1')")
    }
    d.execSQL(
      """CREATE TABLE IF NOT EXISTS reading_sessions (book_id TEXT NOT NULL DEFAULT 'unknown', day TEXT NOT NULL,
        seconds INTEGER NOT NULL DEFAULT 0, UNIQUE(book_id, day))"""
    )
    d.execSQL("CREATE INDEX IF NOT EXISTS idx_sessions_day ON reading_sessions(day)")
    val indexes = d.rawQuery("PRAGMA index_list(reading_sessions)", null).use { c ->
      buildList { while (c.moveToNext()) if (c.getInt(c.getColumnIndex("unique")) == 1) add(c.getString(c.getColumnIndex("name"))) }
    }
    val hasUnique = indexes.any { idx ->
      d.rawQuery("PRAGMA index_info($idx)", null).use { c ->
        buildList { while (c.moveToNext()) add(c.getString(c.getColumnIndex("name"))) }
      }.sorted().joinToString(",") == "book_id,day"
    }
    if (!hasUnique) {
      d.beginTransaction()
      try {
        d.execSQL(
          """CREATE TABLE reading_sessions_new (book_id TEXT NOT NULL DEFAULT 'unknown', day TEXT NOT NULL,
            seconds INTEGER NOT NULL DEFAULT 0, UNIQUE(book_id, day))"""
        )
        d.execSQL(
          """INSERT INTO reading_sessions_new (book_id, day, seconds) SELECT IFNULL(book_id, 'unknown'), day, SUM(seconds)
            FROM reading_sessions GROUP BY IFNULL(book_id, 'unknown'), day"""
        )
        d.execSQL("DROP TABLE reading_sessions")
        d.execSQL("ALTER TABLE reading_sessions_new RENAME TO reading_sessions")
        d.execSQL("CREATE INDEX IF NOT EXISTS idx_sessions_day ON reading_sessions(day)")
        d.setTransactionSuccessful()
      } finally {
        d.endTransaction()
      }
    }
    val stored = settingOf(d, "schemaVersion")?.toIntOrNull() ?: 0
    if (stored < SCHEMA_VERSION) {
      val hasBooks = d.rawQuery("SELECT COUNT(*) FROM books", null).use { c -> c.moveToFirst() && c.getLong(0) > 0 }
      if (migrateBackup && hasBooks && file.exists()) file.copyTo(File(file.path + ".pre-v3.bak"), overwrite = true)
      addColumn("location", "TEXT")
      addColumn("sort_title", "TEXT")
      addColumn("sort_author", "TEXT")
      addColumn("series_name", "TEXT")
      addColumn("series_index", "REAL")
      addColumn("language", "TEXT")
      addColumn("isbn13", "TEXT")
      listOf(
        """CREATE TABLE IF NOT EXISTS book_metadata (book_id TEXT PRIMARY KEY, extracted_json TEXT, extractor_version INTEGER DEFAULT 0,
          parse_status TEXT, error_reason TEXT, fingerprint_first_last_128k TEXT, file_size INTEGER, mtime_ns INTEGER, extracted_at INTEGER)""",
        "CREATE TABLE IF NOT EXISTS book_descriptions (book_id TEXT PRIMARY KEY, description TEXT)",
        """CREATE TABLE IF NOT EXISTS book_overrides (book_id TEXT NOT NULL, field_name TEXT NOT NULL, value_json TEXT,
          updated_at INTEGER, updated_by TEXT, PRIMARY KEY (book_id, field_name))""",
        "CREATE TABLE IF NOT EXISTS book_hashes (book_id TEXT NOT NULL, value TEXT NOT NULL, kind TEXT, PRIMARY KEY (book_id, value))",
        "CREATE TABLE IF NOT EXISTS user_covers (book_id TEXT PRIMARY KEY, source_hash TEXT)",
        "CREATE INDEX IF NOT EXISTS idx_book_metadata_ver ON book_metadata(extractor_version)",
        "CREATE INDEX IF NOT EXISTS idx_book_hashes_value ON book_hashes(value)",
        "UPDATE books SET location = path WHERE location IS NULL",
        "UPDATE books SET sort_title = title WHERE sort_title IS NULL AND title IS NOT NULL",
        "UPDATE books SET sort_author = author WHERE sort_author IS NULL AND author IS NOT NULL",
        "INSERT OR IGNORE INTO book_metadata (book_id, extractor_version, parse_status) SELECT id, 0, 'pending' FROM books",
        "INSERT OR IGNORE INTO user_covers (book_id) SELECT id FROM books WHERE cover_path IS NOT NULL AND cover_path != ''",
        "INSERT OR REPLACE INTO settings (key, value) VALUES ('schemaVersion', '$SCHEMA_VERSION')",
      ).forEach { d.execSQL(it) }
    }
  }

  /* ---------- books ---------- */

  fun getBooks(search: String = ""): List<Book> {
    if (search.isBlank()) return query("SELECT * FROM books ORDER BY title COLLATE NOCASE ASC") { it.toBook() }
    val like = "%" + search.lowercase(Locale.ROOT).replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"
    return query("SELECT * FROM books WHERE search_index LIKE ? ESCAPE '\\' ORDER BY title COLLATE NOCASE ASC", arrayOf(like)) { it.toBook() }
  }

  fun getBooksByStatus(status: String) = query("SELECT * FROM books WHERE status = ? ORDER BY last_opened DESC", arrayOf(status)) { it.toBook() }
  fun getFavouriteBooks() = query("SELECT * FROM books WHERE favourite = 1 ORDER BY last_opened DESC") { it.toBook() }
  fun getTopBooks(limit: Int = 5) =
    query("SELECT * FROM books WHERE total_time_spent > 0 ORDER BY total_time_spent DESC LIMIT ${limit.coerceIn(1, 50)}") { it.toBook() }
  fun getBook(id: String) = query("SELECT * FROM books WHERE id = ?", arrayOf(id)) { it.toBook() }.firstOrNull()
  fun getBookByHash(hash: String) = query("SELECT * FROM books WHERE content_hash = ?", arrayOf(hash)) { it.toBook() }.firstOrNull()
  fun countBooks() = count("SELECT COUNT(*) FROM books").toInt()
  fun getBooksWithoutHash(limit: Int = 500) =
    query("SELECT * FROM books WHERE content_hash IS NULL OR content_hash = '' LIMIT $limit") { it.toBook() }
  fun getBooksMissingCovers(limit: Int) =
    query("SELECT * FROM books WHERE (cover_path IS NULL OR cover_path = '') AND IFNULL(cover_status, 'none') = 'none' LIMIT $limit") { it.toBook() }

  /** Inserts a new book row; returns false when the id or content hash already exists. */
  fun addBook(values: Map<String, Any?>): Boolean {
    val cv = ContentValues()
    cv.put("id", values["id"] as String)
    for ((k, v) in values) if (k in BOOK_COLUMNS) cv.putAny(k, v)
    val title = values["title"] as? String ?: ""
    val author = values["author"] as? String ?: ""
    cv.put("search_index", "$title $author".lowercase(Locale.ROOT))
    if (values["original_path"] == null) cv.put("original_path", values["path"] as? String)
    if (values["location"] == null) cv.put("location", values["path"] as? String)
    if (values["sort_title"] == null && title.isNotEmpty()) cv.put("sort_title", titleSortKey(title))
    if (values["sort_author"] == null && author.isNotEmpty()) cv.put("sort_author", author)
    return db.insertWithOnConflict("books", null, cv, SQLiteDatabase.CONFLICT_IGNORE) != -1L
  }

  fun updateBook(id: String, updates: Map<String, Any?>): Boolean {
    val cv = ContentValues()
    for ((k, v) in updates) if (k in BOOK_COLUMNS) cv.putAny(k, v)
    if (cv.size() == 0) return false
    return db.update("books", cv, "id = ?", arrayOf(id)) > 0
  }

  fun deleteBook(id: String) = tx {
    for (t in listOf("book_metadata", "book_descriptions", "book_overrides", "book_hashes", "user_covers")) {
      exec("DELETE FROM $t WHERE book_id = ?", id)
    }
    db.delete("books", "id = ?", arrayOf(id)) > 0
  }

  fun isKnownBookPath(path: String) = count("SELECT COUNT(*) FROM books WHERE path = ? OR location = ?", arrayOf(path, path)) > 0
  fun allBookPaths(): Set<String> = query("SELECT path FROM books") { it.getString(0) ?: "" }.toSet()

  /* ---------- import journal ---------- */

  fun addImport(sourcePath: String): Long = ContentValues().run {
    put("source_path", sourcePath)
    put("state", "queued")
    db.insert("imports", null, this)
  }

  fun updateImport(id: Long, state: String? = null, bookId: String? = null, hash: String? = null, dest: String? = null, error: String? = null, attempts: Int? = null) {
    val cv = ContentValues()
    state?.let { cv.put("state", it) }
    bookId?.let { cv.put("book_id", it) }
    hash?.let { cv.put("content_hash", it) }
    dest?.let { cv.put("dest_path", it) }
    error?.let { cv.put("error", it.take(500)) }
    attempts?.let { cv.put("attempts", it) }
    cv.put("updated_at", nowSeconds())
    db.update("imports", cv, "id = ?", arrayOf(id.toString()))
  }

  /** Rows a killed process left mid-import: they can never finish, so they are failed. */
  fun failUnfinishedImports(): Int {
    val cv = ContentValues().apply { put("state", "failed"); put("error", "Interrupted: the app closed during import"); put("updated_at", nowSeconds()) }
    return db.update("imports", cv, "state NOT IN ('ready', 'duplicate', 'failed', 'cancelled')", null)
  }

  fun clearImportJournal() = exec("DELETE FROM imports")

  fun pruneOperationalData() {
    val cutoff = nowSeconds() - 30 * 86400
    exec("DELETE FROM imports WHERE state IN ('ready', 'duplicate', 'failed', 'cancelled') AND updated_at < ?", cutoff)
    val c = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -365) }
    exec("DELETE FROM reading_sessions WHERE day < ?", localDayKey(c.time))
  }

  /* ---------- shelves ---------- */

  fun addShelf(name: String): String? {
    db.insertWithOnConflict("shelfs", null, ContentValues().apply { put("id", newRowId("shelf_")); put("name", name) }, SQLiteDatabase.CONFLICT_IGNORE)
    return query("SELECT id FROM shelfs WHERE name = ?", arrayOf(name)) { it.getString(0) }.firstOrNull()
  }

  fun getShelfs() = query("SELECT * FROM shelfs ORDER BY name COLLATE NOCASE") { Shelf(it.str("id")!!, it.str("name") ?: "") }

  fun getShelfsWithBooks(limitPerShelf: Int = 20): List<Shelf> {
    val limit = limitPerShelf.coerceIn(1, 50)
    return getShelfs().map { s ->
      val n = count("SELECT COUNT(*) FROM book_shelfs WHERE shelf_id = ?", arrayOf(s.id)).toInt()
      s.copy(bookCount = n, books = query(
        "SELECT b.* FROM books b JOIN book_shelfs bs ON bs.book_id = b.id WHERE bs.shelf_id = ? ORDER BY b.title COLLATE NOCASE LIMIT $limit",
        arrayOf(s.id)
      ) { it.toBook() })
    }
  }

  fun getShelfBooks(shelfId: String) = query(
    "SELECT b.* FROM books b JOIN book_shelfs bs ON bs.book_id = b.id WHERE bs.shelf_id = ? ORDER BY b.title COLLATE NOCASE",
    arrayOf(shelfId)
  ) { it.toBook() }

  fun getShelfsForBook(bookId: String) = query(
    "SELECT s.* FROM shelfs s JOIN book_shelfs bs ON bs.shelf_id = s.id WHERE bs.book_id = ? ORDER BY s.name COLLATE NOCASE",
    arrayOf(bookId)
  ) { Shelf(it.str("id")!!, it.str("name") ?: "") }

  fun addBookToShelf(bookId: String, shelfId: String) = exec("INSERT OR IGNORE INTO book_shelfs (book_id, shelf_id) VALUES (?, ?)", bookId, shelfId)
  fun removeBookFromShelf(bookId: String, shelfId: String) = exec("DELETE FROM book_shelfs WHERE book_id = ? AND shelf_id = ?", bookId, shelfId)
  fun deleteShelf(id: String) = exec("DELETE FROM shelfs WHERE id = ?", id)

  /* ---------- quotes & annotations ---------- */

  fun addQuote(bookId: String, text: String, location: String?): String {
    val id = newRowId("quote_")
    exec("INSERT INTO quotes (id, book_id, text, page_or_location) VALUES (?, ?, ?, ?)", id, bookId, text, location)
    return id
  }

  fun getAllQuotes() = query(
    "SELECT q.*, b.title AS book_title, b.original_path AS book_original FROM quotes q LEFT JOIN books b ON b.id = q.book_id ORDER BY q.created_at DESC"
  ) {
    Quote(it.str("id")!!, it.str("book_id") ?: "", it.str("text") ?: "", it.str("page_or_location"), it.long("created_at"),
      if (it.str("book_title") == null && it.str("book_original") == null) null else bookDisplayTitle(it.str("book_title"), it.str("book_original")))
  }

  fun deleteQuote(id: String) = exec("DELETE FROM quotes WHERE id = ?", id)

  fun addAnnotation(bookId: String, text: String, type: String, location: String?, note: String?): String {
    val id = newRowId("annot_")
    exec("INSERT INTO annotations (id, book_id, text, type, page_or_location, note) VALUES (?, ?, ?, ?, ?, ?)", id, bookId, text, type, location, note)
    return id
  }

  fun getAnnotations(bookId: String) = query("SELECT * FROM annotations WHERE book_id = ? ORDER BY created_at DESC", arrayOf(bookId)) { it.toAnnotation() }

  fun getAllAnnotations() = query(
    """SELECT a.*, b.title AS book_title, b.format AS book_format, b.original_path AS book_original FROM annotations a
       LEFT JOIN books b ON b.id = a.book_id ORDER BY a.created_at DESC"""
  ) { c -> c.toAnnotation().let { if (it.bookTitle != null || c.str("book_original") != null) it.copy(bookTitle = bookDisplayTitle(it.bookTitle, c.str("book_original"))) else it } }

  fun deleteAnnotation(id: String) = exec("DELETE FROM annotations WHERE id = ?", id)
  fun countAnnotations(bookId: String) = count("SELECT COUNT(*) FROM annotations WHERE book_id = ?", arrayOf(bookId)).toInt()
  fun countQuotes(bookId: String) = count("SELECT COUNT(*) FROM quotes WHERE book_id = ?", arrayOf(bookId)).toInt()

  /* ---------- reading time ---------- */

  fun upsertReadingSession(bookId: String?, secondsIn: Long) {
    val seconds = secondsIn.coerceAtMost(86400)
    if (seconds <= 0) return
    val key = bookId ?: "unknown"
    val day = localDayKey()
    tx {
      exec("INSERT OR IGNORE INTO reading_sessions (book_id, day, seconds) VALUES (?, ?, 0)", key, day)
      exec("UPDATE reading_sessions SET seconds = seconds + ? WHERE book_id = ? AND day = ?", seconds, key, day)
      if (bookId != null) exec("UPDATE books SET total_time_spent = IFNULL(total_time_spent, 0) + ? WHERE id = ?", seconds, bookId)
    }
  }

  fun getReadingActivity(days: Int = 7): List<DayActivity> {
    val n = days.coerceIn(1, 30)
    val cal = Calendar.getInstance().apply { add(Calendar.DAY_OF_YEAR, -(n - 1)) }
    val from = localDayKey(cal.time)
    val totals = query("SELECT day, SUM(seconds) FROM reading_sessions WHERE day >= ? GROUP BY day", arrayOf(from)) { it.getString(0) to it.getLong(1) }.toMap()
    val label = SimpleDateFormat("EEE", Locale.getDefault())
    return (0 until n).map {
      val d = cal.time
      val key = localDayKey(d)
      cal.add(Calendar.DAY_OF_YEAR, 1)
      DayActivity(key, totals[key] ?: 0, label.format(d))
    }
  }

  fun getStats() = Stats(
    totalBooks = count("SELECT COUNT(*) FROM books").toInt(),
    totalFavourites = count("SELECT COUNT(*) FROM books WHERE favourite = 1").toInt(),
    totalReading = count("SELECT COUNT(*) FROM books WHERE status = 'reading'").toInt(),
    totalFinished = count("SELECT COUNT(*) FROM books WHERE status = 'finished'").toInt(),
    totalTimeSeconds = count("SELECT SUM(total_time_spent) FROM books"),
    totalQuotes = count("SELECT COUNT(*) FROM quotes").toInt(),
    totalAnnotations = count("SELECT COUNT(*) FROM annotations").toInt(),
    totalShelfs = count("SELECT COUNT(*) FROM shelfs").toInt(),
  )

  /* ---------- settings ---------- */

  fun getAllSettings(): Map<String, String> = query("SELECT key, value FROM settings") { it.getString(0) to (it.getString(1) ?: "") }.toMap()
  fun setSetting(key: String, value: String) = exec("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", key, value)

  /* ---------- extracted metadata ---------- */

  fun getPendingExtractBooks(limit: Int) = query(
    """SELECT b.* FROM books b LEFT JOIN book_metadata m ON m.book_id = b.id
       WHERE m.book_id IS NULL OR IFNULL(m.extractor_version, 0) < $EXTRACTOR_VERSION LIMIT $limit"""
  ) { it.toBook() }

  fun getMetadataJson(bookId: String): JSONObject? = query("SELECT extracted_json FROM book_metadata WHERE book_id = ?", arrayOf(bookId)) { it.getString(0) }
    .firstOrNull()?.let { runCatching { JSONObject(it) }.getOrNull() }

  fun getDescription(bookId: String): String? = query("SELECT description FROM book_descriptions WHERE book_id = ?", arrayOf(bookId)) { it.getString(0) }.firstOrNull()

  fun overrideFields(bookId: String): Set<String> = query("SELECT field_name FROM book_overrides WHERE book_id = ?", arrayOf(bookId)) { it.getString(0) }.toSet()

  fun getOverride(bookId: String, field: String): Any? =
    query("SELECT value_json FROM book_overrides WHERE book_id = ? AND field_name = ?", arrayOf(bookId, field)) { it.getString(0) }
      .firstOrNull()?.let { runCatching { JSONArray("[$it]").get(0) }.getOrNull() }

  fun setOverride(bookId: String, field: String, value: String) = exec(
    "INSERT OR REPLACE INTO book_overrides (book_id, field_name, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, 'user')",
    bookId, field, JSONObject.quote(value), System.currentTimeMillis()
  )

  fun clearOverride(bookId: String, field: String) = exec("DELETE FROM book_overrides WHERE book_id = ? AND field_name = ?", bookId, field)

  fun writeExtractedResult(bookId: String, x: Extraction, fingerprint: String?, fileSize: Long?, mtimeNs: Long?) = tx {
    exec("INSERT OR IGNORE INTO book_metadata (book_id, extractor_version, parse_status) VALUES (?, 0, 'pending')", bookId)
    val overrides = overrideFields(bookId)
    val primary = x.authors.firstOrNull()
    val title = x.title.ifEmpty { null }
    val series = x.series.firstOrNull()
    val isbn13 = x.identifiers.firstOrNull { it.scheme == "isbn" && it.value13 != null }
    exec(
      """UPDATE book_metadata SET extracted_json = ?, extractor_version = ?, parse_status = ?, error_reason = ?,
         fingerprint_first_last_128k = ?, file_size = ?, mtime_ns = ?, extracted_at = ? WHERE book_id = ?""",
      x.toJson().toString(), EXTRACTOR_VERSION, x.parseStatus, x.errorReason, fingerprint, fileSize, mtimeNs, System.currentTimeMillis(), bookId
    )
    if (x.description.length > DESCRIPTION_DB_CAP) {
      exec("INSERT OR REPLACE INTO book_descriptions (book_id, description) VALUES (?, ?)", bookId, x.description)
    } else {
      exec("DELETE FROM book_descriptions WHERE book_id = ?", bookId)
    }
    if (x.parseStatus != "error") {
      val u = LinkedHashMap<String, Any?>()
      if (title != null && "sort_title" !in overrides && "title" !in overrides) u["sort_title"] = titleSortKey(title)
      if (primary?.sortName?.isNotEmpty() == true && "sort_author" !in overrides && "author" !in overrides) u["sort_author"] = primary.sortName
      if ("series_name" !in overrides && series?.name?.isNotEmpty() == true) u["series_name"] = series.name
      if ("series_index" !in overrides && series?.indexNum != null) u["series_index"] = series.indexNum
      if ("language" !in overrides && x.language.isNotEmpty()) u["language"] = x.language
      if ("isbn13" !in overrides && isbn13 != null) u["isbn13"] = isbn13.value13
      updateBook(bookId, u)
      if (fingerprint != null) exec("INSERT OR IGNORE INTO book_hashes (book_id, value, kind) VALUES (?, ?, 'fingerprint-128k')", bookId, fingerprint)
      for (ident in x.identifiers) {
        val value = (if (ident.scheme == "isbn") ident.value13 else null) ?: ident.value ?: continue
        exec("INSERT OR IGNORE INTO book_hashes (book_id, value, kind) VALUES (?, ?, ?)", bookId, "${ident.scheme}:$value", "identifier-${ident.scheme}")
      }
    }
  }

  fun markExtractError(bookId: String, reason: String?) = tx {
    exec("INSERT OR IGNORE INTO book_metadata (book_id, extractor_version, parse_status) VALUES (?, 0, 'pending')", bookId)
    exec(
      "UPDATE book_metadata SET extractor_version = ?, parse_status = 'error', error_reason = ?, extracted_at = ? WHERE book_id = ?",
      EXTRACTOR_VERSION, (reason ?: "extract_failed").take(300), System.currentTimeMillis(), bookId
    )
  }

  /* ---------- whole-file operations (backup / restore / reset) ---------- */

  /** Copies a consistent snapshot of the database file; the exclusive transaction holds writers off. */
  fun exportSnapshot(dest: File) {
    val d = db
    d.beginTransaction()
    try {
      file.copyTo(dest, overwrite = true)
    } finally {
      d.endTransaction()
    }
  }

  /** Replaces the live database with [source] (a validated SQLite file); the old file is kept in [keep]. */
  @Synchronized
  fun replaceWith(source: File, keep: File) {
    close()
    file.renameTo(keep)
    File(file.path + "-journal").delete()
    try {
      source.copyTo(file, overwrite = true)
      open()
    } catch (e: Exception) {
      close()
      file.delete()
      keep.renameTo(file)
      open()
      throw e
    }
  }

  @Synchronized
  fun factoryReset() {
    close()
    file.delete()
    File(file.path + "-journal").delete()
    open()
  }

  /** Merge rules of database.js mergeFromBuffer: existing rows win, ids are remapped to survivors. */
  fun mergeFrom(source: File): MergeResult {
    val incoming = openFile(source)
    val tables = listOf(
      "books", "shelfs", "book_shelfs", "quotes", "annotations", "settings", "reading_sessions", "book_metadata",
      "book_descriptions", "book_overrides", "book_hashes", "user_covers"
    )
    val src: Map<String, List<Map<String, Any?>>>
    try {
      applySchema(incoming, migrateBackup = false)
      src = tables.associateWith { t ->
        incoming.rawQuery("SELECT * FROM $t", null).use { c ->
          buildList { while (c.moveToNext()) add((0 until c.columnCount).associate { c.getColumnName(it) to c.value(it) }) }
        }
      }
    } finally {
      incoming.close()
    }
    val cols = tables.associateWith { columns(db, it) }
    fun insertRow(table: String, row: Map<String, Any?>): Int {
      val cv = ContentValues()
      for ((k, v) in row) if (k in cols.getValue(table)) cv.putAny(k, v)
      if (cv.size() == 0) return 0
      return if (db.insertWithOnConflict(table, null, cv, SQLiteDatabase.CONFLICT_IGNORE) != -1L) 1 else 0
    }
    return tx {
      val live = query("SELECT id, content_hash FROM books") { it.getString(0) to it.getString(1) }
      val bookIds = live.map { it.first }.toMutableSet()
      val hashToId = live.filter { it.second != null }.associate { it.second!! to it.first }.toMutableMap()
      val bookMap = HashMap<String, String>()
      var inserted = 0
      var skipped = 0
      for (book in src.getValue("books")) {
        val id = book["id"] as? String ?: continue
        val hash = book["content_hash"] as? String
        val existing = hash?.let { hashToId[it] } ?: id.takeIf { it in bookIds }
        if (existing != null) {
          bookMap[id] = existing
          skipped++
          continue
        }
        if (insertRow("books", book) > 0) {
          inserted++
          bookIds += id
          bookMap[id] = id
          if (hash != null) hashToId[hash] = id
        }
      }
      val shelfMap = HashMap<String, String>()
      var shelves = 0
      for (shelf in src.getValue("shelfs")) {
        val id = shelf["id"] as? String ?: continue
        val existing = query("SELECT id FROM shelfs WHERE id = ? OR name = ? LIMIT 1", arrayOf(id, shelf["name"] as? String)) { it.getString(0) }.firstOrNull()
        if (existing != null) {
          shelfMap[id] = existing
          continue
        }
        if (insertRow("shelfs", shelf) > 0) {
          shelves++
          shelfMap[id] = id
        }
      }
      fun mapBook(id: Any?): String? = if (id == "unknown") "unknown" else bookMap[id as? String]
      for (link in src.getValue("book_shelfs")) {
        val b = bookMap[link["book_id"] as? String]
        val s = shelfMap[link["shelf_id"] as? String]
        if (b != null && s != null) insertRow("book_shelfs", mapOf("book_id" to b, "shelf_id" to s))
      }
      var quotes = 0
      for (q in src.getValue("quotes")) mapBook(q["book_id"])?.let { quotes += insertRow("quotes", q + ("book_id" to it)) }
      var annotations = 0
      for (a in src.getValue("annotations")) mapBook(a["book_id"])?.let { annotations += insertRow("annotations", a + ("book_id" to it)) }
      for (t in listOf("book_metadata", "book_descriptions", "book_overrides", "book_hashes", "user_covers")) {
        for (row in src.getValue(t)) mapBook(row["book_id"])?.let { insertRow(t, row + ("book_id" to it)) }
      }
      for (s in src.getValue("reading_sessions")) {
        val b = mapBook(s["book_id"]) ?: continue
        val day = s["day"] as? String ?: continue
        val secs = (s["seconds"] as? Long) ?: 0L
        exec("INSERT OR IGNORE INTO reading_sessions (book_id, day, seconds) VALUES (?, ?, 0)", b, day)
        exec("UPDATE reading_sessions SET seconds = MAX(seconds, ?) WHERE book_id = ? AND day = ?", secs, b, day)
      }
      for (setting in src.getValue("settings")) if (setting["key"] != "schemaVersion") insertRow("settings", setting)
      MergeResult(inserted, skipped, shelves, quotes, annotations)
    }
  }
}
