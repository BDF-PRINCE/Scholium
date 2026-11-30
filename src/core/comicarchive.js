/* Comic archives: CBZ (zip) and CBT (tar), opened by content rather than by
 * extension, since some .cbt files are zips. Shared by the comic reader in
 * the main process and the metadata extractor, so both agree on which files
 * are pages and in what order.
 */
const zipopen = require('./zipopen');
const taropen = require('./taropen');
const sorts = require('./sorts');

const PAGE_EXTENSIONS = /\.(jpe?g|png|gif|webp|bmp|avif)$/i;

function isZipBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b;
}

function openComic(buf) {
  if (isZipBuffer(buf)) {
    // Pages are read one at a time, each under its own size and ratio caps;
    // the archive-wide decompression budget is for readers that inflate
    // everything, and here it only refused comics over 256 MiB.
    return zipopen.openZip(buf, { maxTotalDecompressed: Infinity });
  }
  if (taropen.isTar(buf)) return taropen.openTar(buf);
  return { ok: false, reason: 'not_an_archive', entries: [] };
}

/* An image that is a page: not a folder, not a macOS resource fork
 * (__MACOSX/... or a ._name AppleDouble file), and a safe relative name. */
function isPageName(name) {
  if (!name || name.endsWith('/') || !PAGE_EXTENSIONS.test(name)) return false;
  if (!zipopen.safeEntryName(name)) return false;
  const parts = name.split('/');
  if (parts.includes('__MACOSX')) return false;
  return !parts[parts.length - 1].startsWith('._');
}

/* Pages in reading order: page2 before page10, ch9/ before ch10/. */
function pageEntries(archive) {
  return archive.entries
    .filter((e) => isPageName(e.name))
    .sort((a, b) => sorts.naturalCompare(a.name, b.name) || a.name.localeCompare(b.name));
}

module.exports = { openComic, isPageName, pageEntries, isZipBuffer };
