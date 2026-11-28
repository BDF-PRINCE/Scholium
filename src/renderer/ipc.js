/* Central renderer-side IPC client.
 *
 * The preload script exposes a narrow, context-isolated bridge on
 * `window.electron`. This module is the only place the renderer touches it, so
 * every call has one implementation, one availability check and one place to add
 * logging, retries or argument defaults.
 *
 * Nothing here trusts the renderer side either: the main process re-validates
 * every argument (see src/core/ipc-security.js).
 */
const bridge = window.electron;

/** Methods exposed directly by preload.js. Keep this list in sync with preload. */
const METHODS = [
  // Import
  'importBooks',
  'importFolder',
  'importBooksRun',
  'onImportProgress',
  // Metadata
  'metadataExtractPending',
  'metadataPendingCount',
  'onMetadataExtractProgress',
  // Covers
  'saveCover',
  'getCoverPath',
  'deleteCover',
  // File reading
  'readFile',
  'readFileBuffer',
  'readFileBase64',
  'readTextFile',
  // Books
  'dbAddBook',
  'dbGetBooks',
  'dbGetBooksQuery',
  'dbGetBooksByStatus',
  'dbGetFavourites',
  'dbGetTopBooks',
  'dbGetBookById',
  'dbUpdateBook',
  'dbApplyBookEdits',
  'dbGetBookInfo',
  'dbGetRenameInfo',
  'showBookInFolder',
  'copyBookHash',
  'dbDeleteBook',
  'dbGetBooksCount',
  // Shelves
  'dbAddShelf',
  'dbGetShelfs',
  'dbGetShelfBooks',
  'dbGetShelfsWithBooks',
  'dbAddBookToShelf',
  'dbRemoveBookFromShelf',
  'dbDeleteShelf',
  // Reading activity
  'dbGetReadingActivity',
  'dbUpsertReadingSession',
  // Quotes
  'dbAddQuote',
  'dbGetQuotes',
  'dbGetAllQuotes',
  'dbDeleteQuote',
  // Annotations
  'dbAddAnnotation',
  'dbGetAnnotations',
  'dbGetAllAnnotations',
  'dbDeleteAnnotation',
  // Stats
  'dbGetStats',
  // Settings
  'settingSet',
  'settingGet',
  'settingGetAll',
  'resetSettings',
  // Startup
  'getStartupStatus',
  'retryStartup',
  // External shell
  'openExternal',
  'openPath',
  'showItemInFolder',
  // App metadata
  'setZoomFactor',
  'getLibraryFolder',
  'getUserDataPath',
  'getAppVersion',
  // Backup
  'exportData',
  'pickBackup',
  'importBackup',
  'factoryReset',
  'onBackupProgress',
  // Format readers
  'comicGetPages',
  'comicGetPageBase64',
  'comicGetPageCount',
  'epubGetContent',
  'epubReadImage',
  'mobiGetText',
  'fb2GetText',
  'pdfGetText',
  'pdfGetBase64'
];

/**
 * Bind one bridge method. Missing methods resolve to a rejected promise instead
 * of throwing "undefined is not a function" deep inside a reader.
 * @param {string} name
 */
function bind(name) {
  return (...args) => {
    const fn = bridge && bridge[name];
    if (typeof fn !== 'function') {
      return Promise.reject(new Error('IPC method is unavailable: ' + name));
    }
    return fn(...args);
  };
}

export const ipc = Object.freeze(Object.fromEntries(METHODS.map((name) => [name, bind(name)])));

/** Background service bridge (a nested namespace with its own event stream). */
export const backgroundsApi = (bridge && bridge.backgrounds) || null;

/** True when the preload bridge is present (always true in the real app). */
export function isAvailable() {
  return !!bridge;
}
