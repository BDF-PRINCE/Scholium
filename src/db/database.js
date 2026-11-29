const initSqlJs = require('sql.js');
const path = require('path');
const fs = require('fs');
const bookinfo = require('../core/bookinfo');
const ipcSecurity = require('../core/ipc-security');

let db;
let dbPath;
let SQL; // sql.js module handle (needed by restoreDatabase)
let persistTimer = null;
let inTransaction = false;
let persistCount = 0;
let bytesWritten = 0;
let bulkDepth = 0;
let lastPersistAt = 0;

// Migration bookkeeping (warnings/hook exposed through module.exports)
const migrationBackups = [];
let lastMigrationError = null;

const SCHEMA_VERSION = 3;
const PERSIST_DEBOUNCE_MS = 300;
const BULK_FLUSH_INTERVAL_MS = 15000;

function resolveDbPath(dataDir, options = {}) {
  // One data location: the app's userData dir (passed from main). Env override kept for tests.
  const dir =
    dataDir || process.env.SCHOLIUM_DATA_PATH || process.env.USERPROFILE || process.env.HOME;
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
  const dbPath = path.join(dir, 'scholium.db');

  // One-time migration: legacy installs kept the DB in ~/.scholium/
  const legacyHome = process.env.SCHOLIUM_DATA_PATH || process.env.USERPROFILE || process.env.HOME;
  const legacyDb = path.join(legacyHome, '.scholium', 'scholium.db');
  if (
    options.migrateLegacy !== false &&
    legacyDb !== dbPath &&
    !fs.existsSync(dbPath) &&
    fs.existsSync(legacyDb)
  ) {
    try {
      fs.copyFileSync(legacyDb, dbPath); // copy, never move: the old file is left untouched
    } catch (e) {
      console.error('DB migration from legacy location failed:', e.message);
    }
  }
  return dbPath;
}

// Best-effort fsync for a file or directory. The database is written,
// fsynced, renamed and the directory fsynced so a power loss cannot leave the
// rename durable but the bytes not (or vice versa). Filesystems that do not
// support it simply skip the call.
function fsyncPathSync(target) {
  let fd;
  try {
    fd = fs.openSync(target, 'r');
    fs.fsyncSync(fd);
  } catch (e) {
    /* fsync is a durability nicety */
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (e) {
        /* ignore */
      }
    }
  }
}

// Persist the in-memory sql.js database. Writes go to a temp file first and are
// renamed into place, so a crash mid-write cannot truncate the real database.
function persistDb() {
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    const data = db.export();
    // sql.js export() reopens the internal database, which resets connection
    // pragmas. Without this, every persist silently disabled foreign keys and
    // deleting a book stopped cascading to its quotes, annotations and shelves.
    try {
      db.exec('PRAGMA foreign_keys = ON');
    } catch (e) {
      /* pragma unavailable */
    }
    const tmp = dbPath + '.tmp';
    fs.writeFileSync(tmp, data);
    fsyncPathSync(tmp);
    try {
      fs.renameSync(tmp, dbPath);
      fsyncPathSync(path.dirname(dbPath));
    } catch (e) {
      fs.writeFileSync(dbPath, data); // fallback for filesystems without atomic replace
      fsyncPathSync(dbPath);
      try {
        fs.unlinkSync(tmp);
      } catch (_) {
        /* ignore */
      }
    }
    persistCount++;
    bytesWritten += data.length;
    lastPersistAt = Date.now();
  } catch (e) {
    console.error('Failed to persist database:', e.message);
  }
}

// Writes are coalesced: a burst of inserts causes one export instead of one per
// INSERT (the old behavior rewrote the whole SQLite file on every write).
function schedulePersist() {
  if (inTransaction) return;
  if (bulkDepth > 0) {
    // Long imports: bound crash loss to ~15s instead of exporting the whole DB
    // after every single file (each export rewrites the entire database).
    if (Date.now() - lastPersistAt >= BULK_FLUSH_INTERVAL_MS) persistDb();
    return;
  }
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistDb();
  }, PERSIST_DEBOUNCE_MS);
  if (persistTimer.unref) persistTimer.unref();
}

// Explicit flush for quit-time safety and import milestones.
function flushDb() {
  persistDb();
}

/** Batch many writes (e.g. a multi-file import) with periodic checkpoints. */
function beginBulkPersistence() {
  if (bulkDepth === 0) lastPersistAt = Date.now();
  bulkDepth++;
}

function endBulkPersistence() {
  if (bulkDepth === 0) return;
  bulkDepth--;
  if (bulkDepth === 0) flushDb();
}

function getPersistStats() {
  return {
    persistCount,
    bytesWritten,
    pending: !!persistTimer,
    bulkMode: bulkDepth > 0,
    schemaVersion: SCHEMA_VERSION
  };
}

// Backup support: current DB file location
function getDbFilePath() {
  return dbPath;
}

/** Bytes of the live database as a SQLite file, taken now (backup export). */
function exportBytes() {
  if (!db) throw new Error('Database not initialised');
  const bytes = db.export();
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// Backup restore: swap the live DB for an imported one, then re-apply migrations
// (old backups may predate newer columns) and persist.
function restoreDatabase(buffer) {
  if (!SQL) throw new Error('Database not initialised');
  const restored = new SQL.Database(buffer);
  db = restored;
  // A restored backup may predate the current schema: keep the incoming bytes.
  if (readStoredSchemaVersion() !== SCHEMA_VERSION && dbPath) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = dbPath + '.pre-v' + SCHEMA_VERSION + '-restore-' + stamp + '.bak';
    try {
      fs.writeFileSync(backupPath, buffer);
      migrationBackups.push({
        path: backupPath,
        bytes: buffer.length,
        fromVersion: readStoredSchemaVersion(),
        at: Date.now()
      });
    } catch (e) {
      console.error('Pre-restore backup failed:', e.message);
    }
  }
  applySchema();
  persistDb();
}

/**
 * Merge a backup database into the live one (non-destructive import).
 *
 * Books that already exist by id or content hash are skipped (the live copy
 * keeps its reading state); shelves match by id or name; dependent rows are
 * remapped to the surviving book/shelf ids. Settings never overwrite a value
 * the user already has. Returns a small receipt for the import dialog.
 */
