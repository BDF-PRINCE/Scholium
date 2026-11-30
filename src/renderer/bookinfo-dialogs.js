/* ===== Book Information + Rename dialogs =====
 * ES module loaded by app.js (no globals).
 *
 * Data flows only from the trusted main process:
 *   - ipc.dbGetBookInfo(id)   -> { vm } view-model payload
 *   - ipc.dbGetRenameInfo(id)  -> current title, file name, suggestion
 *   - ipc.dbApplyBookEdits(payload) -> authoritative single edit
 *   - ipc.showBookInFolder(id, kind) -> folder reveal via book id
 *   - ipc.copyBookHash(id)    -> clipboard, main-process only
 */

import { ipc } from './ipc.js';
import { showToast, closeModalOverlay } from './ui.js';

/** @type {() => Array<Record<string, any>>} */
let getBooks = () => [];
/** @type {() => Record<string, any> | null} */
let getCurrentBook = () => null;

// One dialog at a time: guards rapid double-clicks from opening a second modal.
let binfoDialogBusy = false;

/**
 * Give the dialogs read-only access to the app's book cache. Called once by
 * app.js; keeps this module free of a circular import.
 * @param {{ getBooks: () => Array<Record<string, any>>, getCurrentBook: () => Record<string, any> | null }} providers
 */
export function initBookInfoDialogs(providers) {
  if (providers && typeof providers.getBooks === 'function') getBooks = providers.getBooks;
  if (providers && typeof providers.getCurrentBook === 'function') {
    getCurrentBook = providers.getCurrentBook;
  }
}

function looksLikeHashName(v) {
  // eslint-disable-next-line security/detect-unsafe-regex -- anchored, bounded length
  return /^[0-9a-f]{32,64}(\.[A-Za-z0-9]{1,10})?$/i.test(typeof v === 'string' ? v.trim() : '');
}

export function bookDisplayTitle(title, book) {
  const t = typeof title === 'string' ? title.trim() : '';
  if (t && !looksLikeHashName(t)) return t;
  const op = book && typeof book.original_path === 'string' ? book.original_path.trim() : '';
  const base = op ? op.split(/[\\/]/).pop().trim() : '';
  if (base && !looksLikeHashName(base)) return base;
  return 'Untitled book';
}

function _el(tag, className, text) {
  const n = document.createElement(tag);
  if (className) n.className = className;
  if (text !== undefined && text !== null && text !== '') n.textContent = String(text);
  return n;
}

function _section(title) {
  const s = _el('section', 'binfo-section');
  s.appendChild(_el('h4', 'binfo-heading', title));
  return s;
}

function _row(labelText, valueText) {
  const value =
    typeof valueText === 'string' ? valueText.trim() : valueText == null ? '' : String(valueText);
  if (!value) return null;
  const r = _el('div', 'binfo-row');
  r.appendChild(_el('span', 'binfo-row-label', labelText));
  r.appendChild(_el('span', 'binfo-row-value', value));
  return r;
}

function _chipList(items) {
  const wrap = _el('div', 'binfo-tags');
  for (const t of items || []) {
    const text = typeof t === 'string' ? t.trim() : '';
    if (!text) continue;
    wrap.appendChild(_el('span', 'binfo-tag', text));
  }
  return wrap;
}

function _copyButton(copyTextValue, label) {
  const btn = _el('button', 'binfo-mini-btn', label || 'Copy');
  btn.type = 'button';
  btn.addEventListener('click', () => binfoCopyText(copyTextValue));
  return btn;
}

async function binfoCopyText(text) {
  if (!text) {
    showToast('Nothing to copy');
    return;
  }
  try {
    // Written by the main process (see selection.js copyText).
    const res = await ipc.clipboardWriteText(text);
    showToast(res && res.success ? 'Copied to clipboard' : 'Copy failed');
  } catch (e) {
    showToast('Copy failed');
  }
}

