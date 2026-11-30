// MOBI/AZW/AZW3/FB2 parsing (main process)
// - MOBI/AZW and AZW3 (KF8): PalmDOC (LZ77) or uncompressed text records, each
//   with its trailing entries removed; KF8 books keep only their text flow
// - HUFF/CDIC compression and DRM-protected books are reported as unsupported
// - FB2: FictionBook XML, decoded per its declared encoding, reduced to text
const fs = require('fs');
const cheerio = require('cheerio');

// ===== PalmDOC LZ77 decompression =====
function palmdocDecompress(data) {
  const out = [];
  let i = 0;
  while (i < data.length) {
    const byte = data[i++];
    if (byte === 0) {
      out.push(0);
    } else if (byte <= 8) {
      // 1-8: literal run of `byte` bytes
      for (let n = 0; n < byte && i < data.length; n++) out.push(data[i++]);
    } else if (byte <= 0x7f) {
      out.push(byte);
    } else if (byte <= 0xbf) {
      // 0x80-0xBF: two-byte LZ77 back-reference
      const b2 = data[i++];
      if (b2 === undefined) break;
      const distance = (((byte << 8) | b2) >> 3) & 0x7ff;
      const length = (b2 & 0x7) + 3;
      let src = out.length - distance;
      if (src < 0) break; // corrupt stream
      for (let n = 0; n < length; n++) out.push(out[src++] ?? 0);
    } else {
      // 0xC0-0xFF: a space, then the character byte ^ 0x80 (0x40-0x7F). This
      // includes 0xE0-0xFF, a space before a lowercase letter, the most common
      // pair in English text.
      out.push(0x20);
      out.push(byte ^ 0x80);
    }
  }
  return Buffer.from(out);
}

// ===== MOBI header parsing =====
// Field offsets are relative to the start of record 0: the 16-byte PalmDOC
// header comes first, then the MOBI header ('MOBI' at offset 16).
const NO_RECORD = 0xffffffff;
const COMPRESSION_NONE = 1;
const COMPRESSION_PALMDOC = 2;
const COMPRESSION_HUFF_CDIC = 0x4448; // 'DH'

function parseMobiRecords(data) {
  if (data.length < 132 || data.toString('latin1', 60, 68) !== 'BOOKMOBI') return null;
  const numRecords = data.readUInt16BE(76);
  if (numRecords < 1) return null;

  // Record info list starts at 78: (offset uint32, attributes uint8, id uint8[3]) per record
  const recordOffsets = [];
  for (let i = 0; i < numRecords; i++) {
    const off = 78 + i * 8;
    if (off + 4 > data.length) return null;
    recordOffsets.push(data.readUInt32BE(off));
  }
  const base = recordOffsets[0];

  if (data.length < base + 40 || data.toString('latin1', base + 16, base + 20) !== 'MOBI')
    return null;
  const u16 = (o) => (base + o + 2 <= data.length ? data.readUInt16BE(base + o) : 0);
  const u32 = (o) => (base + o + 4 <= data.length ? data.readUInt32BE(base + o) : NO_RECORD);

  const headerLength = u32(20);
  const fileVersion = u32(36);
  const formatVersion = u32(104);
  // Trailing entries exist only from format version 5 with a long enough
  // header; older files can hold anything at 0xF2 (KindleUnpack, calibre).
  const extraFlags = headerLength >= 0xe4 && formatVersion >= 5 ? u16(0xf2) : 0;
  const isKF8 = fileVersion === 8;
  const fdstCount = isKF8 ? u32(0xc4) : 0;

  return {
    recordOffsets,
    compression: u16(0),
    textRecordCount: u16(8),
    encryption: u16(12),
    textEncoding: u32(28) === 1252 ? 'windows-1252' : 'utf-8',
    extraFlags,
    isKF8,
    // With one flow or fewer the FDST index can be garbage (KindleUnpack).
    fdstRecord: isKF8 && fdstCount > 1 && fdstCount !== NO_RECORD ? u32(0xc0) : NO_RECORD
  };
}

function recordBytes(data, info, rec) {
  const count = info.recordOffsets.length;
  if (rec < 1 || rec >= count) return null;
  const start = info.recordOffsets[rec];
  const end = rec + 1 < count ? info.recordOffsets[rec + 1] : data.length;
  if (start >= data.length || end <= start) return null;
  return data.subarray(start, Math.min(end, data.length));
}

