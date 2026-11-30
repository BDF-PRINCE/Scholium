/* Library pages: home, shelves, quotes, notes, highlights and book cards. */
import { ipc } from './ipc.js';
import { escapeHTML, sanitizeAppHtml } from './safe-html.js';
import { showToast, showModal, snapshotBodyMenus, reapDetachedMenus } from './ui.js';
import { appState } from './state.js';
import { bookDisplayTitle, openRenameDialog, openBookInfoDialog } from './bookinfo-dialogs.js';
import { getRendition } from './reader/epub.js';
import { parseAnchor, getLegacyPrefix, rangeFromAnchor } from './annotations-anchor.mjs';
import { applyAnnotations } from './annotations.js';
import { openBook, refreshBookList, navigateTo } from './app.js';

let searchTimeout = null;

// ===== Menu accessibility (ARIA + keyboard navigation) =====
function setupMenuA11y(menu, dropdown) {
  menu.setAttribute('role', 'button');
  menu.tabIndex = 0;
  menu.setAttribute('aria-haspopup', 'menu');
  menu.setAttribute('aria-expanded', 'false');
  menu.setAttribute('aria-label', 'Book actions');
  dropdown.setAttribute('role', 'menu');
  dropdown.setAttribute('aria-label', 'Book actions');
  dropdown.setAttribute('aria-hidden', 'true');
  dropdown.querySelectorAll('.dropdown-item').forEach((item) => {
    item.setAttribute('role', 'menuitem');
    item.tabIndex = -1;
  });
  dropdown.querySelectorAll('.dropdown-divider, .dropdown-group-label').forEach((el) => {
    el.setAttribute('role', 'presentation');
  });

  // Keep aria state in sync wherever the menu is toggled
  new MutationObserver(() => {
    const open = dropdown.classList.contains('show');
    menu.setAttribute('aria-expanded', String(open));
    dropdown.setAttribute('aria-hidden', String(!open));
  }).observe(dropdown, { attributes: true, attributeFilter: ['class'] });

  const items = () => Array.from(dropdown.querySelectorAll('.dropdown-item'));
  function focusItemAt(i) {
    const list = items();
    if (list.length) list[(i + list.length) % list.length].focus();
  }

  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      dropdown.classList.toggle('show');
      if (dropdown.classList.contains('show')) focusItemAt(0);
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!dropdown.classList.contains('show')) dropdown.classList.add('show');
      focusItemAt(0);
    } else if (e.key === 'Escape') {
      dropdown.classList.remove('show');
      menu.focus();
    }
  });

  dropdown.addEventListener('keydown', (e) => {
    const list = items();
    const idx = list.indexOf(/** @type {HTMLElement | null} */ (document.activeElement));
    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        focusItemAt(idx + 1);
        break;
      case 'ArrowUp':
        e.preventDefault();
        focusItemAt(idx - 1);
        break;
      case 'Home':
        e.preventDefault();
        focusItemAt(0);
        break;
      case 'End':
        e.preventDefault();
        focusItemAt(list.length - 1);
        break;
      case 'Escape':
        e.preventDefault();
        dropdown.classList.remove('show');
        menu.focus();
        break;
      case 'Tab':
        dropdown.classList.remove('show');
        break;
      case 'Enter':
      case ' ': {
        e.preventDefault();
        const active = document.activeElement;
        if (active && active.classList.contains('dropdown-item')) {
          /** @type {HTMLElement} */ (active).click();
        }
        break;
      }
    }
  });
}

