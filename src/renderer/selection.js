/* Selection menu, text range helpers and in-book search.
 * Works for both the inline text layer and the epub.js iframe document. */
import { ipc } from './ipc.js';
import { showToast, showModal } from './ui.js';
import { appState } from './state.js';
import {
  getFlatSelectionRange,
  containerSignature,
  anchorMatchesSignature
} from './annotations-anchor.mjs';
import {
  refreshAnnotationsCache,
  applyAnnotations,
  removeMarkById,
  annotationFlatRange,
  serializeSelectionAnchor,
  rangeFromFlatOffsets
} from './annotations.js';
import { parseAnchor } from './annotations-anchor.mjs';

// ===== Selection Menu (FIXED: openExternal for dictionary/translate) =====
// epub.js renders book text inside an iframe, so selection/contextmenu events
// never reach the top-level document. These helpers resolve the reader's own
// document and translate coordinates between the iframe and the host viewport.

function getReaderDoc() {
  return (appState.readerTextLayer && appState.readerTextLayer.ownerDocument) || document;
}

function getReaderWindow() {
  const doc = getReaderDoc();
  return doc.defaultView || window;
}

function isIframeReader() {
  const doc = getReaderDoc();
  return doc !== document;
}

// Offset of the reader iframe inside the host viewport (0,0 when not iframed).
function getReaderIframeOffset() {
  if (!isIframeReader()) return { left: 0, top: 0 };
  // epub.js renders into a srcdoc frame, so the text layer (its <body>) cannot
  // reach the host <iframe> by walking parentElement. The frame's own window
  // knows which element hosts it, and its content box starts after the border.
  const win = getReaderWindow();
  const frame = win && win.frameElement;
  if (frame && frame.getBoundingClientRect) {
    const r = frame.getBoundingClientRect();
    return { left: r.left + (frame.clientLeft || 0), top: r.top + (frame.clientTop || 0) };
  }
  let el = appState.readerTextLayer;
  while (el && el !== document.body) {
    if (el.tagName === 'IFRAME' && el.getBoundingClientRect) {
      const r = el.getBoundingClientRect();
      return { left: r.left, top: r.top };
    }
    el = el.parentElement || (el.parentNode && el.parentNode.host) || null;
  }
  return { left: 0, top: 0 };
}

// Convert a range's rect (reader-doc local) into host-viewport coordinates.
function toHostRect(rect) {
  const off = getReaderIframeOffset();
  return {
    left: rect.left + off.left,
    top: rect.top + off.top,
    right: rect.right + off.left,
    bottom: rect.bottom + off.top
  };
}