function mergeFromBuffer(buffer) {
  if (!SQL) throw new Error('Database not initialised');
  persistDb();

  const live = db;
  const incoming = new SQL.Database(buffer);
  let source;
  try {
    // Bring an older backup up to the current schema, then read it.
    db = incoming;
    applySchema();
    source = {
      books: readTable(incoming, 'books'),
      shelfs: readTable(incoming, 'shelfs'),
      book_shelfs: readTable(incoming, 'book_shelfs'),
      quotes: readTable(incoming, 'quotes'),
      annotations: readTable(incoming, 'annotations'),
      settings: readTable(incoming, 'settings'),
      reading_sessions: readTable(incoming, 'reading_sessions'),
      book_metadata: readTable(incoming, 'book_metadata'),
      book_descriptions: readTable(incoming, 'book_descriptions'),
      book_overrides: readTable(incoming, 'book_overrides'),
      book_hashes: readTable(incoming, 'book_hashes'),
      user_covers: readTable(incoming, 'user_covers')
    };
  } finally {
    db = live;
    try {
      incoming.close();
    } catch (e) {
      /* already closed */
    }
  }

  const columnsOf = (table) =>
    new Set(getAll('PRAGMA table_info(' + table + ')').map((c) => c.name));
  const columns = {
    books: columnsOf('books'),
    shelfs: columnsOf('shelfs'),
    book_shelfs: columnsOf('book_shelfs'),
    quotes: columnsOf('quotes'),
    annotations: columnsOf('annotations'),
    settings: columnsOf('settings'),
    reading_sessions: columnsOf('reading_sessions'),
    book_metadata: columnsOf('book_metadata'),
    book_descriptions: columnsOf('book_descriptions'),
    book_overrides: columnsOf('book_overrides'),
    book_hashes: columnsOf('book_hashes'),
    user_covers: columnsOf('user_covers')
  };

  const insertRow = (table, row) => {
    const keys = Object.keys(row).filter((key) => columns[table].has(key));
    if (!keys.length) return 0;
    return run(
      `INSERT OR IGNORE INTO ${table} (${keys.join(', ')})
       VALUES (${keys.map(() => '?').join(', ')})`,
      keys.map((key) => (row[key] === undefined ? null : row[key]))
    );
  };

  return transaction(() => {
    const liveBooks = getAll('SELECT id, content_hash FROM books');
    const bookIds = new Set(liveBooks.map((b) => b.id));
    const hashToId = new Map();
    for (const b of liveBooks) {
      if (b.content_hash) hashToId.set(b.content_hash, b.id);
    }

    const bookMap = new Map(); // incoming book id -> surviving live id
    let insertedBooks = 0;
    let skippedBooks = 0;
    for (const book of source.books) {
      const existing =
        (book.content_hash && hashToId.get(book.content_hash)) ||
        (bookIds.has(book.id) ? book.id : null);
      if (existing) {
        bookMap.set(book.id, existing);
        skippedBooks++;
        continue;
      }
      if (insertRow('books', book) > 0) {
        insertedBooks++;
        bookIds.add(book.id);
        bookMap.set(book.id, book.id);
        if (book.content_hash) hashToId.set(book.content_hash, book.id);
      }
    }

    const shelfMap = new Map(); // incoming shelf id -> surviving live id
    let insertedShelves = 0;
    for (const shelf of source.shelfs) {
      const existing = getOne('SELECT id FROM shelfs WHERE id = ? OR name = ? LIMIT 1', [
        shelf.id,
        shelf.name
      ]);
      if (existing) {
        shelfMap.set(shelf.id, existing.id);
        continue;
      }
      if (insertRow('shelfs', shelf) > 0) {
        insertedShelves++;
        shelfMap.set(shelf.id, shelf.id);
      }
    }

    const mapBook = (id) => (id === 'unknown' ? 'unknown' : bookMap.get(id) || null);

    for (const link of source.book_shelfs) {
      const bookId = bookMap.get(link.book_id);
      const shelfId = shelfMap.get(link.shelf_id);
      if (bookId && shelfId) insertRow('book_shelfs', { book_id: bookId, shelf_id: shelfId });
    }

    let insertedQuotes = 0;
    for (const quote of source.quotes) {
      const bookId = mapBook(quote.book_id);
      if (!bookId) continue;
      insertedQuotes += insertRow('quotes', Object.assign({}, quote, { book_id: bookId }));
    }

    let insertedAnnotations = 0;
    for (const annotation of source.annotations) {
      const bookId = mapBook(annotation.book_id);
      if (!bookId) continue;
      insertedAnnotations += insertRow(
        'annotations',
        Object.assign({}, annotation, { book_id: bookId })
      );
    }

    for (const row of source.book_metadata) {
      const bookId = mapBook(row.book_id);
      if (bookId) insertRow('book_metadata', Object.assign({}, row, { book_id: bookId }));
    }
    for (const row of source.book_descriptions) {
      const bookId = mapBook(row.book_id);
      if (bookId) insertRow('book_descriptions', Object.assign({}, row, { book_id: bookId }));
    }
    for (const row of source.book_overrides) {
      const bookId = mapBook(row.book_id);
      if (bookId) insertRow('book_overrides', Object.assign({}, row, { book_id: bookId }));
    }
    for (const row of source.book_hashes) {
      const bookId = mapBook(row.book_id);
      if (bookId) insertRow('book_hashes', Object.assign({}, row, { book_id: bookId }));
    }
    for (const row of source.user_covers) {
      const bookId = mapBook(row.book_id);
      if (bookId) insertRow('user_covers', Object.assign({}, row, { book_id: bookId }));
    }

    for (const session of source.reading_sessions) {
      const bookId = mapBook(session.book_id);
      if (!bookId) continue;
      run(
        `INSERT INTO reading_sessions (book_id, day, seconds) VALUES (?, ?, ?)
         ON CONFLICT(book_id, day) DO UPDATE SET seconds = MAX(seconds, excluded.seconds)`,
        [bookId, session.day, session.seconds]
      );
    }

    // Existing values win: merging must never silently change a preference.
    for (const setting of source.settings) {
      if (setting.key === 'schemaVersion') continue;
      insertRow('settings', setting);
    }

    return {
      books: insertedBooks,
      booksSkipped: skippedBooks,
      shelves: insertedShelves,
      quotes: insertedQuotes,
      annotations: insertedAnnotations
    };
  });
}

/** Read every row of one table from an sql.js handle as plain objects. */
function readTable(handle, table) {
  const result = handle.exec('SELECT * FROM ' + table);
  if (!result.length) return [];
  const columns = result[0].columns;
  return result[0].values.map((values) => {
    const row = {};
    for (let i = 0; i < columns.length; i++) row[columns[i]] = values[i];
    return row;
  });
}

/** Drop every user row and start again from a clean, migrated database. */
function factoryReset() {
  if (!SQL) throw new Error('Database not initialised');
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }
  try {
    db.close();
  } catch (e) {
    /* already closed */
  }
  db = new SQL.Database();
  applySchema();
  persistDb();
}

function readStoredSchemaVersion() {
  try {
    const row = getOne("SELECT value FROM settings WHERE key = 'schemaVersion'");
    const n = row && row.value != null ? parseInt(row.value, 10) : 0;
    return Number.isFinite(n) ? n : 0;
  } catch (e) {
    return 0;
  }
}

async function init(dataDir, options = {}) {
  SQL = await initSqlJs();
  dbPath = resolveDbPath(dataDir, options);

  // Migration bookkeeping is per run: a second open must not report old backups.
  migrationBackups.length = 0;
  lastMigrationError = null;

  const hadFile = fs.existsSync(dbPath);
  const fileBytes = hadFile ? fs.readFileSync(dbPath) : null;
  // sql.js may detach the buffer it opens; keep an untouched copy for the
  // restore path so a failed migration can put the original bytes back.
  const restoredBytes = fileBytes ? Buffer.from(fileBytes) : null;
  db = fileBytes ? new SQL.Database(fileBytes) : new SQL.Database();

  // Versioned backup BEFORE any schema migration (Phase 1 spec: the pre-vN
  // file survives a failed migration and is what the restore path reads).
  if (hadFile && readStoredSchemaVersion() !== SCHEMA_VERSION) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = dbPath + '.pre-v' + SCHEMA_VERSION + '-' + stamp + '.bak';
    try {
      fs.writeFileSync(backupPath, fileBytes);
      migrationBackups.push({
        path: backupPath,
        bytes: fileBytes.length,
        fromVersion: readStoredSchemaVersion(),
        at: Date.now()
      });
    } catch (e) {
      console.error('Pre-migration backup failed:', e.message);
    }
  }

  try {
    applySchema();
  } catch (e) {
    // Failed migration: put the pre-migration bytes back on the live handle,
    // persist them, and surface the error for the caller (never crash the app).
    lastMigrationError = (e && e.message) || String(e);
    console.error('Database schema migration failed:', lastMigrationError);
    if (restoredBytes) {
      try {
        db = new SQL.Database(restoredBytes);
        persistDb();
      } catch (e2) {
        console.error('Restoring pre-migration DB failed:', e2.message);
      }
    }
  }

  persistDb();

  // Reports a failed schema migration to the caller instead of leaving it
  // buried in the console: the live handle still holds the pre-migration bytes.
  return {
    ok: !lastMigrationError,
    migrationError: lastMigrationError,
    backups: migrationBackups.slice()
  };
}

