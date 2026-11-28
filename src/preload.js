const { contextBridge, ipcRenderer, webFrame, webUtils } = require('electron');

contextBridge.exposeInMainWorld('electron', {
  // ===== Import =====
  importBooks: () => ipcRenderer.invoke('import-books'),
  importFolder: () => ipcRenderer.invoke('import-folder'),
  importBooksRun: (filePaths) => ipcRenderer.invoke('import-books-run', filePaths),
  onImportProgress: (cb) => {
    const listener = (event, data) => cb(data);
    ipcRenderer.on('import-progress', listener);
    return () => ipcRenderer.removeListener('import-progress', listener);
  },

  // ===== Metadata Extraction =====
  metadataExtractPending: (options) => ipcRenderer.invoke('metadata-extract-pending', options),
  metadataPendingCount: () => ipcRenderer.invoke('metadata-pending-count'),
  onMetadataExtractProgress: (cb) => {
    const listener = (event, data) => cb(data);
    ipcRenderer.on('metadata-extract-progress', listener);
    return () => ipcRenderer.removeListener('metadata-extract-progress', listener);
  },

  // ===== Covers =====
  saveCover: (data) => ipcRenderer.invoke('save-cover', data),
  getCoverPath: (id) => ipcRenderer.invoke('get-cover-path', id),
  deleteCover: (id) => ipcRenderer.invoke('delete-cover', id),

  // ===== File Reading =====
  readFile: (filePath) => ipcRenderer.invoke('read-file', filePath),
  readFileBuffer: (filePath) => ipcRenderer.invoke('read-file-buffer', filePath),
  readFileBase64: (filePath) => ipcRenderer.invoke('read-file-base64', filePath),
  readTextFile: (filePath) => ipcRenderer.invoke('read-text-file', filePath),

  // ===== DB: Books =====
  dbAddBook: (book) => ipcRenderer.invoke('db-add-book', book),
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
  dbGetBooksCount: () => ipcRenderer.invoke('db-get-books-count'),

  // ===== DB: Shelfs =====
  dbAddShelf: (name) => ipcRenderer.invoke('db-add-shelf', name),
  dbGetShelfs: () => ipcRenderer.invoke('db-get-shelfs'),
  dbGetShelfBooks: (shelfId) => ipcRenderer.invoke('db-get-shelf-books', shelfId),
  dbGetShelfsWithBooks: (limit) => ipcRenderer.invoke('db-get-shelfs-with-books', limit),
  dbAddBookToShelf: (bookId, shelfId) =>
    ipcRenderer.invoke('db-add-book-to-shelf', { bookId, shelfId }),
  dbRemoveBookFromShelf: (bookId, shelfId) =>
    ipcRenderer.invoke('db-remove-book-from-shelf', { bookId, shelfId }),
  dbDeleteShelf: (id) => ipcRenderer.invoke('db-delete-shelf', id),

  // ===== DB: Stats =====
  dbGetReadingActivity: (days) => ipcRenderer.invoke('db-get-reading-activity', days),
  dbUpsertReadingSession: (bookId, seconds) =>
    ipcRenderer.invoke('db-upsert-reading-session', { bookId, seconds }),

  // ===== DB: Quotes =====
  dbAddQuote: (bookId, text, location) =>
    ipcRenderer.invoke('db-add-quote', { bookId, text, location }),
  dbGetQuotes: (bookId) => ipcRenderer.invoke('db-get-quotes', bookId),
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
  showItemInFolder: (filePath) => ipcRenderer.invoke('show-item-in-folder', filePath),

  // ===== App Meta =====
  setZoomFactor: (factor) => {
    webFrame.setZoomFactor(factor);
  },
  getLibraryFolder: () => ipcRenderer.invoke('get-library-folder'),
  getUserDataPath: () => ipcRenderer.invoke('get-user-data-path'),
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
  comicGetPages: (filePath) => ipcRenderer.invoke('comic-get-pages', filePath),
  comicGetPageBase64: (filePath, index) =>
    ipcRenderer.invoke('comic-get-page-base64', { filePath, index }),
  comicGetPageCount: (filePath) => ipcRenderer.invoke('comic-get-page-count', filePath),

  // ===== EPUB =====
  epubGetContent: (filePath) => ipcRenderer.invoke('epub-get-content', filePath),
  epubReadImage: (epubPath, imagePath) =>
    ipcRenderer.invoke('epub-read-image', { epubPath, imagePath }),

  // ===== MOBI/AZW3 =====
  mobiGetText: (filePath) => ipcRenderer.invoke('mobi-get-text', filePath),
  fb2GetText: (filePath) => ipcRenderer.invoke('fb2-get-text', filePath),

  // ===== PDF =====
  pdfGetText: (filePath) => ipcRenderer.invoke('pdf-get-text', filePath),
  pdfGetBase64: (filePath) => ipcRenderer.invoke('pdf-get-base64', filePath)
});
