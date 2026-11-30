'use strict';

/* Shared validation for the small, explicit surface the renderer may ask the
 * main process for. Pure Node (no electron, no fs) so it is unit-testable and
 * safe to require from anywhere.
 *
 * Nothing in here trusts the renderer: every value is type-checked, bounded and
 * checked against an allowlist before it reaches the filesystem, the shell or
 * SQLite.
 */

const path = require('path');

const MAX_PATH_LENGTH = 4096;
const MAX_SETTING_VALUE = 2048;
const MAX_TEXT_VALUE = 2000;

// Defaults for every renderer-writable setting. The Reset action iterates this
// map, so adding a key forces a default to be chosen here. Keys that must
// survive Reset live in NON_RESETTABLE_SETTING_KEYS instead.
const SETTING_DEFAULTS = Object.freeze({
  theme: 'light',
  userAccent: '#0063B1',
  uiScale: '100',
  sidebarOpen: 'true',
  readerFontFamily: ''
});

// Reset value for every per-format readerFontSize.<format> key.
const READER_FONT_SIZE_DEFAULT = '16';

// Further settings the renderer may write but Reset leaves alone. Background
// keys (bg.*) are accepted too, validated by core/backgrounds. schemaVersion
// is written by the database layer only: a renderer write could re-run or
// skip a migration.
const NON_RESETTABLE_SETTING_KEYS = new Set([
  // One-way dismissal: Reset must not bring the support prompt back.
  'supportPopupDismissed'
]);
const SETTING_KEYS = new Set([...Object.keys(SETTING_DEFAULTS), ...NON_RESETTABLE_SETTING_KEYS]);

const READER_SIZE_KEY = /^readerFontSize\.[a-z0-9]{2,12}$/;
const BACKGROUND_KEY = /^bg\.[A-Za-z0-9_.-]{1,80}$/;
const SAFE_SETTING_KEY = /^[A-Za-z0-9_.-]{1,80}$/;

const BOOK_STATUSES = new Set(['unread', 'reading', 'finished']);

// Columns the renderer may change through db-update-book. Managed paths,
// hashes and format are written by the main process only.
const RENDERER_BOOK_FIELDS = new Set([
  'title',
  'author',
  'status',
  'progress_percent',
  'current_location',
  'favourite',
  'last_opened',
  'total_time_spent'
]);

// Every column of the books table (except the primary key). Used by the data
// layer so its own callers keep working while unknown keys are dropped.
const BOOK_COLUMNS = new Set([
  'path',
  'format',
  'title',
  'author',
  'cover_path',
  'last_opened',
  'total_time_spent',
  'progress_percent',
  'current_location',
  'status',
  'favourite',
  'date_added',
  'search_index',
  'content_hash',
  'file_size',
  'metadata_source',
  'cover_status',
  'managed',
  'original_path',
  'location',
  'sort_title',
  'sort_author',
  'series_name',
  'series_index',
  'language',
  'isbn13'
]);

const BOOK_ID = /^[A-Za-z0-9_-]{1,120}$/;
const CONTENT_HASH = /^[0-9a-f]{64}$/;

const MEDIA_EXTENSIONS = new Set([
  'jpg',
  'jpeg',
  'png',
  'gif',
  'webp',
  'bmp',
  'avif',
  'mp4',
  'webm',
  'mov',
  'mkv'
]);
const BOOK_EXTENSIONS = new Set([
  'epub',
  'pdf',
  'txt',
  'text',
  'mobi',
  'azw',
  'azw3',
  'fb2',
  'docx',
  'md',
  'htm',
  'html',
  'xhtml',
  'xml',
  'mhtml',
  'hwp',
  'cbz',
  'cbt',
  'zip'
]);
// What a new import accepts. BOOK_EXTENSIONS stays wider so books imported
// earlier and backups that hold them remain valid; these three only ever
// displayed as raw markup or binary (HWP 5 text is compressed, MHTML is a MIME
// message, and a .zip has no reader).
const NOT_IMPORTABLE = new Set(['hwp', 'mhtml', 'zip']);
const IMPORT_EXTENSIONS = new Set([...BOOK_EXTENSIONS].filter((ext) => !NOT_IMPORTABLE.has(ext)));
const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'avif']);

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function asString(value, maxLength = MAX_TEXT_VALUE) {
  if (typeof value !== 'string') return null;
  if (!value.length || value.length > maxLength) return null;
  if (value.indexOf('\0') !== -1) return null;
  return value;
}

function asPath(value) {
  const str = asString(value, MAX_PATH_LENGTH);
  return str ? str : null;
}

function asBookId(value) {
  return typeof value === 'string' && BOOK_ID.test(value) ? value : null;
}

function asContentHash(value) {
  return typeof value === 'string' && CONTENT_HASH.test(value) ? value : null;
}

