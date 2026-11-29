'use strict';

/* Streaming backup import.
 *
 * 1. Inspect the archive and its manifest before anything is touched.
 * 2. Extract every managed entry into a fresh staging directory, verifying
 *    sizes and CRC-32 checksums as it goes.
 * 3. Replace (atomic directory-rename swap with rollback) or merge (copy only
 *    missing files and insert only missing rows).
 * 4. Re-point restored rows at the local copies of their files.
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const yauzl = require('yauzl');
const backup = require('../core/backup');

// Book files have no fixed cap: import accepts books of any size, so a restore
// must too. They are streamed to disk and bounded by the free-space check.
const MAX_COVER_BYTES = 32 * 1024 * 1024;
const MAX_BACKGROUND_BYTES = 512 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 2 * 1024 * 1024;
const FREE_SPACE_MARGIN = 256 * 1024 * 1024;

/** Bytes free on the volume holding `dir`, or null when the OS cannot say. */
async function freeBytes(dir) {
  try {
    const info = await fsp.statfs(dir);
    return Number(info.bavail) * Number(info.bsize);
  } catch (e) {
    return null;
  }
}

function formatBytes(n) {
  const gib = n / (1024 * 1024 * 1024);
  return gib >= 1 ? gib.toFixed(1) + ' GB' : Math.ceil(n / (1024 * 1024)) + ' MB';
}

function openZip(filePath) {
  return yauzl.openPromise(filePath, {
    autoClose: true,
    lazyEntries: true,
    validateEntrySizes: true
  });
}

function iterateEntries(zip, handler) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try {
        zip.close();
      } catch (e) {
        /* already closed */
      }
      reject(err);
    };
    zip.on('entry', (entry) => {
      Promise.resolve()
        .then(() => handler(entry))
        .then(() => {
          if (!settled) zip.readEntry();
        })
        .catch(fail);
    });
    zip.on('end', () => {
      if (settled) return;
      settled = true;
      resolve();
    });
    zip.on('error', fail);
    zip.readEntry();
  });
}

function openEntryStream(zip, entry) {
  return new Promise((resolve, reject) => {
    try {
      zip.openReadStream(entry, (err, stream) => (err ? reject(err) : resolve(stream)));
    } catch (e) {
      reject(e);
    }
  });
}

async function readEntryBuffer(zip, entry, maxBytes) {
  if (entry.uncompressedSize > maxBytes) {
    throw new Error('Backup entry is too large: ' + entry.fileName);
  }
  const stream = await openEntryStream(zip, entry);
  const chunks = [];
  let total = 0;
  for await (const chunk of stream) {
    total += chunk.length;
    if (total > maxBytes) {
      stream.destroy();
      throw new Error('Backup entry is too large: ' + entry.fileName);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

async function readEntryPrefix(zip, entry, length) {
  const stream = await openEntryStream(zip, entry);
  const chunks = [];
  let total = 0;
  try {
    for await (const chunk of stream) {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= length) break;
    }
  } finally {
    try {
      stream.destroy();
    } catch (e) {
      /* already closed */
    }
  }
  return Buffer.concat(chunks, total).subarray(0, length);
}

function waitForDrain(stream) {
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onError = (error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      stream.removeListener('drain', onDrain);
      stream.removeListener('error', onError);
    };
    stream.on('drain', onDrain);
    stream.on('error', onError);
  });
}

function waitForFinish(stream) {
  return new Promise((resolve, reject) => {
    stream.once('finish', resolve);
    stream.once('error', reject);
  });
}

/**
 * Extract one entry to disk while hashing it. The CRC in the central directory
 * is compared with the bytes actually written, so a corrupt archive fails here
 * rather than producing a half-written book.
 */
