'use strict';

/*
 * Backgrounds: pure helpers shared by the main process and the renderer.
 *
 * This module must stay free of electron, fs and path imports so it can be
 * unit-tested and required from the sandboxed preload. It owns format
 * classification, import limits, memory tiers, small media-header parsers,
 * the custom-protocol name allowlist, HTTP Range parsing and settings
 * validation.
 */

// ------------------------------------------------------------
// Formats
// ------------------------------------------------------------

// Text-based books get the frosted reading surface.
const TEXT_BASED_EXTENSIONS = Object.freeze([
  'epub',
  'mobi',
  'azw',
  'azw3',
  'fb2',
  'txt',
  'text',
  'md',
  'markdown',
  'html',
  'htm',
  'xhtml',
  'xml',
  'mhtml',
  'docx'
]);

// Image-based books keep opaque pages; only their toolbar buttons get glass.
const IMAGE_BASED_EXTENSIONS = Object.freeze(['pdf', 'cbz', 'cbt']);

const VIDEO_EXTENSIONS = Object.freeze(['mp4', 'webm', 'mov', 'mkv']);
const IMAGE_EXTENSIONS = Object.freeze(['jpg', 'jpeg', 'png', 'webp', 'avif', 'bmp']);
const ANIMATED_IMAGE_EXTENSIONS = Object.freeze(['gif']);

const REJECTED_EXTENSIONS = Object.freeze([
  'avi',
  'wmv',
  'flv',
  'mpg',
  'mpeg',
  'm2v',
  'mts',
  'm2ts',
  'svg'
]);

function normalizeExt(value) {
  if (typeof value !== 'string') return '';
  let v = value.trim().toLowerCase();
  if (!v) return '';
  v = v.replace(/^.*[\\/]/, '');
  v = v.split(/[?#]/)[0];
  const dot = v.lastIndexOf('.');
  if (dot >= 0 && dot < v.length - 1) v = v.slice(dot + 1);
  else if (v.startsWith('.')) v = v.slice(1);
  return v;
}

function extOfPath(filePath) {
  return normalizeExt(filePath);
}

function isTextBased(formatOrExt) {
  return TEXT_BASED_EXTENSIONS.indexOf(normalizeExt(formatOrExt)) !== -1;
}

function isImageBased(formatOrExt) {
  return IMAGE_BASED_EXTENSIONS.indexOf(normalizeExt(formatOrExt)) !== -1;
}

function mediaKindForExt(value) {
  const ext = normalizeExt(value);
  if (VIDEO_EXTENSIONS.indexOf(ext) !== -1) return 'video';
  if (ANIMATED_IMAGE_EXTENSIONS.indexOf(ext) !== -1) return 'animated';
  if (IMAGE_EXTENSIONS.indexOf(ext) !== -1) return 'image';
  return 'unknown';
}

function rejectionHint(value) {
  const ext = normalizeExt(value);
  if (REJECTED_EXTENSIONS.indexOf(ext) === -1) return '';
  if (ext === 'svg') return 'SVG files are not supported because they can contain scripts.';
  return '.' + ext.toUpperCase() + ' is not supported. Convert it to MP4 (H.264) or WebM.';
}

// ------------------------------------------------------------
// Limits
// ------------------------------------------------------------

const LIMITS = Object.freeze({
  videoBytes: 200 * 1024 * 1024,
  imageBytes: 50 * 1024 * 1024,
  imagePixels: 100 * 1000 * 1000,
  warnWidth: 1920,
  warnHeight: 1080,
  warnFps: 60
});

function checkImportSize(value, byteLength) {
  const ext = normalizeExt(value);
  const kind = mediaKindForExt(ext);
  if (kind === 'unknown') return { ok: false, reason: 'unsupported_format' };
  if (!Number.isFinite(byteLength) || byteLength <= 0) return { ok: false, reason: 'empty_file' };
  const max = kind === 'video' ? LIMITS.videoBytes : LIMITS.imageBytes;
  if (byteLength > max) {
    return { ok: false, reason: 'too_large', max };
  }
  return { ok: true };
}

function checkPixelCount(width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return { ok: false, reason: 'bad_dimensions' };
  }
  if (width * height > LIMITS.imagePixels) {
    return { ok: false, reason: 'too_many_pixels', max: LIMITS.imagePixels };
  }
  return { ok: true };
}

function isHighResolution(width, height) {
  return (
    Number.isFinite(width) &&
    Number.isFinite(height) &&
    (width > LIMITS.warnWidth || height > LIMITS.warnHeight)
  );
}

function isHighFrameRate(fps) {
  return Number.isFinite(fps) && fps > LIMITS.warnFps;
}

// ------------------------------------------------------------
// Memory levels
// ------------------------------------------------------------

const LEVELS = Object.freeze(['Low', 'Medium', 'High', 'Very high']);

const RAM_TOTAL_MIN_BYTES = 8 * 1024 * 1024 * 1024;
const RAM_FREE_MIN_BYTES = 2 * 1024 * 1024 * 1024;

const MB = 1024 * 1024;

function levelRank(level) {
  const i = LEVELS.indexOf(level);
  return i === -1 ? 0 : i;
}

function escalateLevel(level, steps) {
  const count = Number.isFinite(steps) ? Math.max(0, Math.floor(steps)) : 1;
  return LEVELS[Math.min(LEVELS.length - 1, levelRank(level) + count)];
}

function videoLevel(width, height, fps) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    return 'Very high';
  }
  const rate = Number.isFinite(fps) && fps > 0 ? fps : 30;
  const pixels = width * height;
  const p720 = 1280 * 720;
  const p1080 = 1920 * 1080;
  const p1440 = 2560 * 1440;

  if (pixels <= p720 && rate <= 30) return 'Low';
  if ((pixels <= p1080 && rate <= 30) || (pixels <= p720 && rate <= 60)) return 'Medium';
  if ((pixels <= p1080 && rate <= 60) || (pixels <= p1440 && rate <= 30)) return 'High';
  return 'Very high';
}

