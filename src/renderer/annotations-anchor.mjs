/* Pure DOM anchor helpers for annotations.
 *
 * An annotation is stored as a flat offset range over the reader container's
 * text stream, plus a cheap fingerprint of that stream so an anchor is never
 * replayed against a different section. Nothing here knows about the app,
 * epubs, the database or decorators; callers pass the live DOM and (when they
 * have one) the EPUB CFI/prefix to keep alongside the offsets.
 */

/** page_or_location is either a v1 JSON DOM anchor or a legacy raw prefix. */
export function parseAnchor(ann) {
  const raw = ann && ann.page_or_location;
  if (!raw) return null;
  if (raw.charAt(0) !== '{') return null;
  try {
    const a = JSON.parse(raw);
    if (a && a.v === 1 && typeof a.s === 'number' && typeof a.e === 'number') return a;
  } catch (e) {
    /* not an anchor */
  }
  return null;
}

export function getLegacyPrefix(ann) {
  const raw = (ann && ann.page_or_location) || '';
  return raw.charAt(0) === '{' ? '' : raw;
}

// Map a (node, offset) boundary to its character offset within the container's
// full text stream. Text already inside highlight marks still counts, so the
// offsets stay stable after other annotations have been painted.
export function flatOffsetFor(container, node, offset) {
  const doc = container.ownerDocument || document;
  if (node && node.nodeType === Node.TEXT_NODE && container.contains(node)) {
    const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    let acc = 0;
    for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      if (cur === node) return acc + Math.min(offset, (cur.nodeValue || '').length);
      acc += (cur.nodeValue || '').length;
    }
    return acc;
  }
  // A boundary between nodes (an element container, as a triple-click or a
  // drag that ends in padding produces, or a point outside the container)
  // sits after exactly the text nodes that precede it in document order.
  // Treating it as "not found" used to return the container's full length,
  // which stretched the anchor over the rest of the section.
  let boundary = null;
  try {
    boundary = doc.createRange();
    boundary.setStart(node, offset);
  } catch (e) {
    boundary = null;
  }
  const walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  let acc = 0;
  for (let cur = walker.nextNode(); cur; cur = walker.nextNode()) {
    if (boundary) {
      let position = -1;
      try {
        position = boundary.comparePoint(cur, 0);
      } catch (e) {
        boundary = null; // unrelated tree: keep the old end-of-container result
      }
      if (boundary && position >= 0) return acc;
    }
    acc += (cur.nodeValue || '').length;
  }
  return acc;
}

export function getFlatSelectionRange(container, range) {
  const s = flatOffsetFor(container, range.startContainer, range.startOffset);
  const e = flatOffsetFor(container, range.endContainer, range.endOffset);
  return s <= e ? { s, e } : { s: e, e: s };
}

// Flatten a container's text nodes into one coordinate space. Anchors store
// offsets into this string, and the same node list is used to paint them back.
function collectTextNodes(container) {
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
  return { nodes, length: acc, text: nodes.map((n) => n.node.nodeValue).join('') };
}

function fingerprintOf(flat) {
  return flat.text.slice(0, 48) + '|' + flat.text.slice(-48);
}

function signatureOf(flat) {
  return { len: flat.length, f: fingerprintOf(flat) };
}

/** Text length and fingerprint of a container: what an anchor captured in it
 * carries. Compute it once and pass it to anchorMatchesSignature when checking
 * many annotations against the same container, so its text is walked once. */
export function containerSignature(container) {
  return signatureOf(collectTextNodes(container));
}

/** Stored offsets mean something only in the container they were captured in.
 * EPUB renders one section per document, so an anchor from another chapter (or
 * from text that has changed since) must never be read against this one. */
export function anchorMatchesSignature(anchor, signature) {
  return !!anchor && !!signature && anchor.len === signature.len && anchor.f === signature.f;
}

// Serialize the live selection as a DOM anchor (offsets into the container text
// stream) plus a cheap section fingerprint so anchors from a different section
// are not replayed against the wrong content. `prefix` and `cfi` are optional
// extras supplied by the caller (epub.js can resolve the latter exactly).
export function serializeSelectionAnchor(range, container, extras = {}) {
  if (!range || !container) return '';
  const flat = collectTextNodes(container);
  let { s, e } = getFlatSelectionRange(container, range);
  // Selection.toString() trims and normalises whitespace, while the raw range
  // still covers indentation between block elements. Trim the anchor to the
  // actual words so the same range can be found again.
  while (s < e && /\s/.test(flat.text[s])) s++;
  while (e > s && /\s/.test(flat.text[e - 1])) e--;
  return JSON.stringify({
    v: 1,
    s,
    e,
    len: flat.length,
    p: typeof extras.prefix === 'string' ? extras.prefix : '',
    c: typeof extras.cfi === 'string' ? extras.cfi : '',
    f: fingerprintOf(flat)
  });
}

// Resolve a stored anchor to a live Range, or null when it does not belong to
// this container (wrong section / changed text).
export function rangeFromAnchor(container, anchor) {
  const doc = container.ownerDocument || document;
  const flat = collectTextNodes(container);
  if (!anchorMatchesSignature(anchor, signatureOf(flat))) return null;
  if (anchor.s >= anchor.e || anchor.e > flat.length) return null;

  const startSeg = flat.nodes.find((n) => n.start <= anchor.s && anchor.s < n.end);
  const endSeg = flat.nodes.find((n) => n.start < anchor.e && anchor.e <= n.end);
  if (!startSeg || !endSeg) return null;

  const range = doc.createRange();
  range.setStart(startSeg.node, anchor.s - startSeg.start);
  range.setEnd(endSeg.node, anchor.e - endSeg.start);
  return range;
}