async function extractEntry(zip, entry, destPath, maxBytes, options = {}) {
  if (entry.uncompressedSize > maxBytes) {
    throw new Error('Backup entry is too large: ' + entry.fileName);
  }
  const stream = await openEntryStream(zip, entry);
  const output = fs.createWriteStream(destPath);
  const hash = options.hash ? crypto.createHash('sha256') : null;
  let crc = 0;
  let total = 0;

  try {
    for await (const chunk of stream) {
      total += chunk.length;
      if (total > maxBytes) throw new Error('Backup entry is too large: ' + entry.fileName);
      crc = zlib.crc32(chunk, crc);
      if (hash) hash.update(chunk);
      if (!output.write(chunk)) await waitForDrain(output);
    }
    output.end();
    await waitForFinish(output);
  } catch (e) {
    try {
      output.destroy();
    } catch (destroyError) {
      /* already closed */
    }
    try {
      await fsp.unlink(destPath);
    } catch (unlinkError) {
      /* nothing written */
    }
    throw e;
  }

  if (crc >>> 0 !== entry.crc32 >>> 0) {
    try {
      await fsp.unlink(destPath);
    } catch (e) {
      /* nothing written */
    }
    throw new Error('Backup is corrupted (checksum mismatch in ' + entry.fileName + ')');
  }
  return { bytes: total, hash: hash ? hash.digest('hex') : null };
}

function validateEntry(entry) {
  const name = entry.fileName;
  const kind = backup.classifyEntry(name);
  if (kind === 'other') return { kind, name, directory: name.endsWith('/') };
  if (name.endsWith('/')) return { kind, name, directory: true };

  // A member that inflates far beyond its stored size is a bomb regardless of
  // its declared size, so the ratio is checked before any bytes are read.
  const compressed = Number(entry.compressedSize) || 0;
  const uncompressed = Number(entry.uncompressedSize) || 0;
  if (compressed > 0 && uncompressed / compressed > backup.MAX_COMPRESSION_RATIO) {
    const shown = path.posix.basename(name).slice(0, 160);
    throw new Error('Backup entry is suspiciously compressed: ' + shown);
  }

  const valid =
    kind === 'book'
      ? backup.selectBookEntries([{ name }]).length === 1
      : kind === 'cover'
        ? backup.selectCoverEntries([{ name }]).length === 1
        : kind === 'background'
          ? backup.selectBackgroundEntries([{ name }]).length === 1
          : true;
  if (!valid) {
    const shown = path.posix.basename(name).slice(0, 160);
    throw new Error('Backup contains an invalid or unsafe file entry: ' + shown);
  }
  return { kind, name, directory: false };
}

function normaliseManifestBooks(manifest) {
  if (!Array.isArray(manifest.books)) return [];
  return manifest.books.filter(
    (book) =>
      book &&
      typeof book === 'object' &&
      typeof book.id === 'string' &&
      typeof book.hash === 'string' &&
      backup.isContentHash(book.hash)
  );
}

/**
 * Read and validate an archive without touching the live data.
 * @returns {Promise<{manifest: object, entries: object[], stat: object}>}
 */
async function inspectBackup(filePath) {
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (e) {
    throw new Error('Backup file could not be read');
  }
  if (!stat.isFile()) throw new Error('Backup is not a file');

  let zip;
  try {
    zip = await openZip(filePath);
  } catch (e) {
    throw new Error('Not a Scholium backup (unreadable archive)');
  }

  const entries = [];
  const seen = new Set();
  let manifestText = null;
  let dbSize = -1;
  let dbHeader = null;
  let extractBytes = 0;

  try {
    await iterateEntries(zip, async (entry) => {
      if (entries.length >= backup.MAX_ARCHIVE_ENTRIES) {
        throw new Error('Backup contains too many files');
      }
      const info = validateEntry(entry);
      if (info.kind !== 'other' && info.kind !== 'manifest' && !info.directory) {
        extractBytes += Number(entry.uncompressedSize) || 0;
      }
      const key = info.name;
      if (info.kind !== 'other' && !info.directory) {
        if (seen.has(key)) throw new Error('Backup contains duplicate entries');
        seen.add(key);
      }
      entries.push({
        name: info.name,
        size: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
        crc32: entry.crc32
      });

      if (info.kind === 'manifest' && !info.directory) {
        if (manifestText !== null) throw new Error('Backup contains more than one manifest');
        manifestText = (await readEntryBuffer(zip, entry, MAX_MANIFEST_BYTES)).toString('utf8');
      } else if (info.kind === 'database' && !info.directory) {
        if (dbSize >= 0) throw new Error('Backup contains more than one database');
        dbSize = entry.uncompressedSize;
        if (dbSize > backup.MAX_DB_BYTES) throw new Error('Backup database is too large');
        dbHeader = await readEntryPrefix(zip, entry, 16);
      }
    });
  } finally {
    try {
      zip.close();
    } catch (e) {
      /* already closed */
    }
  }

  if (manifestText === null) {
    throw new Error('Not a Scholium backup (manifest.json missing)');
  }
  const manifest = backup.parseManifest(manifestText);
  if (dbSize < 0) throw new Error('Backup database missing');
  if (!backup.isSqliteBytes(dbHeader)) {
    throw new Error('Backup database is not a SQLite file');
  }

  return {
    manifest,
    entries,
    extractBytes,
    stat: { size: stat.size, mtimeMs: stat.mtimeMs }
  };
}

