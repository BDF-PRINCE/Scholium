/* Shared renderer state.
 *
 * One object instead of a pile of module-level `let`s: pages, the reader and
 * the selection menu all read and update the same current book, theme and
 * timers, and ES module imports are read-only bindings.
 */
export const appState = {
  previousPage: 'home',
  currentPage: 'home',
  // The page a book was opened from: Back and Escape return here.
  readerReturnPage: 'home',
  currentBook: null,
  currentTheme: 'light',
  sidebarOpen: true,
  allBooks: [],
  typingInterval: null,
  bookStartTime: null,
  // Reading time up to this moment has already been recorded.
  timeFlushedAt: null,
  // Programmatic jumps (to a note) must not move the stored resume point.
  suppressLocationSaveUntil: 0,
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
  persistErrorBound: false,
  selectionListenerDoc: null
};