function animatedLevel(frameCount, width, height) {
  if (
    !Number.isFinite(frameCount) ||
    frameCount < 1 ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return 'Very high';
  }
  const bytes = frameCount * width * height * 4;
  if (bytes < 50 * MB) return 'Low';
  if (bytes < 150 * MB) return 'Medium';
  if (bytes < 400 * MB) return 'High';
  return 'Very high';
}

// Low free/total RAM adds one level, capped at Very high.
function escalateForRam(level, totalMem, freeMem) {
  const lowTotal = Number.isFinite(totalMem) && totalMem > 0 && totalMem < RAM_TOTAL_MIN_BYTES;
  const lowFree = Number.isFinite(freeMem) && freeMem > 0 && freeMem < RAM_FREE_MIN_BYTES;
  if (!lowTotal && !lowFree) return level;
  return escalateLevel(level, 1);
}

function memoryLevelFor(media) {
  const info = media || {};
  let base;
  if (info.kind === 'video') base = videoLevel(info.width, info.height, info.fps);
  else if (info.kind === 'animated') base = animatedLevel(info.frames, info.width, info.height);
  else base = 'Low';
  return escalateForRam(base, info.totalMem, info.freeMem);
}

function shouldWarnForImport(kind, level, dismissed) {
  if (dismissed) return false;
  if (kind === 'video') return true;
  if (kind === 'animated') return levelRank(level) > 0;
  return false;
}

// ------------------------------------------------------------
// Image headers
// ------------------------------------------------------------

function detectImageFormat(buffer) {
  if (!buffer || buffer.length < 12) return 'unknown';
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'png';
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  const head6 = buffer.toString('ascii', 0, 6);
  if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'gif';
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP') {
    return 'webp';
  }
  if (buffer[0] === 0x42 && buffer[1] === 0x4d) return 'bmp';
  if (buffer.toString('ascii', 4, 8) === 'ftyp') {
    const brand = buffer.toString('ascii', 8, 12);
    if (brand === 'avif' || brand === 'avis') return 'avif';
  }
  return 'unknown';
}

function skipGifSubBlocks(buffer, offset) {
  let off = offset;
  while (off < buffer.length) {
    const size = buffer[off];
    off += 1;
    if (size === 0) return off;
    off += size;
  }
  return off;
}

