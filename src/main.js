const { app, BrowserWindow, ipcMain, dialog, shell, Menu, clipboard } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { fileURLToPath } = require('url');

// Test/automation hook: keep a smoke run (and any future portable install)
// away from the real library. Normal launches are unchanged.
if (process.env.SCHOLIUM_USER_DATA_DIR) {
  app.setPath('userData', path.resolve(process.env.SCHOLIUM_USER_DATA_DIR));
}

// Single instance: a second `npm start` must focus the existing window, not spawn a new app
const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, argv, workingDirectory) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    queueOpenedFiles(argv, workingDirectory);
  });
}

// Init database and metadata in main process (Node context)
const db = require('./db/database');
const storage = require('./utils/storage');
const pipeline = require('./import/pipeline');
const extraction = require('./worker/extraction');
const backgroundsCore = require('./core/backgrounds');
const backgrounds = require('./backgrounds/store');
const backgroundsProtocol = require('./backgrounds/protocol');
const bookedits = require('./core/bookedits');
const bookinfo = require('./core/bookinfo');
const security = require('./core/ipc-security');
const comicArchive = require('./core/comicarchive');
const backupExport = require('./backup/export');
const backupImport = require('./backup/import');
const backupReset = require('./backup/reset');
const logger = require('./core/logger');

// Terminal output is mirrored to <userData>/logs/scholium.log (rotating). Only
// the instance holding the lock logs: a second launch that is about to quit
// could otherwise rotate the running instance's log file.
if (gotTheLock) logger.init(path.join(app.getPath('userData'), 'logs'));

// A failed save (full disk, read-only folder) used to be logged only. The
// renderer now tells the user, at most once a minute, since every later write
// fails the same way.
const PERSIST_ERROR_NOTICE_MS = 60 * 1000;
let lastPersistErrorNoticeAt = 0;
db.onPersistError((info) => {
  const now = Date.now();
  if (now - lastPersistErrorNoticeAt < PERSIST_ERROR_NOTICE_MS) return;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  lastPersistErrorNoticeAt = now;
  mainWindow.webContents.send('db-persist-error', info);
});

// Must run before app ready: <video>, <img> and fetch() load scholium-bg:// URLs.
backgroundsProtocol.registerScheme();

let mainWindow;
let backgroundStore = null;
const backgroundImportTokens = new Map();

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 800,
    minHeight: 500,
    frame: true,
    autoHideMenuBar: true, // hide File/Edit/View bar until Alt; native window controls stay
    title: 'Scholium',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      webviewTag: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false
    },
    icon: path.join(__dirname, '..', 'assets', 'icon.png')
  });

  // The reader never needs a child window, a top-level navigation or a web
  // permission. All three are refused at the window, and again at app level for
  // any webContents Electron creates on its own.
  const wc = mainWindow.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event, url) => {
    if (url !== wc.getURL()) event.preventDefault();
  });
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.session.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

const RENDERER_DIR = path.join(__dirname, 'renderer');
const MAX_READ_BYTES = 512 * 1024 * 1024;

/* IPC is a trust boundary: only the app's own top-level renderer frame may call
 * a handler. An embedded frame, or a frame showing anything other than the
 * bundled renderer, is refused. */
function trustedSender(event) {
  if (!event || !mainWindow || mainWindow.isDestroyed()) return false;
  try {
    if (event.sender !== mainWindow.webContents) return false;
    const frame = event.senderFrame;
    if (!frame || frame.parent) return false;
    const url = new URL(frame.url);
    if (url.protocol !== 'file:') return false;
    return security.isInsideDir(RENDERER_DIR, fileURLToPath(url));
  } catch (e) {
    return false;
  }
}

function handle(channel, fn) {
  ipcMain.handle(channel, async (event, ...args) => {
    if (!trustedSender(event)) throw new Error('Untrusted IPC sender');
    return fn(event, ...args);
  });
}

/* A renderer-supplied book path is readable only when it is a managed file in
 * userData/books or a path the library recorded at import time.
 *
 * Known limit: the renderer is loaded from file://, and Electron lets a
 * file:// page fetch() other file:// URLs, so this check bounds what IPC hands
 * out, not what a compromised renderer could read on its own. Closing that
 * needs the renderer served from a custom protocol (and covers and books
 * loaded through it); the CSP and sanitizers are what keep book content from
 * running script in the first place. */
function resolveBookFilePath(filePath) {
  const candidate = security.asPath(filePath);
  if (!candidate) return null;
  const booksDir = path.join(app.getPath('userData'), 'books');
  if (!security.isInsideDir(booksDir, candidate) && !db.isKnownBookPath(candidate)) return null;
  try {
    if (!fs.statSync(candidate).isFile()) return null;
  } catch (e) {
    return null;
  }
  return candidate;
}

function readBookFile(filePath) {
  const resolved = resolveBookFilePath(filePath);
  if (!resolved) throw new Error('File is not available');
  if (fs.statSync(resolved).size > MAX_READ_BYTES) throw new Error('File is too large to open');
  // Raw bytes only: a base64 or UTF-8 string would cap books at the maximum JS
  // string length (~512M characters, so ~384 MiB once base64-encoded).
  return { path: resolved, data: fs.readFileSync(resolved) };
}

/* Import sources come from a native dialog or drag-and-drop, so they may live
 * anywhere — but only real files with an importable book extension are accepted. */
