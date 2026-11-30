/* Authoritative book metadata edits (display title / author), shared by:
 *   - the Rename dialog (card context menu, F2, Book Information title field),
 *   - Book Information author editing.
 *
 * The main process validates everything again here; renderer input is never
 * trusted. One database transaction per logical edit, persisted once.
 *
 * Override model (existing architecture):
 *   book_overrides rows store ('title'|'author') -> user value.
 *   writeExtractedResult() respects a title override (skips re-deriving the
 *   sort key from embedded metadata) once its guard is override-aware.
 *
 * File-derived title rule is core/bookinfo.js titleFromFilename(): basename
 * without a known extension, underscores -> spaces, collapsed whitespace.
 * Saving that exact value (resetting) removes the override again so the book
 * keeps following automatic metadata.
 *
 * Reading state is never touched: only title, author, sort_title, sort_author,
 * search_index and the override rows are written.
 */
const bookinfo = require('./bookinfo');
const sorts = require('./sorts');

const MAX_TITLE_LENGTH = bookinfo.MAX_TITLE_LENGTH;
const MAX_AUTHOR_LENGTH = bookinfo.MAX_AUTHOR_LENGTH;

/** File-derived display title from a path. Delegates to the one shared rule in
 * core/bookinfo.js so the import fallback and the reset path cannot drift. */
function derivedTitleFromFilename(filePath) {
  return bookinfo.titleFromFilename(filePath);
}

/** Current automatic (file-derived) title for a book row; '' when unknowable. */
function derivedTitleForBook(book) {
  const original = book && typeof book.original_path === 'string' ? book.original_path.trim() : '';
  if (!original) return '';
  return derivedTitleFromFilename(original);
}

function searchIndexValue(title, author) {
  return (String(title || '') + ' ' + String(author || '')).toLowerCase();
}

/**
 * Apply a display-title/author edit for one book. Payload:
 *   { id, title?, author?, resetTitle? }
 *   - title/author validated against the shared module rules;
 *   - author == '' resets the author (clears the override);
 *   - saving the file-derived title removes the title override;
 *   - resetTitle forces the file-derived title and clears the override.
 * Returns { success, book, undo, removedTitleOverride, removedAuthorOverride, error }.
 * No value touched besides books.title, author, sort_title, sort_author,
 * search_index and the override rows.
 */