function countExtractable(entries) {
  return entries.filter((entry) => {
    const kind = backup.classifyEntry(entry.name);
    return kind !== 'other' && kind !== 'manifest' && !entry.name.endsWith('/');
  }).length;
}

async function extractAll({ filePath, stagingDir, entryCount, onProgress }) {
  const report = typeof onProgress === 'function' ? onProgress : () => {};
  const booksDir = path.join(stagingDir, 'books');
  const coversDir = path.join(stagingDir, 'covers');
  const backgroundsDir = path.join(stagingDir, 'backgrounds');
  await fsp.mkdir(booksDir, { recursive: true });
  await fsp.mkdir(coversDir, { recursive: true });
  await fsp.mkdir(backgroundsDir, { recursive: true });

  const bookFiles = new Map(); // hash -> { hash, name, size }
  const coverFiles = []; // basename
  const backgroundFiles = []; // basename
  let dbBuffer = null;
  let done = 0;

  const zip = await openZip(filePath);
  try {
    await iterateEntries(zip, async (entry) => {
      const info = validateEntry(entry);
      if (info.kind === 'other' || info.directory || info.kind === 'manifest') return;

      if (info.kind === 'database') {
        const dest = path.join(stagingDir, 'scholium.db');
        await extractEntry(zip, entry, dest, backup.MAX_DB_BYTES);
        dbBuffer = await fsp.readFile(dest);
        if (!backup.isSqliteBytes(dbBuffer)) {
          throw new Error('Backup database is not a SQLite file');
        }
      } else if (info.kind === 'book') {
        const ext = path.extname(info.name).toLowerCase();
        const temp = path.join(booksDir, '.book-' + done + '.part');
        const result = await extractEntry(zip, entry, temp, Number.MAX_SAFE_INTEGER, {
          hash: true
        });
        const name = result.hash + ext;
        const target = path.join(booksDir, name);
        if (fs.existsSync(target)) {
          await fsp.unlink(temp);
        } else {
          await fsp.rename(temp, target);
        }
        if (!bookFiles.has(result.hash)) {
          bookFiles.set(result.hash, { hash: result.hash, name, size: result.bytes });
        }
      } else if (info.kind === 'cover') {
        const name = path.posix.basename(info.name);
        await extractEntry(zip, entry, path.join(coversDir, name), MAX_COVER_BYTES);
        coverFiles.push(name);
      } else if (info.kind === 'background') {
        const name = path.posix.basename(info.name);
        await extractEntry(zip, entry, path.join(backgroundsDir, name), MAX_BACKGROUND_BYTES);
        backgroundFiles.push(name);
      }

      done++;
      report({ phase: 'import', stage: 'extracting', done, total: entryCount });
    });
  } finally {
    try {
      zip.close();
    } catch (e) {
      /* already closed */
    }
  }

  if (!dbBuffer) throw new Error('Backup database missing');
  return { bookFiles, coverFiles, backgroundFiles, dbBuffer };
}

function relinkRestored({ dataDir, db, bookFiles, manifest }) {
  const booksDir = path.join(dataDir, 'books');
  const byId = new Map();
  for (const book of normaliseManifestBooks(manifest)) byId.set(book.id, book.hash);

  let relinked = 0;
  for (const book of db.getBooks()) {
    let hash = null;
    if (backup.isContentHash(book.content_hash) && bookFiles.has(book.content_hash)) {
      hash = book.content_hash;
    } else {
      const fromManifest = byId.get(book.id);
      if (fromManifest && bookFiles.has(fromManifest)) hash = fromManifest;
    }
    if (!hash) continue;

    const entry = bookFiles.get(hash);
    const target = path.join(booksDir, entry.name);
    const updates = { path: target, location: target, managed: 1 };
    if (book.content_hash !== hash) updates.content_hash = hash;
    // Count only rows that actually moved: a merge also walks the live books,
    // most of which already point at this exact file.
    const unchanged =
      book.path === target && book.location === target && book.managed === 1 && !updates.content_hash;
    if (unchanged) continue;
    if (db.updateBook(book.id, updates)) relinked++;
  }
  return relinked;
}

