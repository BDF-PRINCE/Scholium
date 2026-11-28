/* Resilient PDF pipeline (main process).
   - pdf.js legacy build handles broken cross-reference tables by rebuilding them
     ("bad XRef entry" files) instead of failing.
   - Metadata comes from the document Info dictionary or embedded XMP; when both
     are missing the caller gets filename-fallback flags, never invented data.
   - Covers are rendered from page 1 (blank pages skipped) and encoded as real JPEG
     through src/utils/images.js.
   - Encrypted, empty and structurally invalid PDFs produce typed, actionable errors. */
const fs = require('fs');
const path = require('path');

// See src/utils/images.js: the module's system font scan can never return inside
// Electron on Linux, so it is skipped before the first require. This module loads
// canvas before it loads images, so it needs its own guard.
process.env.DISABLE_SYSTEM_FONTS_LOAD = '1';

const { createCanvas, DOMMatrix, Path2D, ImageData } = require('@napi-rs/canvas');
const images = require('./images');

const PDF_DEFAULTS = Object.freeze({
  dpi: 160,
  maxPagesToProbe: 3,
  maxCanvasEdge: 4096,
  maxCanvasPixels: 30 * 1000 * 1000,
  maxScale: 4,
  parseTimeoutMs: 30000,
  renderTimeoutMs: 30000
});

class PdfParseError extends Error {
  constructor(code, message, cause) {
    super(message);
    this.name = 'PdfParseError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    // pdf.js probes globals for DOMMatrix/Path2D/ImageData; wire them before importing it.
    if (typeof global.DOMMatrix === 'undefined') global.DOMMatrix = /** @type {any} */ (DOMMatrix);
    if (typeof global.Path2D === 'undefined') global.Path2D = /** @type {any} */ (Path2D);
    if (typeof global.ImageData === 'undefined') global.ImageData = /** @type {any} */ (ImageData);
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsPromise;
}

const PDFJS_ROOT = path.dirname(require.resolve('pdfjs-dist/package.json'));
const STANDARD_FONTS = path.join(PDFJS_ROOT, 'standard_fonts') + path.sep;
const CMAPS = path.join(PDFJS_ROOT, 'cmaps') + path.sep;

class CanvasFactory {
  create(width, height) {
    const w = Math.max(1, Math.ceil(width));
    const h = Math.max(1, Math.ceil(height));
    const canvas = createCanvas(w, h);
    return { canvas, context: canvas.getContext('2d') };
  }
  reset(target, width, height) {
    const w = Math.max(1, Math.ceil(width));
    const h = Math.max(1, Math.ceil(height));
    target.canvas.width = w;
    target.canvas.height = h;
    target.context = target.canvas.getContext('2d');
  }
  destroy(target) {
    if (!target) return;
    target.canvas.width = 0;
    target.canvas.height = 0;
    target.canvas = null;
    target.context = null;
  }
}

function normalizeText(value) {
  if (value === null || value === undefined) return '';
  let text;
  if (Array.isArray(value)) text = value.filter(Boolean)[0];
  else text = String(value);
  if (typeof text !== 'string') return '';
  return text
    .replace(/^\uFEFF/, '')
    .replace(/^\u00FE\u00FF/, '') // pdf.js sometimes prefixes UTF-16BE BOM as þÿ
    .replaceAll('\u0000', '')
    .replace(/\s+/g, ' ')
    .trim();
}

function mapPdfError(error, code) {
  if (error instanceof PdfParseError) return error;
  const name = error && error.name;
  if (name === 'PasswordException') {
    return new PdfParseError(
      'password_protected',
      'PDF is password-protected; it cannot be imported without the password',
      error
    );
  }
  if (name === 'MissingPDFException') {
    return new PdfParseError('source_missing', 'PDF file could not be found', error);
  }
  if (name === 'InvalidPDFException') {
    return new PdfParseError('invalid_pdf', 'File is not a valid PDF document', error);
  }
  if (name === 'UnexpectedResponseException') {
    return new PdfParseError(
      'invalid_pdf',
      'PDF could not be read: ' + normalizeText(error.message),
      error
    );
  }
  if (code)
    return new PdfParseError(
      code,
      normalizeText(error && error.message) || 'PDF processing failed',
      error
    );
  return new PdfParseError(
    'pdf_error',
    normalizeText(error && error.message) || 'PDF processing failed',
    error
  );
}

function withTimeout(promise, ms, code, message) {
  let timer;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new PdfParseError(code, message)), ms);
    if (timer.unref) timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Open a PDF from a path or buffer. Caller must close the returned document. */
