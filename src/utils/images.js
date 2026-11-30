/* Cover image processing: decode, downscale, encode JPEG, enforce limits.
   Uses @napi-rs/canvas (Skia) for real encoding — never writes raw bytes with an image extension. */

// Skia enumerates every installed font through fontconfig when the module is
// required, and on some Linux setups that call never returns (the app then
// hangs before its first window). Covers are drawn, never typeset, so skip the
// system font scan; this must be set before the module is first required.
process.env.DISABLE_SYSTEM_FONTS_LOAD = '1';

const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { imageInfo } = require('../core/backgrounds');

const COVER_DEFAULTS = Object.freeze({
  maxWidth: 600,
  maxHeight: 900,
  maxBytes: 300 * 1024,
  quality: 82,
  minQuality: 45,
  minEdge: 160,
  maxInputPixels: 80 * 1000 * 1000,
  maxInputEdge: 20000
});

class CoverImageError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'CoverImageError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function clampInt(value, fallback, min, max) {
  const n = Math.round(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function coverLimits(overrides = {}) {
  return {
    maxWidth: clampInt(overrides.maxWidth, COVER_DEFAULTS.maxWidth, 64, 4096),
    maxHeight: clampInt(overrides.maxHeight, COVER_DEFAULTS.maxHeight, 64, 4096),
    maxBytes: clampInt(overrides.maxBytes, COVER_DEFAULTS.maxBytes, 8 * 1024, 20 * 1024 * 1024),
    quality: clampInt(overrides.quality, COVER_DEFAULTS.quality, 20, 100),
    minQuality: clampInt(overrides.minQuality, COVER_DEFAULTS.minQuality, 10, 80),
    minEdge: clampInt(overrides.minEdge, COVER_DEFAULTS.minEdge, 32, 1024),
    // Was missing, so the edge check in normalizeCover compared against undefined.
    maxInputEdge: clampInt(overrides.maxInputEdge, COVER_DEFAULTS.maxInputEdge, 256, 65535)
  };
}

function detectImageFormat(buffer) {
  if (!buffer || buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpeg';
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  )
    return 'png';
  const ascii = buffer.subarray(0, 12).toString('ascii');
  if (ascii.startsWith('GIF87a') || ascii.startsWith('GIF89a')) return 'gif';
  if (ascii.startsWith('RIFF') && buffer.subarray(8, 12).toString('ascii') === 'WEBP')
    return 'webp';
  if (ascii.startsWith('BM')) return 'bmp';
  const head = buffer
    .subarray(0, 512)
    .toString('utf8')
    .replace(/^\uFEFF/, '')
    .trimStart()
    .toLowerCase();
  if (head.startsWith('<svg') || (head.startsWith('<?xml') && head.includes('<svg'))) return 'svg';
  return null;
}

function fitDimensions(width, height, maxWidth, maxHeight) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new CoverImageError('invalid_dimensions', `Invalid image dimensions ${width}x${height}`);
  }
  const scale = Math.min(1, maxWidth / width, maxHeight / height);
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale))
  };
}

function canvasFromImage(img) {
  const canvas = createCanvas(
    Math.max(1, Math.ceil(img.width)),
    Math.max(1, Math.ceil(img.height))
  );
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0);
  return canvas;
}

function drawScaled(source, width, height) {
  const canvas = createCanvas(width, height);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff'; // JPEG has no alpha: transparent covers get a white matte
  ctx.fillRect(0, 0, width, height);
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, width, height);
  return canvas;
}

async function validateEncodedCover(buffer, limits) {
  const format = detectImageFormat(buffer);
  if (format !== 'jpeg') {
    throw new CoverImageError(
      'invalid_encoding',
      `Cover encoder produced ${format || 'unknown'} bytes, expected JPEG`
    );
  }
  const img = await loadImage(buffer).catch((e) => {
    throw new CoverImageError('invalid_encoding', 'Encoded cover is not a decodable image', e);
  });
  if (
    img.width < 1 ||
    img.height < 1 ||
    img.width > limits.maxWidth ||
    img.height > limits.maxHeight
  ) {
    throw new CoverImageError(
      'invalid_dimensions',
      `Encoded cover dimensions ${img.width}x${img.height} violate limits`
    );
  }
  return { format, width: img.width, height: img.height };
}