// Runs on every open and after a backup restore. Must be idempotent.
function applySchema() {
  db.exec('PRAGMA foreign_keys = ON');

  // Books table
  db.exec(`
    CREATE TABLE IF NOT EXISTS books (
      id TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      format TEXT NOT NULL,
      title TEXT,
      author TEXT,
      cover_path TEXT,
      last_opened INTEGER DEFAULT 0,
      total_time_spent INTEGER DEFAULT 0,
      progress_percent REAL DEFAULT 0,
      current_location TEXT,
      status TEXT DEFAULT 'unread',
      favourite INTEGER DEFAULT 0,
      date_added INTEGER DEFAULT (strftime('%s', 'now')),
      search_index TEXT
    )
  `);

  // Shelfs table
  db.exec(`
    CREATE TABLE IF NOT EXISTS shelfs (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE
    )
  `);

  // Book-Shelf junction
  db.exec(`
    CREATE TABLE IF NOT EXISTS book_shelfs (
      book_id TEXT NOT NULL,
      shelf_id TEXT NOT NULL,
      PRIMARY KEY (book_id, shelf_id),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE,
      FOREIGN KEY (shelf_id) REFERENCES shelfs(id) ON DELETE CASCADE
    )
  `);

  // Quotes table
  db.exec(`
    CREATE TABLE IF NOT EXISTS quotes (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      text TEXT NOT NULL,
      page_or_location TEXT,
      created_at INTEGER DEFAULT (strftime('%s', 'now')),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    )
  `);

  // Annotations table
  db.exec(`
    CREATE TABLE IF NOT EXISTS annotations (
      id TEXT PRIMARY KEY,
      book_id TEXT NOT NULL,
      text TEXT NOT NULL,
      type TEXT DEFAULT 'highlight',
      page_or_location TEXT,
      note TEXT,
      created_at INTEGER DEFAULT (strftime('%s', 'now')),
      FOREIGN KEY (book_id) REFERENCES books(id) ON DELETE CASCADE
    )
  `);

  // Settings / Preferences table (replaces localStorage)
  db.exec(`
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT DEFAULT ''
    )
  `);

  // Import lifecycle journal: survives crashes and drives reconciliation.
  db.exec(`
    CREATE TABLE IF NOT EXISTS imports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_path TEXT NOT NULL,
      book_id TEXT,
      content_hash TEXT,
      dest_path TEXT,
      state TEXT NOT NULL DEFAULT 'queued',
      error TEXT,
      attempts INTEGER DEFAULT 0,
      created_at INTEGER DEFAULT (strftime('%s', 'now')),
      updated_at INTEGER DEFAULT (strftime('%s', 'now'))
    )
  `);

  // Insert defaults if fresh install
  const defaultSettings = [
    ['theme', 'light'],
    ['sidebarOpen', 'true'],
    ['reader_font_size', '16'],
    ['reader_line_height', '1.8'],
    ['last_page', 'home']
  ];
  for (const [k, v] of defaultSettings) {
    db.run('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)', [k, v]);
  }

  // Migration: add columns introduced after v1 (ALTER TABLE only: existing rows survive)
  const addColumn = (name, definition) => {
    const cols = getAll('PRAGMA table_info(books)');
    if (!cols.some((c) => c.name === name)) {
      db.exec(`ALTER TABLE books ADD COLUMN ${name} ${definition}`);
    }
  };
  addColumn('content_hash', 'TEXT'); // SHA-256 of the file bytes (dedupe identity)
  addColumn('file_size', 'INTEGER'); // verified managed-file size
  addColumn('metadata_source', 'TEXT'); // pdf-info | xmp | epub-opf | embedded | content | filename
  addColumn('cover_status', "TEXT DEFAULT 'none'"); // generated | placeholder | none
  addColumn('managed', 'INTEGER DEFAULT 0'); // 1 = file copied into the managed library
  addColumn('original_path', 'TEXT'); // source path at import time

  // Create indexes for performance
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_books_status ON books(status);
    CREATE INDEX IF NOT EXISTS idx_books_favourite ON books(favourite);
    CREATE INDEX IF NOT EXISTS idx_books_last_opened ON books(last_opened);
    CREATE INDEX IF NOT EXISTS idx_books_title ON books(title);
    CREATE INDEX IF NOT EXISTS idx_books_date_added ON books(date_added);
    CREATE INDEX IF NOT EXISTS idx_quotes_book_id ON quotes(book_id);
    CREATE INDEX IF NOT EXISTS idx_annotations_book_id ON annotations(book_id);
    CREATE INDEX IF NOT EXISTS idx_imports_state ON imports(state);
    CREATE INDEX IF NOT EXISTS idx_imports_hash ON imports(content_hash);
  `);

  // Database-level duplicate protection: one book row per content hash.
  try {
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_books_content_hash
             ON books(content_hash) WHERE content_hash IS NOT NULL`);
  } catch (e) {
    console.error('content_hash unique index creation failed:', e.message);
  }

  // One-time heal: the reader used to write progress_percent=100 the moment a
  // non-comic book was opened. Zero those fake values so real position-based
  // tracking can take over (finished books keep their 100).
  if (getSetting('progressHealDone') !== '1') {
    db.run(
      "UPDATE books SET progress_percent = 0 WHERE progress_percent >= 100 AND status != 'finished'"
    );
    setSetting('progressHealDone', '1');
  }

  // ===== Reading sessions (per book per day) =====
  // Sentinel book_id 'unknown' absorbs rows without a book so (book_id, day) can be UNIQUE
  db.exec(`
    CREATE TABLE IF NOT EXISTS reading_sessions (
      book_id TEXT NOT NULL DEFAULT 'unknown',
      day TEXT NOT NULL,
      seconds INTEGER NOT NULL DEFAULT 0,
      UNIQUE(book_id, day)
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_day ON reading_sessions(day);
  `);

  // Migration: legacy tables (created before the UNIQUE constraint) are rebuilt with
  // duplicates merged — NULL book_id becomes the 'unknown' sentinel, seconds are summed.
  try {
    const hasUnique = getAll('PRAGMA index_list(reading_sessions)').some((idx) => {
      if (!idx.unique) return false;
      const names = getAll('PRAGMA index_info(' + idx.name + ')')
        .map((c) => c.name)
        .sort();
      return names.join(',') === 'book_id,day';
    });
    if (!hasUnique) {
      db.exec(`
        CREATE TABLE reading_sessions_new (
          book_id TEXT NOT NULL DEFAULT 'unknown',
          day TEXT NOT NULL,
          seconds INTEGER NOT NULL DEFAULT 0,
          UNIQUE(book_id, day)
        );
        INSERT INTO reading_sessions_new (book_id, day, seconds)
          SELECT IFNULL(book_id, 'unknown'), day, SUM(seconds) FROM reading_sessions
          GROUP BY IFNULL(book_id, 'unknown'), day;
        DROP TABLE reading_sessions;
        ALTER TABLE reading_sessions_new RENAME TO reading_sessions;
        CREATE INDEX IF NOT EXISTS idx_sessions_day ON reading_sessions(day);
      `);
    }
  } catch (e) {
    console.error('reading_sessions migration failed:', e.message);
  }

  // ===== Schema v3: metadata identity, overrides, and hash aliases (additive) =====
  // The v2-era columns above are unrelated to this block; the v3 step only adds.
  if (readStoredSchemaVersion() < SCHEMA_VERSION) {
    // Synthetic-failure hook used by tests to exercise the restore path.
    if (module.exports._failMigrationV3) throw new Error(module.exports._failMigrationV3);

    addColumn('location', 'TEXT'); // opaque location (managed path today)
    addColumn('sort_title', 'TEXT'); // sort key, stored not recomputed
    addColumn('sort_author', 'TEXT');
    addColumn('series_name', 'TEXT');
    addColumn('series_index', 'REAL');
    addColumn('language', 'TEXT');
    addColumn('isbn13', 'TEXT');

    db.exec(`
      CREATE TABLE IF NOT EXISTS book_metadata (
        book_id TEXT PRIMARY KEY,
        extracted_json TEXT,
        extractor_version INTEGER DEFAULT 0,
        parse_status TEXT,
        error_reason TEXT,
        fingerprint_first_last_128k TEXT,
        file_size INTEGER,
        mtime_ns INTEGER,
        extracted_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS book_descriptions (
        book_id TEXT PRIMARY KEY,
        description TEXT
      );
      CREATE TABLE IF NOT EXISTS book_overrides (
        book_id TEXT NOT NULL,
        field_name TEXT NOT NULL,
        value_json TEXT,
        updated_at INTEGER,
        updated_by TEXT,
        PRIMARY KEY (book_id, field_name)
      );
      CREATE TABLE IF NOT EXISTS book_hashes (
        book_id TEXT NOT NULL,
        value TEXT NOT NULL,
        kind TEXT,
        PRIMARY KEY (book_id, value)
      );
      CREATE TABLE IF NOT EXISTS user_covers (
        book_id TEXT PRIMARY KEY,
        source_hash TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_book_metadata_ver ON book_metadata(extractor_version);
      CREATE INDEX IF NOT EXISTS idx_book_hashes_value ON book_hashes(value);
    `);

    // Seeds from the v2 rows: reading state is never touched here.
    db.run('UPDATE books SET location = path WHERE location IS NULL');
    db.run('UPDATE books SET sort_title = title WHERE sort_title IS NULL AND title IS NOT NULL');
    db.run(
      'UPDATE books SET sort_author = author WHERE sort_author IS NULL AND author IS NOT NULL'
    );
    // extractor_version=0 marks existing rows "pending re-extract" (parse_status later moves to ok/partial/error)
    db.run(
      "INSERT OR IGNORE INTO book_metadata (book_id, extractor_version, parse_status) SELECT id, 0, 'pending' FROM books"
    );
    // Books that already have a legacy per-id cover keep it: seed user_covers so the
    // extracted-cover logic never replaces them.
    db.run(
      "INSERT OR IGNORE INTO user_covers (book_id) SELECT id FROM books WHERE cover_path IS NOT NULL AND cover_path != ''"
    );
  }

  setSetting('schemaVersion', String(SCHEMA_VERSION));
}