const COVER_FILE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]{0,119}\.(?:jpe?g|png|webp|gif|avif)$/i;

// Point every row at a cover file inside this library. The stored cover_path
// comes from the machine that made the backup: split on both separators (a
// Windows path has no "/" for path.basename on Linux), then try the
// content-addressed name and the legacy per-id name. A row whose cover is not
// here loses the foreign path, so nothing acts on it and the cover backfill can
// regenerate it.
function relinkCovers({ dataDir, db }) {
  const coversDir = path.join(dataDir, 'covers');
  let relinked = 0;
  for (const book of db.getBooks()) {
    const names = [];
    if (typeof book.cover_path === 'string' && book.cover_path) {
      names.push(book.cover_path.split(/[\\/]/).pop());
    }
    if (backup.isContentHash(book.content_hash)) names.push(book.content_hash + '.jpg');
    names.push(book.id + '.jpg');
    const live =
      names
        .filter((name) => COVER_FILE_NAME.test(name))
        .map((name) => path.join(coversDir, name))
        .find((candidate) => fs.existsSync(candidate)) || null;

    const updates = {};
    if (live) {
      if (book.cover_path !== live) updates.cover_path = live;
      if (!book.cover_status || book.cover_status === 'none') updates.cover_status = 'generated';
    } else if (book.cover_path) {
      updates.cover_path = null;
      updates.cover_status = 'none';
    }
    if (!Object.keys(updates).length) continue;
    if (db.updateBook(book.id, updates)) relinked++;
  }
  return relinked;
}

function stagingRoot(dataDir) {
  return path.join(dataDir, 'imports-tmp');
}

async function applyReplace({ dataDir, db, stagingDir, dbBuffer, bookFiles, manifest }) {
  const dbPath = db.getDbFilePath();
  const oldRoot = path.join(
    stagingRoot(dataDir),
    'previous-' + crypto.randomBytes(8).toString('hex')
  );
  await fsp.mkdir(oldRoot, { recursive: true });

  const dirs = ['books', 'covers', 'backgrounds'];
  const movedOut = new Set();
  const movedIn = new Set();

  try {
    db.flushDb();
    for (const dir of dirs) {
      const live = path.join(dataDir, dir);
      const staged = path.join(stagingDir, dir);
      if (fs.existsSync(live)) {
        await fsp.rename(live, path.join(oldRoot, dir));
        movedOut.add(dir);
      }
      if (fs.existsSync(staged)) {
        await fsp.rename(staged, live);
        movedIn.add(dir);
      }
    }

    if (fs.existsSync(dbPath)) await fsp.rename(dbPath, path.join(oldRoot, 'scholium.db'));
    db.restoreDatabase(dbBuffer);

    // The archive's import journal belongs to another machine. Its dest_path
    // values would drive startup cleanup, so drop it once the files are linked.
    db.clearImportJournal();
    const relinked = relinkRestored({ dataDir, db, bookFiles, manifest });
    const coversRelinked = relinkCovers({ dataDir, db });
    return { relinked, coversRelinked };
  } catch (e) {
    // Put the old directories and database back. The staged files are still
    // disposable; the live tree returns to exactly what it was before.
    for (const dir of dirs) {
      const live = path.join(dataDir, dir);
      const old = path.join(oldRoot, dir);
      if (movedIn.has(dir) && fs.existsSync(live)) {
        await fsp.rm(live, { recursive: true, force: true }).catch(() => {});
        movedIn.delete(dir);
      }
      if (fs.existsSync(old)) await fsp.rename(old, live).catch(() => {});
    }
    const oldDb = path.join(oldRoot, 'scholium.db');
    if (fs.existsSync(oldDb)) {
      try {
        db.restoreDatabase(await fsp.readFile(oldDb));
      } catch (restoreError) {
        try {
          await fsp.copyFile(oldDb, dbPath);
        } catch (copyError) {
          /* reported below via the original error */
        }
      }
    }
    throw e;
  } finally {
    await fsp.rm(oldRoot, { recursive: true, force: true }).catch(() => {});
  }
}