// ===== Book Card Renderer =====
function createBookCard(book, _size = 'normal') {
  const card = document.createElement('div');
  card.className = 'book-card';
  card.setAttribute('data-id', book.id);
  card.tabIndex = 0;

  const coverDiv = document.createElement('div');
  coverDiv.className = 'book-cover';

  const favIndicator = document.createElement('div');
  favIndicator.className = 'fav-indicator';
  if (book.favourite) favIndicator.innerHTML = '&#9829;';
  coverDiv.appendChild(favIndicator);

  const img = document.createElement('img');
  img.loading = 'lazy';
  img.alt = bookDisplayTitle(book.title, book);

  // Load cover via IPC
  (async () => {
    try {
      const coverPath = await ipc.getCoverPath(book.id);
      if (coverPath) {
        img.src = 'file://' + coverPath;
      } else {
        showPlaceholder(coverDiv, img);
      }
    } catch (e) {
      showPlaceholder(coverDiv, img);
    }
  })();
  coverDiv.appendChild(img);
  card.appendChild(coverDiv);

  const nameEl = document.createElement('div');
  nameEl.className = 'book-card-name';
  nameEl.textContent = bookDisplayTitle(book.title, book);
  nameEl.title = nameEl.textContent;
  card.appendChild(nameEl);

  const statusEl = document.createElement('div');
  statusEl.className = 'book-card-status';
  statusEl.textContent = getStatusLabel(book.status);
  card.appendChild(statusEl);

  // Progress bar
  if (book.progress_percent > 0) {
    const width = Math.max(0, Math.min(100, Number(book.progress_percent) || 0));
    const progress = document.createElement('div');
    progress.className = 'progress-bar';
    progress.innerHTML = sanitizeAppHtml(
      `<div class="progress-bar-fill" style="width:${width}%"></div>`
    );
    card.appendChild(progress);
  }

  // 3-dot menu
  const menu = document.createElement('div');
  menu.className = 'book-card-menu';
  menu.innerHTML = `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
      <circle cx="12" cy="5" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="12" cy="19" r="2"/>
    </svg>
  `;
  const dropdown = document.createElement('div');
  dropdown.className = 'dropdown-menu';
  dropdown.innerHTML = sanitizeAppHtml(`
    <div class="dropdown-group-label">Mark as</div>
    <div class="dropdown-item" data-status="unread">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/></svg>
      Unread
    </div>
    <div class="dropdown-item" data-status="reading">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/></svg>
      Reading
    </div>
    <div class="dropdown-item" data-status="finished">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 6L9 17l-5-5"/></svg>
      Finished
    </div>
    <div class="dropdown-divider"></div>
    <div class="dropdown-item" data-action="favourite">
      ${book.favourite ? '&#9829;' : '&#9825;'}
      ${book.favourite ? 'Unfavourite' : 'Favourite'}
    </div>
    <div class="dropdown-item" data-action="shelfs">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
      Add to Shelf
    </div>
    <div class="dropdown-divider"></div>
    <div class="dropdown-item" data-action="rename">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 013 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>
      Rename...
    </div>
    <div class="dropdown-item" data-action="info">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></svg>
      Book Info
    </div>
    <div class="dropdown-divider"></div>
    <div class="dropdown-item" data-action="delete" style="color:#e74c3c;">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/></svg>
      Remove from Library
    </div>
  `);
  card.appendChild(menu);
  document.body.appendChild(dropdown);
  // Lets navigateTo / the search re-render remove this menu once the card is gone.
  /** @type {any} */ (dropdown)._owner = card;
  setupMenuA11y(menu, dropdown);

  // Helper: show dropdown at a fixed position (for right-click menus)
  function showDropdownAt(x, y) {
    document.querySelectorAll('.dropdown-menu.show').forEach((d) => {
      if (d !== dropdown) d.classList.remove('show');
    });
    dropdown.classList.add('show');
    // Position at cursor, keep within viewport
    const vpW = window.innerWidth;
    const vpH = window.innerHeight;
    const menuW = 185;
    const menuH = dropdown.offsetHeight || 260;
    dropdown.style.left = (x + menuW > vpW ? vpW - menuW - 8 : x) + 'px';
    dropdown.style.top = (y + menuH > vpH ? vpH - menuH - 8 : y) + 'px';
  }

  // Right-click on card opens the context menu
  card.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    e.stopPropagation();
    showDropdownAt(e.clientX, e.clientY);
  });

  // 3-dot button click also opens menu at button location
  menu.addEventListener('click', (e) => {
    e.stopPropagation();
    const rect = menu.getBoundingClientRect();
    showDropdownAt(rect.right + 4, rect.top);
  });

  // Dropdown actions
  dropdown.addEventListener('click', async (e) => {
    e.stopPropagation();
    const item = e.target instanceof Element ? e.target.closest('.dropdown-item') : null;
    if (!item) return;

    const status = item.getAttribute('data-status');
    const action = item.getAttribute('data-action');

    if (status) {
      const patch = { status };
      if (status === 'finished') patch.progress_percent = 100;
      if (status === 'unread') patch.progress_percent = 0;
      await ipc.dbUpdateBook(book.id, patch);
      book.status = status;
      if (patch.progress_percent !== undefined) {
        book.progress_percent = patch.progress_percent;
      }
      await refreshBookList();
      showToast(`Marked as ${getStatusLabel(status)}`);
      await navigateTo(appState.currentPage);
    } else if (action === 'favourite') {
      await ipc.dbUpdateBook(book.id, { favourite: book.favourite ? 0 : 1 });
      book.favourite = !book.favourite;
      await refreshBookList();
      showToast(book.favourite ? 'Added to favourites' : 'Removed from favourites');
      await navigateTo(appState.currentPage);
    } else if (action === 'shelfs') {
      await showShelfPicker(book.id);
    } else if (action === 'rename') {
      openRenameDialog(book, item);
    } else if (action === 'info') {
      openBookInfoDialog(book, item);
    } else if (action === 'delete') {
      showModal(
        'Remove Book',
        `<p>Remove "${escapeHTML(book.title)}" from your library?</p><small>The file on disk will not be deleted.</small>`,
        async () => {
          await ipc.deleteCover(book.id).catch(() => {});
          await ipc.dbDeleteBook(book.id);
          await refreshBookList();
          showToast('Book removed');
          await navigateTo(appState.currentPage);
        }
      );
    }

    dropdown.classList.remove('show');
  });

  // Close dropdown on outside click; the listener retires with the card so a
  // re-rendered library never accumulates one listener per card.
  const closeOnOutsideClick = (e) => {
    if (!card.isConnected) {
      document.removeEventListener('click', closeOnOutsideClick);
      return;
    }
    if (!menu.contains(e.target) && !dropdown.contains(e.target)) dropdown.classList.remove('show');
  };
  document.addEventListener('click', closeOnOutsideClick);

  // Card click - open book
  card.addEventListener('click', (e) => {
    if (
      e.target instanceof Element &&
      (e.target.closest('.book-card-menu') || e.target.closest('.dropdown-menu'))
    )
      return;
    openBook(book);
  });

  return card;
}

