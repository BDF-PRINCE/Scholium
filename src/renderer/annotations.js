/* Annotation painting, anchors and flat text offsets.
 * Shared by the reader, the selection menu and the notes pages. */
import { ipc } from './ipc.js';
import { appState } from './state.js';
import { getRendition } from './reader/epub.js';
import {
  parseAnchor,
  getLegacyPrefix,
  flatOffsetFor,
  serializeSelectionAnchor as serializeAnchorPayload,
  rangeFromAnchor,
  containerSignature,
  anchorMatchesSignature
} from './annotations-anchor.mjs';

// ===== Annotations: in-memory cache + apply to visible text layer =====
async function refreshAnnotationsCache() {
  if (!appState.currentBook) return;
  appState.annotationsCache = await ipc.dbGetAnnotations(appState.currentBook.id);
  if (appState.readerTextLayer) applyAnnotations(appState.readerTextLayer);
}

function applyAnnotations(container) {
  if (!container || !appState.annotationsCache.length) return;
  for (const ann of appState.annotationsCache) {
    if (!ann.text || appState.appliedAnnotationIds.has(ann.id)) continue;
    // page_or_location holds a serialized DOM anchor (flat text offsets captured
    // at selection time) so only the exact selected range is painted. Legacy rows
    // store a bare context prefix and fall back to prefix-anchored matching.
    if (wrapAnnotationAnchor(container, ann)) {
      appState.appliedAnnotationIds.add(ann.id);
      continue;
    }
    const prefix = getLegacyPrefix(ann);
    if (prefix && wrapAnnotationOccurrence(container, ann, prefix))
      appState.appliedAnnotationIds.add(ann.id);
  }
}

// page_or_location is either a v1 JSON DOM anchor or a legacy raw prefix string.

// Map a (node, offset) boundary to its character offset within the container's
// full text stream. Text already inside highlight marks still counts, so the
// offsets stay stable after other annotations have been painted.

// Best-effort EPUB CFI for the current selection. Returns '' when epub.js cannot
// produce one, so anchors stay usable for the other formats.
function getReaderCfi(range) {
  try {
    const view = getRendition();
    if (!view || !range) return '';
    const contents = view.getContents && view.getContents();
    const c = contents && contents[0];
    if (!c || typeof c.cfiFromRange !== 'function') return '';
    const cfi = c.cfiFromRange(range);
    return typeof cfi === 'string' ? cfi : '';
  } catch (e) {
    return '';
  }
}

// Serialize the live selection with the epub CFI/prefix this reader can supply.
function serializeSelectionAnchor(range, container) {
  return serializeAnchorPayload(range, container, {
    prefix: getSelectionPrefix(range),
    cfi: getReaderCfi(range)
  });
}

// Compare stored selection text with a live range ignoring block-boundary
// whitespace: Range.toString() keeps indentation that Selection.toString()
// does not, and some EPUBs put no whitespace between blocks at all.
function compactHighlightText(value) {
  return String(value || '').replace(/\s+/g, '');
}

// Resolve the CFI stored with an EPUB annotation to a live Range. The CFI is
// exact, so it keeps working when a selection spans several text nodes or
// block elements, where flat offsets can drift.
function rangeFromCfi(ann) {
  const view = getRendition();
  const raw = ann && ann.page_or_location;
  if (!view || !raw || String(raw).charAt(0) !== '{') return null;
  let cfi = '';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.c === 'string') cfi = parsed.c;
  } catch (e) {
    return null;
  }
  if (!cfi) return null;
  const contents = view.getContents && view.getContents();
  const content = contents && contents[0];
  if (!content || typeof content.range !== 'function') return null;
  try {
    const range = content.range(cfi);
    return range && range.startContainer && range.endContainer ? range : null;
  } catch (e) {
    return null;
  }
}