// ===== Helpers =====
function prepare(sql) {
  return db.prepare(sql);
}

function getOne(sql, params = []) {
  const stmt = prepare(sql);
  stmt.bind(params);
  const row = stmt.step() ? stmt.getAsObject() : null;
  stmt.free();
  return row;
}

function getAll(sql, params = []) {
  const stmt = prepare(sql);
  stmt.bind(params);
  const rows = [];
  while (stmt.step()) {
    rows.push(stmt.getAsObject());
  }
  stmt.free();
  return rows;
}

function run(sql, params = []) {
  db.run(sql, params);
  schedulePersist();
  return db.getRowsModified();
}

/**
 * Multi-step operations: BEGIN/COMMIT, rollback on error, one persistence pass.
 * Nested calls join the outer transaction.
 */
function transaction(fn) {
  if (inTransaction) return fn();
  db.run('BEGIN IMMEDIATE');
  inTransaction = true;
  try {
    const result = fn();
    db.run('COMMIT');
    inTransaction = false;
    if (bulkDepth > 0) schedulePersist();
    else persistDb();
    return result;
  } catch (error) {
    try {
      db.run('ROLLBACK');
    } catch (e) {
      console.error('Rollback failed:', e.message);
    }
    inTransaction = false;
    throw error;
  }
}

// ===== Extracted metadata (schema v3) =====
const EXTRACTOR_VERSION = 1;
const DESCRIPTION_DB_CAP = 2000;

/** Books whose extracted metadata has not been parsed yet (parse_status='pending',
 *  or rows added after the migration with no metadata record at all). */
function getPendingExtractBooks(limit = 500) {
  const rows = getAll(
    `SELECT b.id, b.path, b.title, b.author, b.format, b.file_size, b.content_hash, b.managed, b.original_path
       FROM books b LEFT JOIN book_metadata m ON m.book_id = b.id
      WHERE m.book_id IS NULL OR m.parse_status = 'pending'
      ORDER BY b.date_added DESC
      LIMIT ?`,
    [Math.max(1, Math.trunc(limit))]
  );
  return rows;
}

/** Extracted record for one book (as book_metadata row, parsed). */
function getBookMetadataRow(bookId) {
  const row = getOne('SELECT * FROM book_metadata WHERE book_id = ?', [bookId]);
  if (!row) return null;
  let extracted = null;
  try {
    extracted = row.extracted_json ? JSON.parse(row.extracted_json) : null;
  } catch (e) {
    extracted = null;
  }
  return Object.assign({}, row, { extracted });
}

/** Full (uncapped) description from the lazy sidecar table; null when absent. */
function getBookDescription(bookId) {
  const row = getOne('SELECT description FROM book_descriptions WHERE book_id = ?', [bookId]);
  return row ? row.description : null;
}

function getPendingExtractCount() {
  const row = getOne(
    `SELECT COUNT(*) AS n
       FROM books b LEFT JOIN book_metadata m ON m.book_id = b.id
      WHERE m.book_id IS NULL OR m.parse_status = 'pending'`
  );
  return (row && Number(row.n)) || 0;
}

/**
 * Persist one extraction result for a book, all in a single transaction:
 *   book_metadata row (status + version + fingerprint), the lazy description
 *   table (full text; extracted_json keeps the 2,000-char capped copy), and
 *   the derived books columns (sort keys, series, language, isbn13).
 * Field-level overrides win: an overridden field is left untouched.
 * Reading state (progress/status/favourite/time/location) is never modified.
 */