function showPlaceholder(coverDiv, imgElement) {
  const placeholder = document.createElement('div');
  placeholder.className = 'book-cover-placeholder';
  placeholder.innerHTML =
    '<svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M4 19.5A2.5 2.5 0 016.5 17H20"/><path d="M6.5 2H20v20H6.5A2.5 2.5 0 014 19.5v-15A2.5 2.5 0 016.5 2z"/></svg>';
  coverDiv.appendChild(placeholder);
  if (imgElement) imgElement.style.display = 'none';
}

function getStatusLabel(status) {
  switch (status) {
    case 'unread':
      return 'Unread';
    case 'reading':
      return 'Reading';
    case 'finished':
      return 'Finished';
    default:
      return 'Unread';
  }
}

function formatTime(seconds) {
  if (seconds < 60) return seconds + 's';
  if (seconds < 3600) return Math.floor(seconds / 60) + 'm';
  return Math.floor(seconds / 3600) + 'h ' + Math.floor((seconds % 3600) / 60) + 'm';
}

async function showShelfPicker(bookId) {
  const currentShelfs = await ipc.dbGetShelfs();
  const shelfOptions = currentShelfs
    .map(
      (s) =>
        `<label style="display:flex;align-items:center;gap:8px;padding:6px 0;cursor:pointer;">
      <input type="checkbox" data-shelf="${escapeHTML(s.id)}" style="accent-color:var(--accent);">
      ${escapeHTML(s.name)}
    </label>`
    )
    .join('');

  showModal(
    'Add to Shelf',
    `
    ${shelfOptions || '<p>No shelves yet. Create one from the Shelves page.</p>'}
    <div style="margin-top:12px;">
      <input class="modal-input" id="newShelfName" placeholder="New shelf name..." style="margin-bottom:8px;">
      <button class="modal-btn modal-btn-primary" id="createShelfBtn" style="font-size:12px;padding:5px 12px;">+ Create Shelf</button>
    </div>
  `,
    async () => {
      const newShelfName = /** @type {HTMLInputElement | null} */ (
        document.getElementById('newShelfName')
      );
      if (newShelfName && newShelfName.value.trim()) {
        const shelfId = await ipc.dbAddShelf(newShelfName.value.trim());
        await ipc.dbAddBookToShelf(bookId, shelfId);
      }
      document.querySelectorAll('[data-shelf]').forEach((/** @type {HTMLInputElement} */ cb) => {
        if (cb.checked) ipc.dbAddBookToShelf(bookId, cb.getAttribute('data-shelf'));
      });
      await refreshBookList();
      showToast('Added to shelf(s)');
    }
  );
}

