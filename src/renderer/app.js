/* ===== Scholium - Renderer Process ===== */

import { ipc } from './ipc.js';
import {
  showToast,
  closeModalOverlay,
  createCustomDropdown,
  snapshotBodyMenus,
  reapDetachedMenus
} from './ui.js';
import { backgrounds } from './backgrounds.js';
import { appState } from './state.js';
import {
  READER_FONTS,
  readerFontKey,
  clampReaderSize,
  applyReaderFontSize,
  applyReaderFontFamily,
  chunkReaderContent,
  teardownChunking
} from './reader-style.js';
import { applyUserAccent, setupHeaderThemeDropdown, applyUiScale } from './theme.js';
import { applyAnnotations, refreshAnnotationsCache } from './annotations.js';
import {
  setupSelectionMenu,
  onSelectionChange,
  onContextMenu,
  bindSelectionListeners
} from './selection.js';
import {
  renderHome,
  renderContinue,
  renderFavourites,
  renderQuotes,
  renderNotes,
  renderHighlights,
  renderAllBooks,
  renderShelfs
} from './pages.js';
import { renderSettings } from './settings-page.js';
import { renderStats } from './stats-page.js';
import { setupImport } from './import-ui.js';
import { initSupportPopup } from './support-popup.js';
import { installGlobalErrorHandlers, reportError } from './errors.js';
import { renderEpub, hasRendition, destroyEpub } from './reader/epub.js';
import { renderPdf, hasDocument as hasPdfDocument, destroyPdf } from './reader/pdf.js';
import { renderComic, destroyComic } from './reader/comic.js';
import { renderText } from './reader/text.js';
import { initBookInfoDialogs, setupRenameShortcuts, bookDisplayTitle } from './bookinfo-dialogs.js';

// Release everything a reading session owns. Called when leaving the reader and
// before opening another book, so canvases, iframes, observers, timers and
// document-level listeners never accumulate across sessions.
async function teardownReader({ save = false } = {}) {
  if (save && appState.currentBook && appState.bookStartTime) {
    try {
      await saveReadingProgress();
    } catch (e) {
      console.error('Progress save failed:', e.message);
    }
  }

  await destroyPdf();
  await destroyEpub();
  destroyComic();

  if (appState.readerIntentHandler) {
    ['wheel', 'touchstart', 'keydown', 'pointerdown'].forEach((type) =>
      document.removeEventListener(type, appState.readerIntentHandler, { capture: true })
    );
    appState.readerIntentHandler = null;
  }

  if (appState.selectionListenerDoc) {
    appState.selectionListenerDoc.removeEventListener('selectionchange', onSelectionChange);
    appState.selectionListenerDoc.removeEventListener('contextmenu', onContextMenu, true);
    appState.selectionListenerDoc = null;
  }

  while (appState.readerCleanups.length) {
    const fn = appState.readerCleanups.pop();
    try {
      fn();
    } catch (e) {
      /* cleanup is best effort */
    }
  }

  teardownChunking();
  clearTimeout(appState.readerProgressTimer);
  appState.readerProgressTimer = null;
  clearInterval(appState.readingSessionTimer);
  appState.readingSessionTimer = null;
  clearInterval(appState.typingInterval);
  appState.typingInterval = null;

  appState.currentReaderScroller = null;
  appState.readerTextLayer = null;
  appState.appliedAnnotationIds.clear();
  appState.annotationsCache = [];
  appState.lastSavedProgress = -1;
  appState.lastSavedLocation = null;
  appState.readerUserScrolled = false;
  appState.pdfSelectionBlocked = false;
  appState.bookStartTime = null;
  appState.timeFlushedAt = null;
  appState.currentBook = null;
}

// ===== Startup =====

function showStartupError(error) {
  let banner = document.getElementById('startupBanner');
  if (!banner) {
    banner = document.createElement('div');
    banner.id = 'startupBanner';
    banner.className = 'startup-banner';
    banner.setAttribute('role', 'alert');
    banner.innerHTML =
      '<div class="startup-banner-text"></div><button type="button" class="import-btn" id="startupRetry">Retry</button>';
    document.body.insertBefore(banner, document.body.firstChild);
    banner.querySelector('#startupRetry').addEventListener('click', retryStartup);
  }
  banner.querySelector('.startup-banner-text').textContent =
    'Scholium could not load your library. ' + ((error && error.message) || String(error));
  banner.classList.add('show');
}

