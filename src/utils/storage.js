/* Managed library storage: content-addressed book files, atomic cover writes,
   streaming SHA-256 hashing and cleanup of interrupted copies. */
const crypto = require('crypto');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

const HASH_CHUNK_BYTES = 1024 * 1024;
const COPY_SUFFIX = '.part';

class StorageError extends Error {
  /** @param {string} code @param {string} message @param {unknown} [cause] */
  constructor(code, message, cause) {
    super(message);
    this.name = 'StorageError';
    this.code = code;
    this.transient = false;
    if (cause) this.cause = cause;
  }
}

function getLibraryDirs(root) {
  return {
    root,
    books: path.join(root, 'books'),
    covers: path.join(root, 'covers'),
    tmp: path.join(root, 'imports-tmp')
  };
}

function ensureLibraryDirs(root) {
  const dirs = getLibraryDirs(root);
  for (const dir of [dirs.root, dirs.books, dirs.covers, dirs.tmp]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dirs;
}

function safeExtension(filePath) {
  const ext = path.extname(filePath || '').trim();
  if (!/^\.[A-Za-z0-9]{1,10}$/.test(ext)) return '';
  return ext; // preserved as-is, never used for format decisions
}

function bookDestForHash(root, hash, extension) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new StorageError('invalid_hash', 'Invalid content hash');
  const ext = /^\.[A-Za-z0-9]{1,10}$/.test(extension || '') ? extension : '';
  return path.join(getLibraryDirs(root).books, hash + ext);
}

function coverDestForHash(root, hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) throw new StorageError('invalid_hash', 'Invalid content hash');
  return path.join(getLibraryDirs(root).covers, hash + '.jpg');
}

/** @returns {Promise<{hash: string, size: number}>} */
function hashFileStreaming(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const stream = fs.createReadStream(filePath, { highWaterMark: HASH_CHUNK_BYTES });
    stream.on('data', (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    stream.on('error', (error) => reject(mapStorageError(error, filePath)));
    stream.on('end', () => resolve({ hash: hash.digest('hex'), size }));
  });
}

async function hashFile(filePath) {
  const result = await hashFileStreaming(filePath);
  return result.hash;
}

/** @param {{hash?: string, size?: number}} [options] */
async function verifyFile(filePath, options = {}) {
  const { hash, size } = options;
  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch (error) {
    return { ok: false, reason: 'missing', error: mapStorageError(error, filePath) };
  }
  if (!stat.isFile()) return { ok: false, reason: 'not_a_file' };
  if (Number.isFinite(size) && stat.size !== size) {
    return { ok: false, reason: 'size_mismatch', expected: size, actual: stat.size };
  }
  if (hash) {
    const actual = await hashFile(filePath);
    if (actual !== hash) return { ok: false, reason: 'hash_mismatch', expected: hash, actual };
  }
  return { ok: true, size: stat.size };
}

async function copyStreamHashing(source, destination) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    let size = 0;
    const reader = fs.createReadStream(source, { highWaterMark: HASH_CHUNK_BYTES });
    const writer = fs.createWriteStream(destination, { flags: 'wx' });

    // The message names the side that failed: a full disk is reported for the
    // library folder being written, not for the book being read.
    const fail = (error, target) => {
      reader.destroy();
      writer.destroy();
      fsp.unlink(destination).catch(() => {});
      reject(mapStorageError(error, target));
    };

    reader.on('data', (chunk) => {
      size += chunk.length;
      hash.update(chunk);
    });
    reader.on('error', (error) => fail(error, source));
    writer.on('error', (error) => fail(error, path.dirname(destination)));
    writer.on('finish', () => resolve({ hash: hash.digest('hex'), size }));
    reader.pipe(writer);
  });
}