// ============================================================
async function renderHome(container) {
  container.innerHTML = '';
  container.className = 'content-area home-page';

  const topBooks = await ipc.dbGetTopBooks(5);

  if (topBooks.length > 0 || appState.allBooks.length > 0) {
    const topSection = document.createElement('div');
    topSection.className = 'home-top-books';

    const title = document.createElement('div');
    title.className = 'home-section-title';
    title.textContent = 'Your Most Read';
    topSection.appendChild(title);

    const row = document.createElement('div');
    row.className = 'top-books-row';
    topBooks.forEach((book) => {
      const card = createBookCard(book, 'small');
      card.style.minWidth = '120px';
      card.style.maxWidth = '140px';
      row.appendChild(card);
    });
    topSection.appendChild(row);
    container.appendChild(topSection);
  }

  const allQuotes = await ipc.dbGetAllQuotes();
  const quoteSection = document.createElement('div');
  quoteSection.className = 'quote-section';
  const quoteContainer = document.createElement('div');
  quoteContainer.className = 'quote-container';

  // Pick the quote ONCE so the text shown and typed are the same
  const randomQuote =
    allQuotes.length > 0 ? allQuotes[Math.floor(Math.random() * allQuotes.length)] : null;

  if (randomQuote) {
    const quoteText = document.createElement('div');
    quoteText.className = 'quote-text';
    const source = document.createElement('div');
    source.className = 'quote-source';
    source.textContent = '— ' + (randomQuote.book_title || 'Unknown Book');

    quoteContainer.appendChild(quoteText);
    quoteContainer.appendChild(source);
    quoteSection.appendChild(quoteContainer);
    container.appendChild(quoteSection);
    startTypewriter(quoteText, randomQuote.text);
  } else if (topBooks.length === 0 && appState.allBooks.length === 0) {
    // Empty library: muted hint top-left + centered serif invite typed with blinking caret
    container.classList.add('empty-library');
    const hint = document.createElement('div');
    hint.className = 'home-empty-hint';
    hint.textContent = 'Import books to see your most-read here.';
    container.appendChild(hint);

    const quoteText = document.createElement('div');
    quoteText.className = 'quote-text';
    quoteContainer.appendChild(quoteText);
    quoteSection.appendChild(quoteContainer);
    container.appendChild(quoteSection);
    startTypewriter(quoteText, 'Import a book to start collecting quotes.');
  }
}

async function renderContinue(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const reading = await ipc.dbGetBooksByStatus('reading');

  if (reading.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="empty-state-icon">&#128214;</div><div class="empty-state-text">No books in progress</div><div class="empty-state-hint">Start reading a book to see it here</div></div>`;
    return;
  }

  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = sanitizeAppHtml(
    `<div class="page-title">Continue Reading</div><div class="page-subtitle">${reading.length} book(s)</div>`
  );
  container.appendChild(header);

  const grid = document.createElement('div');
  grid.className = 'books-grid';
  reading.forEach((book) => grid.appendChild(createBookCard(book)));
  container.appendChild(grid);
}

async function renderFavourites(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const favourites = await ipc.dbGetFavourites();

  if (favourites.length === 0) {
    container.innerHTML = `<div class="empty-state"><div class="empty-state-icon">&#9825;</div><div class="empty-state-text">No favourites yet</div><div class="empty-state-hint">Mark books as favourite using the 3-dot menu</div></div>`;
    return;
  }

  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = sanitizeAppHtml(
    `<div class="page-title">Favourites</div><div class="page-subtitle">${favourites.length} book(s)</div>`
  );
  container.appendChild(header);

  const grid = document.createElement('div');
  grid.className = 'books-grid';
  favourites.forEach((book) => grid.appendChild(createBookCard(book)));
  container.appendChild(grid);
}

// Shared card list for the annotation-backed pages. Quotes, notes and highlights
// each read from their own store and never mix: quotes come from the quotes
// table, notes are annotations of type 'note', highlights are type 'highlight'.
function buildCardList(container, items, opts) {
  const list = document.createElement('div');
  list.className = 'quotes-list';

  for (const item of items) {
    const card = document.createElement('div');
    card.className = 'quote-card notes-card';

    const jumpBtn = document.createElement('button');
    jumpBtn.className = 'notes-card-open';
    jumpBtn.title = 'Open book & show this location';
    // textContent does not decode HTML entities, so use the literal glyph.
    jumpBtn.textContent = '➤ Jump to location';

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'quote-card-delete';
    deleteBtn.title = 'Delete';
    deleteBtn.textContent = '✕';
    deleteBtn.addEventListener('click', async () => {
      await opts.onDelete(item);
      await opts.rerender();
      showToast(opts.deleteToast);
    });

    const textEl = document.createElement('div');
    textEl.className = 'quote-card-text';
    textEl.innerHTML = sanitizeAppHtml(
      `${opts.openGlyph}${escapeHTML(item.text)}${opts.closeGlyph}`
    );

    const body = document.createElement('div');
    body.className = 'notes-card-body';
    body.innerHTML = sanitizeAppHtml(`
      <div class="notes-card-note">${item.note ? escapeHTML(item.note) : ''}</div>
      <div class="quote-card-source">${escapeHTML(opts.location(item))}</div>
      <div class="quote-card-book">${escapeHTML(bookDisplayTitle(item.book_title, item))}</div>
    `);

    jumpBtn.addEventListener('click', async () => {
      await opts.onJump(item);
    });

    card.appendChild(deleteBtn);
    card.appendChild(textEl);
    card.appendChild(body);
    card.appendChild(jumpBtn);
    list.appendChild(card);
  }

  container.appendChild(list);
}

