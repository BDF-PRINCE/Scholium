const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  // ===== Import =====
  importBooks: () => ipcRenderer.invoke('import-books'),
  importBooksRun: (filePaths, batchId) =>
    ipcRenderer.invoke('import-books-run', filePaths, batchId),
  onImportProgress: (cb) => {
    const listener = (event, data) => cb(data);
    ipcRenderer.on('import-progress', listener);
    return () => ipcRenderer.removeListener('import-progress', listener);
  },
  takeOpenedFiles: () => ipcRenderer.invoke('take-opened-files'),
  onOpenedFiles: (cb) => {
    const listener = () => cb();
    ipcRenderer.on('opened-files', listener);
    return () => ipcRenderer.removeListener('opened-files', listener);
  },

  // ===== Covers =====
  getCoverPath: (id) => ipcRenderer.invoke('get-cover-path', id),
  deleteCover: (id) => ipcRenderer.invoke('delete-cover', id),

  // ===== File Reading =====
  readFileBuffer: (filePath) => ipcRenderer.invoke('read-file-buffer', filePath),

  // ===== DB: Books =====
  dbGetBooks: () => ipcRenderer.invoke('db-get-books'),
  dbGetBooksQuery: (query) => ipcRenderer.invoke('db-get-books-query', query),
  dbGetBooksByStatus: (status) => ipcRenderer.invoke('db-get-books-by-status', status),
  dbGetFavourites: () => ipcRenderer.invoke('db-get-favourites'),
  dbGetTopBooks: (limit) => ipcRenderer.invoke('db-get-top-books', limit),
  dbGetBookById: (id) => ipcRenderer.invoke('db-get-book-by-id', id),
  dbUpdateBook: (id, updates) => ipcRenderer.invoke('db-update-book', { id, updates }),
  dbApplyBookEdits: (payload) => ipcRenderer.invoke('db-apply-book-edits', payload),
  dbGetBookInfo: (id) => ipcRenderer.invoke('book-info-get', id),
  dbGetRenameInfo: (id) => ipcRenderer.invoke('book-rename-info', id),
  showBookInFolder: (id, kind) => ipcRenderer.invoke('show-book-in-folder', { id, kind }),
  copyBookHash: (id) => ipcRenderer.invoke('copy-book-hash', id),
  dbDeleteBook: (id) => ipcRenderer.invoke('db-delete-book', id),

  // ===== DB: Shelves =====
  dbAddShelf: (name) => ipcRenderer.invoke('db-add-shelf', name),
  dbGetShelfs: () => ipcRenderer.invoke('db-get-shelfs'),
  dbGetShelfsWithBooks: (limit) => ipcRenderer.invoke('db-get-shelfs-with-books', limit),
  dbAddBookToShelf: (bookId, shelfId) =>
    ipcRenderer.invoke('db-add-book-to-shelf', { bookId, shelfId }),
  dbRemoveBookFromShelf: (bookId, shelfId) =>
    ipcRenderer.invoke('db-remove-book-from-shelf', { bookId, shelfId }),
  dbDeleteShelf: (id) => ipcRenderer.invoke('db-delete-shelf', id),

  // ===== DB: Reading activity =====
  dbGetReadingActivity: (days) => ipcRenderer.invoke('db-get-reading-activity', days),
  dbUpsertReadingSession: (bookId, seconds) =>
    ipcRenderer.invoke('db-upsert-reading-session', { bookId, seconds }),

  // ===== DB: Quotes =====
  dbAddQuote: (bookId, text, location) =>
    ipcRenderer.invoke('db-add-quote', { bookId, text, location }),
  dbGetAllQuotes: () => ipcRenderer.invoke('db-get-all-quotes'),
  dbDeleteQuote: (id) => ipcRenderer.invoke('db-delete-quote', id),

  // ===== DB: Annotations =====
  dbAddAnnotation: (bookId, text, type, location, note) =>
    ipcRenderer.invoke('db-add-annotation', { bookId, text, type, location, note }),
  dbGetAnnotations: (bookId) => ipcRenderer.invoke('db-get-annotations', bookId),
  dbGetAllAnnotations: () => ipcRenderer.invoke('db-get-all-annotations'),
  dbDeleteAnnotation: (id) => ipcRenderer.invoke('db-delete-annotation', id),

  // ===== DB: Stats =====
  dbGetStats: () => ipcRenderer.invoke('db-get-stats'),
  onDbPersistError: (cb) => {
    const listener = (event, data) => cb(data);
    ipcRenderer.on('db-persist-error', listener);
    return () => ipcRenderer.removeListener('db-persist-error', listener);
  },

  // ===== Settings (SQLite-backed) =====
  settingSet: (key, value) => ipcRenderer.invoke('setting-set', { key, value }),
  settingGet: (key) => ipcRenderer.invoke('setting-get', key),
  settingGetAll: () => ipcRenderer.invoke('setting-get-all'),
  resetSettings: () => ipcRenderer.invoke('reset-settings'),
  getStartupStatus: () => ipcRenderer.invoke('get-startup-status'),
  retryStartup: () => ipcRenderer.invoke('retry-startup'),

  // ===== Backgrounds =====
  backgrounds: {
    isTextBased: (formatOrExt) => ipcRenderer.invoke('bg-is-text-based', formatOrExt),
    pick: () => ipcRenderer.invoke('bg-pick'),
    importFile: (sourcePath, requestId) =>
      ipcRenderer.invoke('bg-import', { sourcePath, requestId }),
    cancelImport: (requestId) => ipcRenderer.invoke('bg-cancel-import', requestId),
    onImportProgress: (cb) => {
      const listener = (event, data) => cb(data);
      ipcRenderer.on('bg-import-progress', listener);
      return () => ipcRenderer.removeListener('bg-import-progress', listener);
    },
    list: () => ipcRenderer.invoke('bg-list'),
    probeInfo: (id) => ipcRenderer.invoke('bg-probe-info', id),
    assess: (probe) => ipcRenderer.invoke('bg-assess', probe),
    finalize: (payload) => ipcRenderer.invoke('bg-finalize', payload),
    apply: (id) => ipcRenderer.invoke('bg-apply', id),
    remove: (id) => ipcRenderer.invoke('bg-remove', id),
    getSettings: () => ipcRenderer.invoke('bg-settings-get'),
    setSettings: (patch) => ipcRenderer.invoke('bg-settings-set', patch),
    memoryInfo: () => ipcRenderer.invoke('bg-memory-info'),
    getPathForFile: (file) => webUtils.getPathForFile(file)
  },

  // ===== Shell / External =====
  openExternal: (url) => ipcRenderer.invoke('open-external', url),
  openPath: (filePath) => ipcRenderer.invoke('open-path', filePath),
  clipboardWriteText: (text) => ipcRenderer.invoke('clipboard-write-text', text),

  // ===== App Meta =====
  setZoomFactor: (factor) => {
    const value = Number(factor);
    if (Number.isFinite(value) && value >= 0.25 && value <= 5) webFrame.setZoomFactor(value);
  },
  getLibraryFolder: () => ipcRenderer.invoke('get-library-folder'),
  getAppVersion: () => ipcRenderer.invoke('get-app-version'),
  exportData: () => ipcRenderer.invoke('export-data'),
  pickBackup: () => ipcRenderer.invoke('pick-backup'),
  importBackup: (filePath, mode) => ipcRenderer.invoke('import-backup', filePath, mode),
  factoryReset: () => ipcRenderer.invoke('factory-reset'),
  onBackupProgress: (cb) => {
    const listener = (event, data) => cb(data);
    ipcRenderer.on('backup-progress', listener);
    return () => ipcRenderer.removeListener('backup-progress', listener);
  },

  // ===== Comic =====
  comicGetPageBase64: (filePath, index) =>
    ipcRenderer.invoke('comic-get-page-base64', { filePath, index }),
  comicGetPageCount: (filePath) => ipcRenderer.invoke('comic-get-page-count', filePath),

  // ===== EPUB =====
  epubGetContent: (filePath) => ipcRenderer.invoke('epub-get-content', filePath),
  epubReadImage: (epubPath, imagePath) =>
    ipcRenderer.invoke('epub-read-image', { epubPath, imagePath }),

  // ===== MOBI/AZW and FB2 text =====
  mobiGetText: (filePath) => ipcRenderer.invoke('mobi-get-text', filePath),
  fb2GetText: (filePath) => ipcRenderer.invoke('fb2-get-text', filePath)
});
