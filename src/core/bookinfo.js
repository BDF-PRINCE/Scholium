/* Book Information: validation, filename/path/hash hygiene and the pure
 * view-model behind the Book Information dialog.
 *
 * Nothing in this module touches the database or the filesystem.
 *   - It never returns the full content hash (only an abbreviation): the full
 *     value is copied in the main process, not carried to the renderer.
 *   - It never returns books.path (the content-addressed managed copy), because
 *     that filename IS the SHA-256. Folder actions travel as a kind
 *     ('original' | 'library') and are resolved from the book id in main.
 *
 * Missing values: text is '', lists are [], unknown *numbers* are null (there
 * is a real difference between "0 pages" and "not known"), and the `empty`
 * flags tell the renderer which sections to replace with an empty state.
 */
const clean = require('./clean');
const bidi = require('./bidi');

const MAX_TITLE_LENGTH = clean.TITLE_CAP; // 500
const MAX_AUTHOR_LENGTH = clean.AUTHOR_CAP; // 200

// ---------------------------------------------------------------- validation

/** Single validator for a user-entered display title. */
function normalizeTitle(raw) {
  return normalizeLabel(raw, MAX_TITLE_LENGTH);
}

/** Same rules for a user-entered author name. */
function normalizeAuthorName(raw) {
  return normalizeLabel(raw, MAX_AUTHOR_LENGTH);
}

function normalizeLabel(raw, maxLength) {
  if (typeof raw !== 'string') return { ok: false, value: '', reason: 'not-a-string' };
  // Newlines are separators in a single-line field, not deletions. Strip
  // zero-width/direction marks first: JS \s turns U+FEFF into a space.
  let s = raw.replace(/[\u200B\u200E\u200F\uFEFF]/g, '').replace(/[\r\n\u2028\u2029]+/g, ' ');
  s = clean.cleanString(s);
  s = s.replace(/[\u200B\u200E\u200F\uFEFF]/g, '');
  s = s.replace(/\s+/g, ' ').trim();
  if (!s) return { ok: false, value: '', reason: 'empty' };
  const cps = Array.from(s);
  if (cps.length > maxLength) {
    return { ok: false, value: cps.slice(0, maxLength).join(''), reason: 'too-long' };
  }
  return { ok: true, value: s, reason: '' };
}

// ------------------------------------------------------- filenames and paths

const KNOWN_EXTENSIONS = [
  'epub',
  'pdf',
  'mobi',
  'azw',
  'azw3',
  'kf8',
  'fb2',
  'cbz',
  'cbt',
  'cbr',
  'txt',
  'md',
  'markdown',
  'html',
  'htm',
  'xhtml',
  'docx',
  'odt',
  'rtf',
  'djvu',
  'lit',
  'kfx',
  'prc',
  'pdb',
  'chm',
  'opf'
];

const FORMAT_EXTENSIONS = {
  epub: '.epub',
  pdf: '.pdf',
  mobi: '.mobi',
  azw: '.azw',
  azw3: '.azw3',
  kf8: '.kf8',
  fb2: '.fb2',
  cbz: '.cbz',
  cbt: '.cbt',
  cbr: '.cbr',
  txt: '.txt',
  md: '.md',
  html: '.html',
  htm: '.html',
  docx: '.docx',
  odt: '.odt',
  rtf: '.rtf',
  djvu: '.djvu',
  lit: '.lit',
  kfx: '.kfx',
  prc: '.prc',
  pdb: '.pdb',
  chm: '.chm'
};

/** Last path segment, for both separator styles; trailing separators ignored. */
function getBasename(p) {
  if (!p || typeof p !== 'string') return '';
  const parts = p.replace(/\\/g, '/').split('/').filter(Boolean);
  if (!parts.length) return '';
  return parts[parts.length - 1];
}

/**
 * Basename for the title cleaner. Forward slashes alone are ambiguous (they
 * cannot appear in a Windows filename, so "11/22/63.epub" is a name, while
 * "/home/u/11/22/63.epub" is a path).
 */
function cleanBasename(p) {
  const s = p.trim();
  if (!s) return '';
  const looksLikePath = /^[A-Za-z]:[\\/]/.test(s) || s.startsWith('/') || s.indexOf('\\') !== -1;
  return looksLikePath ? getBasename(s) : s;
}

function getExtensionFromPath(p) {
  const base = getBasename(p);
  if (!base) return '';
  const i = base.lastIndexOf('.');
  if (i <= 0 || i === base.length - 1) return '';
  const ext = base.slice(i);
  return /^\.[A-Za-z0-9]{1,10}$/.test(ext) ? ext.toLowerCase() : '';
}