function resolveImportSource(filePath) {
  const candidate = security.asPath(filePath);
  if (!candidate || !security.isImportableExtension(candidate)) return null;
  try {
    if (!fs.statSync(candidate).isFile()) return null;
  } catch (e) {
    return null;
  }
  return candidate;
}

// Books the OS hands over ("Open with Scholium", a double-click, a second launch
// with file arguments) wait here until the renderer takes them, so one that
// arrives while the app is still starting is not lost. Only a book extension
// is checked: import-books-run validates the rest and reports what it skips.
const openedFiles = [];
function queueOpenedFiles(argv, cwd) {
  for (const arg of argv) {
    let candidate;
    try {
      // Linux desktop entries pass file:// URIs (%U); the rest are plain paths.
      candidate = arg.startsWith('file://') ? fileURLToPath(arg) : path.resolve(cwd, arg);
    } catch (e) {
      continue;
    }
    if (security.isKnownBookExtension(candidate) && !openedFiles.includes(candidate)) {
      openedFiles.push(candidate);
    }
  }
  if (openedFiles.length && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('opened-files');
  }
}

// Startup can fail (corrupt database, unwritable data folder). The window is
// still created so the UI can explain the problem and offer a retry instead of
// leaving the user with no window at all.
let startupStatus = { ok: true, error: null };
let backgroundHandlerRegistered = false;

async function initializeServices() {
  const initResult = await db.init(app.getPath('userData')); // single data location: userData (DB + covers)
  // A failed schema migration is not a startup crash: db.init restored the
  // pre-migration bytes, but the app must tell the user instead of running
  // against a schema it does not understand.
  if (initResult && initResult.migrationError) {
    const error = /** @type {Error & { migrationError?: string }} */ (
      new Error('Database migration failed: ' + initResult.migrationError)
    );
    error.migrationError = initResult.migrationError;
    throw error;
  }
  storage.ensureLibraryDirs(app.getPath('userData'));

  backgroundStore = backgrounds.createStore(app.getPath('userData'));
  await backgroundStore.ensure();
  // protocol.handle can only be called once per scheme; a startup retry must
  // reuse the handler, which reads the current store through the closure.
  if (!backgroundHandlerRegistered) {
    backgroundsProtocol.registerHandler(() => backgroundStore.dir);
    backgroundHandlerRegistered = true;
  }
}

app.whenReady().then(async () => {
  if (!gotTheLock) return; // losing instance: quit, never touch the DB
  Menu.setApplicationMenu(null); // no native menu bar (UI has its own navigation)

  // One-time migration of legacy covers (~/.scholium/covers) into userData — copy, never move
  try {
    const legacyCovers = path.join(app.getPath('home'), '.scholium', 'covers');
    const coversDir = path.join(app.getPath('userData'), 'covers');
    if (fs.existsSync(legacyCovers) && !fs.existsSync(coversDir)) {
      fs.cpSync(legacyCovers, coversDir, { recursive: true });
    }
  } catch (e) {
    console.error('Legacy covers migration failed:', e.message);
  }

  try {
    await initializeServices();
    startupStatus = { ok: true, error: null };
  } catch (e) {
    startupStatus = {
      ok: false,
      error: (e && e.message) || String(e),
      migrationError: !!(e && e.migrationError)
    };
    console.error('Startup failed:', startupStatus.error);
  }

  backgroundStore
    ?.cleanupOrphans()
    .then((report) => {
      if (
        report.removedMedia ||
        report.removedSidecars ||
        report.removedImages ||
        report.removedTemp
      ) {
        console.log('Background orphan cleanup:', JSON.stringify(report));
      }
    })
    .catch((e) => console.error('Background orphan cleanup failed:', e.message));

  queueOpenedFiles(process.argv, process.cwd());
  createWindow();
  runStartupMaintenance();
});