// Wrap every text-node slice of `range` in a mark. Splitting in place keeps
// boundaries correct for selections that span inline elements or paragraphs,
// and indentation between blocks is left unmarked.
function wrapRangeWithMarks(container, range, ann) {
  const doc = container.ownerDocument || document;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const segments = [];
  let node;
  while ((node = walker.nextNode())) {
    const len = (node.nodeValue || '').length;
    if (!len || !range.intersectsNode(node)) continue;
    if (node.parentElement && node.parentElement.closest('.highlight-mark')) continue;
    const nodeRange = doc.createRange();
    nodeRange.selectNodeContents(node);
    // Skip nodes that sit entirely before or after the annotation.
    // compareBoundaryPoints names this range's boundary first: END_TO_START is
    // this.start vs other.end, START_TO_END is this.end vs other.start.
    if (range.compareBoundaryPoints(Range.END_TO_START, nodeRange) >= 0) continue;
    if (range.compareBoundaryPoints(Range.START_TO_END, nodeRange) <= 0) continue;
    const from = node === range.startContainer ? range.startOffset : 0;
    const to = node === range.endContainer ? range.endOffset : len;
    const clampedFrom = Math.max(0, Math.min(from, len));
    const clampedTo = Math.max(clampedFrom, Math.min(to, len));
    if (clampedTo <= clampedFrom || !node.nodeValue.slice(clampedFrom, clampedTo).trim()) continue;
    segments.push({ node, from: clampedFrom, to: clampedTo });
  }
  if (!segments.length) return false;

  // Split each intersecting text node in place and wrap the middle slice. Working
  // from offsets (not nextSibling) keeps boundaries correct when a selection ends
  // exactly at a node edge or spans inline elements.
  segments.forEach((seg, i) => {
    const node = seg.node;
    const len = (node.nodeValue || '').length;
    const to = Math.min(len, seg.to);
    const from = Math.max(0, Math.min(seg.from, to));
    if (to < len) node.splitText(to);
    // splitText keeps the head on the original node and returns the tail, so the
    // tail is the [from, to) slice we want to wrap.
    const target = from > 0 ? node.splitText(from) : node;
    const parent = target.parentNode;
    if (!parent) return;
    const mark = doc.createElement('mark');
    mark.className = ann.type === 'note' ? 'highlight-mark note-mark' : 'highlight-mark';
    mark.dataset.annId = ann.id;
    if (i === 0) mark.title = ann.note || '';
    parent.replaceChild(mark, target);
    mark.appendChild(target);
  });
  return true;
}

// Wrap exactly the anchored selection. Prefer the stored CFI (exact, and stable
// across inline/paragraph boundaries); fall back to the flat offsets used by
// text and comic readers.
function wrapAnnotationAnchor(container, ann) {
  const wanted = compactHighlightText(ann.text);
  if (!wanted) return false;

  const anchor = parseAnchor(ann);
  const candidates = [];
  const fromCfi = rangeFromCfi(ann);
  if (fromCfi) candidates.push(fromCfi);
  if (anchor) {
    const fromAnchor = rangeFromAnchor(container, anchor);
    if (fromAnchor) candidates.push(fromAnchor);
  }

  for (const range of candidates) {
    if (compactHighlightText(range.toString()) !== wanted) continue;
    if (wrapRangeWithMarks(container, range, ann)) return true;
  }
  return false;
}

function wrapAnnotationOccurrence(container, ann, prefix) {
  const doc = container.ownerDocument || document;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (node.parentElement && node.parentElement.closest('.highlight-mark')) continue;
    const idx = node.nodeValue.indexOf(ann.text);
    if (idx === -1) continue;
    // Anchor uniqueness on the exact preceding context when one was captured.
    if (prefix && node.nodeValue.slice(Math.max(0, idx - prefix.length), idx) !== prefix) continue;
    const mark = doc.createElement('mark');
    mark.className = ann.type === 'note' ? 'highlight-mark note-mark' : 'highlight-mark';
    mark.dataset.annId = ann.id;
    mark.title = ann.note || '';
    mark.textContent = ann.text;
    const range = doc.createRange();
    range.setStart(node, idx);
    range.setEnd(node, idx + ann.text.length);
    try {
      range.surroundContents(mark);
      return true;
    } catch (e) {
      /* annotation spans across element boundaries: skip safely */
    }
  }
  return false;
}

