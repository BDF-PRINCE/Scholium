// EPUB helpers (main process) — chapter extraction + zip image reading.
//
// EPUB files are untrusted archives. Both helpers go through core/zipopen, which
// enforces entry-count, per-entry size and compression-ratio caps, so a zip bomb
// or a hostile entry name is refused before anything is inflated.
const fs = require('fs');
const path = require('path');
const cheerio = require('cheerio');
const zipopen = require('../core/zipopen');

const MIME_BY_EXT = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml'
};

const MAX_XML_BYTES = 4 * 1024 * 1024;
const MAX_CHAPTER_BYTES = 16 * 1024 * 1024;
const MAX_IMAGE_BYTES = 64 * 1024 * 1024;
const MAX_CHAPTERS = 500;
const MAX_TOTAL_TEXT = 64 * 1024 * 1024;

function openArchive(epubPath) {
  const data = fs.readFileSync(epubPath);
  const zip = zipopen.openZip(data);
  if (!zip.ok) return { error: 'archive_' + (zip.reason || 'unreadable') };
  const names = new Set(zip.entries.map((e) => e.name));
  return { zip, names };
}

function readTextEntry(zip, names, name, maxBytes) {
  if (!names.has(name)) return null;
  const result = zip.readEntry(name, { maxBytes, ratioCap: 500 });
  if (!result.ok) return null;
  return result.data.toString('utf8');
}

function normalizeHref(href) {
  const raw = String(href || '')
    .split('#')[0]
    .split('?')[0];
  if (!raw) return null;
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch (e) {
    /* keep raw */
  }
  const normalized = path.posix.normalize(decoded.replace(/\\/g, '/'));
  if (!zipopen.safeEntryName(normalized)) return null;
  return normalized;
}

// Read one image out of an EPUB archive and return it as a data URL
// (zipImagePath is the posix path inside the archive, e.g. "OEBPS/images/cover.jpg")
async function readEpubImage(epubPath, zipImagePath) {
  const normalized = String(zipImagePath || '')
    .replace(/\\/g, '/')
    .replace(/^\.?\//, '');
  const ext = normalized.split('.').pop().toLowerCase();
  const mime = MIME_BY_EXT[ext];
  if (!mime) return { success: false, error: 'unsupported image type' };

  let archive;
  try {
    archive = openArchive(epubPath);
  } catch (e) {
    return { success: false, error: 'could not read archive' };
  }
  if (archive.error) return { success: false, error: archive.error };
  const { zip, names } = archive;

  const candidates = [normalized];
  try {
    const decoded = decodeURIComponent(normalized);
    if (decoded !== normalized) candidates.push(decoded);
  } catch (e) {
    /* not encoded */
  }

  for (const name of candidates) {
    if (!names.has(name) || !zipopen.safeEntryName(name)) continue;
    const result = zip.readEntry(name, { maxBytes: MAX_IMAGE_BYTES, ratioCap: 200 });
    if (!result.ok) return { success: false, error: result.reason || 'image unreadable' };
    return { success: true, dataUrl: `data:${mime};base64,` + result.data.toString('base64') };
  }
  return { success: false, error: 'image not found in archive' };
}

// Extract spine chapters (html/text + basePath for relative image resolution)
// Used by the epub-get-content IPC handler; kept here so it is testable outside Electron.
async function getEpubContent(epubPath) {
  let archive;
  try {
    archive = openArchive(epubPath);
  } catch (e) {
    return { success: false, error: 'could not read archive' };
  }
  if (archive.error) return { success: false, error: archive.error };
  const { zip, names } = archive;

  const containerContent = readTextEntry(zip, names, 'META-INF/container.xml', MAX_XML_BYTES);
  if (!containerContent) return { success: false, error: 'No container.xml found' };
  const $container = cheerio.load(containerContent, { xmlMode: true });
  const rootfilePath = normalizeHref($container('rootfile').attr('full-path'));
  if (!rootfilePath) return { success: false, error: 'No rootfile found' };

  const opfContent = readTextEntry(zip, names, rootfilePath, MAX_XML_BYTES);
  if (!opfContent) return { success: false, error: 'OPF not found' };
  const $ = cheerio.load(opfContent, { xmlMode: true });
  const spine = $('spine').find('itemref');
  const manifest = {};
  $('manifest')
    .find('item')
    .each((i, el) => {
      const $el = $(el);
      manifest[$el.attr('id')] = { href: $el.attr('href'), type: $el.attr('media-type') };
    });

  const dir = path.posix.dirname(rootfilePath);
  const htmlPages = [];
  const seen = new Set();
  spine.each((i, el) => {
    const idref = $(el).attr('idref');
    const item = manifest[idref];
    if (!item || (item.type !== 'application/xhtml+xml' && item.type !== 'text/html')) return;
    const href = normalizeHref(item.href);
    if (!href) return;
    const full = dir && dir !== '.' ? path.posix.join(dir, href) : href;
    if (!zipopen.safeEntryName(full) || seen.has(full)) return;
    seen.add(full);
    htmlPages.push(full);
  });

  const chapters = [];
  let totalText = 0;
  for (const htmlPath of htmlPages) {
    if (chapters.length >= MAX_CHAPTERS || totalText >= MAX_TOTAL_TEXT) break;
    const htmlContent = readTextEntry(zip, names, htmlPath, MAX_CHAPTER_BYTES);
    if (!htmlContent) continue;
    const $ch = cheerio.load(htmlContent);
    $ch(
      'script, style, iframe, frame, frameset, object, embed, form, input, button, textarea, select, link, meta, base'
    ).remove();
    const bodyHtml = $ch('body').html() || $ch.root().html();
    const plainText = $ch.text().trim();
    if (plainText || (bodyHtml && bodyHtml.includes('<img'))) {
      totalText += simpleByteLength(bodyHtml || '') + simpleByteLength(plainText);
      chapters.push({ html: bodyHtml, text: plainText, basePath: path.posix.dirname(htmlPath) });
    }
  }
  return { success: true, chapters };
}

function simpleByteLength(value) {
  return Buffer.byteLength(String(value || ''), 'utf8');
}

module.exports = { readEpubImage, getEpubContent, MIME_BY_EXT };
