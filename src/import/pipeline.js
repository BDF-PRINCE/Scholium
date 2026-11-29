/* Book import pipeline.
   Stage order per file:
     queued -> hashing -> parsing -> generating_cover -> copying -> ready
                                      \-> failed (actionable error, bounded retries)
   - Source files are never modified.
   - Every import keeps a verified copy in <library>/books/<sha256><ext>.
   - Duplicate identity is the SHA-256 of the file content, enforced by the DB.
   - Covers are encoded JPEGs in <library>/covers/<sha256>.jpg (or an explicit placeholder).
   - Every transition is journaled in the `imports` table for crash recovery. */
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const metadata = require('../utils/metadata');
const pdf = require('../utils/pdf');
const images = require('../utils/images');
const storage = require('../utils/storage');
const db = require('../db/database');
const extraction = require('../worker/extraction');

const STATES = Object.freeze({
  QUEUED: 'queued',
  HASHING: 'hashing',
  PARSING: 'parsing',
  GENERATING_COVER: 'generating_cover',
  COPYING: 'copying',
  READY: 'ready',
  DUPLICATE: 'duplicate',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

const MAX_ATTEMPTS = 3;
const DEFAULT_CONCURRENCY = 2;

// One log line per distinct cover failure, not one per file.
const coverErrorLogged = new Set();

class ImportError extends Error {
  /** @param {string} code @param {string} message @param {{permanent?: boolean, cause?: unknown}} [options] */
  constructor(code, message, { permanent = true, cause } = {}) {
    super(message);
    this.name = 'ImportError';
    this.code = code;
    this.permanent = permanent;
    if (cause) this.cause = cause;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fileSizeOf(filePath) {
  try {
    return fs.statSync(filePath).size;
  } catch (e) {
    return 0;
  }
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function isTransient(error) {
  if (!error) return false;
  if (error.permanent === true) return false;
  if (error.permanent === false) return true;
  return (
    error.transient === true ||
    [
      'parse_timeout',
      'render_timeout',
      'file_busy',
      'too_many_files',
      'copy_verify_mismatch'
    ].includes(error.code)
  );
}

function errorCode(error) {
  return (error && (error.code || error.name)) || 'import_failed';
}

function errorMessage(error) {
  const code = errorCode(error);
  const message = error && error.message ? error.message : 'Unknown import error';
  return `${code}: ${message}`.slice(0, 1000);
}

function emitProgress(onProgress, payload) {
  try {
    onProgress(payload);
  } catch (e) {
    /* progress must never break an import */
  }
}

/**
 * Fast content fingerprint: SHA-256 over (first 128 KiB ++ last 128 KiB).
 * Bounded read on the main thread (256 KiB max); the full SHA-256 identity
 * computed in the hashing stage stays authoritative.
 */
async function contentFingerprint(filePath, size) {
  const crypto = require('crypto');
  const CHUNK = 128 * 1024;
  if (size <= 0) return null;
  const handle = await fsp.open(filePath, 'r');
  try {
    const hash = crypto.createHash('sha256');
    const chunks = [];
    const head = Buffer.alloc(Math.min(CHUNK, size));
    const headRead = await handle.read(head, 0, head.length, 0);
    chunks.push(head.subarray(0, headRead.bytesRead));
    if (size > CHUNK) {
      const tail = Buffer.alloc(Math.min(CHUNK, size - CHUNK));
      const tailRead = await handle.read(tail, 0, tail.length, size - tail.length);
      chunks.push(tail.subarray(0, tailRead.bytesRead));
    }
    hash.update(Buffer.concat(chunks));
    return 'fp1:' + hash.digest('hex').slice(0, 32);
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Adapter: a core extraction record -> the legacy { title, author, coverBuffer }
 * shape the pipeline and renderer already consume. Extraction status and the
 * full record are kept separately for book_metadata; the resolved values in
 * books come from the filename fallback below when extraction found nothing.
 */
function rawToLegacyMeta(raw, ext, titleFallback, coverBuffer) {
  if (!raw)
    return {
      title: titleFallback,
      author: '',
      coverBuffer: null,
      titleSource: 'filename',
      authorSource: 'none',
      metadataSource: 'filename'
    };
  const primary = Array.isArray(raw.authors) && raw.authors.length ? raw.authors[0] : null;
  const titleOk = typeof raw.title === 'string' && raw.title.length > 0;
  const authorOk = !!(primary && primary.name);
  return {
    title: titleOk ? raw.title : titleFallback,
    author: authorOk ? primary.name : '',
    coverBuffer: coverBuffer || null,
    titleSource: titleOk ? 'embedded' : 'filename',
    authorSource: authorOk ? 'embedded' : 'none',
    metadataSource: titleOk ? (ext === '.epub' ? 'epub-opf' : 'embedded') : 'filename'
  };
}

function setState(ctx, state, extra = {}) {
  if (ctx.importId) db.updateImport(ctx.importId, { state });
  emitProgress(ctx.onProgress, {
    type: 'progress',
    index: ctx.index,
    total: ctx.total,
    path: ctx.sourcePath,
    state,
    ...extra
  });
}

async function repairDuplicatePath(book, hash, sourcePath, root) {
  if (!book.managed) return book.path;
  if (book.path) {
    const existing = await storage.verifyFile(book.path, { hash });
    if (existing.ok) return book.path;
  }
  // The managed copy is missing or corrupt: restore it from the file the user
  // just picked, keeping the same content-addressed identity.
  const extension = storage.safeExtension(book.path || sourcePath);
  const dest = storage.bookDestForHash(root, hash, extension);
  try {
    const copied = await storage.copyAtomic(sourcePath, dest, {
      expectedHash: hash,
      expectedSize: fs.statSync(sourcePath).size
    });
    db.updateBook(book.id, { path: dest, file_size: copied.size });
    return dest;
  } catch (e) {
    return book.path;
  }
}

async function importOne(job) {
  const {
    sourcePath,
    index,
    total,
    root,
    limits,
    onProgress,
    titleFallback = metadata.titleFromFilename(sourcePath)
  } = job;
  const timings = { hash: 0, parse: 0, cover: 0, copy: 0, db: 0 };
  const warnings = [];
  const startedAt = Date.now();
  const importId = db.addImport({ sourcePath, state: STATES.QUEUED });
  const ctx = { importId, sourcePath, index, total, onProgress };

  let attempt = 0;
  while (attempt < MAX_ATTEMPTS) {
    attempt++;
    db.updateImport(importId, { attempts: attempt, error: null });
    setState(ctx, STATES.QUEUED);

    try {
      // ---------- hash ----------
      const hashStart = Date.now();
      let stat;
      try {
        stat = await fsp.stat(sourcePath);
      } catch (e) {
        throw new ImportError('source_missing', 'Source file is missing: ' + sourcePath, {
          cause: e
        });
      }
      if (!stat.isFile())
        throw new ImportError('not_a_file', 'Source path is not a file: ' + sourcePath);

      setState(ctx, STATES.HASHING);
      const { hash } = await storage.hashFileStreaming(sourcePath);
      timings.hash += Date.now() - hashStart;
      db.updateImport(importId, { content_hash: hash });

      // ---------- duplicate detection (content, not path) ----------
      const duplicate = db.getBookByHash(hash);
      if (duplicate) {
        const repairedPath = await repairDuplicatePath(duplicate, hash, sourcePath, root);
        db.updateImport(importId, {
          state: STATES.DUPLICATE,
          book_id: duplicate.id,
          content_hash: hash,
          dest_path: repairedPath
        });
        setState(ctx, STATES.DUPLICATE, { bookId: duplicate.id, title: duplicate.title });
        return {
          status: 'duplicate',
          path: sourcePath,
          bookId: duplicate.id,
          title: duplicate.title,
          metadataSource: duplicate.metadata_source,
          coverStatus: duplicate.cover_status,
          timings,
          warnings,
          elapsedMs: Date.now() - startedAt
        };
      }

      // ---------- metadata + cover (from the source, before copying) ----------
      setState(ctx, STATES.PARSING);
      const format = metadata.getFormat(path.extname(sourcePath));
      let meta;
      let pdfDoc = null;
      let extractedRaw = null; // full core record, stored in book_metadata
      let extractError = null; // why the worker could not read metadata, if it could not
      let fingerprint = null;
      const parseStart = Date.now();
      try {
        if (format === 'pdf') {
          // PDF stays on the pdf.js path (main process) in Phase 1; moving it
          // into a worker needs a worker-safe canvas factory - see un-needed/docs/METADATA.md.
          pdfDoc = await pdf.openPdf(sourcePath);
          const info = await pdf.getPdfMetadata(pdfDoc);
          meta = {
            title: info.title || titleFallback,
            author: info.author || '',
            metadataSource: info.metadataSource !== 'none' ? info.metadataSource : 'filename',
            titleSource: info.titleSource,
            authorSource: info.authorSource,
            coverBuffer: null
          };
        } else {
          // Extraction (parse + embedded cover read) runs in the worker pool. A
          // failure there (deadline, unreadable or oversized file, worker crash)
          // must not lose the book, the same rule covers follow: it is imported
          // with the filename-derived title and the reason is kept for Book Info.
          fingerprint = await contentFingerprint(sourcePath, stat.size);
          let res = null;
          try {
            res = await extraction.extractPath(sourcePath, path.extname(sourcePath), {
              fileSize: stat.size
            });
          } catch (extractFailure) {
            extractError = errorMessage(extractFailure).slice(0, 300);
            warnings.push('metadata could not be read: ' + extractError);
          }
          extractedRaw = res && res.raw ? res.raw : null;
          meta = rawToLegacyMeta(
            extractedRaw,
            path.extname(sourcePath).toLowerCase(),
            titleFallback,
            res ? res.coverBuffer : null
          );
        }
      } catch (error) {
        if (pdfDoc) {
          try {
            await pdfDoc.destroy();
          } catch (e) {
            /* ignore */
          }
        }
        throw error; // PdfParseError carries an actionable code
      }
      timings.parse += Date.now() - parseStart;

      setState(ctx, STATES.GENERATING_COVER, { title: meta.title });
      const coverStart = Date.now();
      let cover = null;
      let coverStatus = 'placeholder';
      try {
        if (pdfDoc) {
          cover = await pdf.renderPdfCover(pdfDoc, limits);
          if (cover.warnings && cover.warnings.length) warnings.push(...cover.warnings);
        } else if (meta.coverBuffer && meta.coverBuffer.length) {
          // Decode/fit/re-encode run in the cover worker pool, never on the main loop.
          cover = await extraction.coverEncode(meta.coverBuffer, limits);
          if (cover.warnings && cover.warnings.length) warnings.push(...cover.warnings);
        }
        if (cover) coverStatus = 'generated';
      } catch (error) {
        // A bad cover must not lose the book: record a warning and keep the explicit placeholder.
        // Log the underlying error once per distinct message with book id and format for debugging.
        const logKey = `${errorCode(error)}|${titleFallback}|${format}`;
        if (!coverErrorLogged.has(logKey)) {
          coverErrorLogged.add(logKey);
          console.error(
            `[cover] import_id=${ctx.importId} source=${path.basename(sourcePath)} format=${format} error=${errorCode(error)}: ${error.message}`
          );
        }
        warnings.push(`${errorCode(error)}: ${error.message}`);
        cover = null;
        coverStatus = 'placeholder';
      } finally {
        if (pdfDoc) {
          try {
            await pdfDoc.destroy();
          } catch (e) {
            /* ignore */
          }
        }
      }
      timings.cover += Date.now() - coverStart;

      const coverPath = cover ? storage.coverDestForHash(root, hash) : null;
      if (coverPath) {
        try {
          await storage.writeFileAtomic(coverPath, cover.buffer);
          const check = await images.validateCoverFile(coverPath);
          if (!check.valid) {
            await fsp.unlink(coverPath).catch(() => {});
            throw new ImportError(
              'cover_write_failed',
              'Generated cover failed validation: ' + check.reason
            );
          }
        } catch (error) {
          await fsp.unlink(coverPath).catch(() => {});
          warnings.push(`${errorCode(error)}: ${error.message}`);
          coverStatus = 'placeholder';
        }
      }
      const finalCoverPath = coverStatus === 'generated' ? coverPath : null;

      // ---------- managed copy ----------
      // Every import keeps a verified copy in the app's library folder, whatever
      // the file size: one storage rule, and moving or deleting the original
      // afterwards can never break the book.
      setState(ctx, STATES.COPYING);
      const copyStart = Date.now();
      const extension = storage.safeExtension(sourcePath);
      const bookPath = storage.bookDestForHash(root, hash, extension);
      const copied = await storage.copyAtomic(sourcePath, bookPath, {
        expectedHash: hash,
        expectedSize: stat.size
      });
      timings.copy += Date.now() - copyStart;
      if (copied.reused) warnings.push('verified managed copy already existed and was reused');

      // ---------- database commit ----------
      const dbStart = Date.now();
      const book = {
        id: metadata.generateContentId(),
        path: bookPath,
        format,
        title: meta.title || titleFallback,
        author: meta.author || '',
        cover_path: finalCoverPath,
        cover_status: coverStatus,
        content_hash: hash,
        file_size: stat.size,
        metadata_source: meta.metadataSource || 'filename',
        managed: 1,
        original_path: sourcePath,
        status: 'unread',
        progress_percent: 0
      };

      const inserted = db.transaction(() => {
        const ok = db.addBook(book);
        if (ok) {
          // The extracted record lands with the book insert: one transaction,
          // so a book row and its metadata can never diverge.
          if (extractError) {
            // Recorded now so the startup re-extraction does not retry a file
            // that already failed for the same reason.
            db.markExtractError(book.id, extractError);
          } else if (extractedRaw && format !== 'pdf') {
            const importStatus =
              extractedRaw.parseStatus === 'partial'
                ? 'partial'
                : extractedRaw.parseStatus === 'error'
                  ? 'error'
                  : 'ok';
            db.writeExtractedResult(book.id, {
              raw: extractedRaw,
              parseStatus: importStatus,
              errorReason:
                importStatus === 'error'
                  ? extractedRaw.errorReason || 'extraction_failed'
                  : extractedRaw.errorReason || null,
              fingerprint,
              fileSize: stat.size,
              mtimeNs: Math.round(stat.mtimeMs * 1e6)
            });
          }
          db.updateImport(importId, {
            state: STATES.READY,
            book_id: book.id,
            content_hash: hash,
            dest_path: bookPath,
            error: null
          });
        }
        return ok;
      });
      timings.db += Date.now() - dbStart;

      if (!inserted) {
        // Concurrent/legacy row with the same content hash won the race.
        const winner = db.getBookByHash(hash);
        if (winner) {
          if (winner.path !== bookPath) await fsp.unlink(bookPath).catch(() => {});
          // The cover is content-addressed too: only remove it if the winner
          // does not reference this exact file.
          if (finalCoverPath && winner.cover_path !== finalCoverPath)
            await fsp.unlink(finalCoverPath).catch(() => {});
          db.updateImport(importId, {
            state: STATES.DUPLICATE,
            book_id: winner.id,
            content_hash: hash,
            dest_path: winner.path
          });
          setState(ctx, STATES.DUPLICATE, { bookId: winner.id, title: winner.title });
          return {
            status: 'duplicate',
            path: sourcePath,
            bookId: winner.id,
            title: winner.title,
            metadataSource: winner.metadata_source,
            coverStatus: winner.cover_status,
            timings,
            warnings,
            elapsedMs: Date.now() - startedAt
          };
        }
        throw new ImportError('db_insert_failed', 'Book row was not inserted (unknown constraint)');
      }

      setState(ctx, STATES.READY, {
        bookId: book.id,
        title: book.title,
        coverStatus,
        metadataSource: book.metadata_source
      });
      return {
        status: 'imported',
        path: sourcePath,
        bookId: book.id,
        title: book.title,
        author: book.author,
        managedPath: bookPath,
        managed: true,
        contentHash: hash,
        coverStatus,
        metadataSource: book.metadata_source,
        timings,
        warnings,
        elapsedMs: Date.now() - startedAt
      };
    } catch (error) {
      const retryable = isTransient(error) && attempt < MAX_ATTEMPTS;
      db.updateImport(importId, {
        attempts: attempt,
        state: retryable ? STATES.QUEUED : STATES.FAILED,
        error: errorMessage(error)
      });
      if (retryable) {
        warnings.push(`attempt ${attempt} failed (${errorCode(error)}); retrying`);
        emitProgress(onProgress, {
          type: 'progress',
          index,
          total,
          path: sourcePath,
          state: STATES.QUEUED,
          attempt,
          error: errorMessage(error),
          retrying: true
        });
        await sleep(200 * Math.pow(2, attempt - 1));
        continue;
      }
      emitProgress(onProgress, {
        type: 'progress',
        index,
        total,
        path: sourcePath,
        state: STATES.FAILED,
        error: errorMessage(error),
        code: errorCode(error)
      });
      return {
        status: 'failed',
        path: sourcePath,
        code: errorCode(error),
        error: error.message,
        attempts: attempt,
        timings,
        warnings,
        elapsedMs: Date.now() - startedAt
      };
    }
  }
}

/** Import a list of files. Never rejects because of a single bad file. */
async function importFiles(filePaths, options = {}) {
  const list = Array.isArray(filePaths)
    ? filePaths.filter((p) => typeof p === 'string' && p.length)
    : [];
  const root = options.root || process.env.SCHOLIUM_DATA_PATH || process.cwd();
  const concurrency = clampInt(options.concurrency, DEFAULT_CONCURRENCY, 1, 8);
  const limits = images.coverLimits(options.coverLimits || {});
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const total = list.length;
  const results = new Array(total);
  let cursor = 0;
  let completed = 0;

  storage.ensureLibraryDirs(root);
  db.beginBulkPersistence();

  const worker = async () => {
    while (true) {
      const index = cursor++;
      if (index >= total) return;
      const result = await importOne({
        sourcePath: list[index],
        index,
        total,
        root,
        limits,
        onProgress
      });
      results[index] = result;
      completed++;
      emitProgress(onProgress, {
        type: 'file-done',
        index,
        total,
        path: list[index],
        completed,
        status: result.status,
        result
      });
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, Math.max(1, total)) }, worker));
  } finally {
    db.endBulkPersistence();
  }

  const summary = {
    total,
    imported: 0,
    duplicates: 0,
    failed: 0,
    covers: 0,
    placeholders: 0,
    results
  };
  for (const result of results) {
    if (!result) continue;
    if (result.status === 'imported') summary.imported++;
    else if (result.status === 'duplicate') summary.duplicates++;
    else if (result.status === 'failed') summary.failed++;
    if (result.status === 'imported') {
      if (result.coverStatus === 'generated') summary.covers++;
      else summary.placeholders++;
    }
  }
  summary.failures = results
    .filter((r) => r && r.status === 'failed')
    .map((r) => ({ path: r.path, code: r.code, error: r.error }));

  // After a batch with failures, remove any complete-but-unreferenced assets it left behind.
  if (summary.failed > 0) {
    try {
      summary.orphans = await sweepOrphanedAssets(root);
    } catch (e) {
      summary.orphans = { books: 0, covers: 0, error: e.message };
    }
  }
  return summary;
}

/**
 * Reconcile import journal rows left behind by a crash/restart:
 * already-inserted books become ready, verified copies stay for retry,
 * incomplete copies are removed, and stale temp files are cleaned.
 */
async function reconcileImports(root, options = {}) {
  storage.ensureLibraryDirs(root);
  const pending = db.getUnfinishedImports();
  let recovered = 0;
  let failed = 0;

  for (const row of pending) {
    if (row.book_id && db.getBookById(row.book_id)) {
      db.updateImport(row.id, { state: STATES.READY, error: null });
      recovered++;
      continue;
    }
    if (row.content_hash) {
      const book = db.getBookByHash(row.content_hash);
      if (book) {
        db.updateImport(row.id, {
          state: STATES.READY,
          book_id: book.id,
          dest_path: book.path,
          error: null
        });
        recovered++;
        continue;
      }
    }

    let keptVerifiedCopy = false;
    if (row.dest_path && row.content_hash) {
      const verification = await storage.verifyFile(row.dest_path, { hash: row.content_hash });
      keptVerifiedCopy = verification.ok;
      if (!verification.ok) await fsp.unlink(row.dest_path).catch(() => {});
    }
    db.updateImport(row.id, {
      state: STATES.FAILED,
      error: keptVerifiedCopy
        ? 'interrupted_import: app stopped during import; re-import the file to resume from the verified copy'
        : 'interrupted_import: app stopped during import; re-import the file'
    });
    failed++;
  }

  const cleanedTemp = await storage.cleanupTempFiles(root);
  const orphans =
    options.sweepOrphans === true ? await sweepOrphanedAssets(root) : { books: 0, covers: 0 };
  db.flushDb();
  return { pending: pending.length, recovered, failed, cleanedTemp, orphans };
}

/** Delete content-addressed files that no book row references (startup-only, no imports running). */
async function sweepOrphanedAssets(root, options = {}) {
  const minAgeMs = Number.isFinite(options.minAgeMs)
    ? Math.max(0, options.minAgeMs)
    : 24 * 60 * 60 * 1000;
  const dirs = storage.getLibraryDirs(root);
  const books = db.getBooks();
  const referencedBooks = new Set(
    books.filter((b) => b.managed && b.path).map((b) => path.resolve(b.path))
  );
  const referencedCovers = new Set(
    books.filter((b) => b.cover_path).map((b) => path.resolve(b.cover_path))
  );
  const legacyCoverIds = new Set(books.map((b) => b.id));
  let removedBooks = 0;
  let removedCovers = 0;

  const sweep = async (dir, shouldKeep, onRemove) => {
    let entries = [];
    try {
      entries = await fsp.readdir(dir);
    } catch (e) {
      return;
    }
    for (const name of entries) {
      const full = path.join(dir, name);
      try {
        const stat = await fsp.stat(full);
        if (!stat.isFile()) continue;
        // Young files may belong to an interrupted import that can still be retried.
        if (Date.now() - stat.mtimeMs < minAgeMs) continue;
        if (shouldKeep(full, name)) continue;
        await fsp.unlink(full);
        onRemove();
      } catch (e) {
        /* ignore locked files */
      }
    }
  };

  await sweep(
    dirs.books,
    (full) => referencedBooks.has(path.resolve(full)),
    () => removedBooks++
  );
  await sweep(
    dirs.covers,
    (full, name) => {
      if (referencedCovers.has(path.resolve(full))) return true;
      // legacy covers are stored as <bookId>.jpg and resolved by fallback
      return legacyCoverIds.has(path.basename(name, path.extname(name)));
    },
    () => removedCovers++
  );

  return { books: removedBooks, covers: removedCovers };
}

/** One-time/background backfill of content hashes for books imported before SHA-256 identity. */
async function backfillContentHashes(root, options = {}) {
  const limit = clampInt(options.limit, 1000, 1, 100000);
  const rows = db.getBooksWithoutHash(limit);
  let updated = 0;
  let skipped = 0;
  let missing = 0;

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.path || !fs.existsSync(row.path)) {
      missing++;
      continue;
    }
    try {
      const hash = await storage.hashFile(row.path);
      if (db.getBookByHash(hash)) {
        skipped++;
        continue;
      } // duplicate content: keep legacy row untouched
      if (db.setContentHashIfEmpty(row.id, hash)) updated++;
      else skipped++;
    } catch (e) {
      skipped++;
    }
    if (i % 20 === 0) await new Promise((resolve) => setImmediate(resolve));
  }
  db.flushDb();
  return { scanned: rows.length, updated, skipped, missing };
}

/**
 * Generate covers for books imported by older versions (no cover status/path).
 * Bounded per run and never blocks startup; failures are marked as placeholders
 * so the UI has an explicit state instead of retrying forever.
 */
async function backfillCovers(root, options = {}) {
  const limit = clampInt(options.limit, 15, 1, 500);
  const candidates = db
    .getBooks()
    .filter((b) => !b.cover_path && (!b.cover_status || b.cover_status === 'none'))
    .slice(0, 2000);
  let generated = 0;
  let placeholders = 0;
  let missing = 0;
  let skipped = 0;
  let scanned = 0;
  const limits = images.coverLimits(options.coverLimits || {});

  for (let i = 0; i < candidates.length; i++) {
    if (generated + placeholders + skipped >= limit) break;
    const book = candidates[i];
    scanned++;
    if (!book.path || !fs.existsSync(book.path)) {
      missing++;
      continue;
    }
    const format = metadata.getFormat(path.extname(book.path));
    try {
      let hash = book.content_hash;
      if (!hash) {
        hash = await storage.hashFile(book.path);
        const existing = db.getBookByHash(hash);
        if (existing && existing.id !== book.id) {
          skipped++;
          continue;
        }
        db.setContentHashIfEmpty(book.id, hash);
      }
      let cover = null;
      let doc = null;
      try {
        if (format === 'pdf') {
          doc = await pdf.openPdf(book.path);
          cover = await pdf.renderPdfCover(doc, limits);
        } else {
          // Same worker extractor and cover pool as the import path: decoding a
          // cover is CPU-heavy and must not run on the main loop at startup.
          const res = await extraction.extractPath(book.path, path.extname(book.path), {
            fileSize: fileSizeOf(book.path)
          });
          if (res.coverBuffer && res.coverBuffer.length) {
            cover = await extraction.coverEncode(res.coverBuffer, limits);
          }
        }
      } finally {
        if (doc) {
          try {
            await doc.destroy();
          } catch (e) {
            /* ignore */
          }
        }
      }
      if (cover && cover.buffer) {
        const coverPath = storage.coverDestForHash(root, hash);
        await storage.writeFileAtomic(coverPath, cover.buffer);
        db.setBookCover(book.id, { coverPath, coverStatus: 'generated' });
        generated++;
      } else {
        db.updateBook(book.id, { cover_status: 'placeholder' });
        placeholders++;
      }
    } catch (e) {
      db.updateBook(book.id, { cover_status: 'placeholder' });
      placeholders++;
    }
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (generated || placeholders) db.flushDb();
  return { scanned, generated, placeholders, missing, skipped };
}

/**
 * v3 pending re-extraction: books whose metadata record predates extractor
 * version 1 (migration seeds them with parse_status='pending'). Runs entirely
 * in the worker pool (the main loop only does bounded 128k fingerprints),
 * writes results one batch per transaction, and never touches reading state
 * or field-level overrides.
 */
let extractRunning = false;
async function extractPendingBooks(root, options = {}) {
  if (extractRunning) return { skipped: true, reason: 'already_running' };
  extractRunning = true;
  storage.ensureLibraryDirs(root || process.env.SCHOLIUM_DATA_PATH || process.cwd());
  try {
    const limit = clampInt(options.limit, 1000, 1, 100000);
    const batchSize = clampInt(options.batchSize, 32, 1, 256);
    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : () => {};
    const rows = db.getPendingExtractBooks(limit);
    const summary = {
      scanned: 0,
      ok: 0,
      partial: 0,
      error: 0,
      batches: 0,
      batchSize,
      elapsedMs: 0,
      remaining: 0
    };
    const counters = { scanned: 0, ok: 0, partial: 0, error: 0 }; // run-scoped, mutated by applyExtractResult
    const startedAt = Date.now();

    for (let i = 0; i < rows.length; i += batchSize) {
      const batch = rows.slice(i, i + batchSize);
      db.beginBulkPersistence(); // one DB flush per batch, not per row
      try {
        // Fan out; the pool bounds true parallelism (min(4, cores-1)).
        const results = await Promise.allSettled(batch.map((row) => extractOneBook(row)));
        for (const r of results) {
          // extractOneBook swallows its own errors, so rejection here can only
          // be a pool-level failure; the batch row is known either way.
          const item =
            r.status === 'fulfilled'
              ? r.value
              : { error: r.reason, stat: null, fingerprint: null, res: null };
          applyExtractResult(item, counters);
        }
      } finally {
        db.endBulkPersistence();
      }
      summary.batches++;
      emitProgress(onProgress, {
        type: 'extract-progress',
        done: Math.min(i + batch.length, rows.length),
        total: rows.length,
        ok: summary.ok,
        error: summary.error
      });
      // Yield the loop between batches so IPC/timers stay responsive.
      await new Promise((resolve) => setImmediate(resolve));
    }

    Object.assign(summary, {
      scanned: counters.scanned,
      ok: counters.ok,
      partial: counters.partial,
      error: counters.error
    });
    summary.elapsedMs = Date.now() - startedAt;
    summary.remaining = db.getPendingExtractCount();
    if (summary.scanned) db.flushDb();
    return summary;
  } finally {
    extractRunning = false;
  }
}

async function extractOneBook(row) {
  const out = { row, stat: null, fingerprint: null, res: null, error: null };
  try {
    if (!row.path) throw new ImportError('path_missing', 'Book row has no managed path');
    out.stat = await fsp.stat(row.path);
    if (!out.stat.isFile()) throw new ImportError('not_a_file', 'Book location is not a file');
    out.fingerprint = await contentFingerprint(row.path, out.stat.size);
    out.res = await extraction.extractPath(row.path, path.extname(row.path), {
      fileSize: out.stat.size
    });
  } catch (e) {
    out.error = e;
  }
  return out;
}

function applyExtractResult(outcome, counters) {
  const target = outcome.row;
  counters.scanned++;
  if (!target || outcome.error || !outcome.res || !outcome.res.raw) {
    if (target) {
      db.markExtractError(
        target.id,
        outcome.error ? outcome.error.message : 'extractor returned no record'
      );
    }
    counters.error++;
    return;
  }
  const raw = outcome.res.raw;
  const status =
    raw.parseStatus === 'partial' ? 'partial' : raw.parseStatus === 'error' ? 'error' : 'ok';
  db.writeExtractedResult(target.id, {
    raw,
    parseStatus: status,
    errorReason:
      status === 'error' ? raw.errorReason || 'extraction_failed' : raw.errorReason || null,
    fingerprint: outcome.fingerprint,
    fileSize: outcome.stat ? outcome.stat.size : null,
    mtimeNs: outcome.stat ? Math.round(outcome.stat.mtimeMs * 1e6) : null
  });
  if (status === 'ok') counters.ok++;
  else if (status === 'partial') counters.partial++;
  else counters.error++;
}

module.exports = {
  STATES,
  ImportError,
  importFiles,
  reconcileImports,
  sweepOrphanedAssets,
  backfillContentHashes,
  backfillCovers,
  extractPendingBooks,
  isTransient,
  rawToLegacyMeta
};