function showFolderResult(res, what) {
  if (res && res.success) return;
  const msg =
    (res && res.error) === 'no-path'
      ? what + ' is not stored for this book'
      : (res && res.error) === 'not-found'
        ? what + ' file could not be found on disk'
        : 'Could not open the folder';
  showToast(msg);
}

function openDialogShell(modalClass, titleText) {
  const overlay = document.getElementById('modalOverlay');
  const modal = overlay.querySelector('.modal');
  const titleEl = document.getElementById('modalTitle');
  const bodyEl = document.getElementById('modalBody');
  const actionsEl = overlay.querySelector('.modal-actions');

  /** @type {any} */ (overlay).__binfoRestoreFocus = document.activeElement;
  if (modalClass) {
    modal.classList.remove('modal-wide', 'modal-narrow');
    modal.classList.add(modalClass);
  }
  titleEl.textContent = titleText;
  bodyEl.innerHTML = '';
  const cancelBtn = document.getElementById('modalCancel');
  const confirmBtn = document.getElementById('modalConfirm');
  if (cancelBtn) cancelBtn.style.display = 'none';
  if (confirmBtn) confirmBtn.style.display = 'none';
  actionsEl.querySelectorAll('.modal-btn-info').forEach((b) => b.remove());

  return { overlay, modal, titleEl, bodyEl, actionsEl };
}

function addDialogButton(actionsEl, label, className, onClick) {
  const btn = _el('button', className, label);
  btn.type = 'button';
  btn.addEventListener('click', onClick);
  actionsEl.appendChild(btn);
  return btn;
}

/* --------------------------------------------------- toast with undo slot */

function showToastAction(message, actionLabel, actionCallback, ms) {
  const toast = document.getElementById('toast');
  if (!toast) return;
  clearTimeout(/** @type {any} */ (showToastAction)._timer);
  const stale = toast.querySelector('.toast-btn');
  if (stale) stale.remove();
  toast.textContent = message;

  if (actionLabel && typeof actionCallback === 'function') {
    const btn = _el('button', 'toast-btn', actionLabel);
    btn.type = 'button';
    btn.addEventListener('click', () => {
      if (/** @type {any} */ (showToastAction)._timer)
        clearTimeout(/** @type {any} */ (showToastAction)._timer);
      toast.classList.remove('show');
      btn.remove();
      actionCallback();
    });
    toast.appendChild(btn);
  }
  toast.classList.add('show');
  /** @type {any} */ (showToastAction)._timer = setTimeout(() => {
    toast.classList.remove('show');
    const btn = toast.querySelector('.toast-btn');
    if (btn) btn.remove();
  }, ms || 6000);
}

/* ------------------------------------------------ live book record update */

/* Update every visible representation of the same book in place:
 * title on cards, title tooltips, cover alt text, the reader toolbar, and
 * the cached row used by views built before the edit. Sorting and search
 * views refetch from the database on their own navigation. */
function applyBookRecordUpdate(updated) {
  if (!updated || updated.id === undefined || updated.id === null) return null;
  const idStr = String(updated.id);

  const cachedIdx = getBooks().findIndex((b) => String(b.id) === idStr);
  let merged;
  if (cachedIdx >= 0) {
    Object.assign(getBooks()[cachedIdx], updated);
    merged = getBooks()[cachedIdx];
  } else {
    merged = Object.assign({}, updated);
  }

  for (const card of document.querySelectorAll(
    '.book-card[data-id="' + (window.CSS && CSS.escape ? CSS.escape(idStr) : idStr) + '"]'
  )) {
    const nameEl = card.querySelector('.book-card-name');
    if (nameEl) {
      nameEl.textContent = updated.title == null ? '' : String(updated.title);
      /** @type {HTMLElement} */ (nameEl).title = nameEl.textContent || '';
    }
    const img = card.querySelector('img');
    if (img) img.alt = nameEl ? nameEl.textContent : img.alt;
  }

  const openBook = getCurrentBook();
  if (openBook && String(openBook.id) === idStr) {
    if (updated.title !== undefined) openBook.title = updated.title;
    if (updated.author !== undefined) openBook.author = updated.author;
    const displayTitle = bookDisplayTitle(openBook.title, openBook);
    for (const tEl of document.querySelectorAll('.reader-toolbar-title')) {
      tEl.textContent = displayTitle;
    }
  }
  return merged;
}