function gifInfo(buffer) {
  if (detectImageFormat(buffer) !== 'gif') return null;
  if (buffer.length < 13)
    return { format: 'gif', width: 0, height: 0, frames: 0, animated: false, complete: false };
  const width = buffer.readUInt16LE(6);
  const height = buffer.readUInt16LE(8);
  const flags = buffer[10];
  let off = 13;
  if (flags & 0x80) off += 3 * (2 << (flags & 0x07));
  let frames = 0;
  let complete = false;
  while (off < buffer.length) {
    const block = buffer[off];
    if (block === 0x3b) {
      complete = true;
      break;
    }
    if (block === 0x21) {
      if (off + 2 > buffer.length) break;
      off = skipGifSubBlocks(buffer, off + 2);
      continue;
    }
    if (block === 0x2c) {
      if (off + 10 > buffer.length) break;
      frames += 1;
      const localFlags = buffer[off + 9];
      off += 10;
      if (localFlags & 0x80) off += 3 * (2 << (localFlags & 0x07));
      off += 1; // LZW minimum code size
      off = skipGifSubBlocks(buffer, off);
      continue;
    }
    break;
  }
  return { format: 'gif', width, height, frames, animated: frames > 1, complete };
}

function pngInfo(buffer) {
  if (detectImageFormat(buffer) !== 'png') return null;
  let off = 8;
  let width = 0;
  let height = 0;
  let frames = 1;
  let animated = false;
  let complete = false;
  let first = true;
  while (off + 12 <= buffer.length) {
    const len = buffer.readUInt32BE(off);
    const type = buffer.toString('ascii', off + 4, off + 8);
    const dataStart = off + 8;
    if (dataStart + len + 4 > buffer.length) break;
    if (first && type === 'IHDR' && len >= 13) {
      width = buffer.readUInt32BE(dataStart);
      height = buffer.readUInt32BE(dataStart + 4);
    }
    if (type === 'acTL' && len >= 8) {
      animated = true;
      frames = buffer.readUInt32BE(dataStart);
    }
    first = false;
    off = dataStart + len + 4;
    if (type === 'IEND') {
      complete = true;
      break;
    }
  }
  if (!animated) frames = 1;
  if (frames < 1) frames = 1;
  return { format: 'png', width, height, frames, animated: animated && frames > 1, complete };
}

function webpInfo(buffer) {
  if (detectImageFormat(buffer) !== 'webp') return null;
  let off = 12;
  let width = 0;
  let height = 0;
  let frames = 0;
  let animated = false;
  let complete = false;
  while (off + 8 <= buffer.length) {
    const fourcc = buffer.toString('ascii', off, off + 4);
    const size = buffer.readUInt32LE(off + 4);
    const dataStart = off + 8;
    if (dataStart + size > buffer.length) break;
    if (fourcc === 'VP8X' && size >= 10) {
      width = buffer.readUIntLE(dataStart + 4, 3) + 1;
      height = buffer.readUIntLE(dataStart + 7, 3) + 1;
    } else if (fourcc === 'VP8 ' && size >= 10 && !width) {
      // Simple lossy file: frame tag, start code 9d 01 2a, then 14-bit sizes.
      if (
        buffer[dataStart + 3] === 0x9d &&
        buffer[dataStart + 4] === 0x01 &&
        buffer[dataStart + 5] === 0x2a
      ) {
        width = buffer.readUInt16LE(dataStart + 6) & 0x3fff;
        height = buffer.readUInt16LE(dataStart + 8) & 0x3fff;
      }
    } else if (fourcc === 'VP8L' && size >= 5 && !width) {
      // Simple lossless file: signature 0x2f, then 14-bit width-1 and height-1.
      if (buffer[dataStart] === 0x2f) {
        const bits = buffer.readUInt32LE(dataStart + 1);
        width = (bits & 0x3fff) + 1;
        height = ((bits >>> 14) & 0x3fff) + 1;
      }
    } else if (fourcc === 'ANIM') {
      animated = true;
    } else if (fourcc === 'ANMF' && size >= 16) {
      frames += 1;
      if (!width) {
        width = buffer.readUIntLE(dataStart + 6, 3) + 1;
        height = buffer.readUIntLE(dataStart + 9, 3) + 1;
      }
    }
    off = dataStart + size + (size & 1);
  }
  complete = off >= buffer.length;
  if (!frames) frames = 1;
  return { format: 'webp', width, height, frames, animated: animated && frames > 1, complete };
}