/** Encode an already-rendered canvas as a bounded JPEG cover. */
async function encodeCanvasCover(canvas, opts = {}) {
  const limits = coverLimits(opts);
  let { width, height } = fitDimensions(
    canvas.width,
    canvas.height,
    limits.maxWidth,
    limits.maxHeight
  );

  let quality = limits.quality;
  let out = drawScaled(canvas, width, height);
  let buffer = out.toBuffer('image/jpeg', quality);

  while (buffer.length > limits.maxBytes && quality - 7 >= limits.minQuality) {
    quality -= 7;
    buffer = out.toBuffer('image/jpeg', quality);
  }

  while (buffer.length > limits.maxBytes && width > limits.minEdge && height > limits.minEdge) {
    width = Math.max(1, Math.round(width * 0.82));
    height = Math.max(1, Math.round(height * 0.82));
    out = drawScaled(out, width, height);
    buffer = out.toBuffer('image/jpeg', quality);
  }

  if (buffer.length > limits.maxBytes) {
    throw new CoverImageError(
      'cover_too_large',
      `Cover stays above ${limits.maxBytes} bytes even at minimum quality/size`
    );
  }

  const checked = await validateEncodedCover(buffer, limits);
  return {
    buffer,
    format: checked.format,
    width: checked.width,
    height: checked.height,
    bytes: buffer.length,
    quality
  };
}

function tooLarge(width, height, limits) {
  return (
    width > limits.maxInputEdge ||
    height > limits.maxInputEdge ||
    width * height > COVER_DEFAULTS.maxInputPixels
  );
}

/** Decode an arbitrary cover image buffer and re-encode it as a bounded JPEG. */
async function normalizeCover(input, opts = {}) {
  const limits = coverLimits(opts);
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input || []);
  if (!buffer.length) throw new CoverImageError('empty_image', 'Cover image is empty');

  const format = detectImageFormat(buffer);
  if (!format)
    throw new CoverImageError('unsupported_image_format', 'Unrecognised cover image format');
  if (format === 'svg')
    throw new CoverImageError('unsupported_image_format', 'SVG covers are not supported');

  // The size limits are checked on the header first: a small file can declare
  // a huge canvas, and loadImage would allocate all of it before the check below.
  const declared = imageInfo(buffer);
  if (declared && declared.width > 0 && declared.height > 0) {
    if (tooLarge(declared.width, declared.height, limits)) {
      throw new CoverImageError(
        'image_too_large',
        `Cover source is ${declared.width}x${declared.height}; refusing to decode`
      );
    }
  }

  const img = await loadImage(buffer).catch((e) => {
    throw new CoverImageError('invalid_image', 'Cover image could not be decoded', e);
  });
  if (img.width < 1 || img.height < 1) {
    throw new CoverImageError('invalid_dimensions', 'Cover image has no pixels');
  }
  if (tooLarge(img.width, img.height, limits)) {
    throw new CoverImageError(
      'image_too_large',
      `Cover source is ${img.width}x${img.height}; refusing to decode`
    );
  }

  return encodeCanvasCover(canvasFromImage(img), limits);
}

/** Validate an existing cover file's magic bytes and decodability. */
async function validateCoverFile(filePath) {
  const fs = require('fs');
  let buffer;
  try {
    buffer = fs.readFileSync(filePath);
  } catch (e) {
    return { valid: false, reason: 'unreadable', cause: e.message };
  }
  const format = detectImageFormat(buffer);
  if (format !== 'jpeg') return { valid: false, reason: 'wrong_format', format };
  try {
    const img = await loadImage(buffer);
    return { valid: true, format, width: img.width, height: img.height, bytes: buffer.length };
  } catch (e) {
    return { valid: false, reason: 'undecodable', cause: e.message };
  }
}

module.exports = {
  COVER_DEFAULTS,
  CoverImageError,
  coverLimits,
  detectImageFormat,
  fitDimensions,
  encodeCanvasCover,
  normalizeCover,
  validateCoverFile
};
