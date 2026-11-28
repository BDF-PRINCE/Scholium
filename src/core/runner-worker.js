/* Worker thread entry point. Receives jobs from the pool:
 *   { op: 'coverEncode', bufferBase64, opts }
 *   { op: 'extract', bufferBase64, ext, opts, formatHint }
 *   { op: 'extractViaPath', path, opts }
 * Results are posted as { ok, result? , error? } — the pool applies deadlines
 * and cancellation; this file only does the actual work.
 */
const { parentPort: port } = require('worker_threads');

const extractors = require('./extractors');

function decode(input) {
  return input == null ? null : Buffer.from(String(input), 'base64');
}

/* Cover pipeline (decode -> fit -> encode JPEG) runs here, never on main.
 * Reuses utils/images.normalizeCover so every size/pixel/format cap and its
 * error classification apply in the worker exactly as before. */
async function coverEncode(bufferBase64, opts) {
  const buf = decode(bufferBase64);
  if (!buf || !buf.length) throw new Error('empty_cover_buffer');
  const images = require('../utils/images');
  const out = await images.normalizeCover(buf, opts || {});
  return {
    bufferBase64: out.buffer.toString('base64'),
    format: out.format,
    width: out.width,
    height: out.height,
    warnings: out.warnings || null
  };
}

async function extract(bufferBase64, ext, opts) {
  const buf = decode(bufferBase64);
  const result = await extractors.extractAuto(buf, ext, opts || {});
  // strip the binary cover out to a base64 payload for safe transfer
  let coverBase64 = null;
  if (result.raw.coverBuffer) {
    coverBase64 = result.raw.coverBuffer.toString('base64');
    result.raw.coverBuffer = null;
  }
  return {
    raw: result.raw,
    coverBase64,
    exclude: result.exclude === true,
    excluded: result.exclude === true
  };
}

function extractViaPath(p, opts) {
  const fs = require('fs');
  const data = fs.readFileSync(p);
  const buf = Buffer.from(data);
  return extract(buf.toString('base64'), require('path').extname(p || ''), opts);
}

(async () => {
  if (!port) return;
  port.on('message', async (payload) => {
    const { op, id } = payload || {};
    try {
      let result;
      switch (op) {
        case 'coverEncode':
          result = await coverEncode(payload.bufferBase64, payload.opts || {});
          break;
        case 'deadlineProbe':
          // A deliberately non-terminating payload so the pool's per-job
          // deadline path is exercised end-to-end (the worker is terminated).
          await new Promise(function never() {
            /* intentionally never settles */
          });
          result = null;
          break;
        case 'extract':
          result = await extract(payload.bufferBase64, payload.ext, payload.opts || {});
          break;
        case 'extractViaPath':
          result = await extractViaPath(payload.path, payload.opts || {});
          break;
        default:
          result = null;
      }
      port.postMessage({ ok: true, result, id });
    } catch (e) {
      // Pass the concrete error code through whenever it exists (domain codes
      // like cover_too_large, and the pool's own control codes); fall back to
      // 'exception' for anonymous errors so callers always have a stable set.
      const code = e && e.code ? e.code : 'exception';
      port.postMessage({ ok: false, error: { message: (e && e.message) || String(e), code }, id });
    }
  });
})();
