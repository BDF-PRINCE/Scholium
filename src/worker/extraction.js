/* Main-process facade for the extraction worker pool.
 *
 * The pool (src/core/runner.js + runner-worker.js) does all CPU-heavy work:
 * metadata extraction, cover decode/re-encode, and the file reads that feed
 * them. The main loop never parses, decodes or hashes beyond tiny bounded
 * fingerprints (first/last 128k).
 *
 * Everything is fail-closed: any pool error surfaces as a rejected promise
 * with a stable code; callers decide the fallback (filename-derived data).
 */
const runnerMod = require('../core/runner');

let runner = null;
let coverPool = null;

function getRunner() {
  if (!runner) {
    // Per-file hard deadline: spec default is 3 s; large libraries on slow
    // disks can raise it via SCHOLIUM_EXTRACT_DEADLINE_MS without code changes.
    runner = runnerMod.createRunner({
      deadlineMs:
        Number(process.env.SCHOLIUM_EXTRACT_DEADLINE_MS) > 0
          ? Number(process.env.SCHOLIUM_EXTRACT_DEADLINE_MS)
          : 3000
    });
  }
  return runner;
}

/** Separate small pool for cover work so one huge image cannot queue extraction. */
function getCoverPool() {
  if (!coverPool) {
    coverPool = runnerMod.createRunner({ workers: 2, deadlineMs: 20000 });
  }
  return coverPool;
}

/** Extract metadata (and embedded cover bytes) from a buffer; runs fully in a worker. */
function extractBuffer(buffer, ext, options = {}) {
  return getRunner()
    .run({
      op: 'extract',
      bufferBase64: buffer.toString('base64'),
      ext: ext || '',
      opts: options.opts || null,
      deadlineMs: options.deadlineMs
    })
    .then((res) => ({
      raw: res && res.raw ? res.raw : null,
      coverBase64: res && res.coverBase64 ? res.coverBase64 : null,
      exclude: !!(res && (res.exclude || res.excluded))
    }));
}

/** Same, but the worker reads the file itself so the main loop stays free. */
function extractPath(filePath, ext, options = {}) {
  return getRunner()
    .run({
      op: 'extractViaPath',
      path: filePath,
      ext: ext || '',
      opts: options.opts || null,
      deadlineMs: options.deadlineMs
    })
    .then((res) => ({
      raw: res && res.raw ? res.raw : null,
      coverBuffer: res && res.coverBase64 ? Buffer.from(res.coverBase64, 'base64') : null,
      exclude: !!(res && (res.exclude || res.excluded))
    }));
}

/** Decode + fit + re-encode a cover image inside a worker (uses images.normalizeCover). */
function coverEncode(imageBuffer, opts = {}) {
  return getCoverPool()
    .run({
      op: 'coverEncode',
      bufferBase64: imageBuffer.toString('base64'),
      opts: opts || {}
    })
    .then((res) => ({
      buffer: Buffer.from(res.bufferBase64 ? res.bufferBase64 : '', 'base64'),
      format: res.format,
      width: res.width,
      height: res.height,
      warnings: res.warnings || null
    }));
}

function poolStats() {
  return {
    extraction: runner ? runner.size() : 0,
    covers: coverPool ? coverPool.size() : 0
  };
}

/** Shut both pools down synchronously (app quit); cancels queued jobs, kills workers. */
function terminateSync() {
  try {
    if (runner) runner.terminateSync();
  } catch (e) {
    /* best effort on quit */
  }
  try {
    if (coverPool) coverPool.terminateSync();
  } catch (e) {
    /* best effort on quit */
  }
  runner = null;
  coverPool = null;
}

module.exports = { extractBuffer, extractPath, coverEncode, poolStats, terminateSync };