function getRangeAtPoint(clientX, clientY) {
  try {
    const doc = getReaderDoc();
    const caret = doc.caretRangeFromPoint ? doc.caretRangeFromPoint(clientX, clientY) : null;
    if (!caret || !caret.startContainer) return null;
    const node = caret.startContainer;
    if (node.nodeType !== Node.TEXT_NODE || !node.parentElement) return null;
    // Expand caret to the surrounding word-ish token.
    const text = node.nodeValue || '';
    const re = /[\w\u00C0-\uFFFF'-]/;
    let start = caret.startOffset;
    let end = caret.startOffset;
    if (!text[start] || !re.test(text[start])) {
      if (start > 0 && re.test(text[start - 1])) start--;
      else return null;
    }
    while (start > 0 && re.test(text[start - 1])) start--;
    while (end < text.length && re.test(text[end])) end++;
    if (start === end) return null;
    const range = doc.createRange();
    range.setStart(node, start);
    range.setEnd(node, end);
    return range;
  } catch (e) {
    return null;
  }
}

// Re-attach the selection listeners whenever the reader document changes
// (EPUB swaps iframe documents on every rendered page).
function bindSelectionListeners() {
  const doc = getReaderDoc();
  if (!doc || doc === appState.selectionListenerDoc) return;
  if (appState.selectionListenerDoc) {
    appState.selectionListenerDoc.removeEventListener('selectionchange', onSelectionChange);
    appState.selectionListenerDoc.removeEventListener('contextmenu', onContextMenu, true);
  }
  appState.selectionListenerDoc = doc;
  doc.addEventListener('selectionchange', onSelectionChange);
  doc.addEventListener('contextmenu', onContextMenu, true);
}

function onSelectionChange() {
  const menu = document.getElementById('selectionMenu');
  const win = getReaderWindow();
  const selection = win.getSelection();
  // The menu is right-click only: dragging a selection never opens it. It is
  // just closed here once the selection goes away.
  if ((!selection || !selection.toString().trim()) && !menu.dataset.contextmenuOpen) {
    menu.classList.remove('show');
  }
}

function onContextMenu(e) {
  const menu = document.getElementById('selectionMenu');
  if (!appState.currentBook || appState.pdfSelectionBlocked) return;
  const target = e.target;
  if (!target) return;
  if (!isIframeReader() && !target.closest('.reader-container')) return;

  const win = getReaderWindow();
  const selection = win.getSelection();
  let range = selection && selection.rangeCount ? selection.getRangeAt(0) : null;
  const selText = selection ? selection.toString().trim() : '';
  if (!selText || !range || !(range.intersectsNode && range.intersectsNode(target))) {
    // No useful drag selection: select the word under the cursor and use it.
    const pointRange = getRangeAtPoint(e.clientX, e.clientY);
    if (!pointRange) return;
    selection.removeAllRanges();
    selection.addRange(pointRange);
    range = pointRange;
  }

  // Anchor the menu at the cursor. Range rects span every selected line, so
  // their bottom edge puts the menu below the whole selection instead of where
  // the user actually right-clicked.
  const point = toHostRect({
    left: e.clientX,
    top: e.clientY,
    right: e.clientX,
    bottom: e.clientY
  });
  menu.dataset.selectedText = selection.toString().trim();
  menu.dataset.anchor = serializeSelectionAnchor(range, appState.readerTextLayer);
  menu.dataset.contextmenuOpen = '1';

  // Decide between "Highlight" and "Unhighlight" from how the selection relates
  // to existing annotations:
  //  - selection inside one highlight -> Unhighlight (removes exactly the
  //    selected portion; the rest of the highlight stays)
  //  - selection extending past highlights (more than what was highlighted)
  //    -> Highlight; fully covered highlights are absorbed so the new mark
  //    paints cleanly instead of skipping already-marked text
  let unhighlightId = '';
  const absorbIds = [];
  const layer = appState.readerTextLayer;
  if (layer && range) {
    const sel = getFlatSelectionRange(layer, range);
    // The cache holds every annotation of the book; only those in this section
    // may be offered for Unhighlight or absorbed (and deleted) by a Highlight.
    const signature = containerSignature(layer);
    for (const ann of appState.annotationsCache) {
      const ar = annotationFlatRange(layer, ann, signature);
      if (!ar || ar.e <= ar.s) continue;
      if (sel.s >= ar.s && sel.e <= ar.e) unhighlightId = ann.id;
      else if (ar.s >= sel.s && ar.e <= sel.e) absorbIds.push(ann.id);
    }
  }
  const unBtn = document.getElementById('btnUnhighlight');
  const hiBtn = document.getElementById('btnHighlight');
  if (unBtn) unBtn.hidden = !unhighlightId;
  if (hiBtn) hiBtn.hidden = !!unhighlightId;
  menu.dataset.unhighlightId = unhighlightId;
  menu.dataset.absorbIds = JSON.stringify(absorbIds);

  menu.classList.add('show');
  // Open at the pointer, nudged just clear of the caret. If there is no room,
  // flip to the other side of the click so the menu stays on screen.
  const menuWidth = menu.offsetWidth || 180;
  const menuHeight = menu.offsetHeight || 220;
  const margin = 8;
  const gap = 4;
  let left = point.left + gap;
  let top = point.top + gap;
  if (top + menuHeight > window.innerHeight - margin) top = point.top - menuHeight - gap;
  if (left + menuWidth > window.innerWidth - margin) left = point.left - menuWidth - gap;
  left = Math.max(margin, Math.min(left, window.innerWidth - menuWidth - margin));
  top = Math.max(margin, Math.min(top, window.innerHeight - menuHeight - margin));
  menu.style.left = left + 'px';
  menu.style.top = top + 'px';
  if (e.preventDefault) e.preventDefault();
}

// Find every occurrence of `needle` in the rendered reader layer, scroll to the
// next one and pulse it. Works for both iframe and non-iframe readers.
function searchInBook(needle) {
  const layer = appState.readerTextLayer;
  const query = (needle || '').trim();
  if (!layer || !query) {
    showToast('Nothing to search for');
    return;
  }

  const doc = layer.ownerDocument || document;
  // The query is escaped above, so this is a literal (case-insensitive) search.
  // eslint-disable-next-line security/detect-non-literal-regexp
  const re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
  const hits = [];
  const walker = doc.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement && node.parentElement.closest('.highlight-mark, .search-hit')) continue;
    const text = node.nodeValue || '';
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      hits.push({ node, start: m.index, end: m.index + m[0].length });
      if (m[0].length === 0) re.lastIndex++;
    }
  }

  if (hits.length === 0) {
    showToast(`"${query}" not found in this book`);
    return;
  }

  // Wrapped from the last hit back: wrapping splits the text node, so going
  // forward left every later hit in the same node with stale offsets, and only
  // the first match per text node was ever highlighted.
  let firstMark = null;
  for (let i = hits.length - 1; i >= 0; i--) {
    const h = hits[i];
    const range = doc.createRange();
    try {
      range.setStart(h.node, h.start);
      range.setEnd(h.node, h.end);
    } catch (e) {
      continue;
    }
    const mark = doc.createElement('mark');
    mark.className = 'search-hit';
    try {
      range.surroundContents(mark);
      firstMark = mark;
    } catch (e) {
      /* spans elements: skip */
    }
  }
  if (firstMark) {
    const target = firstMark;
    setTimeout(() => target.scrollIntoView({ behavior: 'smooth', block: 'center' }), 0);
  }

  const count = hits.length;
  showToast(count === 1 ? '1 match highlighted' : `${count} matches highlighted`);
  setTimeout(() => {
    doc.querySelectorAll('.search-hit').forEach((m) => {
      const parent = m.parentNode;
      if (parent) parent.replaceChild(doc.createTextNode(m.textContent), m);
      if (parent) parent.normalize();
    });
  }, 4000);
}