// Post-crash recovery + one-time identity backfill for older libraries. Runs in the
// background and never blocks the UI; each stage is independently guarded. It
// runs once, after the first startup (or startup retry) that succeeds.
let maintenanceStarted = false;
function runStartupMaintenance() {
  if (maintenanceStarted || !startupStatus.ok) return;
  maintenanceStarted = true;
  setImmediate(async () => {
    try {
      const report = await pipeline.reconcileImports(app.getPath('userData'), {
        sweepOrphans: true
      });
      if (report.pending) console.log('Import reconciliation:', JSON.stringify(report));
    } catch (e) {
      console.error('Import reconciliation failed:', e.message);
    }
    try {
      const pruned = db.pruneOperationalData();
      if (pruned.imports || pruned.sessions) {
        console.log('Pruned operational data:', JSON.stringify(pruned));
      }
    } catch (e) {
      console.error('Operational data pruning failed:', e.message);
    }
    try {
      const backfill = await pipeline.backfillContentHashes(app.getPath('userData'));
      if (backfill.updated) console.log('Content hash backfill:', JSON.stringify(backfill));
    } catch (e) {
      console.error('Content hash backfill failed:', e.message);
    }
    try {
      const covers = await pipeline.backfillCovers(app.getPath('userData'), { limit: 15 });
      if (covers.generated) console.log('Cover backfill:', JSON.stringify(covers));
    } catch (e) {
      console.error('Cover backfill failed:', e.message);
    }
    // v3: background re-extraction of pending metadata records (extractor
    // version 0 seeds). The library has already painted; this only fills
    // fields in and never touches reading state.
    try {
      const result = await pipeline.extractPendingBooks(app.getPath('userData'), { limit: 200 });
      if (result.scanned) console.log('Metadata re-extraction:', JSON.stringify(result));
    } catch (e) {
      console.error('Metadata re-extraction failed:', e.message);
    }
  });
}

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('before-quit', () => {
  // Data safety: flush the database to disk on quit (only the locking instance owns the DB)
  if (!gotTheLock) return;
  extraction.terminateSync(); // kill extraction jobs before the flush
  try {
    db.flushDb();
  } catch (e) {
    console.error('DB flush on quit failed:', e.message);
  }
  logger.shutdown();
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

// Belt and braces for any webContents Electron creates: no new windows, no
// navigation away from the app. A reload of the same page (window.location
// .reload() after a backup restore or factory reset) is still a navigation and
// emits will-navigate, so it is the one destination that stays allowed.
app.on('web-contents-created', (event, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (e, url) => {
    if (url !== contents.getURL()) e.preventDefault();
  });
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

// ============================================================
// IMPORT IPC
// ============================================================

handle('import-books', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: 'Ebooks',
        extensions: [
          'epub',
          'pdf',
          'txt',
          'mobi',
          'azw3',
          'azw',
          'htm',
          'html',
          'xml',
          'xhtml',
          'docx',
          'md',
          'fb2',
          'cbz',
          'cbt'
        ]
      },
      { name: 'All Files', extensions: ['*'] }
    ]
  });
  return result.canceled ? [] : result.filePaths;
});

// Book import, backup export, backup import and factory reset each read or
// rewrite the whole library. Two at once (a restore while an import is still
// writing rows) would interleave their writes, so a second one is refused.
let libraryOperation = null;
async function exclusiveLibraryOperation(label, fn) {
  if (libraryOperation) throw new Error('Wait until the ' + libraryOperation + ' has finished');
  libraryOperation = label;
  try {
    return await fn();
  } finally {
    libraryOperation = null;
  }
}

const MAX_IMPORT_FILES = 5000;

handle('take-opened-files', async () => openedFiles.splice(0));

// Full import pipeline (hash -> parse -> cover -> managed copy -> DB transaction).
// Progress events carry the renderer's batch id, and the summary lists the
// files that were not imported at all, so neither can go missing silently.
handle('import-books-run', async (event, filePaths, batchId) => {
  if (!Array.isArray(filePaths)) throw new Error('Invalid import list');
  const batch = typeof batchId === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(batchId) ? batchId : null;
  const accepted = [];
  const rejected = [];
  filePaths.forEach((filePath, i) => {
    const resolved = i < MAX_IMPORT_FILES ? resolveImportSource(filePath) : null;
    if (resolved) accepted.push(resolved);
    else rejected.push(typeof filePath === 'string' ? filePath : '');
  });
  const sender = event.sender;
  return exclusiveLibraryOperation('book import', async () => {
    const summary = await pipeline.importFiles(accepted, {
      root: app.getPath('userData'),
      concurrency: 2,
      onProgress: (payload) => {
        if (sender && !sender.isDestroyed()) {
          sender.send('import-progress', Object.assign({ batchId: batch }, payload));
        }
      }
    });
    summary.rejected = rejected.slice(0, 100);
    summary.rejectedCount = rejected.length;
    return summary;
  });
});

function sanitizeBookId(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_-]{1,120}$/.test(id) ? id : null;
}

const COVER_FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.(?:jpe?g|png|webp|gif|avif)$/i;

/* Cover files the app may show or delete for a book. Every candidate is inside
 * <userData>/covers: a cover_path restored from someone else's backup can
 * point anywhere, and must never make "Remove from Library" delete that file. */
function coverCandidates(book, safeId) {
  const coversDir = path.join(app.getPath('userData'), 'covers');
  const names = [];
  if (book && typeof book.cover_path === 'string' && book.cover_path) {
    names.push(book.cover_path.split(/[\\/]/).pop());
  }
  if (book && /^[0-9a-f]{64}$/.test(book.content_hash || '')) names.push(book.content_hash + '.jpg');
  names.push(safeId + '.jpg'); // legacy per-id covers
  const out = [];
  for (const name of names) {
    if (!COVER_FILE_NAME.test(name)) continue;
    const candidate = path.join(coversDir, name);
    if (security.isInsideDir(coversDir, candidate) && !out.includes(candidate)) out.push(candidate);
  }
  return out;
}

handle('get-cover-path', async (event, id) => {
  const safeId = sanitizeBookId(id);
  if (!safeId) return null;
  for (const candidate of coverCandidates(db.getBookById(safeId), safeId)) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch (e) {
      /* try next */
    }
  }
  return null;
});

handle('delete-cover', async (event, id) => {
  const safeId = sanitizeBookId(id);
  if (!safeId) return;
  const book = db.getBookById(safeId);
  for (const candidate of coverCandidates(book, safeId)) {
    try {
      if (fs.existsSync(candidate)) fs.unlinkSync(candidate);
    } catch (e) {
      /* ignore */
    }
  }
  if (book) db.setBookCover(safeId, { coverPath: null, coverStatus: 'none' });
});

handle('read-file-buffer', async (event, filePath) => {
  return readBookFile(filePath).data;
});