/** Folder part of a path, keeping the path's own separator style. */
function getFolderPath(p) {
  if (!p || typeof p !== 'string') return '';
  const trimmed = p.trim();
  if (!trimmed) return '';
  if (/[\\/]$/.test(trimmed)) return trimmed.replace(/[\\/]+$/, '');
  const windows = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.indexOf('\\') !== -1;
  const sep = windows ? '\\' : '/';
  const parts = trimmed.replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length <= 1) return '';
  parts.pop();
  const joined = parts.join(sep);
  if (!windows && trimmed.startsWith('/')) return '/' + joined;
  return joined;
}

/** Clip the middle of a long path so both the drive/folder and the leaf show. */
function middleTruncate(str, maxLen) {
  if (typeof str !== 'string' || !str) return '';
  const n = typeof maxLen === 'number' && maxLen > 0 ? Math.floor(maxLen) : 0;
  if (!n || str.length <= n) return str;
  if (n <= 3) return str.slice(0, n);
  const budget = n - 3;
  const head = Math.ceil(budget * 0.4);
  const tail = budget - head;
  return str.slice(0, head) + '...' + str.slice(str.length - tail);
}

function stripKnownExtension(name) {
  if (typeof name !== 'string' || !name) return '';
  let s = name;
  for (let i = 0; i < 6; i++) {
    const m = s.match(/\.([A-Za-z0-9]{1,10})$/);
    if (!m) break;
    if (!KNOWN_EXTENSIONS.includes(m[1].toLowerCase())) break;
    if (s.length === m[0].length) break; // the name is only the extension
    s = s.slice(0, -m[0].length);
  }
  return s;
}

/**
 * Display title derived from a file name alone: basename without a known
 * extension, underscores to spaces, whitespace collapsed. This is the single
 * fallback rule shared by the import pipeline and the rename/reset path; it is
 * deliberately simpler than cleanFilenameTitle(), which also removes download
 * noise for the "suggested title" field.
 */
function titleFromFilename(filePath) {
  const base = getBasename(typeof filePath === 'string' ? filePath : '');
  if (!base) return 'Untitled';
  const stem = stripKnownExtension(base);
  const cleaned = String(stem).replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned || String(stem).trim() || 'Untitled';
}

const SITE_JUNK = [
  /\bwww\.z-lib\.org\b/gi,
  /\bz-lib\.org\b/gi,
  /\bz-lib\b/gi,
  /\boceanofpdf(?:\.com)?\b/gi
];

// Words that are download noise when bracketed, trailing or leading, but are
// real title words in the middle ("The PDF Handbook").
const FORMAT_JUNK = [
  'retail',
  'ebook',
  'e-book',
  'epub',
  'pdf',
  'mobi',
  'azw',
  'azw3',
  'kf8',
  'fb2',
  'djvu',
  'lit',
  'kfx',
  'prc'
];
const FORMAT_ALT = FORMAT_JUNK.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

const BRACKETED_JUNK = new RegExp('[[({]\\s*(?:' + FORMAT_ALT + ')\\s*[\\])}]', 'gi');
const TRAILING_JUNK = new RegExp('[\\s_.:,-]*\\b(?:' + FORMAT_ALT + ')\\b\\s*$', 'i');
const LEADING_JUNK = new RegExp(
  '^(?:epub|pdf|mobi|azw3?|kf8|fb2|djvu|lit|kfx|prc)\\s*[\\-_.:,]+\\s*',
  'i'
);
const COPY_MARKER = /[([]\s*\d{1,3}\s*[\])]\s*$/;
const EMPTY_BRACKETS = /\(\s*\)|\[\s*\]|\{\s*\}/g;
const LONG_NUMBER_PREFIX = /^\d{6,}[\s\-_.:]+/;

function tidyName(s) {
  return s
    .replace(/\s+/g, ' ')
    .replace(/^[\s\-_.:;,]+/, '')
    .replace(/[\s\-_.:;,]+$/, '');
}

/**
 * Title suggestion from a FILE NAME only. Deterministic and idempotent:
 * cleanFilenameTitle(cleanFilenameTitle(x)) === cleanFilenameTitle(x).
 * Never touches metadata and never renames anything.
 */
