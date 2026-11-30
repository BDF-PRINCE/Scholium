/* Hardened in-memory zip reader used by EPUB/FB2.ZIP/CBZ extractors.
 *
 * Audit-then-read: openZip(buf) parses the central directory with hard caps
 * (entry count, total decompressed budget, per-entry ratio, name sanity) and
 * returns an opaque handle; readEntry() inflates one entry directly from the
 * buffer with its own size/ratio caps. Every failure returns a bounded result
 * object — never an uncaught exception, never a zip bomb blow-up.
 */
const zlib = require('zlib');

const MAX_TOTAL_ENTRIES = 100000; // 100k-entry zip is admitted but per-entry work is capped
const MAX_TOTAL_DECOMPRESSED = 256 * 1024 * 1024; // aggregate budget
const MAX_SINGLE_ENTRY = 64 * 1024 * 1024;
const DEFAULT_ENTRY_CAP = 8 * 1024 * 1024;
const DEFAULT_RATIO_CAP = 200;

const e16 = (b, o) => b.readUInt16LE(o);
const e32 = (b, o) => b.readUInt32LE(o);

function findEocd(buf) {
  // search the last 64 KiB + 22 for the EOCD signature
  const scanStart = Math.max(0, buf.length - (65536 + 22));
  for (let i = buf.length - 22; i >= scanStart; i--) {
    if (e32(buf, i) >>> 0 === 0x06054b50) return i;
  }
  return -1;
}

/* Parse central directory. Returns {ok, entries:[...]} or {ok:false, reason}.
 * maxTotal caps the declared uncompressed size of all entries together. */
function parseCentralDirectory(buf, maxTotal = MAX_TOTAL_DECOMPRESSED) {
  const eocd = findEocd(buf);
  if (eocd === -1) return { ok: false, reason: 'not_a_zip' };
  const totalEntries = e16(buf, eocd + 10) >>> 0; // 16-bit: wraps for >65535, never trust it as the real count
  const cdSize = e32(buf, eocd + 12);
  const cdOfs = e32(buf, eocd + 16);
  if (totalEntries > MAX_TOTAL_ENTRIES) return { ok: false, reason: 'too_many_entries' };
  if (!cdSize || cdOfs >= buf.length || cdOfs + cdSize > buf.length || cdSize > 512 * 1024 * 1024) {
    return { ok: false, reason: 'truncated' };
  }
  const cd = buf.subarray(cdOfs, Math.min(cdOfs + cdSize, buf.length));
  const entries = [];
  let p = 0;
  let totalUncompressed = 0;
  let records = 0;
  const seenNames = new Set();
  // Walk the central directory by signature, not by totalEntries: the EOCD
  // count field is unsigned 16-bit and wraps for archives with >65535 entries.
  while (p + 46 <= cd.length) {
    if (e32(cd, p) >>> 0 !== 0x02014b50) {
      break;
    }
    const flags = e16(cd, p + 8);
    const method = e16(cd, p + 10);
    const compSize = e32(cd, p + 20);
    const uncompSize = e32(cd, p + 24);
    const nameLen = e16(cd, p + 28);
    const extraLen = e16(cd, p + 30);
    const commentLen = e16(cd, p + 32);
    const localOfs = e32(cd, p + 42);
    const nameEnd = Math.min(p + 46 + nameLen, cd.length);
    const name = cd.toString('utf8', p + 46, nameEnd);
    if (p + 46 + nameLen > cd.length) return { ok: false, reason: 'truncated' };
    p += 46 + nameLen + extraLen + commentLen;
    records++;
    if (records > MAX_TOTAL_ENTRIES) return { ok: false, reason: 'too_many_entries' };
    totalUncompressed += uncompSize;
    if (totalUncompressed > maxTotal) {
      return { ok: false, reason: 'decompressed_over_budget' };
    }
    if (seenNames.has(name)) continue; // duplicate: ignore, keep the first
    seenNames.add(name);
    entries.push({ name, flags, method, compSize, uncompSize, localOfs });
  }
  return { ok: true, entries, totalEntries: records };
}