// ============================================================
// DB IPC (was wrongly required in renderer before)
// ============================================================

// Books (rows are only ever created by the import pipeline and backup restore)
handle('db-get-books', async () => db.getBooks());
handle('db-get-books-query', async (event, query) => {
  if (typeof query !== 'string' || !query.trim()) return db.getBooks();
  return db.getBooks(query);
});
handle('db-get-books-by-status', async (event, status) => db.getBooksByStatus(status));
handle('db-get-favourites', async () => db.getFavouriteBooks());
handle('db-get-top-books', async (event, limit) => db.getTopBooks(limit));
handle('db-get-book-by-id', async (event, id) => db.getBookById(id));
handle('db-update-book', async (event, payload) => {
  if (!security.isPlainObject(payload)) return false;
  const id = security.asBookId(payload.id);
  if (!id) return false;
  const updates = security.sanitizeBookUpdates(payload.updates);
  if (!updates) return false;
  return db.updateBook(id, updates);
});
handle('db-apply-book-edits', async (event, payload) => {
  try {
    return bookedits.applyBookEdits(db, payload || {});
  } catch (e) {
    return { success: false, error: (e && e.message) || 'apply-book-edits-failed' };
  }
});

// Book Information dialog data: view-model built in main from trusted rows.
handle('book-info-get', async (event, id) => {
  try {
    const payload = db.getBookInfoPayload(id);
    if (payload && payload.vm && payload.vm.file) {
      // The managed library folder is resolved here, in the main process, from
      // the storage layout. The core view-model deliberately never carries it
      // (bookinfo invariant tests: no managed path or folder in the payload).
      const dirs = storage.getLibraryDirs(app.getPath('userData'));
      if (dirs && dirs.books) {
        payload.vm.file.libraryFolder = dirs.books;
        payload.vm.file.libraryFolderDisplay = bookinfo.middleTruncate(dirs.books, 60);
        payload.vm.file.isLibraryCopyOnly = !payload.vm.file.folder;
      }
    }
    return payload;
  } catch (e) {
    console.error('book-info-get failed:', e.message);
    return null;
  }
});

// Rename dialog data (display filename, cleaned suggestion, override flags).
handle('book-rename-info', async (event, id) => {
  try {
    return bookedits.renameInfo(db, id);
  } catch (e) {
    console.error('book-rename-info failed:', e.message);
    return null;
  }
});

// Folder actions carry only the book id and a kind - the filesystem path is
// resolved in the main process from trusted database rows, never from the renderer.
handle('show-book-in-folder', async (event, payload) => {
  try {
    const { id, kind } = payloadOf(payload);
    const book = db.getBookById(id);
    if (!book) return { success: false, error: 'book-not-found' };
    const original = book.original_path && String(book.original_path).trim();
    const managed = book.path && String(book.path).trim();
    let target = '';
    if (kind === 'library') {
      target = managed || '';
    } else if (original && fs.existsSync(original)) {
      target = original;
    } else if (managed) {
      target = managed; // managed copy is verified content: reveal the library file
    }
    if (!target) return { success: false, error: 'no-path' };
    if (!fs.existsSync(target)) return { success: false, error: 'not-found', target };
    shell.showItemInFolder(target);
    return { success: true, kind: target === original ? 'original' : 'library' };
  } catch (e) {
    return { success: false, error: (e && e.message) || 'show-book-in-folder-failed' };
  }
});

// The full fingerprint lives in the main process only: it is copied to the
// clipboard, but is never part of any renderer payload.
handle('copy-book-hash', async (event, id) => {
  try {
    const book = db.getBookById(id);
    const hash = book && typeof book.content_hash === 'string' ? book.content_hash.trim() : '';
    if (!/^[0-9a-f]{64}$/.test(hash)) return { success: false, error: 'no-hash' };
    clipboard.writeText(hash);
    return { success: true };
  } catch (e) {
    return { success: false, error: (e && e.message) || 'copy-book-hash-failed' };
  }
});
handle('db-delete-book', async (event, id) => db.deleteBook(id));

// Copy and Share from the reader. The page's own navigator.clipboard needs the
// clipboard-sanitized-write permission, which the permission handler refuses.
const MAX_CLIPBOARD_TEXT = 1024 * 1024;
handle('clipboard-write-text', async (event, text) => {
  if (typeof text !== 'string' || !text || text.length > MAX_CLIPBOARD_TEXT) {
    return { success: false, error: 'bad-text' };
  }
  clipboard.writeText(text);
  return { success: true };
});

// Payload objects are destructured inside the handlers, so a missing argument
// is a clear rejection instead of a TypeError thrown before any check runs.
function payloadOf(value) {
  return security.isPlainObject(value) ? value : {};
}

function requireText(value, label, max = 100000) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) {
    throw new Error(label + ' is missing or too long');
  }
  return value;
}

// Shelves
handle('db-add-shelf', async (event, name) => {
  const clean = typeof name === 'string' ? name.trim() : '';
  if (!clean || clean.length > 80) throw new Error('Enter a shelf name of 1 to 80 characters');
  return db.addShelf(clean);
});
handle('db-get-shelfs', async () => db.getShelfs());
handle('db-get-shelfs-with-books', async (event, limit) =>
  db.getShelfsWithBooks(security.sanitizeShelfPreviewLimit(limit))
);
handle('db-add-book-to-shelf', async (event, payload) => {
  const { bookId, shelfId } = payloadOf(payload);
  return db.addBookToShelf(bookId, shelfId);
});
handle('db-remove-book-from-shelf', async (event, payload) => {
  const { bookId, shelfId } = payloadOf(payload);
  return db.removeBookFromShelf(bookId, shelfId);
});
handle('db-delete-shelf', async (event, id) => db.deleteShelf(id));

