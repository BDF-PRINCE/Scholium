/* Worker thread entry point. Receives jobs from the pool:
 *   { op: 'coverEncode', bufferBase64, opts }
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

/* The worker reads the book itself and hands the Buffer straight to the
 * extractors. (Encoding the whole file as base64 first tripled the memory and
 * failed outright above ~384 MiB, the largest string V8 can build.) Only the
 * small embedded cover crosses back to the main thread, as base64. */
async function extractViaPath(p, opts) {
  const fs = require('fs');
  const path = require('path');
  const buf = fs.readFileSync(p);
  const result = await extractors.extractAuto(buf, path.extname(p || ''), opts || {});
  let coverBase64 = null;
  if (result.raw && result.raw.coverBuffer) {
    coverBase64 = Buffer.from(result.raw.coverBuffer).toString('base64');
    result.raw.coverBuffer = null;
  }
  return { raw: result.raw, coverBase64 };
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
