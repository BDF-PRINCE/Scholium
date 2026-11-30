/* Book format classification and filename-derived identity.
 *
 * Metadata extraction itself lives in the worker extractors
 * (src/core/extractors) and is the single pipeline used by both import and
 * cover backfill. This module only holds the cheap helpers shared by the main
 * process and the import pipeline; it never reads a file.
 */
const crypto = require('crypto');
const bookinfo = require('../core/bookinfo');

/** Deterministic id for new books. Independent of both path and content hash. */
function generateContentId() {
  return 'book_' + crypto.randomUUID();
}

/** Cleaned filename title used whenever embedded metadata is missing. */
function titleFromFilename(filePath) {
  return bookinfo.titleFromFilename(filePath);
}

function getFormat(extension) {
  const ext = String(extension || '')
    .toLowerCase()
    .replace(/^\./, '');
  const epubFormats = ['epub'];
  const mobiFormats = ['mobi', 'azw'];
  const azw3Formats = ['azw3'];
  const fb2Formats = ['fb2'];
  const pdfFormats = ['pdf'];
  const comicFormats = ['cbz', 'cbt'];
  const textFormats = ['txt', 'md', 'html', 'htm', 'xml', 'xhtml', 'mhtml', 'docx', 'hwp'];

  if (epubFormats.includes(ext)) return 'epub';
  if (mobiFormats.includes(ext)) return 'mobi'; // PalmDOC/MOHY — readable
  if (azw3Formats.includes(ext)) return 'azw3'; // KF8: text flow only (utils/mobi.js)
  if (fb2Formats.includes(ext)) return 'fb2'; // FictionBook XML
  if (pdfFormats.includes(ext)) return 'pdf';
  if (comicFormats.includes(ext)) return 'comic';
  if (textFormats.includes(ext)) return 'text';
  return 'text';
}

module.exports = {
  generateContentId,
  getFormat,
  titleFromFilename
};