// Each trailing entry ends with its own size (itself included), written as a
// backward-encoded integer: the last byte holds the low 7 bits and the byte
// with the high bit set is the first one.
function trailingEntrySize(bytes, end) {
  let size = 0;
  for (let i = Math.max(0, end - 4); i < end; i++) {
    if (bytes[i] & 0x80) size = 0;
    size = (size << 7) | (bytes[i] & 0x7f);
  }
  return size;
}

// Text records carry extra data after the compressed text. Bit 0 of the
// extra-data flags adds, right after the text, the 1-4 bytes of a multibyte
// character that continues in the next record; each higher bit adds one more
// entry after that, bit 1's entry last. Decompressed as text, those bytes
// became junk at every record boundary.
function stripTrailingEntries(bytes, flags) {
  let end = bytes.length;
  for (let f = flags >> 1; f && end > 0; f >>= 1) {
    if (f & 1) end -= Math.min(end, trailingEntrySize(bytes, end));
  }
  if (flags & 1 && end > 0) end -= Math.min(end, (bytes[end - 1] & 0x3) + 1);
  return bytes.subarray(0, end);
}

// KF8 keeps the book text, then the CSS and SVG flows, in one stream; the FDST
// record gives where each flow starts. Only the first flow is text.
function kf8TextFlowEnd(data, info, rawLength) {
  if (info.fdstRecord === NO_RECORD) return rawLength;
  const rec = recordBytes(data, info, info.fdstRecord);
  if (!rec || rec.length < 20 || rec.toString('latin1', 0, 4) !== 'FDST') return rawLength;
  const sections = rec.readUInt32BE(8);
  if (sections < 2 || 12 + sections * 8 > rec.length) return rawLength;
  const secondStart = rec.readUInt32BE(12 + 8);
  return secondStart > 0 && secondStart < rawLength ? secondStart : rawLength;
}

// ===== Text records 1..textRecordCount (record 0 is the header) =====
function readTextRecords(data, info) {
  const chunks = [];
  const last = Math.min(info.textRecordCount, info.recordOffsets.length - 1);
  for (let rec = 1; rec <= last; rec++) {
    const bytes = recordBytes(data, info, rec);
    if (!bytes) break;
    const text = stripTrailingEntries(bytes, info.extraFlags);
    chunks.push(info.compression === COMPRESSION_PALMDOC ? palmdocDecompress(text) : text);
  }
  const raw = Buffer.concat(chunks);
  return info.isKF8 ? raw.subarray(0, kf8TextFlowEnd(data, info, raw.length)) : raw;
}

// ===== HTML cleanup =====
function htmlToText(html) {
  const $ = cheerio.load(html);
  // KF8 text is a run of whole XHTML files, so every file after the first
  // brings its <title> into the body.
  $('script, style, title').remove();
  return {
    body: $('body').html() || $.root().html() || '',
    text: $.text()
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  };
}

// Smart decoder mirroring the renderer's logic (BOM, declared charset, UTF-8, cp1252)
function smartDecode(bytes) {
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  }
  if (bytes[0] === 0xff && bytes[1] === 0xfe) {
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  }
  const head = bytes.subarray(0, 2048).toString('latin1');
  const m =
    head.match(/<\?xml[^>]*encoding=["']([^"']+)["']/i) ||
    head.match(/<meta[^>]+charset=["']?([\w-]+)/i);
  try {
    if (m) return new TextDecoder(m[1]).decode(bytes);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    return new TextDecoder('windows-1252').decode(bytes);
  }
}

// ===== Public API =====
function unsupported(error) {
  return { success: false, unsupported: true, error };
}

function extractText(filePath) {
  const data = fs.readFileSync(filePath);
  const info = parseMobiRecords(data);
  if (!info) {
    // FB2 or other text: decode per declared encoding
    return { success: true, text: smartDecode(data) };
  }
  if (info.encryption !== 0) {
    return unsupported('This book is DRM-protected, so it cannot be opened.');
  }
  if (info.compression === COMPRESSION_HUFF_CDIC) {
    return unsupported(
      'This book uses HUFF/CDIC compression, which is not supported. Convert it to EPUB.'
    );
  }
  if (info.compression !== COMPRESSION_PALMDOC && info.compression !== COMPRESSION_NONE) {
    return unsupported('This book uses an unknown compression type and cannot be opened.');
  }
  const raw = readTextRecords(data, info);
  const decoded = info.textEncoding === 'utf-8' ? raw.toString('utf8') : smartDecode(raw);
  const { body, text } = htmlToText(decoded);
  return { success: true, html: body, text: text.substring(0, 200000) };
}

module.exports = {
  palmdocDecompress,
  parseMobiRecords,
  stripTrailingEntries,
  extractText,
  smartDecodePublic: smartDecode
};
