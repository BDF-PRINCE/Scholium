'use strict';

/* Streaming backup export.
 *
 * The inventory is built first (books, covers, backgrounds and their counts),
 * then every file is streamed from disk straight into the archive. Only the
 * SQLite database is handed to archiver as a buffer: a snapshot of the
 * in-memory sql.js database taken with the inventory, so a save that rewrites
 * scholium.db while the archive is written cannot tear the copy.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const archiver = require('archiver');
const backup = require('../core/backup');

const HASH_CHUNK_BYTES = 1024 * 1024;

function safeArchiveExtension(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '';
}

function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    fs.createReadStream(filePath)
      .on('data', (chunk) => hash.update(chunk))
      .on('error', reject)
      .on('end', () => resolve(hash.digest('hex')));
  });
}

async function listFiles(dir) {
  let dirents;
  try {
    dirents = await fsp.readdir(dir, { withFileTypes: true });
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const files = [];
  for (const dirent of dirents) {
    if (!dirent.isFile()) continue;
    files.push(dirent.name);
  }
  files.sort();
  return files;
}

/** Best effort removal of an incomplete archive. */
async function discard(filePath) {
  try {
    await fsp.unlink(filePath);
  } catch (e) {
    /* nothing to discard */
  }
}

/**
 * Write a complete backup ZIP.
 * @param {object} options
 * @param {string} options.dataDir Runtime data directory (userData).
 * @param {object} options.db Database module.
 * @param {string} options.appVersion
 * @param {string} options.filePath Destination ZIP path.
 * @param {(progress: object) => void} [options.onProgress]
 * @returns {Promise<{filePath: string, manifest: object, counts: object, hashedBooks: number, missingBooks: number}>}
 */
async function exportBackup({ dataDir, db, appVersion, filePath, onProgress }) {
  const report = typeof onProgress === 'function' ? onProgress : () => {};
  db.flushDb();

  report({ phase: 'export', stage: 'preparing', done: 0, total: 0 });

  const books = db.getBooks();
  const bookEntries = [];
  const manifestBooks = [];
  const hashToName = new Map();
  let missingBooks = 0;
  let hashedBooks = 0;

  for (const book of books) {
    if (!book.path) {
      missingBooks++;
      continue;
    }
    let stat;
    try {
      stat = await fsp.stat(book.path);
    } catch (e) {
      missingBooks++;
      continue;
    }
    if (!stat.isFile()) {
      missingBooks++;
      continue;
    }

    let hash = backup.isContentHash(book.content_hash) ? book.content_hash : null;
    if (!hash) {
      hash = await hashFile(book.path);
      hashedBooks++;
    }

    let archiveName = hashToName.get(hash);
    if (!archiveName) {
      archiveName = backup.BOOK_PREFIX + hash + safeArchiveExtension(book.path);
      hashToName.set(hash, archiveName);
      bookEntries.push({
        hash,
        name: archiveName,
        source: book.path,
        size: stat.size,
        book
      });
    }

    manifestBooks.push({
      id: book.id,
      hash,
      name: archiveName,
      title: book.title || '',
      format: book.format || '',
      size: stat.size
    });
  }

  const coversDir = path.join(dataDir, 'covers');
  const backgroundsDir = path.join(dataDir, 'backgrounds');
  const coverFiles = backup
    .selectCoverEntries((await listFiles(coversDir)).map((name) => ({ name: 'covers/' + name })))
    .map((entry) => ({
      name: entry.name,
      source: path.join(coversDir, path.posix.basename(entry.name))
    }));
  const backgroundFiles = backup
    .selectBackgroundEntries(
      (await listFiles(backgroundsDir)).map((name) => ({ name: 'backgrounds/' + name }))
    )
    .map((entry) => ({
      name: entry.name,
      source: path.join(backgroundsDir, path.posix.basename(entry.name))
    }));

  const annotations = db.getAllAnnotations();
  const backgroundMedia = backgroundFiles.filter(
    (file) => !/\.(?:json|poster\.jpg|thumb\.jpg)$/i.test(file.name)
  );
  const counts = {
    books: books.length,
    bookFiles: bookEntries.length,
    bookRecords: books.length,
    missingBooks,
    covers: coverFiles.length,
    backgrounds: backgroundMedia.length,
    backgroundFiles: backgroundFiles.length,
    shelves: db.getShelfs().length,
    quotes: db.getAllQuotes().length,
    annotations: annotations.length,
    highlights: annotations.filter((a) => a.type === 'highlight').length,
    notes: annotations.filter((a) => a.type === 'note').length,
    favourites: books.filter((b) => b.favourite).length,
    settings: db.getAllSettings().length,
    readingSessions: db.getReadingSessionRows().length
  };

  const manifest = backup.buildManifest({
    appVersion,
    counts,
    books: manifestBooks
  });
  const dbSnapshot = db.exportBytes();

  const tempPath = filePath + '.part';
  await discard(tempPath);

  const total = 1 + coverFiles.length + backgroundFiles.length + bookEntries.length + 1;
  let done = 0;
  const output = fs.createWriteStream(tempPath);
  const archive = archiver('zip', { zlib: { level: 6 } });

  /** @type {Promise<void>} */
  const finished = new Promise((resolve, reject) => {
    output.on('close', resolve);
    output.on('error', reject);
    archive.on('error', reject);
    archive.on('warning', (err) => {
      // A cover or background removed while the export runs is skipped (archiver
      // reports ENOENT); any other warning means the archive is incomplete.
      if (err && err.code === 'ENOENT') {
        console.warn('Backup export skipped a file that disappeared:', err.message);
        return;
      }
      reject(err);
    });
  });

  archive.on('entry', () => {
    done++;
    report({ phase: 'export', stage: 'writing', done, total });
  });
  archive.pipe(output);

  try {
    archive.append(dbSnapshot, { name: backup.DB_ENTRY });
    for (const cover of coverFiles) archive.file(cover.source, { name: cover.name });
    for (const background of backgroundFiles) {
      archive.file(background.source, { name: background.name });
    }
    for (const book of bookEntries) archive.file(book.source, { name: book.name });
    archive.append(JSON.stringify(manifest, null, 2), { name: backup.MANIFEST_NAME });

    await archive.finalize();
    await finished;
    await fsp.rename(tempPath, filePath);
  } catch (e) {
    try {
      archive.abort();
    } catch (abortError) {
      /* already aborted */
    }
    try {
      output.destroy();
    } catch (streamError) {
      /* already closed */
    }
    await discard(tempPath);
    throw e;
  }

  report({ phase: 'export', stage: 'done', done: total, total });
  return { filePath, manifest, counts, hashedBooks, missingBooks };
}

module.exports = {
  exportBackup,
  hashFile,
  listFiles,
  HASH_CHUNK_BYTES
};