// Unwrap every painted mark for an annotation (multi-segment selections produce
// one mark per segment) so a removed highlight disappears immediately.
function removeMarkById(id) {
  const layer = appState.readerTextLayer;
  if (!layer || !id) return;
  let marks = [];
  try {
    marks = Array.from(layer.querySelectorAll(`mark[data-ann-id="${id}"]`));
  } catch (e) {
    /* invalid selector content: nothing to unwrap */
  }
  marks.forEach((m) => {
    const parent = m.parentNode;
    if (!parent) return;
    while (m.firstChild) parent.insertBefore(m.firstChild, m);
    parent.removeChild(m);
    parent.normalize();
  });
  appState.appliedAnnotationIds.delete(id);
}

// Captures the ~28 chars that precede a selection so an annotation can be
// re-anchored to the exact occurrence (not every match in the book).
function getSelectionPrefix(range) {
  try {
    const node = range.startContainer;
    if (!node || node.nodeType !== Node.TEXT_NODE) return '';
    const text = node.nodeValue || '';
    const start = Math.max(0, range.startOffset - 28);
    return text.slice(start, range.startOffset);
  } catch (e) {
    return '';
  }
}

// Flat [s, e) range of an annotation in the container text stream. The stored
// anchor is used only when it was captured in this container (same text length
// and fingerprint); offsets from another EPUB chapter would point at unrelated
// text here. Otherwise the union of the marks painted in this container is used
// (legacy rows, and EPUB marks painted from their CFI). Null means the
// annotation is not in this container. Pass `signature` (containerSignature)
// when checking many annotations against one container.
function annotationFlatRange(container, ann, signature) {
  if (!container || !ann) return null;
  const anchor = parseAnchor(ann);
  if (anchor && anchorMatchesSignature(anchor, signature || containerSignature(container))) {
    return { s: anchor.s, e: anchor.e };
  }
  let marks = [];
  try {
    marks = Array.from(container.querySelectorAll(`mark[data-ann-id="${ann.id}"]`));
  } catch (e) {
    return null;
  }
  if (!marks.length) return null;
  const first = firstTextNode(marks[0]);
  const last = lastTextNode(marks[marks.length - 1]);
  if (!first || !last) return null;
  const s = flatOffsetFor(container, first, 0);
  const e = flatOffsetFor(container, last, (last.nodeValue || '').length);
  return e > s ? { s, e } : null;
}

function firstTextNode(el) {
  const doc = el.ownerDocument || document;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  return walker.nextNode();
}

function lastTextNode(el) {
  const doc = el.ownerDocument || document;
  const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node,
    last = null;
  while ((node = walker.nextNode())) last = node;
  return last;
}

// Resolve absolute text offsets in the container back to a live Range. Unlike
// rangeFromAnchor this skips fingerprint checks; callers hold offsets that are
// valid by construction for the current DOM.
function rangeFromFlatOffsets(container, s, e) {
  const doc = container.ownerDocument || document;
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes = [];
  let acc = 0;
  let cur = walker.nextNode();
  while (cur) {
    const len = (cur.nodeValue || '').length;
    nodes.push({ node: cur, start: acc, end: acc + len });
    acc += len;
    cur = walker.nextNode();
  }
  if (s < 0 || e > acc || s >= e) return null;
  const startSeg = nodes.find((n) => n.start <= s && s < n.end);
  const endSeg = nodes.find((n) => n.start < e && e <= n.end);
  if (!startSeg || !endSeg) return null;
  const range = doc.createRange();
  range.setStart(startSeg.node, s - startSeg.start);
  range.setEnd(endSeg.node, e - endSeg.start);
  return range;
}

export {
  refreshAnnotationsCache,
  applyAnnotations,
  getSelectionPrefix,
  getReaderCfi,
  serializeSelectionAnchor,
  compactHighlightText,
  rangeFromCfi,
  wrapRangeWithMarks,
  wrapAnnotationAnchor,
  wrapAnnotationOccurrence,
  removeMarkById,
  annotationFlatRange,
  firstTextNode,
  lastTextNode,
  rangeFromFlatOffsets
};
