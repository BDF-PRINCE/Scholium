/* Main-process facade for the extraction worker pool.
 *
 * The pool (src/core/runner.js + runner-worker.js) does the CPU-heavy work for
 * non-PDF books: metadata extraction, cover decode/re-encode, and the file
 * reads that feed them. (PDF import still parses and renders its cover with
 * pdf.js in the main process; see import/pipeline.js.)
 *
 * Everything is fail-closed: any pool error surfaces as a rejected promise
 * with a stable code; callers decide the fallback (filename-derived data).
 */
const runnerMod = require('../core/runner');

let runner = null;
let coverPool = null;

// Per-file hard deadline: 10 s base (SCHOLIUM_EXTRACT_DEADLINE_MS overrides it)
// plus one second per 16 MiB, because the worker has to read the whole file
// first. The deadline only stops a hostile or stuck file: a flat 3 s killed
// large comics and EPUBs on slower disks, and the first PDF after start-up can
// spend seconds just loading pdf.js from a cold disk.
const BASE_DEADLINE_MS =
  Number(process.env.SCHOLIUM_EXTRACT_DEADLINE_MS) > 0
    ? Number(process.env.SCHOLIUM_EXTRACT_DEADLINE_MS)
    : 10000;
const MAX_DEADLINE_MS = 120000;

function deadlineForSize(fileSize) {
  const size = Number(fileSize);
  if (!Number.isFinite(size) || size <= 0) return BASE_DEADLINE_MS;
  return Math.min(MAX_DEADLINE_MS, BASE_DEADLINE_MS + Math.ceil(size / (16 * 1024 * 1024)) * 1000);
}

function getRunner() {
  if (!runner) runner = runnerMod.createRunner({ deadlineMs: BASE_DEADLINE_MS });
  return runner;
}

/** Separate small pool for cover work so one huge image cannot queue extraction. */
function getCoverPool() {
  if (!coverPool) {
    coverPool = runnerMod.createRunner({ workers: 2, deadlineMs: 20000 });
  }
  return coverPool;
}

/** Extract metadata (and embedded cover bytes) from a file; the worker reads the
 * file itself so the main loop stays free. Pass `fileSize` to scale the deadline. */
function extractPath(filePath, ext, options = {}) {
  return getRunner()
    .run({
      op: 'extractViaPath',
      path: filePath,
      ext: ext || '',
      opts: options.opts || null,
      deadlineMs: options.deadlineMs || deadlineForSize(options.fileSize)
    })
    .then((res) => ({
      raw: res && res.raw ? res.raw : null,
      coverBuffer: res && res.coverBase64 ? Buffer.from(res.coverBase64, 'base64') : null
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

module.exports = { extractPath, coverEncode, terminateSync, deadlineForSize };