// Quotes
handle('db-add-quote', async (event, payload) => {
  const { bookId, text, location } = payloadOf(payload);
  return db.addQuote(bookId, requireText(text, 'Quote text'), location);
});
handle('db-get-all-quotes', async () => db.getAllQuotes());
handle('db-delete-quote', async (event, id) => db.deleteQuote(id));

// Annotations
handle('db-add-annotation', async (event, payload) => {
  const { bookId, text, type, location, note } = payloadOf(payload);
  return db.addAnnotation(
    bookId,
    requireText(text, 'Highlighted text'),
    type === 'note' ? 'note' : 'highlight',
    location,
    note
  );
});
handle('db-get-annotations', async (event, bookId) => db.getAnnotations(bookId));
handle('db-get-all-annotations', async () => db.getAllAnnotations());
handle('db-delete-annotation', async (event, id) => db.deleteAnnotation(id));

// Stats
handle('db-get-stats', async () => db.getStats());
handle('db-get-reading-activity', async (event, days) => db.getReadingActivity(days));
// Adds the seconds to both the day bucket and the book's total (see database.js).
handle('db-upsert-reading-session', async (event, payload) => {
  const { bookId, seconds } = payloadOf(payload);
  return db.upsertReadingSession(security.asBookId(bookId), seconds);
});

// ============================================================
// PREFERENCES (SQLite Settings table via IPC)
// ============================================================

handle('setting-set', async (event, payload) => {
  if (!security.isPlainObject(payload)) return false;
  if (!security.isAllowedSettingKey(payload.key)) return false;
  // Background keys go through the same validator as bg-settings-set, so no
  // value can skip the ranges and enums in core/backgrounds.
  const value = payload.key.startsWith('bg.')
    ? backgroundsCore.encodeSettingValue(payload.key, payload.value)
    : security.sanitizeSettingValue(payload.value);
  if (value === null) return false;
  db.setSetting(payload.key, value);
  return true;
});

handle('setting-get', async (event, key) => {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_.-]{1,80}$/.test(key)) return null;
  return db.getSetting(key);
});

handle('setting-get-all', async () => {
  const rows = db.getAllSettings();
  const result = {};
  for (const row of rows) result[row.key] = row.value;
  return result;
});

// Reset is driven by the canonical SETTING_DEFAULTS map (and the dynamic key
// families), so a newly added setting cannot be silently left behind.
handle('reset-settings', async () => {
  for (const [key, value] of Object.entries(security.SETTING_DEFAULTS)) {
    db.setSetting(key, value);
  }
  for (const row of db.getAllSettings()) {
    if (typeof row.key === 'string' && row.key.startsWith('readerFontSize.')) {
      db.setSetting(row.key, security.READER_FONT_SIZE_DEFAULT);
    }
  }
  // Backgrounds are settings too: reset preferences, never delete media files.
  for (const key of backgroundsCore.SETTINGS_KEYS) {
    const encoded = backgroundsCore.encodeSettingValue(key, backgroundsCore.SETTINGS_DEFAULTS[key]);
    if (encoded !== null) db.setSetting(key, encoded);
  }
  return { success: true };
});

// ============================================================
// BACKGROUNDS
// ============================================================

function readBackgroundSettings() {
  const rows = db.getAllSettings();
  const bgRows = rows.filter((row) => typeof row.key === 'string' && row.key.startsWith('bg.'));
  return backgroundsCore.normalizeSettings(bgRows);
}

function requireBackgroundStore() {
  if (!backgroundStore) throw new Error('Backgrounds are not ready');
  return backgroundStore;
}

handle('bg-is-text-based', async (event, formatOrExt) => {
  return backgroundsCore.isTextBased(formatOrExt);
});

handle('bg-pick', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import background',
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: 'Images and videos',
        extensions: [
          'mp4',
          'webm',
          'mov',
          'mkv',
          'gif',
          'webp',
          'png',
          'jpg',
          'jpeg',
          'avif',
          'bmp'
        ]
      }
    ]
  });
  return result.canceled ? [] : result.filePaths;
});

handle('bg-import', async (event, payload) => {
  if (!payload || typeof payload !== 'object') {
    return { success: false, code: 'bad_request', message: 'Invalid import request' };
  }
  const sourcePath = payload.sourcePath;
  const requestId = payload.requestId;
  // The id is checked first and must be free: a reused id would let the first
  // import's cleanup drop the second one's cancel token.
  if (typeof requestId !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(requestId)) {
    return { success: false, code: 'bad_request', message: 'Invalid import id' };
  }
  if (backgroundImportTokens.has(requestId)) {
    return { success: false, code: 'bad_request', message: 'This import is already running' };
  }
  if (typeof sourcePath !== 'string' || !sourcePath || sourcePath.length > 4096) {
    return { success: false, code: 'bad_path', message: 'Invalid file path' };
  }
  if (!security.isKnownMediaExtension(sourcePath)) {
    return { success: false, code: 'bad_path', message: 'Unsupported media file' };
  }
  try {
    if (!fs.statSync(sourcePath).isFile()) {
      return { success: false, code: 'bad_path', message: 'Invalid file path' };
    }
  } catch (e) {
    return { success: false, code: 'bad_path', message: 'Invalid file path' };
  }
  const token = { cancelled: false };
  backgroundImportTokens.set(requestId, token);
  try {
    const info = await requireBackgroundStore().importFile(sourcePath, {
      token,
      onProgress: (progress) => {
        if (event.sender && !event.sender.isDestroyed()) {
          event.sender.send('bg-import-progress', Object.assign({ requestId }, progress));
        }
      }
    });
    return { success: true, requestId, info };
  } catch (e) {
    return { success: false, requestId, code: e.code || 'import_failed', message: e.message };
  } finally {
    backgroundImportTokens.delete(requestId);
  }
});