/* ---------------------------------------------------------- rename dialog */

// Keys are the codes core/bookedits returns: 'title-' or 'author-' plus the
// validator's reason (empty, too-long, not-a-string).
const RENAME_ERROR_MESSAGES = {
  'title-empty': 'The title cannot be empty.',
  'title-too-long': 'Title is too long (maximum 500 characters).',
  'title-not-a-string': 'Enter a valid title (1-500 characters).',
  'author-empty': 'Enter an author name, or clear the field to remove it.',
  'author-too-long': 'Author name is too long (maximum 200 characters).',
  'author-not-a-string': 'Enter a valid author name.',
  'book-not-found': 'This book is no longer in the library.',
  'nothing-to-change': 'There is nothing to change.'
};

function renameErrorText(error) {
  if (RENAME_ERROR_MESSAGES[error]) return RENAME_ERROR_MESSAGES[error];
  if (typeof error === 'string' && error) return 'Rename failed (' + error + ')';
  return 'Rename failed';
}

export async function openRenameDialog(book, _originEl) {
  if (binfoDialogBusy || !book || book.id === undefined || book.id === null) return;
  const info = await ipc.dbGetRenameInfo(book.id);
  if (!info) {
    showToast('Rename is unavailable for this book');
    return;
  }

  const shell = openDialogShell('modal-narrow', 'Rename book');
  const bodyEl = shell.bodyEl;
  const actionsEl = shell.actionsEl;
  binfoDialogBusy = true;

  const titleField = _el('div', 'binfo-field');
  const titleLabel = _el('label', 'binfo-label', 'Title');
  titleLabel.htmlFor = 'renameTitleInput';
  titleField.appendChild(titleLabel);
  const input = _el('input', 'modal-input');
  input.id = 'renameTitleInput';
  input.type = 'text';
  input.maxLength = typeof info.maxTitleLength === 'number' ? info.maxTitleLength : 500;
  input.value = info.currentTitle || '';
  titleField.appendChild(input);
  bodyEl.appendChild(titleField);

  const fileLine = _el(
    'div',
    'binfo-file-name',
    'File: ' + (info.displayFilename || 'Unknown file')
  );
  bodyEl.appendChild(fileLine);

  const suggestRow = _el('div', 'binfo-suggest-row');
  suggestRow.hidden = true;
  bodyEl.appendChild(suggestRow);

  const authorRow = _el('div', 'binfo-author-check-row');
  authorRow.hidden = true;
  bodyEl.appendChild(authorRow);

  const errorLine = _el('div', 'binfo-error');
  bodyEl.appendChild(errorLine);

  const note = _el(
    'div',
    'binfo-note',
    'Display title only; the file on disk is not renamed. Reading state is unchanged.'
  );
  bodyEl.appendChild(note);

  // Author-title suggestion: an optional, user-approved extra.
  const showSuggestion = info.suggestedTitle && info.suggestedTitle !== info.currentTitle;
  if (showSuggestion) {
    suggestRow.hidden = false;
    suggestRow.appendChild(_el('span', 'binfo-suggest-label', 'Suggested:'));
    suggestRow.appendChild(_el('span', 'binfo-suggest-value', info.suggestedTitle));
    const applyBtn = _el('button', 'binfo-mini-btn', 'Apply');
    applyBtn.type = 'button';
    applyBtn.addEventListener('click', () => {
      input.value = info.suggestedTitle;
      updateSaveState();
      input.focus();
    });
    suggestRow.appendChild(applyBtn);
  }
  let authorBox = null;
  if (info.suggestion && info.suggestion.author && !info.author) {
    authorRow.hidden = false;
    authorBox = _el('input');
    authorBox.id = 'renameAuthorCheckbox';
    authorBox.type = 'checkbox';
    const authorLabel = _el(
      'label',
      'binfo-check-label',
      'Also set author to ' + info.suggestion.author
    );
    authorLabel.htmlFor = 'renameAuthorCheckbox';
    authorRow.appendChild(authorBox);
    authorRow.appendChild(authorLabel);
  }

  // Actions: [Reset to original (optional)] [Cancel] [Save]
  if (info.hasTitleOverride) {
    addDialogButton(
      actionsEl,
      'Reset to original',
      'modal-btn modal-btn-secondary modal-btn-info',
      () => {
        input.value = info.originalTitle || info.currentTitle || '';
        updateSaveState();
        input.focus();
      }
    );
  }
  addDialogButton(actionsEl, 'Cancel', 'modal-btn modal-btn-secondary modal-btn-info', () =>
    closeModalOverlay()
  );
  const saveBtn = addDialogButton(
    actionsEl,
    'Save',
    'modal-btn modal-btn-primary modal-btn-info',
    null
  );

  let saving = false;
  function updateSaveState() {
    const v = input.value.trim();
    const diff = v !== (info.currentTitle || '').trim();
    saveBtn.disabled = saving || !v || !diff;
  }
  input.addEventListener('input', updateSaveState);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!saveBtn.disabled) saveBtn.click();
    }
  });

  saveBtn.addEventListener('click', async () => {
    if (saving || saveBtn.disabled) return;
    saving = true;
    updateSaveState();
    errorLine.textContent = '';
    const payload = { id: book.id, title: input.value };
    if (authorBox && authorBox.checked && info.suggestion && info.suggestion.author) {
      payload.author = info.suggestion.author;
    }
    let res;
    try {
      res = await ipc.dbApplyBookEdits(payload);
    } catch (e) {
      errorLine.textContent = renameErrorText(e && (e.message || e.code));
      saving = false;
      updateSaveState();
      return;
    }
    if (!res || !res.success) {
      errorLine.textContent = renameErrorText(res && res.error);
      saving = false;
      updateSaveState();
      return;
    }
    closeModalOverlay();
    if (res.book) applyBookRecordUpdate(res.book);
    const undoPayload = res.undo
      ? { id: book.id, title: res.undo.title, author: res.undo.author }
      : null;
    if (undoPayload) {
      showToastAction(
        'Renamed',
        'Undo',
        async () => {
          let undoRes = null;
          try {
            undoRes = await ipc.dbApplyBookEdits(undoPayload);
          } catch (e) {
            undoRes = null;
          }
          if (undoRes && undoRes.success) {
            applyBookRecordUpdate(undoRes.book);
            showToast('Rename reverted');
          } else {
            showToast('Undo failed; the current title stays');
          }
        },
        6000
      );
    } else {
      showToast('Renamed');
    }
  });

  shell.overlay.classList.add('show');
  updateSaveState();
  input.focus();
  input.select();
  binfoDialogBusy = false;
}