function writeExtractedResult(bookId, extraction = {}) {
  const sorts = require('../core/sorts');
  const raw = extraction.raw || {};
  const status = ['ok', 'partial', 'error'].includes(extraction.parseStatus)
    ? extraction.parseStatus
    : null;
  if (!status) return false;

  return transaction(() => {
    // Books inserted during this same transaction may not have a metadata row yet.
    run(
      "INSERT OR IGNORE INTO book_metadata (book_id, extractor_version, parse_status) VALUES (?, 0, 'pending')",
      [bookId]
    );
    // Overrides known at write time (Phase 6 adds the editor; this guard is forward-safe).
    const overrideFields = new Set(
      getAll('SELECT field_name FROM book_overrides WHERE book_id = ?', [bookId]).map(
        (r) => r.field_name
      )
    );

    const primary = raw.authors && raw.authors.length ? raw.authors[0] : null;
    const titleClean = typeof raw.title === 'string' ? raw.title : null;
    // A user override wins over automatic metadata: an edited display title
    // (or author, or its explicit sort overrides) is never re-derived here.
    const sortTitle =
      !(overrideFields.has('sort_title') || overrideFields.has('title')) && titleClean
        ? sorts.sortTitleKey(titleClean)
        : null;
    const sortAuthor =
      !(overrideFields.has('sort_author') || overrideFields.has('author')) &&
      primary &&
      primary.sortName
        ? primary.sortName
        : null;
    const series = raw.series && raw.series[0] ? raw.series[0] : null;
    const isbn13 = (raw.identifiers || []).find((i) => i.scheme === 'isbn' && i.value13);

    run(
      `UPDATE book_metadata SET
         extracted_json = ?,
         extractor_version = ?,
         parse_status = ?,
         error_reason = ?,
         fingerprint_first_last_128k = ?,
         file_size = ?,
         mtime_ns = ?,
         extracted_at = ?
       WHERE book_id = ?`,
      [
        JSON.stringify({
          title: titleClean,
          subtitle: raw.subtitle || null,
          authors: raw.authors || null,
          contributors: raw.contributors || null,
          series: raw.series || null,
          language: raw.language || null,
          publisher: raw.publisher || null,
          pubDate: raw.pubDate || null,
          subjects: raw.subjects || null,
          identifiers: raw.identifiers || null,
          descriptionShort: raw.description
            ? String(raw.description).slice(0, DESCRIPTION_DB_CAP)
            : null,
          drm: raw.drm === true ? true : null,
          format: raw.format || null,
          pageCount: Number.isInteger(raw.pageCount) && raw.pageCount > 0 ? raw.pageCount : null
        }),
        EXTRACTOR_VERSION,
        status,
        extraction.errorReason || null,
        extraction.fingerprint || null,
        extraction.fileSize == null ? null : extraction.fileSize,
        extraction.mtimeNs == null ? null : extraction.mtimeNs,
        Date.now(),
        bookId
      ]
    );

    // Full description lives in a lazy table so the hot books rows stay small.
    const fullDescription =
      raw.description && String(raw.description).length > DESCRIPTION_DB_CAP
        ? String(raw.description)
        : null;
    if (fullDescription) {
      run('INSERT OR REPLACE INTO book_descriptions (book_id, description) VALUES (?, ?)', [
        bookId,
        fullDescription
      ]);
    } else {
      run('DELETE FROM book_descriptions WHERE book_id = ?', [bookId]);
    }

    if (status !== 'error') {
      const updates = [];
      const params = [];
      if (sortTitle) {
        updates.push('sort_title = ?');
        params.push(sortTitle);
      }
      if (sortAuthor) {
        updates.push('sort_author = ?');
        params.push(sortAuthor);
      }
      if (!overrideFields.has('series_name') && series && series.name) {
        updates.push('series_name = ?');
        params.push(series.name);
      }
      if (!overrideFields.has('series_index') && series && series.indexNum != null) {
        updates.push('series_index = ?');
        params.push(series.indexNum);
      }
      if (!overrideFields.has('language') && raw.language) {
        updates.push('language = ?');
        params.push(raw.language);
      }
      if (!overrideFields.has('isbn13') && isbn13) {
        updates.push('isbn13 = ?');
        params.push(isbn13.value13);
      }
      if (updates.length) {
        params.push(bookId);
        run(`UPDATE books SET ${updates.join(', ')} WHERE id = ?`, params);
      }

      // Hash aliases: author/title-derived keys are not stored; only content
      // fingerprints and normalized identifiers belong in book_hashes.
      if (extraction.fingerprint) {
        run('INSERT OR IGNORE INTO book_hashes (book_id, value, kind) VALUES (?, ?, ?)', [
          bookId,
          extraction.fingerprint,
          'fingerprint-128k'
        ]);
      }
      for (const ident of raw.identifiers || []) {
        const value =
          ident.scheme === 'isbn' && ident.value13 ? ident.value13 : ident.value || null;
        if (!value) continue;
        run('INSERT OR IGNORE INTO book_hashes (book_id, value, kind) VALUES (?, ?, ?)', [
          bookId,
          `${ident.scheme}:${value}`,
          `identifier-${ident.scheme}`
        ]);
      }
    }
    return true;
  });
}

/** Used when a file cannot even be read: the book stays listed with filename-derived data. */
function markExtractError(bookId, reason) {
  return transaction(() => {
    // Rows created after migration (legacy adds) may have no metadata row yet.
    run(
      "INSERT OR IGNORE INTO book_metadata (book_id, extractor_version, parse_status) VALUES (?, 0, 'pending')",
      [bookId]
    );
    run(
      `UPDATE book_metadata SET
         extractor_version = ?, parse_status = 'error', error_reason = ?, extracted_at = ?
       WHERE book_id = ?`,
      [EXTRACTOR_VERSION, String(reason || 'extract_failed').slice(0, 300), Date.now(), bookId]
    );
  });
}

// ===== Metadata overrides (Phase 6) =====
function getOverrides(bookId) {
  const rows = getAll(
    'SELECT field_name, value_json, updated_at, updated_by FROM book_overrides WHERE book_id = ?',
    [bookId]
  );
  const out = {};
  for (const r of rows) {
    try {
      out[r.field_name] = {
        value: JSON.parse(r.value_json),
        updated_at: r.updated_at,
        updated_by: r.updated_by
      };
    } catch (e) {
      out[r.field_name] = {
        value: r.value_json,
        updated_at: r.updated_at,
        updated_by: r.updated_by
      };
    }
  }
  return out;
}

function getOverride(bookId, fieldName) {
  const row = getOne(
    'SELECT value_json, updated_at, updated_by FROM book_overrides WHERE book_id = ? AND field_name = ?',
    [bookId, fieldName]
  );
  if (!row) return null;
  try {
    return {
      value: JSON.parse(row.value_json),
      updated_at: row.updated_at,
      updated_by: row.updated_by
    };
  } catch (e) {
    return { value: row.value_json, updated_at: row.updated_at, updated_by: row.updated_by };
  }
}

function setOverride(bookId, fieldName, value, updatedBy = 'user') {
  const now = Date.now();
  run(
    'INSERT OR REPLACE INTO book_overrides (book_id, field_name, value_json, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)',
    [bookId, fieldName, JSON.stringify(value), now, updatedBy]
  );
  return { bookId, fieldName, value, updated_at: now, updated_by: updatedBy };
}

function clearOverride(bookId, fieldName) {
  run('DELETE FROM book_overrides WHERE book_id = ? AND field_name = ?', [bookId, fieldName]);
  return true;
}

function clearAllOverrides(bookId) {
  run('DELETE FROM book_overrides WHERE book_id = ?', [bookId]);
  return true;
}

function getBooksWithOverrides() {
  const rows = getAll('SELECT DISTINCT book_id FROM book_overrides');
  return rows.map((r) => r.book_id);
}

/** Shelf names a book belongs to (Book Information panel). */
function getShelfsForBook(bookId) {
  return getAll(
    `SELECT s.name FROM shelfs s JOIN book_shelfs bs ON s.id = bs.shelf_id
      WHERE bs.book_id = ? ORDER BY s.name ASC`,
    [bookId]
  ).map((r) => r.name);
}