function hideStartupError() {
  const banner = document.getElementById('startupBanner');
  if (banner) banner.classList.remove('show');
}

function setupAppChrome() {
  initBookInfoDialogs({
    getBooks: () => appState.allBooks,
    getCurrentBook: () => appState.currentBook
  });
  setupHeaderThemeDropdown();
  setupNavigation();
  setupSidebar();
  setupImport();
  setupSelectionMenu();
  setupModal();
  setupRenameShortcuts();
}

async function loadAppData() {
  const status = await ipc.getStartupStatus();
  if (!status.ok) throw new Error(status.error || 'Library storage is unavailable');

  // Load preferences from SQLite Settings table via IPC
  const prefs = await ipc.settingGetAll();
  appState.currentTheme = prefs.theme || 'light';
  document.documentElement.setAttribute('data-theme', appState.currentTheme);
  // Restore persisted UI scale (90/100/125) before first paint of content
  applyUiScale(parseInt(prefs.uiScale, 10) || 100);
  // Restore persisted accent color
  if (prefs.userAccent) applyUserAccent(prefs.userAccent);

  // One-time chrome binding: a retry only reloads data, never doubles listeners.
  if (!appState.chromeReady) {
    appState.chromeReady = true;
    setupAppChrome();
  }

  await initSupportPopup();
  await refreshBookList();
  if (backgrounds) await backgrounds.init();
  // Backup progress is shown by the Settings page, which owns the export and
  // restore actions and labels each one; a global listener here used to call
  // every export "Restoring backup".
  if (!appState.persistErrorBound) {
    appState.persistErrorBound = true;
    ipc.onDbPersistError((info) => {
      reportError(
        'Your library could not be saved to disk, so recent changes may be lost',
        (info && info.message) || 'unknown error'
      );
    });
  }
  await navigateTo('home');
}

async function retryStartup() {
  const btn = /** @type {HTMLButtonElement | null} */ (document.getElementById('startupRetry'));
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Retrying...';
  }
  try {
    const status = await ipc.retryStartup();
    if (!status.ok) throw new Error(status.error || 'Still unavailable');
    await loadAppData();
    hideStartupError();
    showToast('Library loaded');
  } catch (e) {
    showStartupError(e);
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Retry';
    }
  }
}

document.addEventListener('DOMContentLoaded', async () => {
  try {
    installGlobalErrorHandlers();
    await loadAppData();
  } catch (e) {
    reportError('Startup failed', e, { toast: false });
    showStartupError(e);
  }
});

async function loadSidebarState() {
  try {
    const state = await ipc.settingGet('sidebarOpen');
    if (state !== null && state !== undefined) {
      // Settings are stored as strings, and the string 'false' is truthy.
      appState.sidebarOpen = state !== 'false' && state !== false;
      const sidebar = document.getElementById('sidebar');
      sidebar.classList.toggle('collapsed', !appState.sidebarOpen);
    }
  } catch (e) {
    // A failed preference read must not block the rest of startup.
    console.error('Sidebar state load failed:', e.message);
  }
}

// ===== Navigation =====
function setupNavigation() {
  document.querySelectorAll('.nav-item').forEach((item) => {
    // The sidebar items are divs in the static shell; make them real controls so
    // keyboard and screen-reader users can navigate the same way as a click.
    item.setAttribute('role', 'link');
    if (!item.hasAttribute('tabindex')) /** @type {HTMLElement} */ (item).tabIndex = 0;
    const activate = () => navigateTo(item.getAttribute('data-page'));
    item.addEventListener('click', activate);
    item.addEventListener('keydown', (/** @type {KeyboardEvent} */ e) => {
      if (e.key === 'Enter' || e.key === ' ') {
        e.preventDefault();
        activate();
      }
    });
  });
}