/* -------------------------------------------------------- author quick edit */

async function openAuthorEditDialog(book, _originEl) {
  if (binfoDialogBusy || !book || book.id === undefined || book.id === null) return;
  const info = await ipc.dbGetRenameInfo(book.id);
  if (!info) {
    showToast('Author editing is unavailable');
    return;
  }

  const shell = openDialogShell('modal-narrow', 'Edit author');
  binfoDialogBusy = true;
  const bodyEl = shell.bodyEl;
  const actionsEl = shell.actionsEl;

  const field = _el('div', 'binfo-field');
  const label = _el('label', 'binfo-label', 'Author or authors');
  label.htmlFor = 'bookAuthorInput';
  field.appendChild(label);
  const input = _el('input', 'modal-input');
  input.id = 'bookAuthorInput';
  input.type = 'text';
  // The author limit is 200 characters (bookinfo.MAX_AUTHOR_LENGTH), not 500.
  input.maxLength = typeof info.maxAuthorLength === 'number' ? info.maxAuthorLength : 200;
  input.value = info.author || '';
  field.appendChild(input);
  bodyEl.appendChild(field);

  const fileLine = _el(
    'div',
    'binfo-file-name',
    'File: ' + (info.displayFilename || 'Unknown file')
  );
  bodyEl.appendChild(fileLine);

  const errorLine = _el('div', 'binfo-error');
  bodyEl.appendChild(errorLine);

  const note = _el(
    'div',
    'binfo-note',
    'Multiple authors are comma-separated in one field. Leave empty to clear the stored author.'
  );
  bodyEl.appendChild(note);

  addDialogButton(actionsEl, 'Cancel', 'modal-btn modal-btn-secondary modal-btn-info', () =>
    closeModalOverlay()
  );
  const saveBtn = addDialogButton(
    actionsEl,
    'Save',
    'modal-btn modal-btn-primary modal-btn-info',
    null
  );

  let saving = false;
  function updateSaveState() {
    const v = input.value.trim();
    saveBtn.disabled = saving || v === (info.author || '').trim();
  }
  input.addEventListener('input', updateSaveState);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      if (!saveBtn.disabled) saveBtn.click();
    }
  });

  saveBtn.addEventListener('click', async () => {
    if (saving || saveBtn.disabled) return;
    saving = true;
    updateSaveState();
    errorLine.textContent = '';
    let res;
    try {
      res = await ipc.dbApplyBookEdits({ id: book.id, author: input.value });
    } catch (e) {
      errorLine.textContent = renameErrorText(e && (e.message || e.code));
      saving = false;
      updateSaveState();
      return;
    }
    if (!res || !res.success) {
      errorLine.textContent = renameErrorText(res && res.error);
      saving = false;
      updateSaveState();
      return;
    }
    closeModalOverlay();
    if (res.book) applyBookRecordUpdate(res.book);
    showToast('Author updated');
  });

  shell.overlay.classList.add('show');
  updateSaveState();
  input.focus();
  binfoDialogBusy = false;
}