handle('bg-cancel-import', async (event, requestId) => {
  if (typeof requestId !== 'string') return false;
  const token = backgroundImportTokens.get(requestId);
  if (!token) return false;
  token.cancelled = true;
  return true;
});

handle('bg-probe-info', async (event, id) => {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
    return { success: false, code: 'bad_id', message: 'Invalid background' };
  }
  try {
    return { success: true, info: await requireBackgroundStore().probeInfo(id) };
  } catch (e) {
    return { success: false, code: e.code || 'probe_failed', message: e.message };
  }
});

// Renderer-side decode probes are cross-checked here against the pixel cap and
// the one memory-level table, so the dialog and the stored level never diverge.
handle('bg-assess', async (event, probe) => {
  if (!probe || typeof probe !== 'object') {
    return { success: false, code: 'bad_request', message: 'Invalid media description' };
  }
  const width = Number(probe.width);
  const height = Number(probe.height);
  const pixels = backgroundsCore.checkPixelCount(width, height);
  if (!pixels.ok) {
    return {
      success: false,
      code: pixels.reason,
      message:
        pixels.reason === 'too_many_pixels'
          ? 'This image is too large (more than 100 megapixels).'
          : 'This file has no usable picture.'
    };
  }
  const kind = probe.kind === 'video' ? 'video' : probe.kind === 'animated' ? 'animated' : 'image';
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  const level = backgroundsCore.memoryLevelFor({
    kind,
    width,
    height,
    fps: Number(probe.fps),
    frames: Number(probe.frames),
    totalMem,
    freeMem
  });
  return {
    success: true,
    level,
    totalMem,
    freeMem,
    warn: backgroundsCore.shouldWarnForImport(kind, level, false)
  };
});

handle('bg-list', async () => {
  try {
    return { success: true, items: await requireBackgroundStore().list() };
  } catch (e) {
    return { success: false, code: 'list_failed', message: e.message, items: [] };
  }
});

handle('bg-finalize', async (event, payload) => {
  if (!security.isPlainObject(payload) || !security.asContentHash(payload.id)) {
    return { success: false, code: 'bad_request', message: 'Invalid finalize request' };
  }
  try {
    const item = await requireBackgroundStore().finalize(
      payload.id,
      {
        probe: payload.probe,
        poster: payload.poster,
        thumb: payload.thumb,
        posterOnly: !!payload.posterOnly,
        name: payload.name,
        originalName: payload.originalName,
        size: payload.size,
        format: payload.format
      },
      { totalMem: os.totalmem(), freeMem: os.freemem() }
    );
    return { success: true, item };
  } catch (e) {
    return { success: false, code: e.code || 'finalize_failed', message: e.message };
  }
});

handle('bg-apply', async (event, id) => {
  try {
    if (id === '' || id === null || id === undefined) {
      db.setSetting('bg.applied', '');
      return { success: true, settings: readBackgroundSettings() };
    }
    if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
      return { success: false, code: 'bad_id', message: 'Invalid background' };
    }
    const store = requireBackgroundStore();
    const sidecar = await store.readSidecar(id);
    if (!sidecar) return { success: false, code: 'missing', message: 'Background not found' };
    const ext = await store.mediaExtFor(id);
    if (!ext && !sidecar.posterOnly) {
      return { success: false, code: 'missing_media', message: 'Background file is missing' };
    }
    db.setSetting('bg.applied', id);
    return { success: true, settings: readBackgroundSettings() };
  } catch (e) {
    return { success: false, code: 'apply_failed', message: e.message };
  }
});

handle('bg-remove', async (event, id) => {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) {
    return { success: false, code: 'bad_id', message: 'Invalid background' };
  }
  try {
    const result = await requireBackgroundStore().remove(id);
    if (db.getSetting('bg.applied', '') === id) db.setSetting('bg.applied', '');
    return { success: true, removed: result.removed, settings: readBackgroundSettings() };
  } catch (e) {
    return { success: false, code: 'remove_failed', message: e.message };
  }
});

handle('bg-settings-get', async () => readBackgroundSettings());

handle('bg-settings-set', async (event, patch) => {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
    return {
      success: false,
      code: 'bad_request',
      message: 'Invalid settings',
      settings: readBackgroundSettings()
    };
  }
  for (const key of Object.keys(patch)) {
    if (backgroundsCore.SETTINGS_KEYS.indexOf(key) === -1) continue;
    const encoded = backgroundsCore.encodeSettingValue(key, patch[key]);
    if (encoded === null) continue;
    db.setSetting(key, encoded);
  }
  return { success: true, settings: readBackgroundSettings() };
});