async function navigateTo(page) {
  appState.previousPage = appState.currentPage;
  appState.currentPage = page;

  document.querySelectorAll('.nav-item').forEach((item) => {
    const active = item.getAttribute('data-page') === page;
    item.classList.toggle('active', active);
    if (active) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  });

  if (backgrounds) {
    backgrounds.onNavigate(page);
    backgrounds.onReaderClose();
  }

  // Leaving the reader by any route: flush progress, then release every reader
  // resource (PDF document, EPUB rendition, observers, timers, listeners).
  await teardownReader({ save: true });

  document.getElementById('selectionMenu').classList.remove('show');
  // Remove any context menus reparented onto <body> so they can't linger after remounts
  document.querySelectorAll('.dropdown-menu.show').forEach((d) => d.classList.remove('show'));
  document.querySelectorAll('.custom-dropdown-menu').forEach((/** @type {HTMLElement} */ m) => {
    m.classList.remove('open', 'open-upward');
    m.style.display = '';
  });
  // Snapshot the body-level menus of the page we are about to replace; once the new page has
  // rendered their owners are detached, so they can be reaped safely.
  const staleMenus = snapshotBodyMenus();

  const content = document.getElementById('contentArea');
  // Restore layout overridden by the reader (edge-to-edge, scroll disabled)
  content.style.overflowY = '';
  content.style.padding = '';

  switch (page) {
    case 'home':
      await renderHome(content);
      break;
    case 'continue':
      await renderContinue(content);
      break;
    case 'favourites':
      await renderFavourites(content);
      break;
    case 'quotes':
      await renderQuotes(content);
      break;
    case 'notes':
      await renderNotes(content);
      break;
    case 'highlights':
      await renderHighlights(content);
      break;
    case 'all-books':
      await renderAllBooks(content);
      break;
    case 'shelfs':
      await renderShelfs(content);
      break;
    case 'backgrounds':
      await backgrounds.renderPage(content);
      break;
    case 'settings':
      await renderSettings(content);
      break;
    case 'stats':
      await renderStats(content);
      break;
    default:
      await renderHome(content);
  }

  reapDetachedMenus(staleMenus);
}

// ===== Sidebar =====
function setupSidebar() {
  document.getElementById('hamburgerBtn').addEventListener('click', async () => {
    const sidebar = document.getElementById('sidebar');
    appState.sidebarOpen = !appState.sidebarOpen;
    sidebar.classList.toggle('collapsed', !appState.sidebarOpen);
    await ipc.settingSet('sidebarOpen', appState.sidebarOpen);
  });
  // Load persisted state
  loadSidebarState();
}

// ===== Book List Refresh =====
async function refreshBookList() {
  appState.allBooks = await ipc.dbGetBooks();
  document.getElementById('bookCount').textContent = String(appState.allBooks.length);
}

// ===== Modal =====
function setupModal() {
  const overlay = document.getElementById('modalOverlay');
  const modal = overlay.querySelector('.modal');
  const titleEl = document.getElementById('modalTitle');

  modal.setAttribute('role', 'dialog');
  modal.setAttribute('aria-modal', 'true');
  modal.setAttribute('aria-labelledby', 'modalTitle');

  const closeOverlay = () => {
    if (typeof closeModalOverlay === 'function') closeModalOverlay(overlay);
    else overlay.classList.remove('show');
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closeOverlay();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && overlay.classList.contains('show')) {
      closeOverlay();
    }
  });

  titleEl.setAttribute('id', 'modalTitle');

  document.getElementById('modalCancel').addEventListener('click', closeOverlay);
}

// Reader modules are independent of app state: they receive only these hooks.
const readerContext = {
  isCurrentBook: (book) => !!appState.currentBook && book.id === appState.currentBook.id,
  getCurrentPage: () => appState.currentPage,
  // The page behind the reader (where the book was opened from)
  getPreviousPage: () => appState.readerReturnPage || 'home',
  shouldSaveLocation: () => Date.now() >= appState.suppressLocationSaveUntil,
  navigateTo: (page) => navigateTo(page),
  saveReadingProgress: () => saveReadingProgress(),
  openBook: (book) => openBook(book),
  setTextLayer: (layer) => {
    appState.readerTextLayer = layer;
  },
  clearAppliedAnnotations: () => appState.appliedAnnotationIds.clear(),
  applyAnnotations: (layer) => applyAnnotations(layer),
  bindSelectionListeners: () => bindSelectionListeners(),
  styleTextContent: (layer) => styleTextContent(layer),
  onEpubRendered: (rendition) => backgrounds.onEpubRendered(rendition)
};