function cleanFilenameTitle(name) {
  if (typeof name !== 'string') return '';
  const base = cleanBasename(name).trim();
  if (!base) return '';

  const extMatch = base.match(/\.([A-Za-z0-9]{1,10})$/);
  const hadExtension = !!(extMatch && KNOWN_EXTENSIONS.includes(extMatch[1].toLowerCase()));

  let s = stripKnownExtension(base).replace(/_+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  const before = s;

  for (let pass = 0; pass < 2; pass++) {
    for (const re of SITE_JUNK) s = s.replace(re, ' ');
    s = s.replace(BRACKETED_JUNK, ' ');
    s = s.replace(LEADING_JUNK, '');
    s = s.replace(TRAILING_JUNK, '');
    s = s.replace(COPY_MARKER, '');
    s = s.replace(EMPTY_BRACKETS, ' ');
    s = s.replace(LONG_NUMBER_PREFIX, '');
    s = tidyName(s);
  }

  // A name without an extension that is nothing but junk ("PDF", "retail")
  // stays as it is; there is no filename evidence that it is noise.
  if (!s && !hadExtension) return before;
  return s;
}

const PERSON_TOKEN = /^[A-Z\u00C0-\u024F][A-Za-z\u00C0-\u024F.'\u2019-]*$/;

/** Very conservative "Author - Title" suggestion; always low confidence. */
function suggestAuthorTitle(cleaned) {
  if (typeof cleaned !== 'string') return null;
  const parts = cleaned.split(' - ');
  if (parts.length !== 2) return null;
  const left = parts[0].trim();
  const right = parts[1].trim();
  if (!left || !right) return null;
  const words = left.split(' ').filter(Boolean);
  if (words.length < 2 || words.length > 4) return null;
  if (!/[a-z\u00E0-\u00FF]/.test(left)) return null;
  for (const w of words) if (!PERSON_TOKEN.test(w)) return null;
  return { author: left, title: right, confidence: 'low' };
}

// --------------------------------------------------------------- hash hygiene

function abbreviateSha256(hash) {
  if (!hash || typeof hash !== 'string') return '';
  const h = hash.trim();
  if (h.length < 14) return h;
  return h.slice(0, 8) + '...' + h.slice(h.length - 6);
}

function isHashLike(s) {
  return typeof s === 'string' && /^[0-9a-f]{32,64}(?:\.[a-z0-9]{1,10})?$/i.test(s);
}

/** Defensive: no hash-shaped run may reach the DOM as text. */
function sanitizeDisplayText(s) {
  if (typeof s !== 'string') return '';
  return s.replace(/[0-9a-f]{32,64}/gi, '[redacted]');
}

function getDisplayFilename(book) {
  if (!book) return '';
  const original = typeof book.original_path === 'string' ? book.original_path.trim() : '';
  if (original) {
    const base = getBasename(original);
    if (base && !isHashLike(base)) return base;
  }
  const title = typeof book.title === 'string' ? book.title.replace(/\s+/g, ' ').trim() : '';
  if (!title) return '';
  const stored = typeof book.path === 'string' ? book.path.trim() : '';
  let ext = getExtensionFromPath(stored);
  if (!ext) ext = getExtensionFromPath(original);
  if (!ext && book.format) ext = FORMAT_EXTENSIONS[String(book.format).toLowerCase()] || '';
  // No stored copy and no known format: do not dress the title up as a filename.
  if (!ext && !stored) return '';
  return title + ext;
}

function getTechnicalDetails(book) {
  if (!book) return { hashAbbrev: '', hasHash: false, bookId: '' };
  const hash = typeof book.content_hash === 'string' ? book.content_hash.trim() : '';
  return {
    hashAbbrev: hash ? abbreviateSha256(hash) : '',
    hasHash: !!hash,
    bookId: book.id === undefined || book.id === null ? '' : String(book.id)
  };
}

function getPathInfo(book) {
  if (!book) {
    return {
      showOriginal: false,
      showLibrary: false,
      originalFolder: '',
      originalFolderDisplay: '',
      libraryFolder: '',
      libraryFolderDisplay: '',
      isLibraryCopyOnly: false
    };
  }
  const originalPath = typeof book.original_path === 'string' ? book.original_path.trim() : '';
  const libraryPath = typeof book.path === 'string' ? book.path.trim() : '';
  const showOriginal = !!originalPath;
  const showLibrary = !!libraryPath;
  const originalFolder = showOriginal ? getFolderPath(originalPath) : '';
  const libraryFolder = showLibrary ? getFolderPath(libraryPath) : '';
  return {
    showOriginal,
    showLibrary,
    originalFolder,
    originalFolderDisplay: middleTruncate(originalFolder, 60),
    libraryFolder,
    libraryFolderDisplay: middleTruncate(libraryFolder, 40),
    isLibraryCopyOnly: !showOriginal && showLibrary
  };
}

/** Which folder action to offer; a kind, never a filesystem path. */
function getFolderActions(book) {
  if (!book) return { primary: '', showLibraryCopy: false };
  const originalPath = typeof book.original_path === 'string' ? book.original_path.trim() : '';
  const libraryPath = typeof book.path === 'string' ? book.path.trim() : '';
  const primary = originalPath ? 'original' : libraryPath ? 'library' : '';
  return {
    primary,
    showLibraryCopy: !!(originalPath && libraryPath && libraryPath !== originalPath)
  };
}

// ---------------------------------------------------------------- formatting

function formatFileSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return Math.round(bytes) + ' B';
  const units = ['KB', 'MB', 'GB', 'TB'];
  let n = bytes / 1024;
  let i = 0;
  while (n >= 1024 && i < units.length - 1) {
    n /= 1024;
    i++;
  }
  return n.toFixed(n < 10 ? 1 : 0).replace(/\.0$/, '') + ' ' + units[i];
}

function formatDuration(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return '';
  if (ms < 60000) return '<1m';
  const minutes = Math.round(ms / 60000);
  if (minutes < 1) return '<1m';
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  if (h && m) return h + 'h ' + m + 'm';
  if (h) return h + 'h';
  return m + 'm';
}

function formatDate(ts) {
  if (typeof ts !== 'number' || !Number.isFinite(ts) || ts <= 0) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  if (y < 1000 || y > 9999) return '';
  return (
    y + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
  );
}

/**
 * book rows keep UTC seconds (strftime('%s')) for date_added/last_opened and
 * seconds for total_time_spent; the view-model turns them into milli units.
 */
function timestampSecondsToMs(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 0;
  return v * 1000;
}

// ---------------------------------------------------------------- view model

const IDENTIFIER_LABELS = {
  isbn13: 'ISBN-13',
  isbn: 'ISBN',
  isbn10: 'ISBN-10',
  doi: 'DOI',
  asin: 'ASIN',
  amazon: 'ASIN',
  issn: 'ISSN',
  lccn: 'LCCN',
  oclc: 'OCLC',
  uuid: 'UUID',
  google: 'Google Books ID',
  goodreads: 'Goodreads ID',
  openlibrary: 'Open Library ID'
};

function asString(v) {
  if (typeof v === 'string') return clean.cleanString(v);
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return '';
}

function asMultiline(v) {
  if (typeof v !== 'string') return '';
  return bidi
    .stripBidiOverrides(v)
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function asStringList(v) {
  if (!Array.isArray(v)) return [];
  const out = [];
  const seen = new Set();
  for (const item of v) {
    if (typeof item !== 'string') continue;
    const s = clean.cleanString(item);
    if (!s) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function positiveInt(v) {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

function normalizeContributors(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (item && typeof item === 'object') {
      const name = asString(item.name);
      if (!name) continue;
      out.push({ name, role: asString(item.role) });
    } else {
      const name = asString(item);
      if (name) out.push({ name, role: '' });
    }
  }
  return out;
}

function normalizeIdentifiers(raw) {
  const out = [];
  const seen = new Set();
  const push = (kind, value) => {
    const v = asString(value);
    if (!v) return;
    const key = String(kind || 'other').toLowerCase();
    if (seen.has(key + ':' + v)) return;
    seen.add(key + ':' + v);
    const label = IDENTIFIER_LABELS[key] || key.toUpperCase().replace(/_/g, ' ');
    out.push({ kind: key, label, value: v });
  };
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object')
        push(item.kind || item.type || item.scheme, item.value || item.val);
      else push('other', item);
    }
  } else if (raw && typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (Array.isArray(v)) v.forEach((x) => push(k, x));
      else push(k, v);
    }
  }
  return out;
}

function buildBookInfoViewModel(book, extras) {
  if (!book) return null;
  const e = (extras && extras.extracted) || {};
  const ex = extras || {};

  const authorsList = Array.isArray(e.authors) ? asStringList(e.authors) : [];
  const title = asString(book.title) || asString(e.title);
  const author = asString(book.author) || authorsList.join(', ');
  const format = asString(book.format).toUpperCase();
  const displayFilename = getDisplayFilename(book);
  const technical = getTechnicalDetails(book);
  const folderActions = getFolderActions(book);
  const pathInfo = getPathInfo(book);

  const fullDescription = asMultiline(ex.description);
  const shortDescription = asMultiline(e.descriptionShort);
  const descriptionText = fullDescription || shortDescription;

  const contributors = normalizeContributors(e.contributors);
  const subjects = asStringList(e.subjects);
  const identifiers = normalizeIdentifiers(e.identifiers);

  const series = asString(e.series) || asString(book.series);
  const seriesIndex = asString(e.seriesIndex) || asString(book.series_index);
  const publication = {
    publisher: asString(e.publisher),
    pubDate: asString(e.pubDate),
    language: asString(e.language) || asString(book.language),
    series,
    seriesIndex,
    edition: asString(e.edition)
  };

  const content = {
    pageCount: positiveInt(e.pageCount),
    wordCount: positiveInt(e.wordCount),
    chapterCount: positiveInt(e.chapterCount)
  };

  const sizeBytes =
    typeof book.file_size === 'number' && Number.isFinite(book.file_size) && book.file_size >= 0
      ? book.file_size
      : null;
  const extension =
    getExtensionFromPath(displayFilename) ||
    FORMAT_EXTENSIONS[String(book.format || '').toLowerCase()] ||
    '';

  const shelfNames = Array.isArray(ex.shelves)
    ? ex.shelves
        .map((s) => (s && typeof s === 'object' ? asString(s.name) : asString(s)))
        .filter(Boolean)
    : [];

  const overrides = ex.overrides && typeof ex.overrides === 'object' ? ex.overrides : {};

  return {
    bookId: book.id === undefined || book.id === null ? '' : String(book.id),
    identity: {
      title,
      subtitle: asString(e.subtitle),
      author,
      format,
      displayFilename,
      titleIsOverridden: !!overrides.title,
      authorIsOverridden: !!overrides.author
    },
    description: {
      text: descriptionText,
      isFull: !!fullDescription,
      charCount: descriptionText.length
    },
    contributors,
    publication,
    identifiers,
    subjects,
    content,
    library: {
      status: asString(book.status),
      progressPercent:
        typeof book.progress_percent === 'number' && Number.isFinite(book.progress_percent)
          ? book.progress_percent
          : 0,
      timeSpentSeconds:
        typeof book.total_time_spent === 'number' &&
        Number.isFinite(book.total_time_spent) &&
        book.total_time_spent > 0
          ? book.total_time_spent
          : null,
      timeLabel: formatDuration(timestampSecondsToMs(book.total_time_spent)),
      quotes: positiveInt(ex.quotesCount) || 0,
      annotations: positiveInt(ex.annotationsCount) || 0,
      favourite: !!book.favourite,
      dateAdded: formatDate(timestampSecondsToMs(book.date_added)),
      lastOpened: formatDate(timestampSecondsToMs(book.last_opened)),
      shelves: shelfNames
    },
    file: {
      sizeBytes,
      sizeLabel: sizeBytes === null ? '' : formatFileSize(sizeBytes),
      format,
      managed: !!book.managed,
      folder: pathInfo.originalFolder,
      folderDisplay: pathInfo.originalFolderDisplay,
      displayFilename,
      extension
    },
    technical,
    folderActions,
    empty: {
      hasDescription: !descriptionText,
      hasContributors: contributors.length === 0,
      hasPublication: !(
        publication.publisher ||
        publication.pubDate ||
        publication.language ||
        publication.series ||
        publication.seriesIndex ||
        publication.edition
      ),
      hasIdentifiers: identifiers.length === 0,
      hasSubjects: subjects.length === 0,
      hasContent:
        content.pageCount === null && content.wordCount === null && content.chapterCount === null,
      hasTechnical: !technical.hasHash,
      hasFileInfo: !displayFilename && !sizeBytes && !format
    }
  };
}

module.exports = {
  MAX_TITLE_LENGTH,
  MAX_AUTHOR_LENGTH,
  KNOWN_EXTENSIONS,
  FORMAT_EXTENSIONS,
  normalizeTitle,
  normalizeAuthorName,
  getBasename,
  getExtensionFromPath,
  getFolderPath,
  middleTruncate,
  stripKnownExtension,
  titleFromFilename,
  cleanFilenameTitle,
  suggestAuthorTitle,
  abbreviateSha256,
  isHashLike,
  sanitizeDisplayText,
  getDisplayFilename,
  getTechnicalDetails,
  getPathInfo,
  getFolderActions,
  formatFileSize,
  formatDuration,
  formatDate,
  buildBookInfoViewModel
};