handle('bg-memory-info', async () => {
  let workingSetMB = null;
  try {
    // workingSetSize (KB) exists on every platform; privateBytes is
    // Windows-only, so the figure used to be null on Linux and macOS.
    const metrics = app.getAppMetrics();
    const workingSetKb = metrics.reduce((sum, metric) => {
      const mem = metric && metric.memory;
      return sum + (mem && Number.isFinite(mem.workingSetSize) ? mem.workingSetSize : 0);
    }, 0);
    if (workingSetKb > 0) workingSetMB = Math.round(workingSetKb / 1024);
  } catch (e) {
    /* app metrics are optional */
  }
  return {
    totalMem: os.totalmem(),
    freeMem: os.freemem(),
    workingSetMB
  };
});

// ============================================================
// SHELL + EXTERNAL
// ============================================================

handle('open-external', async (event, url) => {
  const safeUrl = security.sanitizeExternalUrl(url);
  if (!safeUrl) return { success: false, error: 'blocked-url' };
  await shell.openExternal(safeUrl);
  return { success: true };
});

handle('open-path', async (event, target) => {
  const resolved = security.asPath(target);
  if (!resolved) return { success: false, error: 'bad-path' };
  if (!security.isInsideDir(app.getPath('userData'), resolved)) {
    return { success: false, error: 'blocked-path' };
  }
  try {
    if (!fs.statSync(resolved).isDirectory()) return { success: false, error: 'bad-path' };
  } catch (e) {
    return { success: false, error: 'bad-path' };
  }
  const error = await shell.openPath(resolved);
  return error ? { success: false, error } : { success: true };
});

// ============================================================
// APP META
// ============================================================

handle('get-startup-status', async () => startupStatus);

handle('retry-startup', async () => {
  try {
    await initializeServices();
    startupStatus = { ok: true, error: null };
    runStartupMaintenance(); // never ran: the first startup had failed
  } catch (e) {
    startupStatus = {
      ok: false,
      error: (e && e.message) || String(e),
      migrationError: !!(e && e.migrationError)
    };
    console.error('Startup retry failed:', startupStatus.error);
  }
  return startupStatus;
});

handle('get-library-folder', async () => {
  // Single data location: DB and covers live under userData (see item 6 migration)
  return app.getPath('userData');
});
handle('get-app-version', async () => app.getVersion());

let pendingBackup = null;

let lastBackupProgressAt = 0;
let lastBackupPercent = -1;
function sendBackupProgress(progress) {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const done = Number(progress && progress.done) || 0;
  const total = Number(progress && progress.total) || 0;
  const percent = total > 0 ? Math.floor((done / total) * 100) : 0;
  const now = Date.now();
  if (
    progress.stage !== 'done' &&
    now - lastBackupProgressAt < 100 &&
    percent === lastBackupPercent
  ) {
    return;
  }
  lastBackupProgressAt = now;
  lastBackupPercent = percent;
  mainWindow.webContents.send('backup-progress', progress);
}

handle('export-data', async () =>
  exclusiveLibraryOperation('backup export', () => exportData())
);

async function exportData() {
  const result = await dialog.showSaveDialog(mainWindow, {
    title: 'Export Scholium Data',
    defaultPath: 'scholium-backup.zip',
    filters: [{ name: 'ZIP Archive', extensions: ['zip'] }]
  });
  if (result.canceled || !result.filePath) return null;

  const exported = await backupExport.exportBackup({
    dataDir: app.getPath('userData'),
    db,
    appVersion: app.getVersion(),
    filePath: result.filePath,
    onProgress: sendBackupProgress
  });
  return exported.filePath;
}

// Step one of an import: pick and validate the archive, then let the renderer
// ask Replace or Merge. Nothing is written until import-backup runs.
handle('pick-backup', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    title: 'Import Scholium Data',
    properties: ['openFile'],
    filters: [{ name: 'ZIP Archive', extensions: ['zip'] }]
  });
  if (result.canceled || !result.filePaths[0]) return null;

  const filePath = result.filePaths[0];
  const info = await backupImport.inspectBackup(filePath);
  pendingBackup = { path: filePath, size: info.stat.size, mtimeMs: info.stat.mtimeMs };
  return { path: filePath, manifest: info.manifest };
});

handle('import-backup', async (event, filePath, mode) => {
  if (!pendingBackup) throw new Error('Choose a backup file first');
  const candidate = security.asPath(filePath);
  if (!candidate || path.resolve(candidate) !== path.resolve(pendingBackup.path)) {
    throw new Error('Choose a backup file first');
  }
  if (mode !== 'replace' && mode !== 'merge') throw new Error('Unknown import mode');

  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch (e) {
    throw new Error('Backup file could not be read');
  }
  if (stat.size !== pendingBackup.size || stat.mtimeMs !== pendingBackup.mtimeMs) {
    throw new Error('The backup file changed. Choose it again.');
  }

  const imported = await exclusiveLibraryOperation('backup import', () =>
    backupImport.importBackup({
      dataDir: app.getPath('userData'),
      db,
      filePath: candidate,
      mode,
      onProgress: sendBackupProgress
    })
  );
  pendingBackup = null;
  dropComicCache();
  return imported;
});