// ===== Book Information payload (built in main; renderer gets pure strings) =====
/**
 * Everything the Book Information dialog needs, composed from trusted rows.
 * The view-model (src/core/bookinfo.js) is pure, never carries books.path or
 * the full content hash, and pre-formats every user-visible string here so
 * the renderer cannot leak internal values by mistake. Returns a copy of the
 * volatile row (reading state lives as-is) plus the view-model itself.
 */
function getBookInfoPayload(bookId) {
  const book = getBookById(bookId);
  if (!book) return null;
  const meta = getBookMetadataRow(bookId);
  const e = (meta && meta.extracted) || {};
  const overrides = getOverrides(bookId);

  const identifiers = [];
  for (const ident of e.identifiers || []) {
    if (!ident) continue;
    const scheme = String(ident.scheme || ident.kind || ident.type || 'other').toLowerCase();
    const value = ident.value13 || ident.value || ident.val;
    if (!value) continue;
    identifiers.push({ kind: scheme === 'isbn' && ident.value13 ? 'isbn13' : scheme, value });
  }

  const seriesEntry = Array.isArray(e.series) && e.series.length ? e.series[0] : null;
  const extras = {
    extracted: {
      title: typeof e.title === 'string' ? e.title : '',
      subtitle: e.subtitle || undefined,
      authors: (Array.isArray(e.authors) ? e.authors : [])
        .map((a) => (a && a.name ? a.name : a))
        .filter(Boolean),
      contributors: Array.isArray(e.contributors) ? e.contributors : [],
      series: seriesEntry && seriesEntry.name ? seriesEntry.name : undefined,
      seriesIndex:
        seriesEntry && seriesEntry.indexNum !== undefined && seriesEntry.indexNum !== null
          ? String(seriesEntry.indexNum)
          : undefined,
      publisher: e.publisher || undefined,
      pubDate: e.pubDate || undefined,
      language: e.language || undefined,
      edition: e.edition || undefined,
      subjects: Array.isArray(e.subjects) ? e.subjects : [],
      identifiers,
      descriptionShort: e.descriptionShort || undefined,
      pageCount: e.pageCount || undefined
    },
    description: getBookDescription(bookId) || undefined,
    quotesCount: getAll('SELECT COUNT(*) AS n FROM quotes WHERE book_id = ?', [bookId])[0].n,
    annotationsCount: getAll('SELECT COUNT(*) AS n FROM annotations WHERE book_id = ?', [bookId])[0]
      .n,
    shelves: getShelfsForBook(bookId),
    overrides: { title: !!overrides.title, author: !!overrides.author }
  };

  const vm = bookinfo.buildBookInfoViewModel(book, extras);
  // The renderer never receives the managed content-addressed path or the raw
  // hash: the view-model already exposes only safe, pre-formatted strings.
  const row = {
    id: book.id,
    title: book.title,
    author: book.author,
    format: book.format,
    status: book.status,
    progress_percent: book.progress_percent,
    favourite: book.favourite,
    total_time_spent: book.total_time_spent,
    date_added: book.date_added,
    last_opened: book.last_opened,
    cover_status: book.cover_status || 'none'
  };
  return { vm, book: row };
}

// Edit history (simple - store in settings or separate table; use book_overrides updated_at as proxy plus a log)
function logEditHistory(bookId, action, details = {}) {
  try {
    const key = 'edit_history_' + bookId;
    const existing = getSetting(key);
    let history = [];
    if (existing) {
      try {
        history = JSON.parse(existing);
      } catch (e) {
        history = [];
      }
    }
    history.unshift({ action, details, at: Date.now() });
    if (history.length > 20) history = history.slice(0, 20);
    setSetting(key, JSON.stringify(history));
    return history;
  } catch (e) {
    return [];
  }
}

function getEditHistory(bookId) {
  try {
    const key = 'edit_history_' + bookId;
    const existing = getSetting(key);
    if (!existing) return [];
    return JSON.parse(existing);
  } catch (e) {
    return [];
  }
}

// ===== Book CRUD =====
/**
 * Insert a book. Duplicate protection is enforced by the DB:
 * - same id -> ignored (never overwrites reading progress)
 * - same content_hash -> ignored by the unique index
 * Returns true when a row was inserted.
 */