function setupSelectionMenu() {
  const menu = document.getElementById('selectionMenu');

  // Listeners are (re)bound to the reader's own document by bindSelectionListeners()
  // so EPUB (rendered inside an epub.js iframe) works too.
  bindSelectionListeners();

  // Right-click on reader text opens the same menu at the cursor, even when there
  // is no pre-existing drag selection. Handled by the doc-bound onContextMenu.

  // Allow the next selectionchange to close the menu again once the context menu closes.
  menu.addEventListener('mouseleave', () => {
    delete menu.dataset.contextmenuOpen;
  });

  document.addEventListener('click', (e) => {
    const target = e.target instanceof Element ? e.target : null;
    if (target && !menu.contains(target) && !target.classList.contains('selection-menu-btn')) {
      menu.classList.remove('show');
    }
  });

  // Keep aria-hidden in sync with visibility (selection menu)
  new MutationObserver(() => {
    menu.setAttribute('aria-hidden', String(!menu.classList.contains('show')));
  }).observe(menu, { attributes: true, attributeFilter: ['class'] });

  // Keyboard: Escape closes, arrows cycle buttons
  menu.addEventListener('keydown', (e) => {
    const btns = /** @type {HTMLElement[]} */ (
      Array.from(menu.querySelectorAll('.selection-menu-btn'))
    ).filter((b) => !b.hidden);
    const idx = btns.indexOf(/** @type {HTMLElement | null} */ (document.activeElement));
    if (e.key === 'Escape') {
      menu.classList.remove('show');
    } else if (e.key === 'ArrowDown') {
      e.preventDefault();
      btns[(idx + 1 + btns.length) % btns.length].focus();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      btns[(idx - 1 + btns.length) % btns.length].focus();
    }
  });

  menu.querySelectorAll('.selection-menu-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const action = btn.getAttribute('data-action');
      const text = menu.dataset.selectedText;
      const anchor = menu.dataset.anchor || '';
      const ctx = { annId: menu.dataset.unhighlightId || '', absorbIds: [] };
      try {
        ctx.absorbIds = JSON.parse(menu.dataset.absorbIds || '[]');
      } catch (err) {
        ctx.absorbIds = [];
      }
      delete menu.dataset.contextmenuOpen;
      delete menu.dataset.unhighlightId;
      delete menu.dataset.absorbIds;
      await handleSelectionAction(action, text, anchor, ctx);
      menu.classList.remove('show');
      window.getSelection().removeAllRanges();
    });
  });
}