function emptyState(icon, title, hint) {
  return `<div class="empty-state"><div class="empty-state-icon">${icon}</div><div class="empty-state-text">${title}</div><div class="empty-state-hint">${hint}</div></div>`;
}

function pageHeader(title, subtitle) {
  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = `<div class="page-title">${escapeHTML(title)}</div><div class="page-subtitle">${escapeHTML(subtitle)}</div>`;
  return header;
}

// Quotes: the quotes table only. Saving a quote never paints a mark in the text.
async function renderQuotes(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const quotes = await ipc.dbGetAllQuotes();
  if (quotes.length === 0) {
    container.innerHTML = sanitizeAppHtml(
      emptyState(
        '&#128172;',
        'No quotes yet',
        'Select text while reading and choose Quote to save it here'
      )
    );
    return;
  }

  container.appendChild(
    pageHeader('Quotes', `${quotes.length} quote${quotes.length === 1 ? '' : 's'}`)
  );
  buildCardList(container, quotes, {
    openGlyph: '&#10077;',
    closeGlyph: '&#10078;',
    location: () => 'Saved quote',
    onDelete: (q) => ipc.dbDeleteQuote(q.id),
    onJump: (q) => openNotesLocation(q.book_id, q),
    rerender: () => renderQuotes(container),
    deleteToast: 'Quote deleted'
  });
}

// Notes: annotations of type 'note' only (a highlighted passage plus your note).
async function renderNotes(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const all = await ipc.dbGetAllAnnotations();
  const notes = all.filter((a) => a.type === 'note');
  if (notes.length === 0) {
    container.innerHTML = sanitizeAppHtml(
      emptyState('&#128221;', 'No notes yet', 'Highlight text and add a note while reading')
    );
    return;
  }

  container.appendChild(
    pageHeader('Notes', `${notes.length} note${notes.length === 1 ? '' : 's'}`)
  );
  buildCardList(container, notes, {
    openGlyph: '&#10077;',
    closeGlyph: '&#10078;',
    location: formatAnnotationLocation,
    onDelete: (n) => ipc.dbDeleteAnnotation(n.id),
    onJump: (n) => openNotesLocation(n.book_id, n),
    rerender: () => renderNotes(container),
    deleteToast: 'Note deleted'
  });
}

// Highlights: annotations of type 'highlight' only, kept out of the Notes page.
async function renderHighlights(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const all = await ipc.dbGetAllAnnotations();
  const marks = all.filter((a) => a.type !== 'note');
  if (marks.length === 0) {
    container.innerHTML = sanitizeAppHtml(
      emptyState('&#128161;', 'No highlights yet', 'Select text while reading and choose Highlight')
    );
    return;
  }

  container.appendChild(
    pageHeader('Highlights', `${marks.length} highlight${marks.length === 1 ? '' : 's'}`)
  );
  buildCardList(container, marks, {
    openGlyph: '&#10077;',
    closeGlyph: '&#10078;',
    location: formatAnnotationLocation,
    onDelete: (n) => ipc.dbDeleteAnnotation(n.id),
    onJump: (n) => openNotesLocation(n.book_id, n),
    rerender: () => renderHighlights(container),
    deleteToast: 'Highlight deleted'
  });
}

// Human-readable location label for a saved annotation. The stored value is a
// DOM anchor (JSON) for new rows and a bare text prefix for older ones, so it is
// never dumped raw into the card.
function formatAnnotationLocation(ann) {
  const anchor = parseAnchor(ann);
  if (anchor) {
    if (anchor.c) return 'Saved location';
    if (anchor.len) return `Position ${anchor.s + 1}`;
    return 'Saved location';
  }
  const legacy = getLegacyPrefix(ann).trim();
  if (legacy) return `…${legacy}`;
  return 'Saved location';
}