/* ------------------------------------------------------ book info dialog */

const LIBRARY_STATUS_LABELS = {
  unread: 'Unread',
  reading: 'Reading',
  finished: 'Finished'
};

function binfoPercentLabel(progressPercent) {
  if (typeof progressPercent !== 'number' || !Number.isFinite(progressPercent)) return '';
  const pct = Math.round(progressPercent * 10) / 10;
  return pct === 0 && progressPercent === 0 ? '0%' : pct + '%';
}

function buildBookInfoBody(vm, book) {
  const body = _el('div', 'binfo-body');

  // --- identity -----------------------------------------------------------
  const identity = _el('section', 'binfo-section binfo-identity');
  const cover = _el('div', 'binfo-cover');
  cover.dataset.coverState = 'pending';
  const img = document.createElement('img');
  img.alt = '';
  img.loading = 'lazy';
  img.addEventListener('error', () =>
    cover.replaceChildren(_el('span', 'binfo-cover-empty', 'No cover'))
  );
  img.addEventListener('load', () => {
    cover.dataset.coverState = 'ready';
  });
  if (window.electron && ipc.getCoverPath) {
    ipc
      .getCoverPath(book.id)
      .then((p) => {
        if (p) img.src = 'file://' + p;
        else cover.replaceChildren(_el('span', 'binfo-cover-empty', 'No cover'));
      })
      .catch(() => cover.replaceChildren(_el('span', 'binfo-cover-empty', 'No cover')));
  } else {
    cover.replaceChildren(_el('span', 'binfo-cover-empty', 'No cover'));
  }
  cover.appendChild(img);
  identity.appendChild(cover);

  const main = _el('div', 'binfo-identity-main');
  const titleRow = _el('div', 'binfo-title-row');
  titleRow.appendChild(_el('h3', 'binfo-title', vm.identity.title || '(untitled)'));
  const renameBtn = _el('button', 'binfo-mini-btn', 'Edit');
  renameBtn.type = 'button';
  renameBtn.setAttribute('aria-label', 'Edit title');
  renameBtn.addEventListener('click', () => {
    closeModalOverlay();
    openRenameDialog(book, renameBtn);
  });
  titleRow.appendChild(renameBtn);
  main.appendChild(titleRow);

  if (vm.identity.subtitle) main.appendChild(_el('p', 'binfo-subtitle', vm.identity.subtitle));

  const authorRow = _el('div', 'binfo-author-row');
  authorRow.appendChild(_el('span', 'binfo-row-label', 'Author'));
  authorRow.appendChild(_el('span', 'binfo-row-value', vm.identity.author || 'Not available'));
  const authorEdit = _el('button', 'binfo-mini-btn', 'Edit');
  authorEdit.type = 'button';
  authorEdit.setAttribute('aria-label', 'Edit author');
  authorEdit.addEventListener('click', () => openAuthorEditDialog(book, authorEdit));
  authorRow.appendChild(authorEdit);
  main.appendChild(authorRow);

  // Format chip
  if (vm.identity.format) {
    const metaLine = _el('div', 'binfo-meta-line');
    metaLine.appendChild(_el('span', 'binfo-tag', vm.identity.format));
    // Series/volume when metadata provides it.
    if (vm.publication && vm.publication.series) {
      metaLine.appendChild(
        _el(
          'span',
          'binfo-tag',
          vm.publication.series +
            (vm.publication.seriesIndex ? ' #' + vm.publication.seriesIndex : '')
        )
      );
    }
    main.appendChild(metaLine);
  }
  // Prominent short summary: publication year + publisher when available.
  const summaryBits = [];
  if (vm.publication && vm.publication.pubDate) {
    summaryBits.push(vm.publication.pubDate);
  }
  if (vm.publication && vm.publication.publisher) {
    summaryBits.push(vm.publication.publisher);
  }
  if (summaryBits.length) {
    main.appendChild(_el('p', 'binfo-summary', 'Published ' + summaryBits.join(' · ')));
  }
  identity.appendChild(main);
  body.appendChild(identity);

  // --- description --------------------------------------------------------
  const descText = vm.description && vm.description.text;
  if (descText) {
    const s = _section('Description');
    const holder = _el('div', 'binfo-desc');
    holder.textContent = descText;
    if (descText.length > 800) {
      holder.classList.add('binfo-desc-scrollable');
    }
    s.appendChild(holder);
    body.appendChild(s);
  }

  // --- contributors -------------------------------------------------------
  if (vm.contributors && vm.contributors.length) {
    const s = _section('Contributors');
    s.appendChild(
      _chipList(vm.contributors.map((c) => (c.role ? c.name + ' (' + c.role + ')' : c.name)))
    );
    body.appendChild(s);
  }

  // --- publication --------------------------------------------------------
  {
    const p = vm.publication || {};
    const s = _section('Publication');
    let added = 0;
    const rows = [
      _row('Publisher', p.publisher),
      _row('Publication date', p.pubDate),
      _row('Language', p.language),
      _row('Edition', p.edition),
      _row('Series', p.series ? p.series + (p.seriesIndex ? ' #' + p.seriesIndex : '') : '')
    ];
    for (const r of rows) {
      if (r) {
        s.appendChild(r);
        added++;
      }
    }
    if (added) body.appendChild(s);
  }

  // --- identifiers --------------------------------------------------------
  if (vm.identifiers && vm.identifiers.length) {
    const s = _section('Identifiers');
    for (const idf of vm.identifiers) {
      const row = _el('div', 'binfo-row');
      row.appendChild(_el('span', 'binfo-row-label', idf.label));
      row.appendChild(_el('span', 'binfo-row-value', idf.value));
      row.appendChild(_copyButton(idf.value, 'Copy'));
      s.appendChild(row);
    }
    body.appendChild(s);
  }

  // --- subjects -----------------------------------------------------------
  if (vm.subjects && vm.subjects.length) {
    const s = _section('Subjects and genres');
    s.appendChild(_chipList(vm.subjects));
    body.appendChild(s);
  }

  // --- content details ----------------------------------------------------
  {
    const c = vm.content || {};
    const s = _section('Physical and content details');
    let added = 0;
    const rows = [
      _row('Pages', c.pageCount === null || c.pageCount === undefined ? '' : String(c.pageCount)),
      _row(
        'Words',
        c.wordCount === null || c.wordCount === undefined ? '' : c.wordCount.toLocaleString()
      ),
      _row(
        'Chapters',
        c.chapterCount === null || c.chapterCount === undefined ? '' : String(c.chapterCount)
      )
    ];
    for (const r of rows) {
      if (r) {
        s.appendChild(r);
        added++;
      }
    }
    if (added) body.appendChild(s);
  }

  // --- reading & library --------------------------------------------------
  {
    const lib = vm.library || {};
    const s = _section('Reading and library details');
    let added = 0;
    const statusLabel = LIBRARY_STATUS_LABELS[lib.status] || '';
    const rows = [
      _row('Status', statusLabel),
      _row('Progress', binfoPercentLabel(lib.progressPercent)),
      _row('Favourite', lib.favourite === true ? 'Yes' : lib.favourite === false ? 'No' : ''),
      _row('Time spent reading', lib.timeLabel),
      _row('Last opened', lib.lastOpened),
      _row('Added', lib.dateAdded),
      _row('Quotes', typeof lib.quotes === 'number' && lib.quotes > 0 ? String(lib.quotes) : ''),
      _row(
        'Annotations',
        typeof lib.annotations === 'number' && lib.annotations > 0 ? String(lib.annotations) : ''
      ),
      lib.shelves && lib.shelves.length ? _row('Shelves', lib.shelves.join(', ')) : null
    ];
    for (const r of rows) {
      if (r) {
        s.appendChild(r);
        added++;
      }
    }
    if (added) body.appendChild(s);
  }

  // --- file info ----------------------------------------------------------
  {
    const f = vm.file || {};
    const s = _section('File information');
    let added = 0;
    if (f.displayFilename) {
      const row = _el('div', 'binfo-row');
      row.appendChild(_el('span', 'binfo-row-label', 'Original file'));
      row.appendChild(_el('span', 'binfo-row-value', f.displayFilename));
      row.appendChild(_copyButton(f.displayFilename, 'Copy'));
      s.appendChild(row);
      added++;
    } else {
      // Only shown when neither original name nor a restored display name exists.
      const row = _el('div', 'binfo-row');
      row.appendChild(_el('span', 'binfo-row-label', 'Original file'));
      row.appendChild(_el('span', 'binfo-row-value binfo-muted', 'Not available'));
      s.appendChild(row);
      added++;
    }
    const sizeRow = _row('Size', f.sizeLabel);
    if (sizeRow) {
      s.appendChild(sizeRow);
      added++;
    }
    if (f.folderDisplay) {
      // The original file's folder path (safe, not the managed hash filename).
      const row = _el('div', 'binfo-row');
      row.appendChild(_el('span', 'binfo-row-label', 'Original location'));
      row.appendChild(_el('span', 'binfo-row-value', f.folderDisplay));
      row.appendChild(_copyButton(f.folder || f.folderDisplay, 'Copy'));
      s.appendChild(row);
      added++;
    }
    if (f.libraryFolderDisplay) {
      const row = _el('div', 'binfo-row');
      row.appendChild(_el('span', 'binfo-row-label', 'Library copy'));
      row.appendChild(_el('span', 'binfo-row-value', f.libraryFolderDisplay));
      row.appendChild(_copyButton(f.libraryFolder, 'Copy'));
      const showBtn = _el('button', 'binfo-mini-btn', 'Show');
      showBtn.type = 'button';
      // Resolve via the book id in the main process, never from a path.
      showBtn.addEventListener('click', async () => {
        const res = await ipc.showBookInFolder(book.id, 'library').catch(() => null);
        showFolderResult(res, 'The library copy');
      });
      row.appendChild(showBtn);
      added++;
    }
    if (added) body.appendChild(s);
  }

  // --- technical details --------------------------------------------------
  {
    const tech = vm.technical || {};
    const s = _el('details', 'binfo-section binfo-technical');
    s.appendChild(_el('summary', 'binfo-heading', 'Technical details'));
    let added = 0;
    if (tech.hasHash) {
      const row = _el('div', 'binfo-row');
      row.appendChild(_el('span', 'binfo-row-label', 'Fingerprint (SHA-256)'));
      row.appendChild(_el('span', 'binfo-row-value', tech.hashAbbrev || ''));
      const copyBtn = _el('button', 'binfo-mini-btn', 'Copy full');
      copyBtn.type = 'button';
      copyBtn.addEventListener('click', async () => {
        const res = await ipc.copyBookHash(tech.bookId || book.id).catch(() => null);
        showToast(res && res.success ? 'Fingerprint copied to clipboard' : 'Copy failed');
      });
      row.appendChild(copyBtn);
      s.appendChild(row);
      added++;
    }
    if (tech.bookId) {
      const row = _el('div', 'binfo-row');
      row.appendChild(_el('span', 'binfo-row-label', 'Book ID'));
      row.appendChild(_el('span', 'binfo-row-value', tech.bookId));
      row.appendChild(_copyButton(tech.bookId, 'Copy'));
      s.appendChild(row);
      added++;
    }
    if (added) body.appendChild(s);
  }

  return body;
}