function jpegInfo(buffer) {
  if (detectImageFormat(buffer) !== 'jpeg') return null;
  let off = 2;
  while (off + 4 <= buffer.length) {
    if (buffer[off] !== 0xff) {
      off += 1;
      continue;
    }
    const marker = buffer[off + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      off += 2;
      continue;
    }
    if (marker === 0xd9) break;
    const len = buffer.readUInt16BE(off + 2);
    if (len < 2) break;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof && off + 9 <= buffer.length) {
      return {
        format: 'jpeg',
        height: buffer.readUInt16BE(off + 5),
        width: buffer.readUInt16BE(off + 7),
        frames: 1,
        animated: false,
        complete: true
      };
    }
    off += 2 + len;
  }
  return { format: 'jpeg', width: 0, height: 0, frames: 1, animated: false, complete: false };
}

function bmpInfo(buffer) {
  if (detectImageFormat(buffer) !== 'bmp') return null;
  if (buffer.length < 26)
    return { format: 'bmp', width: 0, height: 0, frames: 1, animated: false, complete: false };
  const width = buffer.readInt32LE(18);
  const height = Math.abs(buffer.readInt32LE(22));
  return { format: 'bmp', width, height, frames: 1, animated: false, complete: true };
}

function avifInfo(buffer) {
  if (detectImageFormat(buffer) !== 'avif') return null;
  const idx = buffer.indexOf(Buffer.from('ispe', 'ascii'));
  if (idx !== -1 && idx + 16 <= buffer.length) {
    return {
      format: 'avif',
      width: buffer.readUInt32BE(idx + 8),
      height: buffer.readUInt32BE(idx + 12),
      frames: 1,
      animated: false,
      complete: true
    };
  }
  return { format: 'avif', width: 0, height: 0, frames: 1, animated: false, complete: false };
}

// Returns dimensions/frame count for a still or animated image. Never throws:
// a truncated or unknown file yields zero dimensions and complete:false.
function imageInfo(buffer, formatOrExt) {
  const kind = mediaKindForExt(formatOrExt);
  if (!buffer || typeof buffer.length !== 'number') {
    return {
      format: 'unknown',
      width: 0,
      height: 0,
      frames: 1,
      animated: false,
      complete: false,
      kind
    };
  }
  let info = null;
  const detected = detectImageFormat(buffer);
  if (detected === 'gif') info = gifInfo(buffer);
  else if (detected === 'png') info = pngInfo(buffer);
  else if (detected === 'webp') info = webpInfo(buffer);
  else if (detected === 'jpeg') info = jpegInfo(buffer);
  else if (detected === 'bmp') info = bmpInfo(buffer);
  else if (detected === 'avif') info = avifInfo(buffer);
  if (!info) {
    return {
      format: detected === 'unknown' ? 'unknown' : detected,
      width: 0,
      height: 0,
      frames: 1,
      animated: false,
      complete: false,
      kind
    };
  }
  info.kind = kind;
  return info;
}

// Heuristic codec hint from container header bytes (the decode check decides
// whether a file is usable; this only drives the AV1 / HEVC messages).
function detectVideoCodec(buffer) {
  if (!buffer || typeof buffer.length !== 'number' || buffer.length < 8) return '';
  const ascii = buffer.toString('latin1');
  if (ascii.indexOf('av01') !== -1 || ascii.indexOf('V_AV1') !== -1) return 'av1';
  if (
    ascii.indexOf('hvc1') !== -1 ||
    ascii.indexOf('hev1') !== -1 ||
    ascii.indexOf('V_MPEGH/ISO/HEVC') !== -1
  )
    return 'hevc';
  if (ascii.indexOf('avc1') !== -1 || ascii.indexOf('V_MPEG4/ISO/AVC') !== -1) return 'h264';
  if (ascii.indexOf('vp09') !== -1 || ascii.indexOf('V_VP9') !== -1) return 'vp9';
  if (ascii.indexOf('vp08') !== -1 || ascii.indexOf('V_VP8') !== -1) return 'vp8';
  return '';
}

