'use strict';

/* Backup archive rules shared by export and import.
 *
 * Pure Node: no fs, electron or database imports, so every validation rule can
 * be unit-tested. The main process still owns dialogs, streaming and sql.js.
 */

const path = require('path');
const security = require('./ipc-security');

// v2 adds the app version, item counts, background media and hash-named book
// files. v1 archives still import (the reader falls back to hashing entries).
const BACKUP_VERSION = 2;
const MIN_BACKUP_VERSION = 1;
const MANIFEST_NAME = 'manifest.json';
const DB_ENTRY = 'database/scholium.db';
const BOOK_PREFIX = 'books/';
const COVER_PREFIX = 'covers/';
const BACKGROUND_PREFIX = 'backgrounds/';
// The database is loaded into memory, so it keeps a hard cap.
const MAX_DB_BYTES = 1024 * 1024 * 1024;
// Book, cover and background files are streamed to disk, so a restore is bounded
// by the free disk space it checks for, not by fixed sizes: the export side has
// no size limits, and a cap here made large libraries' own backups unrestorable.
// The entry count only bounds the in-memory listing.
const MAX_ARCHIVE_ENTRIES = 500000;
// Deflate cannot exceed roughly 1032:1, so a declared ratio above this is a lie
// about the entry (yauzl also verifies the real size while extracting).
const MAX_COMPRESSION_RATIO = 1100;
const SQLITE_HEADER = Buffer.from('SQLite format 3\u0000', 'latin1');
const HASH_RE = /^[0-9a-f]{64}$/;
const COVER_NAME_RE = /^[A-Za-z0-9_.-]{1,120}\.(?:jpe?g|png|webp|gif|avif)$/i;
const BACKGROUND_NAME_RE =
  /^[0-9a-f]{64}(?:\.json|\.poster\.jpg|\.thumb\.jpg|\.(?:jpe?g|png|webp|gif|avif|mp4|webm|mov|mkv))$/i;

/** Manifest object for a fresh export. */
function buildManifest(info = {}, exportedAt = new Date().toISOString()) {
  const data = Array.isArray(info) ? { books: info } : info || {};
  return {
    app: 'scholium',
    appVersion: typeof data.appVersion === 'string' ? data.appVersion : '',
    backupVersion: BACKUP_VERSION,
    exportedAt,
    counts: data.counts && typeof data.counts === 'object' ? data.counts : {},
    books: Array.isArray(data.books) ? data.books : []
  };
}

/**
 * Parse manifest.json. Invalid JSON is refused with a clear message; a manifest
 * that declares a version this app cannot read is refused before any import.
 */
function parseManifest(text) {
  let manifest;
  try {
    manifest = JSON.parse(text || '');
  } catch (e) {
    throw new Error('Backup manifest is invalid or corrupted');
  }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Backup manifest is invalid or corrupted');
  }
  if (manifest.app && manifest.app !== 'scholium') {
    throw new Error('Not a Scholium backup');
  }
  const version = Number(manifest.backupVersion || MIN_BACKUP_VERSION);
  if (!Number.isInteger(version) || version < MIN_BACKUP_VERSION) {
    throw new Error('Backup manifest is invalid or corrupted');
  }
  if (version > BACKUP_VERSION) {
    throw new Error(
      `Backup format ${version} is newer than this version of Scholium supports (${BACKUP_VERSION}). Update Scholium and try again.`
    );
  }
  return Object.assign({}, manifest, { backupVersion: version });
}

/** True only for a buffer that starts with SQLite's 16-byte magic header. */
function isSqliteBytes(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= SQLITE_HEADER.length &&
    buf.subarray(0, SQLITE_HEADER.length).equals(SQLITE_HEADER)
  );
}

function isContentHash(value) {
  return typeof value === 'string' && HASH_RE.test(value);
}

function basenameOfEntry(name) {
  return path.posix.basename(String(name || ''));
}

/**
 * Classify an archive entry. Anything outside the three managed prefixes is
 * ignored, but entries inside them must be safe and valid.
 * @returns {'manifest'|'database'|'book'|'cover'|'background'|'other'}
 */
function classifyEntry(name) {
  if (typeof name !== 'string') return 'other';
  if (name === MANIFEST_NAME) return 'manifest';
  if (name === DB_ENTRY) return 'database';
  if (name.startsWith(BOOK_PREFIX)) return 'book';
  if (name.startsWith(COVER_PREFIX)) return 'cover';
  if (name.startsWith(BACKGROUND_PREFIX)) return 'background';
  return 'other';
}

/** Book files that may be restored: safe, book-extension entries. */
function selectBookEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry) =>
      entry &&
      typeof entry.name === 'string' &&
      entry.name.startsWith(BOOK_PREFIX) &&
      !entry.name.endsWith('/') &&
      security.isSafeEntryName(entry.name) &&
      security.isKnownBookExtension(entry.name)
  );
}

/** Cover files that may be restored: plain image basenames only. These filters
 * also pick what the export writes, so they must not truncate: a slice here
 * silently left covers and backgrounds out of large libraries' backups. */
function selectCoverEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry) =>
      entry &&
      typeof entry.name === 'string' &&
      entry.name.startsWith(COVER_PREFIX) &&
      !entry.name.endsWith('/') &&
      security.isSafeEntryName(entry.name) &&
      COVER_NAME_RE.test(basenameOfEntry(entry.name))
  );
}

/** Background media, posters, thumbnails and sidecars; content-addressed. */
function selectBackgroundEntries(entries) {
  if (!Array.isArray(entries)) return [];
  return entries.filter(
    (entry) =>
      entry &&
      typeof entry.name === 'string' &&
      entry.name.startsWith(BACKGROUND_PREFIX) &&
      !entry.name.endsWith('/') &&
      security.isSafeEntryName(entry.name) &&
      BACKGROUND_NAME_RE.test(basenameOfEntry(entry.name))
  );
}

module.exports = {
  BACKUP_VERSION,
  MIN_BACKUP_VERSION,
  MANIFEST_NAME,
  DB_ENTRY,
  BOOK_PREFIX,
  COVER_PREFIX,
  BACKGROUND_PREFIX,
  MAX_DB_BYTES,
  MAX_ARCHIVE_ENTRIES,
  MAX_COMPRESSION_RATIO,
  buildManifest,
  parseManifest,
  isSqliteBytes,
  isContentHash,
  classifyEntry,
  selectBookEntries,
  selectCoverEntries,
  selectBackgroundEntries
};