/* validate entry name inside the archive: no absolute path, no .., no drive */
function safeEntryName(name) {
  if (!name) return false;
  if (name.includes('\\')) return false;
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) return false;
  if (name.indexOf('\0') !== -1) return false;
  for (const part of name.split('/')) {
    if (part !== '..') continue;
    return false;
  }
  return true;
}

/* Open: bounds-checked central-directory scan over an in-memory buffer.
 * opts.maxTotalDecompressed raises the archive-wide budget for callers that
 * only ever read a few entries, each under its own readEntry caps. */
function openZip(buf, opts = {}) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    return { ok: false, reason: 'not_a_zip', entries: [] };
  }
  const parsed = parseCentralDirectory(buf, opts.maxTotalDecompressed || MAX_TOTAL_DECOMPRESSED);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, entries: [] };
  return {
    ok: true,
    reason: null,
    entries: parsed.entries,
    totalUncompressed: parsed.entries.reduce((n, e) => n + e.uncompSize, 0),
    readEntry: (name, readOpts) => readByName(buf, parsed.entries, name, readOpts)
  };
}

function readByName(buf, entries, name, opts = {}) {
  const entry = entries.find((e) => e.name === name);
  if (!entry) return { ok: false, reason: 'no_such_entry' };
  return readEntry(buf, entry, opts);
}

/* Inflate a single entry with per-call caps. Bounded result, never throws. */
function readEntry(buf, entry, opts = {}) {
  const maxBytes = opts.maxBytes || DEFAULT_ENTRY_CAP;
  const ratioCap = opts.ratioCap || DEFAULT_RATIO_CAP;
  // Ratio first: a >ratioCap deflate stream is a bomb regardless of its declared
  // size, and the size cap alone would turn a bomb into a harmless 'entry_too_large'.
  if (entry.compSize > 0 && entry.uncompSize / entry.compSize > ratioCap) {
    return { ok: false, reason: 'compression_bomb' };
  }
  if (entry.uncompSize > maxBytes) return { ok: false, reason: 'entry_too_large' };
  if (entry.uncompSize > MAX_SINGLE_ENTRY) return { ok: false, reason: 'entry_too_large' };
  const nameOk = safeEntryName(entry.name);
  if (!nameOk && opts.traversal !== 'allow') return { ok: false, reason: 'unsafe_name' };
  const lhOfs = entry.localOfs;
  if (lhOfs + 30 > buf.length) return { ok: false, reason: 'truncated' };
  if (e32(buf, lhOfs) >>> 0 !== 0x04034b50) return { ok: false, reason: 'corrupt' };
  const nameLen = e16(buf, lhOfs + 26);
  const extraLen = e16(buf, lhOfs + 28);
  const dataStart = lhOfs + 30 + nameLen + extraLen;
  const comp = buf.subarray(dataStart, Math.min(dataStart + entry.compSize, buf.length));
  if (comp.length < entry.compSize) return { ok: false, reason: 'truncated' };
  try {
    if (entry.method === 0) {
      return { ok: true, data: Buffer.from(comp.subarray(0, entry.uncompSize)) };
    }
    if (entry.method === 8) {
      const out = zlib.inflateRawSync(comp, {
        maxOutputLength: Math.min(maxBytes, entry.uncompSize)
      });
      return { ok: true, data: out };
    }
    return { ok: false, reason: 'unsupported_method', method: entry.method };
  } catch (e) {
    return { ok: false, reason: 'corrupt' };
  }
}

module.exports = {
  openZip,
  readEntry,
  readByName,
  safeEntryName,
  parseCentralDirectory,
  MAX_TOTAL_ENTRIES,
  MAX_TOTAL_DECOMPRESSED,
  MAX_SINGLE_ENTRY,
  DEFAULT_ENTRY_CAP,
  DEFAULT_RATIO_CAP
};