async function applyMerge({ dataDir, db, stagingDir, dbBuffer, bookFiles, manifest }) {
  const created = [];
  let committed = false;
  try {
    for (const dir of ['books', 'covers', 'backgrounds']) {
      const staged = path.join(stagingDir, dir);
      if (!fs.existsSync(staged)) continue;
      const live = path.join(dataDir, dir);
      await fsp.mkdir(live, { recursive: true });
      for (const name of await fsp.readdir(staged)) {
        const source = path.join(staged, name);
        const dest = path.join(live, name);
        if (fs.existsSync(dest)) continue;
        await fsp.copyFile(source, dest);
        created.push(dest);
      }
    }

    const merged = db.mergeFromBuffer(dbBuffer);
    committed = true;
    db.clearImportJournal();
    const relinked = relinkRestored({ dataDir, db, bookFiles, manifest });
    const coversRelinked = relinkCovers({ dataDir, db });
    return Object.assign({}, merged, { relinked, coversRelinked });
  } catch (e) {
    // Before the merge commits, the live database is unchanged (its
    // transaction rolls back), so the copied files are orphans and go. After
    // it commits, the new rows already reference them: keep them.
    if (!committed) {
      for (const file of created) {
        await fsp.unlink(file).catch(() => {});
      }
    }
    throw e;
  }
}

/**
 * Import a validated backup.
 * @param {object} options
 * @param {string} options.dataDir
 * @param {object} options.db
 * @param {string} options.filePath
 * @param {'replace'|'merge'} options.mode
 * @param {(progress: object) => void} [options.onProgress]
 */
async function importBackup({ dataDir, db, filePath, mode, onProgress }) {
  if (mode !== 'replace' && mode !== 'merge') throw new Error('Unknown import mode');

  const info = await inspectBackup(filePath);
  const total = countExtractable(info.entries);

  // Everything is staged under <dataDir> first; a merge then copies the new
  // files once more before the staging folder is removed.
  const needed = info.extractBytes * (mode === 'merge' ? 2 : 1) + FREE_SPACE_MARGIN;
  const free = await freeBytes(dataDir);
  if (free !== null && free < needed) {
    throw new Error(
      `Not enough disk space to restore this backup: it needs about ${formatBytes(needed)}, ` +
        `and ${formatBytes(free)} is free.`
    );
  }

  if (typeof onProgress === 'function') {
    onProgress({ phase: 'import', stage: 'preparing', done: 0, total });
  }

  const stagingDir = path.join(
    stagingRoot(dataDir),
    'restore-' + crypto.randomBytes(8).toString('hex')
  );
  await fsp.mkdir(stagingDir, { recursive: true });

  try {
    const extracted = await extractAll({
      filePath,
      stagingDir,
      entryCount: total,
      onProgress
    });

    const applied =
      mode === 'replace'
        ? await applyReplace({
            dataDir,
            db,
            stagingDir,
            dbBuffer: extracted.dbBuffer,
            bookFiles: extracted.bookFiles,
            manifest: info.manifest
          })
        : await applyMerge({
            dataDir,
            db,
            stagingDir,
            dbBuffer: extracted.dbBuffer,
            bookFiles: extracted.bookFiles,
            manifest: info.manifest
          });

    if (typeof onProgress === 'function') {
      onProgress({ phase: 'import', stage: 'done', done: total, total });
    }
    return Object.assign({}, applied, {
      mode,
      manifest: info.manifest,
      archiveBooks: extracted.bookFiles.size,
      covers: extracted.coverFiles.length,
      backgrounds: extracted.backgroundFiles.length
    });
  } finally {
    await fsp.rm(stagingDir, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  inspectBackup,
  importBackup,
  extractAll,
  relinkRestored,
  relinkCovers,
  validateEntry,
  MAX_COVER_BYTES,
  MAX_BACKGROUND_BYTES
};