async function openPdf(input, options = {}) {
  const { password, timeoutMs = PDF_DEFAULTS.parseTimeoutMs } = options;
  const pdfjs = await loadPdfjs();
  const data = Buffer.isBuffer(input) ? input : fs.readFileSync(input);
  if (!data.length) throw new PdfParseError('empty_file', 'PDF file is empty');

  const loadingTask = pdfjs.getDocument({
    data: new Uint8Array(data),
    password: password || undefined,
    canvasFactory: new CanvasFactory(),
    isEvalSupported: false,
    useSystemFonts: false,
    disableFontFace: true,
    stopAtErrors: false, // recover when possible; bad XRef tables are rebuilt by pdf.js
    standardFontDataUrl: STANDARD_FONTS,
    cMapUrl: CMAPS,
    cMapPacked: true,
    verbosity: 0
  });

  let doc;
  try {
    doc = await withTimeout(
      loadingTask.promise,
      timeoutMs,
      'parse_timeout',
      'PDF parsing timed out'
    );
  } catch (error) {
    try {
      await loadingTask.destroy();
    } catch (_) {
      /* already destroyed */
    }
    throw mapPdfError(error);
  }

  if (!doc || doc.numPages < 1) {
    await doc.destroy();
    throw new PdfParseError('empty_pdf', 'PDF has no pages');
  }
  return doc;
}

/** Extract title/author with provenance flags (pdf info -> XMP -> caller fallback). */
async function getPdfMetadata(doc) {
  let info = {};
  let xmp = null;
  try {
    const meta = await doc.getMetadata();
    info = (meta && meta.info) || {};
    xmp = meta && meta.metadata;
  } catch (e) {
    info = {};
  }

  const xmpGet = (name) => {
    if (!xmp || typeof xmp.get !== 'function') return '';
    try {
      return xmp.get(name);
    } catch (e) {
      return '';
    }
  };

  const infoTitle = normalizeText(info.Title);
  const xmpTitle = normalizeText(xmpGet('dc:title'));
  const infoAuthor = normalizeText(info.Author);
  const xmpAuthor = normalizeText(xmpGet('dc:creator'));

  const title = infoTitle || xmpTitle;
  const author = infoAuthor || xmpAuthor;

  return {
    title,
    author,
    titleSource: infoTitle ? 'pdf-info' : xmpTitle ? 'xmp' : 'none',
    authorSource: infoAuthor ? 'pdf-info' : xmpAuthor ? 'xmp' : 'none',
    metadataSource: infoTitle || infoAuthor ? 'pdf-info' : xmpTitle || xmpAuthor ? 'xmp' : 'none',
    pageCount: doc.numPages,
    raw: {
      producer: normalizeText(info.Producer),
      creator: normalizeText(info.Creator),
      creationDate: normalizeText(info.CreationDate)
    }
  };
}

function renderScaleFor(viewport, dpi) {
  const desired = Math.max(0.1, dpi / 72);
  const edgeCap = Math.min(
    PDF_DEFAULTS.maxCanvasEdge / Math.max(1, viewport.width),
    PDF_DEFAULTS.maxCanvasEdge / Math.max(1, viewport.height)
  );
  const pixelCap = Math.sqrt(
    PDF_DEFAULTS.maxCanvasPixels / Math.max(1, viewport.width * viewport.height)
  );
  return Math.max(0.01, Math.min(desired, PDF_DEFAULTS.maxScale, edgeCap, pixelCap));
}

function isNearlyBlank(canvas) {
  const thumb = createCanvas(48, 48);
  const ctx = thumb.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, 48, 48);
  ctx.drawImage(canvas, 0, 0, 48, 48);
  const { data } = ctx.getImageData(0, 0, 48, 48);
  let white = 0;
  const total = 48 * 48;
  for (let i = 0; i < data.length; i += 4) {
    if (data[i] > 246 && data[i + 1] > 246 && data[i + 2] > 246) white++;
  }
  return white / total >= 0.995;
}