async function openNotesLocation(bookId, ann) {
  const book = await ipc.dbGetBookById(bookId);
  if (!book) {
    showToast('Book not found');
    return;
  }

  const anchor = parseAnchor(ann);
  const cfi = anchor && anchor.c;

  // Skip the last-read restore: the whole point of this open is to jump to the
  // annotation, and the deferred restore would yank the view back afterwards.
  await openBook(book, { skipPositionRestore: true });

  // EPUBs render one section at a time, so jump straight to the saved CFI before
  // looking for the mark; otherwise the annotation may not be on the opened page.
  const view = getRendition();
  if (cfi && view && typeof view.display === 'function') {
    try {
      // The jump itself must not become the book's resume point.
      appState.suppressLocationSaveUntil = Date.now() + 1500;
      await view.display(cfi);
    } catch (e) {
      /* fall through to the in-page lookup */
    }
    await new Promise((r) => setTimeout(r, 350));
  } else {
    await new Promise((r) => setTimeout(r, 450));
  }

  // epub.js paints a fresh page DOM on each render, so make sure annotations are
  // applied to the layer we are about to search.
  if (appState.readerTextLayer) {
    appState.appliedAnnotationIds.clear();
    applyAnnotations(appState.readerTextLayer);
  }

  // Prefer the painted mark; fall back to resolving the stored anchor so quotes
  // (which are never painted) and marks skipped by the cache still land somewhere.
  const target = findAnnotationTarget(ann);
  if (!target) {
    showToast('Saved location not found in this book');
    return;
  }

  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  flashMark(target);
  setTimeout(() => unflashMark(target), 5000);
}

function findAnnotationTarget(ann) {
  const layer = appState.readerTextLayer;
  if (!layer) return null;

  const painted = layer.querySelector(`[data-annot-id="${ann.id}"]`);
  if (painted) return painted;

  const anchor = parseAnchor(ann);
  if (anchor) {
    const range = rangeFromAnchor(layer, anchor);
    if (range && range.startContainer && range.startContainer.parentElement) {
      return range.startContainer.parentElement;
    }
  }

  // Last resort: first occurrence of the saved text (prefix-checked when legacy)
  if (ann.text) {
    const doc = layer.ownerDocument || document;
    const prefix = getLegacyPrefix(ann);
    const walker = doc.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const nodeText = node.nodeValue || '';
      const idx = nodeText.indexOf(ann.text);
      if (idx === -1) continue;
      if (prefix && nodeText.slice(Math.max(0, idx - prefix.length), idx) !== prefix) continue;
      return node.parentElement;
    }
  }
  return null;
}

async function flashMark(mark) {
  mark.classList.add('mark-flash');
}
async function unflashMark(mark) {
  mark.classList.remove('mark-flash');
}

async function renderAllBooks(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  // Search bar
  const searchBar = document.createElement('div');
  searchBar.className = 'search-bar';
  searchBar.innerHTML = `
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--text-secondary)" stroke-width="2"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
    <input class="search-input" id="searchInput" placeholder="Search your library..." autocomplete="off">
  `;
  container.appendChild(searchBar);

  // Header
  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = sanitizeAppHtml(
    `<div class="page-title">All Books</div><div class="page-subtitle">${appState.allBooks.length} book(s)</div>`
  );
  container.appendChild(header);

  // Grid
  const grid = document.createElement('div');
  grid.className = 'books-grid';
  grid.id = 'allBooksGrid';
  appState.allBooks.forEach((book) => grid.appendChild(createBookCard(book)));
  container.appendChild(grid);

  // Debounced search via IPC. The grid on screen changes with every search, so
  // the one to replace is tracked here: replacing the original element again
  // did nothing once it was detached, which froze results after the first query.
  let currentGrid = grid;
  let searchSeq = 0;
  document.getElementById('searchInput').addEventListener('input', (e) => {
    clearTimeout(searchTimeout);
    searchTimeout = setTimeout(async () => {
      const seq = ++searchSeq;
      const query = /** @type {HTMLInputElement} */ (e.target).value.trim();
      const rows = query ? await ipc.dbGetBooksQuery(query) : appState.allBooks;
      // A slower, older query must not overwrite a newer one; nor may a search
      // that finishes after the user left the page.
      if (seq !== searchSeq || !currentGrid.isConnected) return;
      // Show the cached book objects where they exist, so reading from a search
      // result updates the same object the rest of the library shows.
      const cached = new Map(appState.allBooks.map((b) => [b.id, b]));
      const filtered = rows.map((row) => cached.get(row.id) || row);

      const menus = snapshotBodyMenus();
      const newGrid = document.createElement('div');
      newGrid.className = 'books-grid';
      newGrid.id = 'allBooksGrid';
      filtered.forEach((book) => newGrid.appendChild(createBookCard(book)));

      currentGrid.replaceWith(newGrid);
      currentGrid = newGrid;
      reapDetachedMenus(menus);
    }, 200);
  });
}