export async function openBookInfoDialog(book, _originEl) {
  if (binfoDialogBusy || !book || book.id === undefined || book.id === null) return;
  let payload = null;
  try {
    payload = await ipc.dbGetBookInfo(book.id);
  } catch (e) {
    payload = null;
  }
  if (!payload || !payload.vm) {
    showToast('Book information is unavailable');
    return;
  }
  const vm = payload.vm;

  binfoDialogBusy = true;
  const shell = openDialogShell('modal-wide', 'Book Information');
  try {
    shell.bodyEl.appendChild(buildBookInfoBody(vm, book));
  } finally {
    binfoDialogBusy = false;
  }

  // Folder actions via book id only; the path is resolved in the main process.
  const primary = vm.folderActions && vm.folderActions.primary;
  if (primary) {
    addDialogButton(
      shell.actionsEl,
      'Show in folder',
      'modal-btn modal-btn-primary modal-btn-info',
      async () => {
        const res = await ipc.showBookInFolder(book.id, primary).catch(() => null);
        showFolderResult(res, 'The original file');
      }
    );
  }
  if (vm.folderActions && vm.folderActions.showLibraryCopy) {
    addDialogButton(
      shell.actionsEl,
      'Show library copy',
      'modal-btn modal-btn-secondary modal-btn-info',
      async () => {
        const res = await ipc.showBookInFolder(book.id, 'library').catch(() => null);
        showFolderResult(res, 'The library copy');
      }
    );
  }
  addDialogButton(shell.actionsEl, 'Close', 'modal-btn modal-btn-secondary modal-btn-info', () =>
    closeModalOverlay()
  );

  shell.overlay.classList.add('show');
}

/* ---------------------------------------------------- F2 rename shortcut */

export function setupRenameShortcuts() {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'F2' || e.repeat) return;
    if (binfoDialogBusy) {
      e.preventDefault();
      return;
    }
    const overlay = document.getElementById('modalOverlay');
    if (overlay && overlay.classList.contains('show')) {
      e.preventDefault(); // dialog already open; never start a second one
      return;
    }
    const target = e.target instanceof HTMLElement ? e.target : null;
    if (target && target.isContentEditable) return;
    if (
      target &&
      (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT')
    )
      return;
    const active = document.activeElement;
    const card =
      active instanceof HTMLElement && active.closest ? active.closest('.book-card') : null;
    const cardId = card instanceof HTMLElement ? card.dataset.id : null;
    if (!card || !cardId) return;
    const book = getBooks().find((b) => String(b.id) === String(cardId));
    if (!book) return;
    e.preventDefault();
    openRenameDialog(book, card);
  });
}
