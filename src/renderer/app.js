/* ===== Scholium - Renderer Process ===== */

import { ipc } from './ipc.js';
import { showToast, closeModalOverlay, createCustomDropdown } from './ui.js';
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
  const status = ipc.getStartupStatus ? await ipc.getStartupStatus() : { ok: true, error: null };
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
  if (ipc.onBackupProgress && !appState.backupProgressBound) {
    appState.backupProgressBound = true;
    ipc.onBackupProgress(({ done, total }) => {
      const overlay = document.getElementById('importOverlay');
      const progressText = document.getElementById('importProgress');
      const barFill = document.getElementById('importBarFill');
      overlay.classList.add('show');
      progressText.textContent = `Restoring backup ${done}/${total}...`;
      barFill.style.width = total ? `${(done / total) * 100}%` : '0%';
      if (total && done >= total) {
        setTimeout(() => overlay.classList.remove('show'), 800);
      }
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
    const status = ipc.retryStartup ? await ipc.retryStartup() : { ok: true };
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
    if (state !== null) {
      appState.sidebarOpen = state;
      const sidebar = document.getElementById('sidebar');
      if (!appState.sidebarOpen) sidebar.classList.add('collapsed');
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
  const staleMenus = [...document.querySelectorAll('.custom-dropdown-menu')];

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

  staleMenus.forEach((m) => {
    const owner = /** @type {any} */ (m)._owner;
    if (owner && !owner.isConnected) m.remove();
  });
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
  getPreviousPage: () => appState.previousPage,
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
  appState.currentBook = book;
  appState.bookStartTime = Date.now();

  await ipc.dbUpdateBook(book.id, {
    last_opened: Math.floor(Date.now() / 1000),
    status: 'reading'
  });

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
    // Save current page as last page before going to reader
    await ipc.settingSet('lastPage', appState.previousPage);
    await navigateTo(appState.previousPage);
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

  // Periodic reading-session write (30s buckets) so progress survives crashes
  clearInterval(appState.readingSessionTimer);
  appState.readingSessionTimer = setInterval(() => {
    if (!appState.currentBook || !appState.bookStartTime) return; // left the reader: nothing to record
    ipc
      .dbUpsertReadingSession(appState.currentBook.id, 30)
      .catch((err) => console.error('Reading session write failed:', err.message));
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
  appState.currentBook.progress_percent = merged;
  const patch = { progress_percent: merged };
  if (loc) patch.current_location = loc;
  try {
    await ipc.dbUpdateBook(appState.currentBook.id, patch);
  } catch (err) {
    console.error('Progress save failed:', err.message);
  }
}

async function saveReadingProgress() {
  if (!appState.currentBook || !appState.bookStartTime) return;
  const elapsed = Math.floor((Date.now() - appState.bookStartTime) / 1000);
  // Record the per-day reading session too (upsert; sentinel 'unknown' when bookless)
  ipc.dbUpsertReadingSession(appState.currentBook.id, elapsed).catch(() => {});
  const book = await ipc.dbGetBookById(appState.currentBook.id);
  if (book) {
    const patch = {
      total_time_spent: (book.total_time_spent || 0) + elapsed
    };
    const pct = liveProgressPercent();
    if (pct !== null) {
      patch.progress_percent = Math.max(pct, book.progress_percent || 0);
    }
    if (appState.readerUserScrolled) {
      const loc = currentReaderLocation();
      if (loc) patch.current_location = loc;
    }
    await ipc.dbUpdateBook(appState.currentBook.id, patch);
  }
  // Idempotent per session: Back button and navigateTo both save — only once
  appState.bookStartTime = null;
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