async function renderShelfs(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const shelfList = await ipc.dbGetShelfsWithBooks(20);

  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = sanitizeAppHtml(
    `<div class="page-title">Shelves</div><div class="page-subtitle"><span id="shelfCountLabel">${shelfList.length} shelf(s)</span></div>`
  );
  container.appendChild(header);

  // Toolbar: search on the left, select toggle + new shelf on the right
  const toolbar = document.createElement('div');
  toolbar.className = 'shelf-toolbar';

  const searchInput = document.createElement('input');
  searchInput.className = 'shelf-search';
  searchInput.type = 'search';
  searchInput.placeholder = 'Search shelves...';
  searchInput.setAttribute('aria-label', 'Search shelves');

  const selectBtn = document.createElement('button');
  selectBtn.className = 'import-btn shelf-select-btn';
  selectBtn.type = 'button';
  selectBtn.textContent = 'Select';

  const newShelfBtn = document.createElement('button');
  newShelfBtn.className = 'import-btn shelf-new-btn';
  newShelfBtn.type = 'button';
  newShelfBtn.innerHTML = '<span aria-hidden="true">+</span> New Shelf';

  toolbar.appendChild(searchInput);
  toolbar.appendChild(selectBtn);
  toolbar.appendChild(newShelfBtn);
  container.appendChild(toolbar);

  const list = document.createElement('div');
  list.className = 'shelf-list';

  let selectionMode = false;
  const selected = new Set();

  function buildListItem(shelf, shelfBooks) {
    const item = document.createElement('div');
    item.className = 'shelf-item';
    item.dataset.shelfId = String(shelf.id);

    const shelfHeader = document.createElement('div');
    shelfHeader.className = 'shelf-header';

    const checkBox = document.createElement('input');
    checkBox.type = 'checkbox';
    checkBox.className = 'shelf-select-check';
    checkBox.setAttribute('aria-label', 'Select ' + shelf.name);

    const nameWrap = document.createElement('div');
    nameWrap.className = 'shelf-name-wrap';
    const nameEl = document.createElement('span');
    nameEl.className = 'shelf-name';
    nameEl.textContent = shelf.name;
    nameWrap.appendChild(nameEl);

    const countEl = document.createElement('span');
    countEl.className = 'shelf-count';
    countEl.textContent = `${shelf.book_count} books`;

    const deleteBtn = document.createElement('button');
    deleteBtn.className = 'shelf-delete-btn';
    deleteBtn.type = 'button';
    deleteBtn.title = 'Delete shelf';
    deleteBtn.textContent = '\u00D7';

    shelfHeader.appendChild(checkBox);
    shelfHeader.appendChild(nameWrap);
    shelfHeader.appendChild(countEl);
    shelfHeader.appendChild(deleteBtn);
    item.appendChild(shelfHeader);

    const booksDiv = document.createElement('div');
    booksDiv.className = 'shelf-books';

    for (const book of shelfBooks.slice(0, 20)) {
      const miniCard = document.createElement('div');
      miniCard.className = 'shelf-mini-card';
      const img = document.createElement('img');
      img.loading = 'lazy';
      img.alt = book.title;
      img.title = book.title;

      (async () => {
        try {
          const coverPath = await ipc.getCoverPath(book.id);
          if (coverPath) img.src = 'file://' + coverPath;
        } catch (e) {
          /* a missing cover is not an error */
        }
      })();

      miniCard.addEventListener('click', () => {
        if (selectionMode) {
          checkBox.checked = !checkBox.checked;
          checkBox.dispatchEvent(new Event('change'));
        } else {
          openBook(book);
        }
      });
      booksDiv.appendChild(miniCard);
    }

    item.appendChild(booksDiv);
    list.appendChild(item);

    checkBox.addEventListener('change', () => {
      if (checkBox.checked) {
        selected.add(String(shelf.id));
        item.classList.add('checked');
      } else {
        selected.delete(String(shelf.id));
        item.classList.remove('checked');
      }
      updateSelectionUI();
    });

    deleteBtn.addEventListener('click', () => {
      showModal(
        'Delete Shelf',
        `<p>Delete shelf "${escapeHTML(shelf.name)}"? Books will not be removed from your library.</p>`,
        async () => {
          await ipc.dbDeleteShelf(shelf.id);
          await refreshBookList();
          await renderShelfs(container);
          showToast('Shelf deleted');
        }
      );
    });

    return item;
  }

  function applyFilter() {
    const q = searchInput.value.trim().toLowerCase();
    const shelfItems = /** @type {HTMLElement[]} */ (
      Array.from(list.querySelectorAll('.shelf-item'))
    );
    shelfItems.forEach((item) => {
      const name = item.querySelector('.shelf-name').textContent.toLowerCase();
      item.style.display = !q || name.includes(q) ? '' : 'none';
    });
  }

  function setSelectionMode(on) {
    selectionMode = on;
    selected.clear();
    list.querySelectorAll('.shelf-select-check').forEach((/** @type {HTMLInputElement} */ cb) => {
      cb.checked = false;
    });
    list.querySelectorAll('.shelf-item').forEach((el) => el.classList.remove('checked'));
    list.classList.toggle('selection-mode', on);
    list.classList.toggle('has-selection', false);
    bulkBar.classList.toggle('has-selection', false);
    selectBtn.textContent = on ? 'Done' : 'Select';
    updateSelectionUI();
  }

  function updateSelectionUI() {
    list.classList.toggle('has-selection', selected.size > 0);
    bulkBar.classList.toggle('has-selection', selected.size > 0);
    const countLabel = document.getElementById('shelfCountLabel');
    if (selectionMode && selected.size > 0) {
      countLabel.textContent = `${selected.size} selected`;
      countLabel.style.color = 'var(--accent)';
    } else {
      countLabel.textContent = `${shelfList.length} shelf(s)`;
      countLabel.style.color = '';
    }
  }

  selectBtn.addEventListener('click', () => setSelectionMode(!selectionMode));

  newShelfBtn.addEventListener('click', () => {
    showModal(
      'New Shelf',
      `<p>Create a new shelf. You can add books to it from any book's ⋮ menu.</p><input class="modal-input" id="newShelfNameInput" placeholder="Shelf name..." maxlength="80" style="margin-top:10px;">`,
      () => {
        const input = /** @type {HTMLInputElement | null} */ (
          document.getElementById('newShelfNameInput')
        );
        const name = input ? input.value.trim() : '';
        if (!name) {
          showToast('Shelf name required');
          return false; // synchronous, so the dialog stays open for the name
        }
        (async () => {
          await ipc.dbAddShelf(name);
          await refreshBookList();
          await renderShelfs(container);
          showToast('Shelf created');
        })().catch(() => showToast('Could not create the shelf'));
      }
    );
  });

  // Delete all selected via a floating action button
  const bulkBar = document.createElement('div');
  bulkBar.className = 'shelf-bulk-bar';
  const bulkDeleteBtn = document.createElement('button');
  bulkDeleteBtn.className = 'import-btn shelf-bulk-delete';
  bulkDeleteBtn.textContent = 'Delete selected';
  bulkDeleteBtn.addEventListener('click', () => {
    const n = selected.size;
    showModal(
      'Delete Shelves',
      `<p>Delete ${n} shelf(ies)? Books will not be removed from your library.</p>`,
      async () => {
        for (const id of selected) {
          await ipc.dbDeleteShelf(id);
        }
        setSelectionMode(false);
        await refreshBookList();
        await renderShelfs(container);
        showToast(`${n} shelf(ies) deleted`);
      }
    );
  });
  bulkBar.appendChild(bulkDeleteBtn);

  for (const shelf of shelfList) {
    list.appendChild(buildListItem(shelf, shelf.books || []));
  }

  container.appendChild(list);
  container.appendChild(bulkBar);
  searchInput.addEventListener('input', applyFilter);
}

// ===== Typewriter Animation =====
function startTypewriter(element, text) {
  if (appState.typingInterval) clearInterval(appState.typingInterval);
  element.innerHTML = '';

  let i = 0;
  appState.typingInterval = setInterval(() => {
    if (i < text.length) {
      element.innerHTML =
        escapeHTML(text.substring(0, i + 1)) + '<span class="typewriter-cursor"></span>';
      i++;
    } else {
      clearInterval(appState.typingInterval);
      element.innerHTML = escapeHTML(text);
    }
  }, 30);
}

export {
  setupMenuA11y,
  createBookCard,
  showPlaceholder,
  getStatusLabel,
  formatTime,
  showShelfPicker,
  renderHome,
  renderContinue,
  renderFavourites,
  buildCardList,
  emptyState,
  pageHeader,
  renderQuotes,
  renderNotes,
  renderHighlights,
  formatAnnotationLocation,
  openNotesLocation,
  findAnnotationTarget,
  flashMark,
  unflashMark,
  renderAllBooks,
  renderShelfs,
  startTypewriter
};
