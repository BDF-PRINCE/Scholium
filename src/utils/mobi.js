// MOBI/AZW/AZW3/FB2 parsing (main process)
// - MOBI/AZW: real PalmDOC (LZ77) decompression, HTML text extraction
// - AZW3 (KF8): HUFF/CDIC compressed — detected and reported as unsupported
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
    } else if (byte <= 0xdf) {
      // 0xC0-0xDF: space + character
      out.push(0x20);
      out.push(byte & 0x7f);
    } else {
      // 0xE0-0xFF: undefined in the spec — emit as-is (some files use it)
      out.push(byte);
    }
  }
  return Buffer.from(out);
}

// ===== MOBI header parsing =====
// All field offsets are relative to the start of record 0 (base), not the file.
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

  if (data.length < base + 16 + 4 || data.toString('latin1', base + 16, base + 20) !== 'MOBI')
    return null;

  const headerLength = data.readUInt32BE(base + 20);
  const textEncoding = data.readUInt32BE(base + 28); // 1252 or 65001
  const firstImageRecord = data.readUInt32BE(base + 108); // 0xFFFFFFFF when none

  // EXTH block (title/author) sits at the end of the MOBI header
  let title = null;
  let author = null;
  try {
    const exthOff = base + 16 + 0x70; // EXTH flag offset; 'EXTH' magic follows when present
    if (data.toString('latin1', exthOff, exthOff + 4) === 'EXTH') {
      const count = data.readUInt32BE(exthOff + 8);
      let p = exthOff + 12;
      for (let i = 0; i < count && p + 8 <= data.length; i++) {
        const recType = data.readUInt32BE(p);
        const recLen = data.readUInt32BE(p + 4);
        if (recLen < 8 || p + recLen > data.length) break;
        if (recType === 100 && recLen > 8)
          author = data
            .toString('utf8', p + 8, p + recLen)
            .replace(/\0/g, '')
            .trim();
        if (recType === 503 && recLen > 8)
          title = data
            .toString('utf8', p + 8, p + recLen)
            .replace(/\0/g, '')
            .trim();
        p += recLen;
      }
    }
  } catch (e) {
    /* malformed EXTH: ignore */
  }

  const headerEnd = base + 16 + headerLength;
  const headerStr = data.toString('latin1', base, Math.min(headerEnd + 256, data.length));

  return {
    recordOffsets,
    textEncoding: textEncoding === 1252 ? 'windows-1252' : 'utf-8',
    firstImageRecord,
    title,
    author,
    isKF8:
      headerStr.includes('HUFF') || headerStr.includes('CDIC') || headerStr.includes('SKELETON')
  };
}

// ===== Records 1..N concatenated (record 0 is the header) =====
function readTextRecords(data, info) {
  if (info.recordOffsets.length < 2) return null;
  const compression = data.readUInt16BE(info.recordOffsets[0]); // PalmDOC header, bytes 0-1 of record 0
  if (compression === 17480) return null; // 'DH' = HUFF/CDIC — unsupported
  const chunks = [];
  const count = info.recordOffsets.length;
  for (let rec = 1; rec < count; rec++) {
    if (info.firstImageRecord !== 0xffffffff && rec >= info.firstImageRecord) break;
    const start = info.recordOffsets[rec];
    const end = rec + 1 < count ? info.recordOffsets[rec + 1] : data.length;
    const compressed = data.subarray(start, end);
    chunks.push(compression === 2 ? palmdocDecompress(compressed) : compressed);
  }
  return Buffer.concat(chunks);
}

// ===== HTML cleanup =====
function htmlToText(html) {
  const $ = cheerio.load(html);
  $('script, style').remove();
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
function extractText(filePath) {
  const data = fs.readFileSync(filePath);
  const info = parseMobiRecords(data);
  if (!info) {
    // FB2 or other text: decode per declared encoding
    return { success: true, text: smartDecode(data) };
  }
  if (info.isKF8) {
    return {
      success: false,
      unsupported: true,
      error:
        'AZW3 (KF8) uses HUFF/CDIC compression which is not supported. Convert the file to MOBI or EPUB.'
    };
  }
  const raw = readTextRecords(data, info);
  if (raw === null) {
    return {
      success: false,
      unsupported: true,
      error:
        'AZW3 (KF8) uses HUFF/CDIC compression which is not supported. Convert the file to MOBI or EPUB.'
    };
  }
  const decoded = info.textEncoding === 'utf-8' ? raw.toString('utf8') : smartDecode(raw);
  const { body, text } = htmlToText(decoded);
  return { success: true, html: body, text: text.substring(0, 200000) };
}

function extractMetadata(filePath) {
  try {
    const data = fs.readFileSync(filePath);
    const info = parseMobiRecords(data);
    if (info && info.title) {
      return { title: info.title, author: info.author || '' };
    }
    // FB2 / other text: pull <book-title> and <first-name>/<last-name>
    const decoded = smartDecode(data);
    const titleMatch =
      decoded.match(/<book-title>([^<]+)<\/book-title>/i) ||
      decoded.match(/<title>([^<]+)<\/title>/i);
    const authorMatch = decoded.match(
      /<first-name>([^<]+)<\/first-name>[\s\S]*?<last-name>([^<]+)<\/last-name>/i
    );
    return {
      title: titleMatch ? titleMatch[1].trim() : '',
      author: authorMatch ? (authorMatch[1].trim() + ' ' + authorMatch[2].trim()).trim() : ''
    };
  } catch (e) {
    return { title: '', author: '' };
  }
}

module.exports = {
  palmdocDecompress,
  parseMobiRecords,
  extractText,
  extractMetadata,
  smartDecodePublic: smartDecode
};