handle('factory-reset', async () => {
  const result = await exclusiveLibraryOperation('factory reset', () =>
    backupReset.factoryReset({ dataDir: app.getPath('userData'), db })
  );
  dropComicCache();
  return result;
});

// ============================================================
// COMIC READER: pages from CBZ/CBT archives (hardened zip and tar readers)
// ============================================================

const COMIC_MIME = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  avif: 'image/avif'
};
const MAX_COMIC_PAGES = 2000;
const MAX_COMIC_PAGE_BYTES = 64 * 1024 * 1024;
const COMIC_CACHE_IDLE_MS = 60 * 1000;

// The open comic stays parsed between page turns (each turn used to read and
// parse the whole archive again). One comic at a time; it is dropped after a
// minute without requests, when another comic opens or when the file changes.
let comicCache = null;

function dropComicCache() {
  if (comicCache) clearTimeout(comicCache.timer);
  comicCache = null;
}

function openComicArchive(filePath) {
  const resolved = resolveBookFilePath(filePath);
  if (!resolved) return null;
  let stat;
  try {
    stat = fs.statSync(resolved);
  } catch (e) {
    return null;
  }
  const cached = comicCache;
  if (
    !cached ||
    cached.path !== resolved ||
    cached.size !== stat.size ||
    cached.mtimeMs !== stat.mtimeMs
  ) {
    dropComicCache();
    try {
      const archive = comicArchive.openComic(fs.readFileSync(resolved));
      if (!archive.ok) return null;
      const files = comicArchive.pageEntries(archive).slice(0, MAX_COMIC_PAGES);
      comicCache = { path: resolved, size: stat.size, mtimeMs: stat.mtimeMs, archive, files };
    } catch (e) {
      return null;
    }
  }
  clearTimeout(comicCache.timer);
  comicCache.timer = setTimeout(dropComicCache, COMIC_CACHE_IDLE_MS);
  return comicCache;
}

function comicMimeFor(name) {
  const ext = String(name).split('.').pop().toLowerCase();
  return COMIC_MIME[ext] || 'application/octet-stream';
}

handle('comic-get-page-base64', async (event, payload) => {
  if (!security.isPlainObject(payload)) return null;
  const index = Number(payload.index);
  if (!Number.isInteger(index) || index < 0 || index >= MAX_COMIC_PAGES) return null;
  const opened = openComicArchive(payload.filePath);
  if (!opened || index >= opened.files.length) return null;
  const entry = opened.files[index];
  const read = opened.archive.readEntry(entry.name, {
    maxBytes: MAX_COMIC_PAGE_BYTES,
    ratioCap: 200
  });
  if (!read.ok) return null;
  return `data:${comicMimeFor(entry.name)};base64,${read.data.toString('base64')}`;
});

handle('comic-get-page-count', async (event, filePath) => {
  const opened = openComicArchive(filePath);
  return opened ? opened.files.length : 0;
});

// ============================================================
// EPUB CONTENT EXTRACTION (for fallback renderer)
// ============================================================

handle('epub-get-content', async (event, filePath) => {
  const resolved = resolveBookFilePath(filePath);
  if (!resolved) return { success: false, error: 'File is not available' };
  try {
    const epub = require('./utils/epub');
    return await epub.getEpubContent(resolved);
  } catch (e) {
    return { success: false, error: 'Could not read EPUB' };
  }
});

// ============================================================
// MOBI/AZW3 EXTRACTION
// ============================================================

handle('fb2-get-text', async (event, filePath) => {
  const resolved = resolveBookFilePath(filePath);
  if (!resolved) return { success: false, error: 'File is not available' };
  try {
    const mobi = require('./utils/mobi');
    const data = fs.readFileSync(resolved);
    const decoded = mobi.smartDecodePublic(data); // honors BOM / declared XML encoding / cp1252
    const cheerio = require('cheerio');
    const $ = cheerio.load(decoded, { xmlMode: true });
    // FictionBook: drop service elements, keep readable text with paragraph breaks
    $('description, stylesheet, binary').remove();
    $('body, section, title, p, epigraph, cite, text-author, subtitle, poem, stanza, v').each(
      (i, el) => {
        $(el).append('\n');
      }
    );
    const text = $('FictionBook').text() || $.root().text();
    return {
      success: true,
      text: text
        .replace(/\n{3,}/g, '\n\n')
        .replace(/[ \t]+/g, ' ')
        .trim()
    };
  } catch (e) {
    return { success: false, error: 'Could not read FB2' };
  }
});

handle('epub-read-image', async (event, payload) => {
  if (!security.isPlainObject(payload)) return { success: false, error: 'Invalid request' };
  const resolved = resolveBookFilePath(payload.epubPath);
  const imagePath = security.asString(payload.imagePath, 4096);
  if (!resolved || !imagePath) return { success: false, error: 'Invalid request' };
  try {
    const epub = require('./utils/epub');
    return await epub.readEpubImage(resolved, imagePath);
  } catch (e) {
    return { success: false, error: 'Could not read image' };
  }
});

handle('mobi-get-text', async (event, filePath) => {
  const resolved = resolveBookFilePath(filePath);
  if (!resolved) return { success: false, error: 'File is not available' };
  try {
    const mobi = require('./utils/mobi');
    const result = mobi.extractText(resolved); // DRM and HUFF/CDIC books come back as unsupported
    return result;
  } catch (e) {
    return { success: false, error: 'Could not read MOBI' };
  }
});