async function renderPageToCanvas(doc, pageNumber, dpi, timeoutMs) {
  const page = await doc.getPage(pageNumber);
  try {
    const base = page.getViewport({ scale: 1 });
    const scale = renderScaleFor(base, dpi);
    const viewport = page.getViewport({ scale });
    const width = Math.max(1, Math.ceil(viewport.width));
    const height = Math.max(1, Math.ceil(viewport.height));
    const canvas = createCanvas(width, height);
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, width, height);

    await withTimeout(
      page.render({
        canvasContext: ctx,
        viewport,
        canvasFactory: new CanvasFactory(),
        background: '#ffffff'
      }).promise,
      timeoutMs,
      'render_timeout',
      'PDF page rendering timed out'
    );

    return {
      canvas,
      scale,
      dpi: Math.round(scale * 72 * 10) / 10,
      width,
      height,
      widthPt: base.width,
      heightPt: base.height
    };
  } finally {
    try {
      page.cleanup();
    } catch (e) {
      /* ignore */
    }
  }
}

/** Render the first suitable page as a bounded JPEG cover. */
async function renderPdfCover(doc, options = {}) {
  const dpi = Number(options.dpi) > 0 ? Number(options.dpi) : PDF_DEFAULTS.dpi;
  const probe = Math.max(
    1,
    Math.min(options.maxPagesToProbe || PDF_DEFAULTS.maxPagesToProbe, doc.numPages)
  );
  const timeoutMs = options.renderTimeoutMs || PDF_DEFAULTS.renderTimeoutMs;
  const warnings = [];
  let lastError = null;

  for (let pageNumber = 1; pageNumber <= probe; pageNumber++) {
    let rendered = null;
    try {
      rendered = await renderPageToCanvas(doc, pageNumber, dpi, timeoutMs);
      if (pageNumber < probe && isNearlyBlank(rendered.canvas)) {
        warnings.push(`page ${pageNumber} is blank; trying next page`);
        continue;
      }
      const cover = await images.encodeCanvasCover(rendered.canvas, options);
      return {
        ...cover,
        page: pageNumber,
        dpi: rendered.dpi,
        sourceWidth: rendered.width,
        sourceHeight: rendered.height,
        pageWidthPt: Math.round(rendered.widthPt),
        pageHeightPt: Math.round(rendered.heightPt),
        warnings
      };
    } catch (error) {
      lastError = mapPdfError(error, 'render_failed');
      warnings.push(`page ${pageNumber}: ${lastError.message}`);
    }
  }

  throw lastError || new PdfParseError('no_renderable_page', 'No renderable page found in PDF');
}

/** Extract plain text page by page (used by the reader fallback). */
async function extractPdfText(filePath, options = {}) {
  const doc = await openPdf(filePath, options);
  try {
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const page = await doc.getPage(i);
      try {
        const content = await page.getTextContent();
        let text = '';
        for (const item of content.items) {
          if (typeof item.str !== 'string') continue;
          text += item.str;
          text += item.hasEOL ? '\n' : ' ';
        }
        pages.push(text.replace(/[ \t]+\n/g, '\n').trim());
      } finally {
        try {
          page.cleanup();
        } catch (e) {
          /* ignore */
        }
      }
    }
    return { text: pages.filter(Boolean).join('\n\n'), pages: doc.numPages };
  } finally {
    try {
      await doc.destroy();
    } catch (e) {
      /* ignore */
    }
  }
}

/** Metadata-only convenience wrapper (keeps the PDF handle lifecycle in one place). */
async function extractPdfMetadata(filePath, options = {}) {
  const doc = await openPdf(filePath, options);
  try {
    return await getPdfMetadata(doc);
  } finally {
    try {
      await doc.destroy();
    } catch (e) {
      /* ignore */
    }
  }
}

module.exports = {
  PDF_DEFAULTS,
  PdfParseError,
  CanvasFactory,
  openPdf,
  getPdfMetadata,
  renderPdfCover,
  extractPdfText,
  extractPdfMetadata,
  normalizeText
};