// The main process writes the clipboard: navigator.clipboard needs the
// clipboard-sanitized-write permission, which the app refuses along with every
// other web permission, so a refused write threw out of the menu handler.
async function copyText(text) {
  try {
    const res = await ipc.clipboardWriteText(text);
    return !!(res && res.success);
  } catch (e) {
    return false;
  }
}

// open-external refuses URLs over 2048 characters, so a long selection is cut
// (on whole characters) to what fits instead of opening nothing.
function urlWithQuery(base, text, max = 2048) {
  const chars = Array.from(text);
  let count = chars.length;
  let query = encodeURIComponent(text);
  while (count > 0 && base.length + query.length > max) {
    count = Math.floor(count * 0.9);
    query = encodeURIComponent(chars.slice(0, count).join(''));
  }
  return base + query;
}

async function openLink(url) {
  const res = await ipc.openExternal(url).catch(() => null);
  if (!res || !res.success) showToast('Could not open the link');
}

async function handleSelectionAction(action, text, anchor, ctx = {}) {
  if (!appState.currentBook) return;

  switch (action) {
    case 'copy':
      showToast((await copyText(text)) ? 'Copied to clipboard' : 'Copy failed');
      break;
    case 'highlight': {
      if (appState.pdfSelectionBlocked) {
        showToast('Highlighting is not available for PDFs');
        break;
      }
      // The new highlight covers these annotations entirely: absorb them so the
      // paint does not skip already-marked text (which left invisible leftovers)
      for (const id of ctx.absorbIds || []) {
        await ipc.dbDeleteAnnotation(id);
        appState.annotationsCache = appState.annotationsCache.filter((a) => a.id !== id);
        removeMarkById(id);
      }
      await ipc.dbAddAnnotation(appState.currentBook.id, text, 'highlight', anchor || '');
      await refreshAnnotationsCache();
      showToast('Text highlighted');
      break;
    }
    case 'unhighlight':
      if (!ctx.annId) {
        showToast('No highlight to remove here');
        break;
      }
      await unhighlightSelectionPortion(ctx.annId, anchor);
      break;
    case 'quote':
      if (appState.pdfSelectionBlocked) {
        showToast('Quotes are not available for PDFs');
        break;
      }
      // Quotes live in their own store and are not painted into the page text.
      await ipc.dbAddQuote(appState.currentBook.id, text, anchor || '');
      showToast('Quote saved to Quotes');
      break;
    case 'note':
      showModal(
        'Add Note',
        `
        <textarea class="modal-input" id="noteText" rows="4" placeholder="Write your note..." style="width:100%;resize:vertical;"></textarea>
      `,
        async () => {
          const note =
            /** @type {HTMLTextAreaElement | null} */ (document.getElementById('noteText'))
              ?.value || '';
          if (note.trim()) {
            await ipc.dbAddAnnotation(appState.currentBook.id, text, 'note', anchor || '', note);
            await refreshAnnotationsCache();
            showToast('Note saved');
          }
        }
      );
      break;
    case 'define': {
      const word = text.split(' ')[0];
      await openLink(urlWithQuery('https://dictionary.cambridge.org/dictionary/english/', word));
      break;
    }
    case 'translate':
      await openLink(urlWithQuery('https://translate.google.com/?sl=auto&tl=en&text=', text));
      break;
    case 'search':
      searchInBook(text);
      break;
    case 'share':
      showToast((await copyText(text)) ? 'Text copied for sharing' : 'Copy failed');
      break;
  }
}