// ===== Open Book =====
async function openBook(book, opts = {}) {
  // Releasing the previous session first keeps canvases, iframes and listeners
  // from stacking when a book is opened straight from another one.
  await teardownReader({ save: true });
  // Pages build cards from fresh database rows, while All Books keeps the cached
  // list. Read through the cached object (refreshed with the fresh row) so that
  // progress and the resume point written during reading land in the one
  // object every list shows.
  const cached = appState.allBooks.find((b) => b.id === book.id);
  if (cached && cached !== book) book = Object.assign(cached, book);
  // The reader is not a page of its own: the page underneath is where Back goes.
  appState.readerReturnPage = appState.currentPage || 'home';
  appState.currentBook = book;
  appState.bookStartTime = Date.now();
  appState.timeFlushedAt = appState.bookStartTime;

  // Opening a book starts it, but never demotes one marked finished. The card's
  // object is updated too, since lists reuse it until they are reloaded.
  const openPatch = { last_opened: Math.floor(Date.now() / 1000) };
  if (!book.status || book.status === 'unread') openPatch.status = 'reading';
  Object.assign(book, openPatch);
  await ipc.dbUpdateBook(book.id, openPatch);

  const content = document.getElementById('contentArea');
  content.innerHTML = '';
  content.className = 'content-area';
  content.style.overflowY = 'hidden';
  content.style.padding = '0'; // reader scrolls edge-to-edge; restored when leaving the reader

  const container = document.createElement('div');
  container.className = 'reader-container';

  // Toolbar
  const toolbar = document.createElement('div');
  toolbar.className = 'reader-toolbar';

  const backBtn = document.createElement('button');
  backBtn.className = 'import-btn';
  backBtn.style.background = 'transparent';
  backBtn.style.color = 'var(--text-primary)';
  backBtn.style.border = '1px solid var(--border)';
  backBtn.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/></svg> Back`;
  backBtn.addEventListener('click', async () => {
    await saveReadingProgress();
    await navigateTo(appState.readerReturnPage || 'home');
  });
  toolbar.appendChild(backBtn);

  const titleEl = document.createElement('span');
  titleEl.className = 'reader-toolbar-title';
  titleEl.textContent = bookDisplayTitle(book.title, book);
  toolbar.appendChild(titleEl);

  // Theme selector lives in the header (top-right); the reader toolbar keeps font controls only.

  // Typography controls only make sense for formats that render text as text.
  // PDF pages are canvas bitmaps and comics are images, so a font choice or a
  // size change there would silently do nothing; the controls are omitted
  // instead of pretending to work.
  const hasTypography = book.format !== 'pdf' && book.format !== 'comic';

  if (hasTypography) {
    // Compact font-size group: A- / size label / A+ (live, persisted per format)
    const fontGroup = document.createElement('div');
    fontGroup.className = 'reader-font-group';
    const sizeLabel = document.createElement('span');
    sizeLabel.className = 'reader-font-size-label';
    const decBtn = document.createElement('button');
    decBtn.className = 'reader-font-btn';
    decBtn.textContent = 'A-';
    const incBtn = document.createElement('button');
    incBtn.className = 'reader-font-btn';
    incBtn.textContent = 'A+';
    fontGroup.appendChild(decBtn);
    fontGroup.appendChild(sizeLabel);
    fontGroup.appendChild(incBtn);
    toolbar.appendChild(fontGroup);

    const prefKey = 'readerFontSize.' + (book.format || 'text');
    const savedSize = await ipc.settingGet(prefKey);
    applyReaderFontSize(clampReaderSize(parseInt(savedSize, 10) || 16), sizeLabel);
    decBtn.addEventListener('click', async () => {
      applyReaderFontSize(clampReaderSize(appState.currentReaderFontSize - 2), sizeLabel);
      await ipc.settingSet(prefKey, String(appState.currentReaderFontSize));
    });
    incBtn.addEventListener('click', async () => {
      applyReaderFontSize(clampReaderSize(appState.currentReaderFontSize + 2), sizeLabel);
      await ipc.settingSet(prefKey, String(appState.currentReaderFontSize));
    });

    // Font family picker (live, persisted)
    const fontKey = 'readerFontFamily';
    const savedFont = await ipc.settingGet(fontKey);
    const fontDropdown = createCustomDropdown({
      options: READER_FONTS.map((f) => ({ value: f.value, label: f.label, fontFamily: f.stack })),
      value: readerFontKey(savedFont),
      ariaLabel: 'Reader font family',
      onChange: async (val) => {
        applyReaderFontFamily(val);
        await ipc.settingSet(fontKey, val);
      }
    });
    applyReaderFontFamily(savedFont || READER_FONTS[0].value);
    toolbar.appendChild(fontDropdown);
  }

  container.appendChild(toolbar);

  // Content area
  const readerContent = document.createElement('div');
  readerContent.className = 'reader-content';
  readerContent.id = 'readerContent';
  container.appendChild(readerContent);

  content.appendChild(container);

  // Reset annotation state for this reading session
  appState.readerTextLayer = null;
  appState.appliedAnnotationIds.clear();
  appState.pdfSelectionBlocked = book.format === 'pdf';

  // Reset reading-progress tracking for this session
  appState.currentReaderScroller = null;
  appState.lastSavedProgress = book.progress_percent || 0;
  appState.lastSavedLocation = book.current_location || null;
  appState.readerUserScrolled = false;
  clearTimeout(appState.readerProgressTimer);

  // Periodic reading-time and progress write so a crash loses at most 30 s
  clearInterval(appState.readingSessionTimer);
  appState.readingSessionTimer = setInterval(() => {
    if (!appState.currentBook || !appState.bookStartTime) return; // left the reader: nothing to record
    const recorded = flushReadingTime();
    if (recorded) {
      recorded.catch((err) => console.error('Reading session write failed:', err.message));
    }
    persistLiveProgress();
  }, 30000);

  // Render based on format
  switch (book.format) {
    case 'epub':
      await renderEpub(book, readerContent, readerContext);
      break;
    case 'pdf':
      // Canvas/image renderers manage their own layout (no centered text column)
      readerContent.classList.add('no-column');
      await renderPdf(book, readerContent, readerContext);
      break;
    case 'comic':
      readerContent.classList.add('no-column');
      await renderComic(book, readerContent, readerContext);
      break;
    case 'text':
      await renderText(book, readerContent, readerContext);
      break;
    default:
      await renderText(book, readerContent, readerContext);
  }

  // Scroll-driven progress for everything that scrolls; epub.js (paginated
  // iframe) reports its own percentages and comics track pages directly
  if (!hasRendition() && book.format !== 'comic') {
    appState.currentReaderScroller = readerContent;
    readerContent.addEventListener('scroll', scheduleProgressSave, { passive: true });
    // Any real user intent (anywhere) stops the deferred position-restore
    // correction and marks the session as "actually being read", so a programmatic
    // jump (e.g. to a highlight) does not move the stored resume point on its own
    if (appState.readerIntentHandler) {
      ['wheel', 'touchstart', 'keydown', 'pointerdown'].forEach((type) =>
        document.removeEventListener(type, appState.readerIntentHandler, { capture: true })
      );
    }
    appState.readerIntentHandler = markReaderUserIntent;
    ['wheel', 'touchstart', 'keydown', 'pointerdown'].forEach((type) => {
      document.addEventListener(type, appState.readerIntentHandler, {
        passive: true,
        capture: true
      });
    });
  }

  // Restore persisted highlights/notes (marks in text); PDFs have no selectable text layer
  if (book.format !== 'pdf' && book.format !== 'comic') {
    // Split non-image content into lazily-laid-out chunks so font changes are cheap.
    chunkReaderContent(readerContent, book.format);
    await refreshAnnotationsCache();
  }

  // Jump back to where the reader stopped last time (epub.js restores its CFI
  // itself, comics resume in renderComic)
  if (appState.currentReaderScroller && !opts.skipPositionRestore)
    restoreReaderPosition(book, appState.currentReaderScroller);

  // Backgrounds: glass on the reading surface of text-based books only, plus
  // the Poster/Video/Off reader mode. Purely visual; nothing here touches
  // pagination, positions, highlights or annotations.
  if (backgrounds) {
    await backgrounds.onReaderOpen(container, book);
  }
}

// Marks that the user is genuinely navigating this session; programmatic jumps
// (e.g. to a highlight) don't count, so they never move the stored resume point.
function markReaderUserIntent() {
  if (
    appState.currentBook &&
    appState.currentReaderScroller &&
    appState.currentReaderScroller.isConnected
  )
    appState.readerUserScrolled = true;
}

// Scroll fraction for text-ish readers, page number for PDFs, saved in
// current_location so reopening a book lands on the same spot.
function currentReaderLocation() {
  const scroller = appState.currentReaderScroller;
  if (!scroller || !scroller.isConnected) return null;
  if (appState.currentBook && appState.currentBook.format === 'pdf') {
    const canvases = scroller.querySelectorAll('canvas[data-page]');
    for (const c of canvases) {
      if (c.offsetTop + c.offsetHeight > scroller.scrollTop + 4) return 'pdf:' + c.dataset.page;
    }
    if (canvases.length) return 'pdf:' + canvases[canvases.length - 1].dataset.page;
    return null;
  }
  const max = scroller.scrollHeight - scroller.clientHeight;
  if (max <= 1) return null;
  return 'scroll:' + (scroller.scrollTop / max).toFixed(4);
}

function restoreReaderPosition(book, scroller) {
  const loc = String(book.current_location || '');
  if (!loc.startsWith('scroll:') && !loc.startsWith('pdf:')) return;

  const attempt = () => {
    if (!scroller.isConnected) return;
    if (loc.startsWith('pdf:')) {
      const page = parseInt(loc.slice(4), 10);
      const canvas = scroller.querySelector(`canvas[data-page="${page}"]`);
      if (canvas) scroller.scrollTop = Math.max(0, canvas.offsetTop - 16);
    } else {
      const frac = parseFloat(loc.slice(7));
      const max = scroller.scrollHeight - scroller.clientHeight;
      if (isFinite(frac) && frac > 0 && max > 1) scroller.scrollTop = frac * max;
    }
  };

  requestAnimationFrame(attempt);
  // PDF canvases and EPUB-fallback images grow after the first paint, so
  // re-anchor once the layout settles (unless the reader already scrolled)
  setTimeout(() => {
    if (!appState.readerUserScrolled) attempt();
  }, 700);
}

function currentScrollFraction() {
  const scroller = appState.currentReaderScroller;
  if (!scroller || !scroller.isConnected) return null;
  const max = scroller.scrollHeight - scroller.clientHeight;
  if (max <= 1) return null;
  return Math.max(0, Math.min(1, scroller.scrollTop / max));
}

function liveProgressPercent() {
  const frac = currentScrollFraction();
  if (frac !== null) return Math.round(frac * 100);
  // Rendered content that fits on screen with nothing to scroll = fully read;
  // failed renders (no text layer / pdf doc) are left untouched
  const scroller = appState.currentReaderScroller;
  const rendered = !!(appState.readerTextLayer || hasPdfDocument());
  if (
    rendered &&
    scroller &&
    scroller.isConnected &&
    scroller.scrollHeight > 0 &&
    scroller.scrollHeight <= scroller.clientHeight + 2
  ) {
    return 100;
  }
  return null;
}

function scheduleProgressSave() {
  if (!appState.currentBook || !appState.currentReaderScroller) return;
  clearTimeout(appState.readerProgressTimer);
  appState.readerProgressTimer = setTimeout(persistLiveProgress, 800);
}

async function persistLiveProgress() {
  if (!appState.currentBook || !appState.currentReaderScroller) return;
  const pct = liveProgressPercent();
  // Only a session with real user navigation may move the stored resume point;
  // a programmatic jump to an old highlight must not overwrite it
  const loc = appState.readerUserScrolled ? currentReaderLocation() : null;
  if (pct === null && !loc) return;
  // Furthest-read wins: revisiting early pages must not shrink the bar
  const merged = Math.max(pct === null ? 0 : pct, appState.currentBook.progress_percent || 0);
  const pctChanged = merged !== appState.lastSavedProgress;
  const locChanged = !!loc && loc !== appState.lastSavedLocation;
  if (!pctChanged && !locChanged) return;
  appState.lastSavedProgress = merged;
  if (loc) appState.lastSavedLocation = loc;
  // The open book is the same object the library lists hold: keep its resume
  // point current, or reopening it from a list jumps back to an old position.
  appState.currentBook.progress_percent = merged;
  if (loc) appState.currentBook.current_location = loc;
  const patch = { progress_percent: merged };
  if (loc) patch.current_location = loc;
  try {
    await ipc.dbUpdateBook(appState.currentBook.id, patch);
  } catch (err) {
    console.error('Progress save failed:', err.message);
  }
}

// Record the reading time since the last flush. The 30 s timer and the final
// save share this, so every second is counted exactly once; the main process
// adds it to the day's session and to the book's total in one write.
function flushReadingTime() {
  const book = appState.currentBook;
  if (!book || !appState.timeFlushedAt) return null;
  const seconds = Math.floor((Date.now() - appState.timeFlushedAt) / 1000);
  if (seconds <= 0) return null;
  appState.timeFlushedAt += seconds * 1000;
  book.total_time_spent = (Number(book.total_time_spent) || 0) + seconds;
  return ipc.dbUpsertReadingSession(book.id, seconds);
}

// Every write is sent before the first await: on window close (beforeunload)
// the page cannot wait for replies, and a read-then-write lost the session.
async function saveReadingProgress() {
  const book = appState.currentBook;
  if (!book || !appState.bookStartTime) return;
  const pending = [];
  const recorded = flushReadingTime();
  if (recorded) pending.push(recorded);
  const patch = {};
  const pct = liveProgressPercent();
  if (pct !== null) {
    const merged = Math.max(pct, Number(book.progress_percent) || 0);
    if (merged !== book.progress_percent) patch.progress_percent = merged;
  }
  if (appState.readerUserScrolled) {
    const loc = currentReaderLocation();
    if (loc && loc !== book.current_location) patch.current_location = loc;
  }
  if (Object.keys(patch).length) {
    Object.assign(book, patch);
    pending.push(ipc.dbUpdateBook(book.id, patch));
  }
  // Idempotent per session: Back button and navigateTo both save — only once
  appState.bookStartTime = null;
  appState.timeFlushedAt = null;
  for (const result of await Promise.allSettled(pending)) {
    if (result.status === 'rejected') {
      console.error('Progress save failed:', result.reason && result.reason.message);
    }
  }
}

function styleTextContent(container) {
  container.style.lineHeight = '1.8';
  container.style.fontSize = 'var(--reader-font-size)';
  container.querySelectorAll('img').forEach((img) => {
    img.style.maxWidth = '100%';
    img.style.height = 'auto';
  });
  appState.readerTextLayer = container;
  bindSelectionListeners();
}

// ===== Keyboard Shortcuts =====
document.addEventListener('keydown', (e) => {
  if (e.ctrlKey && e.key === 'i') {
    e.preventDefault();
    document.getElementById('importBtn').click();
  }
  if (e.key === 'Escape') {
    document.getElementById('modalOverlay').classList.remove('show');
    document.getElementById('selectionMenu').classList.remove('show');
    document.querySelectorAll('.dropdown-menu.show').forEach((d) => d.classList.remove('show'));
  }
});

// ===== Save progress on close =====
window.addEventListener('beforeunload', () => {
  saveReadingProgress();
});

export {
  navigateTo,
  openBook,
  refreshBookList,
  saveReadingProgress,
  styleTextContent,
  teardownReader
};