// ------------------------------------------------------------
// Custom protocol
// ------------------------------------------------------------

const BACKGROUND_NAME_RE =
  /^[0-9a-f]{64}(\.(?:mp4|webm|mov|mkv|gif|webp|png|jpg|jpeg|avif|bmp)|\.(?:poster|thumb)\.jpg)$/;

function isAllowedBackgroundName(name) {
  if (typeof name !== 'string' || name.length < 66 || name.length > 90) return false;
  if (/[\\/%]/.test(name) || name.includes('\u0000')) return false;
  if (name.indexOf('..') !== -1) return false;
  return BACKGROUND_NAME_RE.test(name);
}

const MIME_BY_EXT = Object.freeze({
  mp4: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  mkv: 'video/x-matroska',
  gif: 'image/gif',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  avif: 'image/avif',
  bmp: 'image/bmp'
});

function mimeForBackgroundName(name) {
  if (!isAllowedBackgroundName(name)) return 'application/octet-stream';
  if (/\.(poster|thumb)\.jpg$/.test(name)) return 'image/jpeg';
  return MIME_BY_EXT[normalizeExt(name)] || 'application/octet-stream';
}

// ------------------------------------------------------------
// HTTP Range
// ------------------------------------------------------------

// Returns null when the header should be ignored (absent, malformed, or a
// multi-range request), { unsatisfiable: true } for a 416, or { start, end }.
function parseRangeHeader(header, size) {
  if (typeof header !== 'string' || header.trim() === '') return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return null;
  if (!Number.isInteger(size) || size < 0) return null;
  if (size === 0) return { unsatisfiable: true };
  const startRaw = match[1];
  const endRaw = match[2];
  if (startRaw === '' && endRaw === '') return null;
  if (startRaw === '') {
    const suffix = Number(endRaw);
    if (!Number.isFinite(suffix) || suffix <= 0) return { unsatisfiable: true };
    return { start: Math.max(0, size - suffix), end: size - 1 };
  }
  const start = Number(startRaw);
  let end = endRaw === '' ? size - 1 : Number(endRaw);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start >= size || end < start) return { unsatisfiable: true };
  if (end > size - 1) end = size - 1;
  return { start, end };
}

function contentRangeHeader(start, end, size) {
  return 'bytes ' + start + '-' + end + '/' + size;
}

// ------------------------------------------------------------
// Settings
// ------------------------------------------------------------

const SETTINGS_DEFAULTS = Object.freeze({
  'bg.applied': '',
  'bg.mode': 'behind',
  'bg.dim': 55,
  'bg.blur': 0,
  'bg.fit': 'cover',
  'bg.speed': 1,
  'bg.opacity': 25,
  'bg.readerMode': 'poster',
  'bg.pauseHidden': true,
  'bg.pauseBattery': true,
  'bg.glass': 6,
  'bg.readerGlass': true,
  'bg.readerOpacity': 80,
  'bg.warnDismissed': false
});

const SETTINGS_SPECS = Object.freeze({
  'bg.applied': { type: 'id' },
  'bg.mode': { type: 'enum', values: ['behind', 'overlay'] },
  'bg.dim': { type: 'number', min: 0, max: 90, integer: true },
  'bg.blur': { type: 'number', min: 0, max: 20, integer: true },
  'bg.fit': { type: 'enum', values: ['cover', 'contain'] },
  'bg.speed': { type: 'number', min: 0.25, max: 2, integer: false },
  'bg.opacity': { type: 'number', min: 10, max: 40, integer: true },
  'bg.readerMode': { type: 'enum', values: ['poster', 'video', 'off'] },
  'bg.pauseHidden': { type: 'boolean' },
  'bg.pauseBattery': { type: 'boolean' },
  'bg.glass': { type: 'number', min: 0, max: 12, integer: true },
  'bg.readerGlass': { type: 'boolean' },
  'bg.readerOpacity': { type: 'number', min: 50, max: 100, integer: true },
  'bg.warnDismissed': { type: 'boolean' }
});