function applyBookEdits(database, payload) {
  if (!payload || typeof payload !== 'object') {
    return { success: false, error: 'invalid-request' };
  }
  const id = payload.id;
  if (id === undefined || id === null || id === '') {
    return { success: false, error: 'missing-book-id' };
  }
  const book = database.getBookById(id);
  if (!book) {
    return { success: false, error: 'book-not-found' };
  }

  const wantsTitle =
    payload.resetTitle === true || (payload.title !== undefined && payload.title !== null);
  const wantsAuthor = payload.author !== undefined && payload.author !== null;
  if (!wantsTitle && !wantsAuthor) {
    return { success: false, error: 'nothing-to-change' };
  }

  const previous = {
    title: book.title == null ? '' : String(book.title),
    author: book.author == null ? '' : String(book.author),
    hadTitleOverride: !!database.getOverride(id, 'title'),
    hadAuthorOverride: !!database.getOverride(id, 'author')
  };

  const derived = derivedTitleForBook(book);
  let newTitle = previous.title;
  let titleOverrideValue = previous.hadTitleOverride ? previous.title : null;
  let removedTitleOverride = false;

  if (wantsTitle) {
    if (payload.resetTitle === true) {
      if (derived) {
        newTitle = derived;
        titleOverrideValue = null;
        removedTitleOverride = previous.hadTitleOverride;
      }
    } else {
      const norm = bookinfo.normalizeTitle(String(payload.title));
      if (!norm.ok) {
        // Field-scoped codes: the validator's 'too-long' alone made a long
        // author show the title's message.
        return { success: false, error: 'title-' + (norm.reason || 'invalid'), book };
      }
      if (derived && norm.value === bookinfo.normalizeTitle(derived).value) {
        // Same as the automatic rule: drop the user override again.
        newTitle = norm.value;
        titleOverrideValue = null;
        removedTitleOverride = previous.hadTitleOverride;
      } else {
        newTitle = norm.value;
        titleOverrideValue = norm.value;
      }
    }
  }

  let newAuthor = previous.author;
  let authorOverrideValue = previous.hadAuthorOverride ? previous.author : null;
  let removedAuthorOverride = false;

  if (wantsAuthor) {
    if (String(payload.author) === '') {
      newAuthor = '';
      authorOverrideValue = null;
      removedAuthorOverride = previous.hadAuthorOverride;
    } else {
      const norm = bookinfo.normalizeAuthorName(String(payload.author));
      if (!norm.ok) {
        return { success: false, error: 'author-' + (norm.reason || 'invalid'), book };
      }
      newAuthor = norm.value;
      authorOverrideValue = norm.value;
    }
  }
  const sortTitle = sorts.sortTitleKey(newTitle);
  const sortAuthor = newAuthor ? sorts.authorSortKey(newAuthor) : newAuthor;

  database.transaction(() => {
    const updates = {};
    if (newTitle !== previous.title) updates.title = newTitle;
    if (newAuthor !== previous.author) updates.author = newAuthor;
    if (sortTitle !== book.sort_title) updates.sort_title = sortTitle;
    if (sortAuthor !== book.sort_author) updates.sort_author = sortAuthor;
    const searchIndex = searchIndexValue(newTitle, newAuthor);
    if (searchIndex !== book.search_index) updates.search_index = searchIndex;
    const changed = Object.keys(updates).length;
    if (changed) database.updateBook(id, updates);
    if (removedTitleOverride) database.clearOverride(id, 'title');
    if (removedAuthorOverride) database.clearOverride(id, 'author');
    // Only an edit that included the title rewrites its override: an author-only
    // edit used to re-save the title override with a new timestamp.
    if (wantsTitle && titleOverrideValue !== null) {
      database.setOverride(id, 'title', titleOverrideValue);
    }
    if (
      authorOverrideValue !== null &&
      (authorOverrideValue !== previous.author || removedAuthorOverride)
    ) {
      database.setOverride(id, 'author', authorOverrideValue);
    }
  });

  const row = database.getBookById(id);
  return {
    success: true,
    book: row,
    removedTitleOverride,
    removedAuthorOverride,
    undo: {
      title: previous.title,
      author: previous.author,
      hadTitleOverride: previous.hadTitleOverride,
      hadAuthorOverride: previous.hadAuthorOverride
    }
  };
}

/**
 * Everything the Rename dialog shows besides the raw title, resolved in the
 * main process from trusted rows only (never a managed hash filename).
 * Returned currentTitle is always safe for rendering.
 */
function renameInfo(database, bookId) {
  if (bookId === undefined || bookId === null || bookId === '') return null;
  const book = database.getBookById(bookId);
  if (!book) return null;

  const overrides = database.getOverrides(bookId);
  const rawTitle = book.title == null ? '' : String(book.title);
  const currentTitle = bookinfo.isHashLike(rawTitle) ? 'Untitled book' : rawTitle;
  const derived = derivedTitleForBook(book);
  const originalTitle = bookinfo.isHashLike(derived) ? '' : derived;

  const displayFilename = bookinfo.getDisplayFilename(book);
  const cleaned = bookinfo.cleanFilenameTitle(displayFilename);
  const suggestedTitle = cleaned && currentTitle && cleaned !== rawTitle ? cleaned : '';
  const suggestion =
    bookinfo.suggestAuthorTitle(cleaned) ||
    // Also when the stored title equals the untouched filename stem.
    (!suggestedTitle ? null : bookinfo.suggestAuthorTitle(rawTitle));

  return {
    bookId: book.id,
    currentTitle,
    displayFilename,
    suggestedTitle,
    suggestion,
    originalTitle,
    maxTitleLength: MAX_TITLE_LENGTH,
    maxAuthorLength: MAX_AUTHOR_LENGTH,
    hasTitleOverride: !!overrides.title,
    hasAuthorOverride: !!overrides.author,
    author: book.author == null ? '' : String(book.author)
  };
}

module.exports = {
  derivedTitleFromFilename,
  derivedTitleForBook,
  applyBookEdits,
  renameInfo,
  searchIndexValue,
  MAX_TITLE_LENGTH,
  MAX_AUTHOR_LENGTH
};