function asFiniteNumber(value, min, max) {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

function extensionOf(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return ext.startsWith('.') ? ext.slice(1) : '';
}

function isKnownBookExtension(filePath) {
  return BOOK_EXTENSIONS.has(extensionOf(filePath));
}

function isImportableExtension(filePath) {
  return IMPORT_EXTENSIONS.has(extensionOf(filePath));
}

function isKnownMediaExtension(filePath) {
  return MEDIA_EXTENSIONS.has(extensionOf(filePath));
}

function isKnownImageExtension(filePath) {
  return IMAGE_EXTENSIONS.has(extensionOf(filePath));
}

/* Resolve `candidate` and report whether it stays inside `root`. */
function isInsideDir(root, candidate) {
  if (typeof root !== 'string' || typeof candidate !== 'string') return false;
  let relative;
  try {
    relative = path.relative(path.resolve(root), path.resolve(candidate));
  } catch (e) {
    return false;
  }
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/* A zip entry name that cannot escape the archive root. */
function isSafeEntryName(name) {
  const str = asString(name, MAX_PATH_LENGTH);
  if (!str) return false;
  if (str.includes('\\')) return false;
  if (str.startsWith('/') || /^[A-Za-z]:/.test(str)) return false;
  if (str.split('/').includes('..')) return false;
  return true;
}

// The only sites the app links to: its GitHub and Ko-fi pages (About, the
// support prompt) and the dictionary and translator in the selection menu.
// Book links never reach open-external.
const EXTERNAL_HOSTS = new Set([
  'github.com',
  'ko-fi.com',
  'dictionary.cambridge.org',
  'translate.google.com'
]);

/* Only https links to EXTERNAL_HOSTS leave the app. Everything else (other
 * hosts, http:, file:, javascript:, data:, custom schemes) is refused, so a
 * compromised renderer cannot use the shell to open arbitrary URLs. */
function sanitizeExternalUrl(value) {
  const str = asString(value, 2048);
  if (!str) return null;
  let url;
  try {
    url = new URL(str);
  } catch (e) {
    return null;
  }
  if (url.protocol !== 'https:' || !EXTERNAL_HOSTS.has(url.hostname)) return null;
  if (url.username || url.password || (url.port && url.port !== '443')) return null;
  return url.href;
}

function isAllowedSettingKey(key) {
  if (typeof key !== 'string' || !SAFE_SETTING_KEY.test(key)) return false;
  return SETTING_KEYS.has(key) || READER_SIZE_KEY.test(key) || BACKGROUND_KEY.test(key);
}

function sanitizeSettingValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value !== 'string') return null;
  if (value.length > MAX_SETTING_VALUE) return null;
  if (value.indexOf('\0') !== -1) return null;
  return value;
}

/* Bounded preview size for the shelf page's joined query. */
function sanitizeShelfPreviewLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 20;
  return Math.max(1, Math.min(50, Math.floor(n)));
}

/* Renderer-facing subset of book updates, with each value re-validated. */
function sanitizeBookUpdates(updates) {
  if (!isPlainObject(updates)) return null;
  const out = {};
  for (const [key, value] of Object.entries(updates)) {
    if (!RENDERER_BOOK_FIELDS.has(key)) continue;
    if (key === 'status') {
      if (typeof value === 'string' && BOOK_STATUSES.has(value)) out.status = value;
    } else if (key === 'favourite') {
      if (value === 0 || value === 1) out.favourite = value;
    } else if (key === 'progress_percent') {
      const n = asFiniteNumber(value, 0, 100);
      if (n !== null) out.progress_percent = n;
    } else if (key === 'total_time_spent') {
      const n = asFiniteNumber(value, 0, 1e9);
      if (n !== null) out.total_time_spent = Math.round(n);
    } else if (key === 'last_opened') {
      const n = asFiniteNumber(value, 0, 1e12);
      if (n !== null) out.last_opened = Math.round(n);
    } else if (key === 'title' || key === 'author') {
      if (typeof value === 'string' && value.length <= 500 && value.indexOf('\0') === -1)
        out[key] = value;
    } else if (key === 'current_location') {
      if (
        typeof value === 'string' &&
        value.length <= MAX_TEXT_VALUE &&
        value.indexOf('\0') === -1
      ) {
        out.current_location = value;
      }
    }
  }
  return Object.keys(out).length ? out : null;
}

module.exports = {
  MAX_PATH_LENGTH,
  MAX_SETTING_VALUE,
  SETTING_KEYS,
  SETTING_DEFAULTS,
  READER_FONT_SIZE_DEFAULT,
  NON_RESETTABLE_SETTING_KEYS,
  BOOK_COLUMNS,
  RENDERER_BOOK_FIELDS,
  BOOK_EXTENSIONS,
  IMPORT_EXTENSIONS,
  MEDIA_EXTENSIONS,
  IMAGE_EXTENSIONS,
  isPlainObject,
  asString,
  asPath,
  asBookId,
  asContentHash,
  asFiniteNumber,
  extensionOf,
  isKnownBookExtension,
  isImportableExtension,
  isKnownMediaExtension,
  isKnownImageExtension,
  isInsideDir,
  isSafeEntryName,
  sanitizeExternalUrl,
  EXTERNAL_HOSTS,
  isAllowedSettingKey,
  sanitizeSettingValue,
  sanitizeShelfPreviewLimit,
  sanitizeBookUpdates
};