const SETTINGS_KEYS = Object.freeze(Object.keys(SETTINGS_DEFAULTS));

function toBoolean(value, fallback) {
  if (typeof value === 'boolean') return value;
  if (value === 1 || value === '1' || value === 'true') return true;
  if (value === 0 || value === '0' || value === 'false') return false;
  return fallback;
}

function normalizeSetting(key, raw) {
  const spec = SETTINGS_SPECS[key];
  if (!spec) return null;
  const fallback = SETTINGS_DEFAULTS[key];
  if (spec.type === 'boolean') return toBoolean(raw, fallback);
  if (spec.type === 'enum') {
    if (typeof raw !== 'string') return fallback;
    const value = raw.trim().toLowerCase();
    return spec.values.indexOf(value) === -1 ? fallback : value;
  }
  if (spec.type === 'id') {
    if (typeof raw !== 'string') return '';
    const value = raw.trim().toLowerCase();
    return /^[0-9a-f]{64}$/.test(value) ? value : '';
  }
  let number = typeof raw === 'number' ? raw : NaN;
  if (typeof raw === 'string' && raw.trim() !== '') number = Number(raw);
  if (!Number.isFinite(number)) return fallback;
  number = Math.min(spec.max, Math.max(spec.min, number));
  if (spec.integer) number = Math.round(number);
  return number;
}

function normalizeSettings(input) {
  const out = {};
  for (const key of SETTINGS_KEYS) out[key] = SETTINGS_DEFAULTS[key];
  if (!input) return out;
  if (Array.isArray(input)) {
    for (const row of input) {
      if (!row || typeof row.key !== 'string') continue;
      if (!Object.prototype.hasOwnProperty.call(SETTINGS_SPECS, row.key)) continue;
      out[row.key] = normalizeSetting(row.key, row.value);
    }
    return out;
  }
  if (typeof input === 'object') {
    for (const key of SETTINGS_KEYS) {
      if (Object.prototype.hasOwnProperty.call(input, key)) {
        out[key] = normalizeSetting(key, input[key]);
      }
    }
  }
  return out;
}

function encodeSettingValue(key, value) {
  const normalized = normalizeSetting(key, value);
  if (normalized === null) return null;
  if (typeof normalized === 'boolean') return normalized ? 'true' : 'false';
  return String(normalized);
}

// ------------------------------------------------------------
// Display helpers
// ------------------------------------------------------------

function displayName(value, fallback) {
  if (typeof value !== 'string') return fallback || 'Untitled';
  const base = value
    .replace(/^.*[\\/]/, '')
    // eslint-disable-next-line no-control-regex -- control characters must be stripped from display names
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
  return base ? base.slice(0, 120) : fallback || 'Untitled';
}

module.exports = {
  TEXT_BASED_EXTENSIONS,
  IMAGE_BASED_EXTENSIONS,
  VIDEO_EXTENSIONS,
  IMAGE_EXTENSIONS,
  ANIMATED_IMAGE_EXTENSIONS,
  REJECTED_EXTENSIONS,
  LIMITS,
  LEVELS,
  RAM_TOTAL_MIN_BYTES,
  RAM_FREE_MIN_BYTES,
  SETTINGS_DEFAULTS,
  SETTINGS_SPECS,
  SETTINGS_KEYS,
  normalizeExt,
  extOfPath,
  isTextBased,
  isImageBased,
  mediaKindForExt,
  rejectionHint,
  checkImportSize,
  checkPixelCount,
  isHighResolution,
  isHighFrameRate,
  levelRank,
  escalateLevel,
  videoLevel,
  animatedLevel,
  escalateForRam,
  memoryLevelFor,
  shouldWarnForImport,
  detectImageFormat,
  imageInfo,
  detectVideoCodec,
  gifInfo,
  pngInfo,
  webpInfo,
  jpegInfo,
  bmpInfo,
  avifInfo,
  isAllowedBackgroundName,
  mimeForBackgroundName,
  parseRangeHeader,
  contentRangeHeader,
  normalizeSetting,
  normalizeSettings,
  encodeSettingValue,
  displayName
};