// Remove exactly the selected portion from a highlight. When the selection
// covers the whole annotation it is deleted; otherwise the parts outside the
// selection stay highlighted as rebuilt annotations (notes stay on the first).
async function unhighlightSelectionPortion(annId, selAnchorRaw) {
  const ann = appState.annotationsCache.find((a) => a.id === annId);
  const layer = appState.readerTextLayer;
  if (!ann || !layer) {
    showToast('No highlight to remove here');
    return;
  }

  const signature = containerSignature(layer);
  const annRange = annotationFlatRange(layer, ann, signature);
  const sel = parseAnchor({ page_or_location: selAnchorRaw });

  // Both ranges must be offsets into this section's current text. If either
  // belongs elsewhere (the reader moved on after the menu opened), cutting
  // would rewrite the highlight with unrelated text, so leave it untouched.
  if (!annRange || (sel && !anchorMatchesSignature(sel, signature))) {
    showToast('The page changed; select the text again to remove the highlight');
    return;
  }

  const removeWhole = async () => {
    await ipc.dbDeleteAnnotation(annId);
    appState.annotationsCache = appState.annotationsCache.filter((a) => a.id !== annId);
    removeMarkById(annId);
    showToast('Highlight removed');
  };

  if (!sel) {
    await removeWhole();
    return;
  }
  if (sel.s <= annRange.s && sel.e >= annRange.e) {
    await removeWhole();
    return;
  }

  // Pieces of the original highlight that survive: left of the cut and right of it
  const pieces = [];
  if (sel.s > annRange.s) pieces.push({ s: annRange.s, e: Math.min(sel.s, annRange.e) });
  if (sel.e < annRange.e) pieces.push({ s: Math.max(sel.e, annRange.s), e: annRange.e });
  const kept = pieces.filter((p) => p.e > p.s);
  if (!kept.length) {
    await removeWhole();
    return;
  }

  // Serialize the surviving pieces against the current DOM before unwrapping the
  // old mark; flat offsets are unchanged by unwrapping, so the anchors stay valid.
  const rebuilt = [];
  kept.forEach((piece, i) => {
    const range = rangeFromFlatOffsets(layer, piece.s, piece.e);
    if (!range) return;
    const pieceText = range.toString();
    if (!pieceText.trim()) return;
    rebuilt.push({
      text: pieceText,
      anchor: serializeSelectionAnchor(range, layer),
      type: i === 0 ? ann.type : 'highlight',
      note: i === 0 ? ann.note || '' : ''
    });
  });

  await ipc.dbDeleteAnnotation(annId);
  appState.annotationsCache = appState.annotationsCache.filter((a) => a.id !== annId);
  removeMarkById(annId);

  for (const part of rebuilt) {
    const savedId = await ipc.dbAddAnnotation(
      appState.currentBook.id,
      part.text,
      part.type,
      part.anchor,
      part.note
    );
    appState.annotationsCache.push({
      id: savedId,
      book_id: appState.currentBook.id,
      text: part.text,
      type: part.type,
      page_or_location: part.anchor,
      note: part.note
    });
  }
  if (appState.readerTextLayer) applyAnnotations(appState.readerTextLayer);
  showToast(rebuilt.length ? 'Highlight trimmed' : 'Highlight removed');
}

export {
  getReaderDoc,
  getReaderWindow,
  isIframeReader,
  getReaderIframeOffset,
  toHostRect,
  getRangeAtPoint,
  bindSelectionListeners,
  onSelectionChange,
  onContextMenu,
  searchInBook,
  setupSelectionMenu,
  handleSelectionAction,
  unhighlightSelectionPortion
};