function addBook(book) {
  const changes = run(
    `INSERT OR IGNORE INTO books
      (id, path, format, title, author, cover_path, cover_status, last_opened,
       total_time_spent, progress_percent, current_location, status, favourite,
       date_added, search_index, content_hash, file_size, metadata_source, managed, original_path)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      book.id,
      book.path,
      book.format,
      book.title || '',
      book.author || '',
      book.cover_path || null,
      book.cover_status || 'none',
      book.last_opened || 0,
      book.total_time_spent || 0,
      book.progress_percent || 0,
      book.current_location || null,
      book.status || 'unread',
      book.favourite ? 1 : 0,
      book.date_added || Math.floor(Date.now() / 1000),
      ((book.title || '') + ' ' + (book.author || '')).toLowerCase(),
      book.content_hash || null,
      book.file_size || null,
      book.metadata_source || null,
      book.managed ? 1 : 0,
      book.original_path || book.path
    ]
  );
  return changes > 0;
}

function getBookByHash(contentHash) {
  if (!contentHash) return null;
  return getOne('SELECT * FROM books WHERE content_hash = ?', [contentHash]);
}

function getBooksWithoutHash(limit = 500) {
  return getAll('SELECT * FROM books WHERE content_hash IS NULL AND path IS NOT NULL LIMIT ?', [
    limit
  ]);
}

function setContentHashIfEmpty(id, contentHash) {
  try {
    return (
      run('UPDATE books SET content_hash = ? WHERE id = ? AND content_hash IS NULL', [
        contentHash,
        id
      ]) > 0
    );
  } catch (e) {
    // unique index: another row already owns this content
    return false;
  }
}

function setBookCover(id, { coverPath, coverStatus }) {
  return (
    run('UPDATE books SET cover_path = ?, cover_status = ? WHERE id = ?', [
      coverPath || null,
      coverStatus || 'none',
      id
    ]) > 0
  );
}

// Escape LIKE wildcards so a search for "100%" or "a_b" matches literally
// instead of turning user input into a pattern.
function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, (ch) => '\\' + ch);
}

function getBooks(query = '') {
  if (query) {
    return getAll("SELECT * FROM books WHERE search_index LIKE ? ESCAPE '\\' ORDER BY title ASC", [
      `%${escapeLike(query.toLowerCase())}%`
    ]);
  }
  return getAll('SELECT * FROM books ORDER BY title ASC');
}

// Count without materialising every row: the library page only needs a number.
function getBookCount() {
  const row = getOne('SELECT COUNT(*) AS n FROM books');
  return row ? Number(row.n) || 0 : 0;
}

function getBooksByStatus(status) {
  return getAll('SELECT * FROM books WHERE status = ? ORDER BY last_opened DESC', [status]);
}

function getFavouriteBooks() {
  return getAll('SELECT * FROM books WHERE favourite = 1 ORDER BY last_opened DESC');
}

function getTopBooks(limit = 5) {
  return getAll('SELECT * FROM books ORDER BY total_time_spent DESC LIMIT ?', [limit]);
}

function getBookById(id) {
  return getOne('SELECT * FROM books WHERE id = ?', [id]);
}

function getBookByPath(filePath) {
  return getOne('SELECT * FROM books WHERE path = ?', [filePath]);
}

function updateBook(id, updates) {
  if (typeof id !== 'string' || !id || !updates || typeof updates !== 'object') return false;
  const fields = [];
  const values = [];
  for (const [key, value] of Object.entries(updates)) {
    // Column names can never be parameters: only known columns are interpolated.
    if (!ipcSecurity.BOOK_COLUMNS.has(key)) continue;
    fields.push(`${key} = ?`);
    values.push(value === undefined ? null : value);
  }
  if (!fields.length) return false;
  values.push(id);
  return run(`UPDATE books SET ${fields.join(', ')} WHERE id = ?`, values) > 0;
}

/* Used by the file-read IPC allowlist: a path is readable when it is a book's
 * recorded file. original_path (where the user imported it from) is not: the
 * readers only ever open the library copy, and that file may since have been
 * replaced by something else. */
function isKnownBookPath(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false;
  return !!getOne('SELECT 1 AS ok FROM books WHERE path = ? LIMIT 1', [filePath]);
}

function deleteBook(id) {
  return run('DELETE FROM books WHERE id = ?', [id]) > 0;
}

// ===== Import journal =====
function addImport({ sourcePath, state = 'queued' }) {
  run('INSERT INTO imports (source_path, state) VALUES (?, ?)', [sourcePath, state]);
  const row = getOne('SELECT last_insert_rowid() AS id');
  return row ? row.id : null;
}

function updateImport(id, patch = {}) {
  const allowed = ['state', 'book_id', 'content_hash', 'dest_path', 'error', 'attempts'];
  const fields = [];
  const values = [];
  for (const [key, value] of Object.entries(patch)) {
    if (!allowed.includes(key)) continue;
    fields.push(`${key} = ?`);
    values.push(value === undefined ? null : value);
  }
  if (!fields.length) return false;
  fields.push("updated_at = strftime('%s', 'now')");
  values.push(id);
  return run(`UPDATE imports SET ${fields.join(', ')} WHERE id = ?`, values) > 0;
}

function getImport(id) {
  return getOne('SELECT * FROM imports WHERE id = ?', [id]);
}

function getUnfinishedImports() {
  return getAll(`SELECT * FROM imports
    WHERE state NOT IN ('ready', 'failed', 'duplicate', 'cancelled')
    ORDER BY id ASC`);
}

/**
 * A restored backup carries an import journal from another machine. It is
 * operational data, not user data, and its dest_path values must never drive
 * startup cleanup: drop it wholesale.
 */
function clearImportJournal() {
  return run('DELETE FROM imports');
}

function getRecentImports(limit = 50) {
  return getAll('SELECT * FROM imports ORDER BY id DESC LIMIT ?', [limit]);
}

/**
 * Bound the two append-only operational tables: terminal import journal rows
 * and reading sessions older than the stats window. Never touches books,
 * annotations or settings.
 */
function pruneOperationalData(options = {}) {
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const importDays = Number.isFinite(options.importDays) ? options.importDays : 30;
  const sessionDays = Number.isFinite(options.sessionDays) ? options.sessionDays : 365;
  const importCutoff = Math.floor(now / 1000) - Math.max(0, importDays) * 86400;
  const sessionCutoff = new Date(now - Math.max(0, sessionDays) * 86400 * 1000)
    .toISOString()
    .slice(0, 10);

  return {
    imports: run(
      "DELETE FROM imports WHERE state IN ('ready', 'failed', 'duplicate', 'cancelled') AND updated_at < ?",
      [importCutoff]
    ),
    sessions: run('DELETE FROM reading_sessions WHERE day < ?', [sessionCutoff])
  };
}

// ===== Shelfs =====
/* Returns the id of the shelf with this name: the new one, or the existing one
 * when the name is taken (names are UNIQUE, so the insert is then ignored and
 * the freshly generated id would point at nothing). */
function addShelf(name) {
  const id = 'shelf_' + Date.now() + '_' + Math.random().toString(36).slice(2, 11);
  run('INSERT OR IGNORE INTO shelfs (id, name) VALUES (?, ?)', [id, name]);
  const row = getOne('SELECT id FROM shelfs WHERE name = ?', [name]);
  return row ? row.id : id;
}

function getShelfs() {
  return getAll('SELECT * FROM shelfs ORDER BY name ASC');
}

function getShelfBooks(shelfId) {
  return getAll(
    `
    SELECT b.* FROM books b
    JOIN book_shelfs bs ON b.id = bs.book_id
    WHERE bs.shelf_id = ?
    ORDER BY b.title ASC
  `,
    [shelfId]
  );
}

/**
 * Shelves for the shelf page in two queries instead of one per shelf: one
 * joined pass loads a bounded preview of each shelf's books, and the counts are
 * derived from the same rows. Avoids N+1 when a library has many shelves.
 */
function getShelfsWithBooks(limitPerShelf = 20) {
  const limit = Math.max(1, Math.min(50, Number(limitPerShelf) || 20));
  const rows = getAll(`
    SELECT b.*, bs.shelf_id AS _shelf_id
    FROM book_shelfs bs
    JOIN books b ON b.id = bs.book_id
    ORDER BY b.title ASC
  `);
  const counts = new Map();
  const previews = new Map();
  for (const row of rows) {
    const shelfId = row._shelf_id;
    delete row._shelf_id;
    counts.set(shelfId, (counts.get(shelfId) || 0) + 1);
    const preview = previews.get(shelfId) || [];
    if (preview.length < limit) preview.push(row);
    previews.set(shelfId, preview);
  }
  return getShelfs().map((shelf) => ({
    ...shelf,
    book_count: counts.get(shelf.id) || 0,
    books: previews.get(shelf.id) || []
  }));
}

function addBookToShelf(bookId, shelfId) {
  run('INSERT OR IGNORE INTO book_shelfs (book_id, shelf_id) VALUES (?, ?)', [bookId, shelfId]);
}

function removeBookFromShelf(bookId, shelfId) {
  run('DELETE FROM book_shelfs WHERE book_id = ? AND shelf_id = ?', [bookId, shelfId]);
}

function deleteShelf(id) {
  run('DELETE FROM shelfs WHERE id = ?', [id]);
}

// ===== Quotes =====
function addQuote(bookId, text, location) {
  const id = 'quote_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
  run('INSERT INTO quotes (id, book_id, text, page_or_location) VALUES (?, ?, ?, ?)', [
    id,
    bookId,
    text,
    location || ''
  ]);
  return id;
}

function getQuotes(bookId) {
  return getAll('SELECT * FROM quotes WHERE book_id = ? ORDER BY created_at DESC', [bookId]);
}

function getAllQuotes() {
  return getAll(
    'SELECT q.*, b.title as book_title FROM quotes q JOIN books b ON q.book_id = b.id ORDER BY q.created_at DESC'
  );
}

function deleteQuote(id) {
  run('DELETE FROM quotes WHERE id = ?', [id]);
}

// ===== Annotations =====
function addAnnotation(bookId, text, type, location, note) {
  const id = 'annot_' + Date.now() + '_' + Math.random().toString(36).substr(2, 9);
  run(
    'INSERT INTO annotations (id, book_id, text, type, page_or_location, note) VALUES (?, ?, ?, ?, ?, ?)',
    [id, bookId, text, type, location || '', note || '']
  );
  return id;
}

function getAnnotations(bookId) {
  return getAll('SELECT * FROM annotations WHERE book_id = ? ORDER BY created_at DESC', [bookId]);
}

function getAllAnnotations() {
  return getAll(`
    SELECT a.*, b.title AS book_title, b.format AS book_format
    FROM annotations a
    JOIN books b ON a.book_id = b.id
    ORDER BY a.created_at DESC
  `);
}

function deleteAnnotation(id) {
  run('DELETE FROM annotations WHERE id = ?', [id]);
}

// ===== Stats =====
// ===== Reading sessions =====
// Record `seconds` of reading: they go into today's local-time bucket for the
// book (or the 'unknown' sentinel) AND onto the book's total_time_spent, in one
// transaction. One call per slice of reading keeps the Stats chart and the
// per-book totals counting the same seconds exactly once, and a crash loses at
// most the slice since the last call.
function upsertReadingSession(bookId, seconds, day) {
  const secs = Math.floor(Number(seconds));
  if (!Number.isFinite(secs) || secs <= 0) return false;
  const amount = Math.min(secs, 24 * 60 * 60);
  const d = day ? new Date(day) : new Date();
  const key =
    d.getFullYear() +
    '-' +
    String(d.getMonth() + 1).padStart(2, '0') +
    '-' +
    String(d.getDate()).padStart(2, '0');
  return transaction(() => {
    run(
      `INSERT INTO reading_sessions (book_id, day, seconds) VALUES (?, ?, ?)
       ON CONFLICT(book_id, day) DO UPDATE SET seconds = seconds + excluded.seconds`,
      [bookId || 'unknown', key, amount]
    );
    if (bookId) {
      run(
        'UPDATE books SET total_time_spent = COALESCE(total_time_spent, 0) + ? WHERE id = ?',
        [amount, bookId]
      );
    }
    return true;
  });
}

// Test/introspection helper: raw session rows
function getReadingSessionRows() {
  return getAll('SELECT book_id, day, seconds FROM reading_sessions ORDER BY day, book_id');
}

// Reading activity per local-timezone day for the stats chart
function getReadingActivity(days) {
  const requested = Math.floor(Number(days));
  const n = Number.isFinite(requested) ? Math.max(1, Math.min(30, requested)) : 7;
  const rows = getAll(
    `SELECT day, SUM(seconds) as seconds FROM reading_sessions
      WHERE day >= date('now', 'localtime', ?) GROUP BY day ORDER BY day ASC`, // days are local dates
    ['-' + (n - 1) + ' day']
  );
  const byDay = {};
  for (const r of rows) byDay[r.day] = r.seconds;
  const out = [];
  for (let i = n - 1; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const key =
      d.getFullYear() +
      '-' +
      String(d.getMonth() + 1).padStart(2, '0') +
      '-' +
      String(d.getDate()).padStart(2, '0');
    out.push({
      day: key,
      seconds: byDay[key] || 0,
      label: d.toLocaleDateString(undefined, { weekday: 'short' })
    });
  }
  return out;
}

function getStats() {
  const totalBooks = getOne('SELECT COUNT(*) as count FROM books');
  const totalFavourites = getOne('SELECT COUNT(*) as count FROM books WHERE favourite = 1');
  const totalReading = getOne("SELECT COUNT(*) as count FROM books WHERE status = 'reading'");
  const totalFinished = getOne("SELECT COUNT(*) as count FROM books WHERE status = 'finished'");
  const totalTime = getOne('SELECT SUM(total_time_spent) as total FROM books');
  const totalQuotes = getOne('SELECT COUNT(*) as count FROM quotes');
  const totalAnnotations = getOne('SELECT COUNT(*) as count FROM annotations');
  const totalShelfs = getOne('SELECT COUNT(*) as count FROM shelfs');

  return {
    totalBooks: totalBooks ? totalBooks.count : 0,
    totalFavourites: totalFavourites ? totalFavourites.count : 0,
    totalReading: totalReading ? totalReading.count : 0,
    totalFinished: totalFinished ? totalFinished.count : 0,
    totalTimeSeconds: totalTime ? totalTime.total || 0 : 0,
    totalQuotes: totalQuotes ? totalQuotes.count : 0,
    totalAnnotations: totalAnnotations ? totalAnnotations.count : 0,
    totalShelfs: totalShelfs ? totalShelfs.count : 0
  };
}

// ===== Settings / Preferences =====
function setSetting(key, value) {
  run('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', [key, String(value)]);
}

function getSetting(key, defaultValue) {
  const row = getOne('SELECT value FROM settings WHERE key = ?', [key]);
  return row ? row.value : defaultValue || null;
}

function getAllSettings() {
  return getAll('SELECT * FROM settings');
}

// Schema introspection for diagnostics/tests (migration checks).
function getSchemaInfo() {
  const stored = readStoredSchemaVersion();
  return {
    version: stored && stored > 0 ? stored : SCHEMA_VERSION,
    booksColumns: getAll('PRAGMA table_info(books)').map((c) => c.name),
    tables: getAll("SELECT name FROM sqlite_master WHERE type = 'table'").map((r) => r.name),
    indexes: getAll("SELECT name FROM sqlite_master WHERE type = 'index'").map((r) => r.name)
  };
}

// Backup restore: re-point restored book rows to the re-imported file
// Match by content_hash when known, else by original basename (covers rows restored from backup)
function relinkBookByHash(hash, newPath, originalBasename) {
  let row = getOne('SELECT id FROM books WHERE content_hash = ?', [hash]);
  if (!row && originalBasename) {
    row = getOne('SELECT id FROM books WHERE path LIKE ?', ['%' + originalBasename]);
  }
  if (!row) return 0;
  run('UPDATE books SET path = ?, content_hash = ? WHERE id = ?', [newPath, hash, row.id]);
  return 1;
}

// Migration bookkeeping accessors (tests + main-process diagnostics)
function getMigrationBackupInfos() {
  return migrationBackups.slice();
}
function getLastMigrationError() {
  return lastMigrationError;
}

module.exports = {
  _failMigrationV3: null,
  init,
  addBook,
  getBooks,
  getBookCount,
  getBooksByStatus,
  getFavouriteBooks,
  getTopBooks,
  getBookById,
  getBookByPath,
  isKnownBookPath,
  getBookByHash,
  getBooksWithoutHash,
  setContentHashIfEmpty,
  setBookCover,
  updateBook,
  deleteBook,
  addImport,
  updateImport,
  getImport,
  getUnfinishedImports,
  clearImportJournal,
  getRecentImports,
  pruneOperationalData,
  addShelf,
  getShelfs,
  getShelfBooks,
  getShelfsWithBooks,
  addBookToShelf,
  removeBookFromShelf,
  deleteShelf,
  addQuote,
  getQuotes,
  getAllQuotes,
  deleteQuote,
  addAnnotation,
  getAnnotations,
  getAllAnnotations,
  deleteAnnotation,
  getStats,
  getReadingActivity,
  upsertReadingSession,
  getReadingSessionRows,
  setSetting,
  getSetting,
  getAllSettings,
  getSchemaInfo,
  flushDb,
  beginBulkPersistence,
  endBulkPersistence,
  getDbFilePath,
  exportBytes,
  getPersistStats,
  restoreDatabase,
  mergeFromBuffer,
  factoryReset,
  relinkBookByHash,
  transaction,
  getMigrationBackupInfos,
  getLastMigrationError,
  EXTRACTOR_VERSION,
  getPendingExtractBooks,
  getPendingExtractCount,
  getBookMetadataRow,
  getBookDescription,
  writeExtractedResult,
  markExtractError,
  getOverrides,
  getOverride,
  setOverride,
  clearOverride,
  clearAllOverrides,
  getBooksWithOverrides,
  getShelfsForBook,
  getBookInfoPayload,
  logEditHistory,
  getEditHistory
};