async function fsyncFile(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r+');
    await handle.sync();
  } catch (e) {
    // fsync is a durability nicety; copy verification still protects integrity
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function tempNameFor(destination) {
  const rand = crypto.randomBytes(6).toString('hex');
  return destination + '.' + process.pid + '.' + rand + COPY_SUFFIX;
}

// In-process serialization per destination: two concurrent imports of identical
// content must not both write/rename the same content-addressed file.
const inFlightDestinations = new Map();

function withDestinationLock(destination, fn) {
  const previous = inFlightDestinations.get(destination) || Promise.resolve();
  const run = previous.then(fn, fn);
  const tail = run.then(
    () => {},
    () => {}
  );
  inFlightDestinations.set(destination, tail);
  tail.then(() => {
    if (inFlightDestinations.get(destination) === tail) inFlightDestinations.delete(destination);
  });
  return run;
}

async function renameWithRaceRecovery(tmp, destination, expectedHash, expectedSize) {
  try {
    await fsp.rename(tmp, destination);
    return { renamed: true };
  } catch (error) {
    if (!['EPERM', 'EACCES', 'EEXIST', 'EBUSY'].includes(error.code)) throw error;
    // Another import may have completed the same content between our existence
    // check and the rename (or a scanner briefly locked the target).
    const verification = await verifyFile(destination, { hash: expectedHash, size: expectedSize });
    if (verification.ok) {
      await fsp.unlink(tmp).catch(() => {});
      return { renamed: false, reused: true, size: verification.size };
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
    await fsp.rename(tmp, destination);
    return { renamed: true };
  }
}

/**
 * Copy source to destination atomically.
 * - content-addressed destinations: an existing valid copy is reused, never overwritten
 * - a corrupt existing copy is quarantined (renamed), never silently replaced
 * - the partial file only becomes visible under its final name after verification
 * - concurrent copies to the same destination are serialized in-process
 */
/** @param {{expectedHash?: string, expectedSize?: number}} [options] */
function copyAtomic(source, destination, options = {}) {
  const { expectedHash, expectedSize } = options;
  return withDestinationLock(destination, async () => {
    const tmp = tempNameFor(destination);
    await fsp.mkdir(path.dirname(destination), { recursive: true });

    if (fs.existsSync(destination)) {
      const existing = await verifyFile(destination, { hash: expectedHash, size: expectedSize });
      if (existing.ok) return { path: destination, reused: true, size: existing.size };
      if (expectedHash) {
        const quarantine = destination + '.corrupt-' + Date.now();
        await fsp.rename(destination, quarantine);
      } else {
        throw new StorageError('destination_exists', 'Destination already exists: ' + destination);
      }
    }

    try {
      const result = await copyStreamHashing(source, tmp);
      if (Number.isFinite(expectedSize) && result.size !== expectedSize) {
        throw new StorageError(
          'copy_size_mismatch',
          `Copied ${result.size} bytes but source reported ${expectedSize}`
        );
      }
      if (expectedHash && result.hash !== expectedHash) {
        throw new StorageError(
          'copy_verify_mismatch',
          'Copied file hash does not match the source file'
        );
      }
      await fsyncFile(tmp);
      const renamed = await renameWithRaceRecovery(tmp, destination, expectedHash, expectedSize);
      if (renamed.reused) {
        return { path: destination, reused: true, size: renamed.size };
      }
      return { path: destination, reused: false, size: result.size, hash: result.hash };
    } catch (error) {
      await fsp.unlink(tmp).catch(() => {});
      // Stream errors arrive already mapped; what is left (fsync, rename)
      // happens on the destination.
      throw mapStorageError(error, destination);
    }
  });
}

/** Write a buffer (e.g. an encoded cover) atomically. */
function writeFileAtomic(destination, buffer) {
  return withDestinationLock(destination, async () => {
    const expectedHash = crypto.createHash('sha256').update(buffer).digest('hex');
    const tmp = tempNameFor(destination);
    await fsp.mkdir(path.dirname(destination), { recursive: true });
    if (fs.existsSync(destination)) {
      const existing = await verifyFile(destination, { hash: expectedHash, size: buffer.length });
      if (existing.ok) return destination;
    }
    try {
      await fsp.writeFile(tmp, buffer, { flag: 'wx' });
      await fsyncFile(tmp);
      await renameWithRaceRecovery(tmp, destination, expectedHash, buffer.length);
      return destination;
    } catch (error) {
      await fsp.unlink(tmp).catch(() => {});
      throw mapStorageError(error, destination);
    }
  });
}

/** Remove unfinished `.part` files left by interrupted copies (they sit next
 * to their destination in books/ and covers/), and stale loose files in
 * imports-tmp/. Only files older than maxAgeMs, so a running copy is safe. */
async function cleanupTempFiles(root, maxAgeMs = 24 * 60 * 60 * 1000) {
  const dirs = getLibraryDirs(root);
  const now = Date.now();
  let removed = 0;
  const sweep = async (dir, matches) => {
    let entries = [];
    try {
      entries = await fsp.readdir(dir);
    } catch (e) {
      return;
    }
    for (const name of entries) {
      if (!matches(name)) continue;
      const full = path.join(dir, name);
      try {
        const stat = await fsp.stat(full);
        if (stat.isFile() && now - stat.mtimeMs >= maxAgeMs) {
          await fsp.unlink(full);
          removed++;
        }
      } catch (e) {
        /* ignore */
      }
    }
  };
  const isPart = (name) => name.endsWith(COPY_SUFFIX);
  await sweep(dirs.books, isPart);
  await sweep(dirs.covers, isPart);
  await sweep(dirs.tmp, () => true);
  return removed;
}

function mapStorageError(error, target) {
  if (error instanceof StorageError) return error;
  const code = error && error.code;
  const message = error && error.message ? error.message : String(error);
  const mapped = {
    ENOENT: ['source_missing', 'Source file is missing: ' + target],
    EACCES: ['permission_denied', 'Permission denied: ' + target],
    EPERM: ['permission_denied', 'Permission denied: ' + target],
    ENOSPC: ['disk_full', 'Not enough disk space while writing: ' + target],
    EEXIST: ['destination_exists', 'Destination already exists: ' + target],
    EBUSY: ['file_busy', 'File is in use by another program: ' + target],
    EMFILE: ['too_many_files', 'Too many open files while processing: ' + target],
    ENFILE: ['too_many_files', 'System file limit reached while processing: ' + target]
  }[code];
  if (mapped) {
    const err = new StorageError(mapped[0], mapped[1], error);
    err.transient = mapped[0] === 'file_busy' || mapped[0] === 'too_many_files' || code === 'EPERM'; // Windows reports open/locked files as EPERM; bounded retries are safe
    return err;
  }
  return new StorageError(code || 'storage_error', message, error);
}

module.exports = {
  StorageError,
  getLibraryDirs,
  ensureLibraryDirs,
  safeExtension,
  bookDestForHash,
  coverDestForHash,
  hashFileStreaming,
  hashFile,
  verifyFile,
  copyAtomic,
  writeFileAtomic,
  cleanupTempFiles,
  mapStorageError
};
