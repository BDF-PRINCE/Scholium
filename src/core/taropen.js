/* In-memory TAR reader for CBT comic archives.
 *
 * Mirrors the zipopen handle: openTar(buf) lists the regular files with hard
 * caps and returns { ok, entries, readEntry }, and readEntry() copies one file
 * out of the buffer with its own size cap. It reads ustar, GNU (long names,
 * base-256 sizes) and pax (path and size records) headers. Every failure is a
 * bounded result object, never an uncaught exception.
 */
const BLOCK = 512;
const MAX_TOTAL_ENTRIES = 100000;
const MAX_SINGLE_ENTRY = 64 * 1024 * 1024;
const DEFAULT_ENTRY_CAP = 8 * 1024 * 1024;
const MAX_META_BYTES = 1024 * 1024; // pax records and GNU long names

function cString(buf, start, end) {
  const zero = buf.indexOf(0, start);
  return buf.toString('utf8', start, zero === -1 || zero > end ? end : zero);
}

// Numeric fields are octal text, or big-endian binary when the first byte has
// its high bit set (GNU base-256, used for files of 8 GiB and more).
function numberField(buf, start, end) {
  if (buf[start] & 0x80) {
    let value = buf[start] & 0x7f;
    for (let i = start + 1; i < end; i++) value = value * 256 + buf[i];
    return value;
  }
  const text = buf.toString('latin1', start, end).replace(/[\0 ]+$/, '').trim();
  if (!text) return 0;
  return /^[0-7]+$/.test(text) ? parseInt(text, 8) : NaN;
}

// The checksum is the byte sum of the header with its own field read as spaces.
function checksumOk(buf, offset) {
  const stored = numberField(buf, offset + 148, offset + 156);
  if (!Number.isFinite(stored)) return false;
  let sum = 0;
  for (let i = 0; i < BLOCK; i++) {
    sum += i >= 148 && i < 156 ? 0x20 : buf[offset + i];
  }
  return sum === stored;
}

function isZeroBlock(buf, offset) {
  for (let i = offset; i < offset + BLOCK; i++) if (buf[i] !== 0) return false;
  return true;
}

/* True when the buffer starts with a valid tar header (ustar or not). */
function isTar(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < BLOCK || isZeroBlock(buf, 0)) return false;
  return checksumOk(buf, 0);
}

// pax records are "<length> <key>=<value>\n", the length counted in bytes of
// the whole record, so they are cut from the raw bytes, not the decoded text.
function paxRecords(bytes) {
  const out = {};
  let p = 0;
  while (p < bytes.length) {
    const space = bytes.indexOf(0x20, p);
    if (space === -1) break;
    const len = parseInt(bytes.toString('latin1', p, space), 10);
    if (!(len > 0) || p + len > bytes.length) break;
    const record = bytes.toString('utf8', space + 1, p + len - 1); // drop the trailing newline
    const eq = record.indexOf('=');
    if (eq > 0) out[record.slice(0, eq)] = record.slice(eq + 1);
    p += len;
  }
  return out;
}

function parseEntries(buf) {
  const entries = [];
  const seen = new Set();
  let offset = 0;
  let longName = null;
  let pax = null;
  let globalPax = {};
  let headers = 0;
  while (offset + BLOCK <= buf.length) {
    // A zero block ends the archive; a damaged header ends it too, keeping the
    // files before it readable.
    if (isZeroBlock(buf, offset) || !checksumOk(buf, offset)) break;
    if (++headers > MAX_TOTAL_ENTRIES * 2) return { ok: false, reason: 'too_many_entries' };
    const type = String.fromCharCode(buf[offset + 156] || 0x30);
    let size = numberField(buf, offset + 124, offset + 136);
    if (!Number.isFinite(size) || size < 0) return { ok: false, reason: 'corrupt' };
    const dataStart = offset + BLOCK;
    const next = dataStart + Math.ceil(size / BLOCK) * BLOCK;

    if (type === 'L' || type === 'x' || type === 'g') {
      if (size > MAX_META_BYTES || dataStart + size > buf.length) {
        return { ok: false, reason: 'truncated' };
      }
      const data = buf.subarray(dataStart, dataStart + size);
      if (type === 'L') longName = cString(buf, dataStart, dataStart + size);
      else if (type === 'x') pax = paxRecords(data);
      else globalPax = Object.assign(globalPax, paxRecords(data));
      offset = next;
      continue;
    }

    const overrides = Object.assign({}, globalPax, pax || {});
    let name = longName;
    if (!name && overrides.path) name = overrides.path;
    if (!name) {
      name = cString(buf, offset, offset + 100);
      // ustar keeps long paths in a separate prefix field
      if (buf.toString('latin1', offset + 257, offset + 263) === 'ustar\0') {
        const prefix = cString(buf, offset + 345, offset + 500);
        if (prefix) name = prefix + '/' + name;
      }
    }
    if (overrides.size && /^\d+$/.test(overrides.size)) size = parseInt(overrides.size, 10);
    longName = null;
    pax = null;

    const regular = type === '0' || type === '7' || buf[offset + 156] === 0;
    if (regular && name && !name.endsWith('/')) {
      if (dataStart + size > buf.length) break; // truncated tail: keep what was complete
      name = name.replace(/^(\.\/)+/, '');
      if (!seen.has(name)) {
        seen.add(name);
        entries.push({ name, size, uncompSize: size, dataStart });
        if (entries.length > MAX_TOTAL_ENTRIES) return { ok: false, reason: 'too_many_entries' };
      }
    }
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
  }
  return { ok: true, entries };
}

function readEntry(buf, entry, opts = {}) {
  const maxBytes = opts.maxBytes || DEFAULT_ENTRY_CAP;
  if (entry.size > maxBytes || entry.size > MAX_SINGLE_ENTRY) {
    return { ok: false, reason: 'entry_too_large' };
  }
  if (entry.dataStart + entry.size > buf.length) return { ok: false, reason: 'truncated' };
  return { ok: true, data: Buffer.from(buf.subarray(entry.dataStart, entry.dataStart + entry.size)) };
}

/* Open: header walk over an in-memory buffer. */
function openTar(buf) {
  if (!isTar(buf)) return { ok: false, reason: 'not_a_tar', entries: [] };
  const parsed = parseEntries(buf);
  if (!parsed.ok) return { ok: false, reason: parsed.reason, entries: [] };
  const byName = new Map(parsed.entries.map((e) => [e.name, e]));
  return {
    ok: true,
    reason: null,
    entries: parsed.entries,
    readEntry: (name, readOpts) => {
      const entry = byName.get(name);
      return entry ? readEntry(buf, entry, readOpts) : { ok: false, reason: 'no_such_entry' };
    }
  };
}

module.exports = { openTar, isTar, readEntry, MAX_TOTAL_ENTRIES, MAX_SINGLE_ENTRY };
