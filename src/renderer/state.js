/* Shared renderer state.
 *
 * One object instead of a pile of module-level `let`s: pages, the reader and
 * the selection menu all read and update the same current book, theme and
 * timers, and ES module imports are read-only bindings.
 */
export const appState = {
  previousPage: 'home',
  currentPage: 'home',
  currentBook: null,
  currentTheme: 'light',
  sidebarOpen: true,
  allBooks: [],
  typingInterval: null,
  bookStartTime: null,
  readingSessionTimer: null,
  readerTextLayer: null,
  annotationsCache: [],
  pdfSelectionBlocked: false,
  // Track already-placed marks per reader DOM instance so a change never re-paints.
  appliedAnnotationIds: new Set(),
  currentReaderScroller: null,
  readerProgressTimer: null,
  lastSavedProgress: -1,
  lastSavedLocation: null,
  readerUserScrolled: false,
  readerIntentHandler: null,
  readerCleanups: [],
  currentReaderFontSize: 16,
  readerChunkObserver: null,
  readerChunks: [],
  chromeReady: false,
  backupProgressBound: false,
  selectionListenerDoc: null
};
