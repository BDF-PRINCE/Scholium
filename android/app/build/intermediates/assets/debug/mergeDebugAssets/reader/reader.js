/* Scholium reader page for Android: EPUB through epub.js and every text format
 * in one WebView. Ports src/renderer/annotations-anchor.mjs, annotations.js,
 * selection.js, reader/epub.js, reader/text.js and reader/fonts.mjs; the
 * Kotlin side (WebReader.kt) owns the toolbar, the database and the selection
 * menu. Plain ES2017: Android 8 WebViews that never updated run Chrome 58, so
 * no optional chaining, nullish coalescing, object spread or bare catch. */
(function () {
  'use strict';

  var B = window.ScholiumBridge;
  var ORIGIN = location.origin + '/';
  var cfg = JSON.parse(B.config());

  var NAV_COOLDOWN_MS = 350;
  var STYLE_ID = 'scholium-theme';
  var SIZE_ATTR = 'data-scholium-font-size';

  var scroller = document.getElementById('scroller');
  var content = document.getElementById('content');
  var epubHost = document.getElementById('epub');

  var layer = null; // element annotations are painted in (readerTextLayer)
  var cache = []; // this book's annotations (annotationsCache)
  var applied = new Set(); // appliedAnnotationIds
  var rendition = null;
  var epubBook = null;
  var epubDocs = [];
  var navAt = 0;
  var userScrolled = false; // text readers: the reader moved by hand this session
  var suppressUntil = 0; // EPUB: a jump must not become the resume point
  var snapshot = null; // last non-empty selection; finishing the menu clears the live one
  var lastInside = null;
  var reportTimer = 0;

  // ===== Fonts (reader/fonts.mjs) =====
  var FONT_BASE = ORIGIN + 'reader/fonts/';
  var FACES = [
    ['Scholium Serif', 'literata-latin-400-normal.woff2', '400'],
    ['Scholium Serif', 'literata-latin-700-normal.woff2', '700'],
    ['Scholium Serif', 'literata-latin-400-italic.woff2', '400', 'italic'],
    ['Scholium Serif', 'literata-latin-700-italic.woff2', '700', 'italic'],
    ['Scholium Sans', 'inter-latin-400-normal.woff2', '400'],
    ['Scholium Sans', 'inter-latin-700-normal.woff2', '700'],
    ['Scholium Sans', 'inter-latin-400-italic.woff2', '400', 'italic'],
    ['Scholium Sans', 'inter-latin-700-italic.woff2', '700', 'italic'],
    ['Scholium Mono', 'jetbrains-mono-latin-400-normal.woff2', '400'],
    ['Scholium Mono', 'jetbrains-mono-latin-700-normal.woff2', '700'],
    ['Scholium Mono', 'jetbrains-mono-latin-400-italic.woff2', '400', 'italic'],
    ['Scholium Mono', 'jetbrains-mono-latin-700-italic.woff2', '700', 'italic'],
    ['Scholium Comic', 'comic-neue-latin-400-normal.woff2', '400'],
    ['Scholium Comic', 'comic-neue-latin-700-normal.woff2', '700'],
    ['Scholium Comic', 'comic-neue-latin-400-italic.woff2', '400', 'italic'],
    ['Scholium Comic', 'comic-neue-latin-700-italic.woff2', '700', 'italic'],
    ['Scholium Palatino', 'texgyrepagella-regular.woff2', '400'],
    ['Scholium Palatino', 'texgyrepagella-bold.woff2', '700'],
    ['Scholium Palatino', 'texgyrepagella-italic.woff2', '400', 'italic'],
    ['Scholium Palatino', 'texgyrepagella-bolditalic.woff2', '700', 'italic'],
    ['Scholium Print', 'caveat-latin-400-normal.woff2', '400'],
    ['Scholium Print', 'caveat-latin-700-normal.woff2', '700']
  ];

  var READER_FONTS = [
    {
      value: 'serif',
      stack: "'Scholium Serif', Georgia, 'Times New Roman', serif",
      legacy: [
        "Georgia, 'Times New Roman', serif",
        "Georgia, 'Times New Roman', 'Scholium Serif', serif"
      ]
    },
    {
      value: 'sans',
      stack: "'Scholium Sans', 'Segoe UI', Arial, sans-serif",
      legacy: ["'Segoe UI', Arial, sans-serif", "'Segoe UI', Arial, 'Scholium Sans', sans-serif"]
    },
    {
      value: 'mono',
      stack: "'Scholium Mono', 'Cascadia Mono', Consolas, monospace",
      legacy: [
        "'Cascadia Mono', Consolas, monospace",
        "'Cascadia Mono', Consolas, 'Scholium Mono', monospace"
      ]
    },
    {
      value: 'comic',
      stack: "'Scholium Comic', 'Comic Sans MS', 'Comic Neue', cursive",
      legacy: ["'Comic Sans MS', cursive", "'Comic Sans MS', 'Comic Neue', 'Scholium Comic', cursive"]
    },
    {
      value: 'palatino',
      stack: "'Scholium Palatino', 'Palatino Linotype', 'Book Antiqua', 'P052', serif",
      legacy: [
        "'Palatino Linotype', 'Book Antiqua', serif",
        "'Palatino Linotype', 'Book Antiqua', 'URW Palladio L', 'P052', 'Scholium Palatino', serif"
      ]
    },
    {
      value: 'print',
      stack: "'Scholium Print', 'Segoe Print', 'Bradley Hand', cursive",
      legacy: ["'Segoe Print', cursive", "'Segoe Print', 'Bradley Hand', 'Scholium Print', cursive"]
    }
  ];

  function resolveReaderFontStack(value) {
    var i;
    if (typeof value === 'string') {
      for (i = 0; i < READER_FONTS.length; i++) {
        var f = READER_FONTS[i];
        if (f.value === value || f.stack === value || f.legacy.indexOf(value) !== -1) return f.stack;
      }
    }
    return READER_FONTS[0].stack;
  }

  function readerFontFaceCss() {
    return FACES.map(function (face) {
      return (
        "@font-face{font-family:'" + face[0] + "';src:url('" + FONT_BASE + face[1] +
        "') format('woff2');font-weight:" + face[2] + ';font-style:' + (face[3] || 'normal') +
        ';font-display:swap}'
      );
    }).join('\n');
  }

  // ===== Theme =====
  function rgbOf(hex) {
    var m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
    if (!m) return [255, 255, 255];
    return [0, 2, 4].map(function (i) { return parseInt(m[1].slice(i, i + 2), 16); });
  }
  // color-mix(in srgb, X n%, transparent) needs Chrome 111: the same colour as rgba
  function rgba(hex, alpha) {
    var c = rgbOf(hex);
    return 'rgba(' + c[0] + ',' + c[1] + ',' + c[2] + ',' + alpha + ')';
  }
  function luminance(hex) {
    var c = rgbOf(hex);
    return (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;
  }

  var palette = {
    text: cfg.text,
    accent: cfg.accent,
    dark: luminance(cfg.bg) < 0.45,
    size: cfg.size,
    family: resolveReaderFontStack(cfg.family)
  };

  function applyRootStyle() {
    var r = document.documentElement.style;
    r.setProperty('--reader-text', palette.text);
    r.setProperty('--accent', palette.accent);
    r.setProperty('--search-hit', rgba(palette.accent, 0.4));
    r.setProperty('--reader-font-size', palette.size + 'px');
    r.setProperty('--reader-font-family', palette.family);
    r.setProperty('color-scheme', palette.dark ? 'dark' : 'light');
  }

  function installFontFaces() {
    var style = document.createElement('style');
    style.textContent = readerFontFaceCss();
    document.head.appendChild(style);
  }

  // ===== Anchors (annotations-anchor.mjs) =====
  function parseAnchor(ann) {
    var raw = ann && ann.page_or_location;
    if (!raw) return null;
    if (raw.charAt(0) !== '{') return null;
    try {
      var a = JSON.parse(raw);
      if (a && a.v === 1 && typeof a.s === 'number' && typeof a.e === 'number') return a;
    } catch (e) {
      /* not an anchor */
    }
    return null;
  }

  function getLegacyPrefix(ann) {
    var raw = (ann && ann.page_or_location) || '';
    return raw.charAt(0) === '{' ? '' : raw;
  }

  function flatOffsetFor(container, node, offset) {
    var doc = container.ownerDocument || document;
    var walker, acc, cur;
    if (node && node.nodeType === Node.TEXT_NODE && container.contains(node)) {
      walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      acc = 0;
      for (cur = walker.nextNode(); cur; cur = walker.nextNode()) {
        if (cur === node) return acc + Math.min(offset, (cur.nodeValue || '').length);
        acc += (cur.nodeValue || '').length;
      }
      return acc;
    }
    // A boundary between nodes sits after exactly the text nodes before it.
    var boundary = null;
    try {
      boundary = doc.createRange();
      boundary.setStart(node, offset);
    } catch (e) {
      boundary = null;
    }
    walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    acc = 0;
    for (cur = walker.nextNode(); cur; cur = walker.nextNode()) {
      if (boundary) {
        var position = -1;
        try {
          position = boundary.comparePoint(cur, 0);
        } catch (e) {
          boundary = null;
        }
        if (boundary && position >= 0) return acc;
      }
      acc += (cur.nodeValue || '').length;
    }
    return acc;
  }

  function getFlatSelectionRange(container, range) {
    var s = flatOffsetFor(container, range.startContainer, range.startOffset);
    var e = flatOffsetFor(container, range.endContainer, range.endOffset);
    return s <= e ? { s: s, e: e } : { s: e, e: s };
  }

  function collectTextNodes(container) {
    var doc = container.ownerDocument || document;
    var walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    var nodes = [];
    var acc = 0;
    var cur = walker.nextNode();
    while (cur) {
      var len = (cur.nodeValue || '').length;
      nodes.push({ node: cur, start: acc, end: acc + len });
      acc += len;
      cur = walker.nextNode();
    }
    return { nodes: nodes, length: acc, text: nodes.map(function (n) { return n.node.nodeValue; }).join('') };
  }

  function fingerprintOf(flat) {
    return flat.text.slice(0, 48) + '|' + flat.text.slice(-48);
  }

  function signatureOf(flat) {
    return { len: flat.length, f: fingerprintOf(flat) };
  }

  function containerSignature(container) {
    return signatureOf(collectTextNodes(container));
  }

  function anchorMatchesSignature(anchor, signature) {
    return !!anchor && !!signature && anchor.len === signature.len && anchor.f === signature.f;
  }

  function serializeAnchorPayload(range, container, extras) {
    if (!range || !container) return '';
    extras = extras || {};
    var flat = collectTextNodes(container);
    var r = getFlatSelectionRange(container, range);
    var s = r.s;
    var e = r.e;
    while (s < e && /\s/.test(flat.text[s])) s++;
    while (e > s && /\s/.test(flat.text[e - 1])) e--;
    return JSON.stringify({
      v: 1,
      s: s,
      e: e,
      len: flat.length,
      p: typeof extras.prefix === 'string' ? extras.prefix : '',
      c: typeof extras.cfi === 'string' ? extras.cfi : '',
      f: fingerprintOf(flat)
    });
  }

  function rangeFromAnchor(container, anchor) {
    var doc = container.ownerDocument || document;
    var flat = collectTextNodes(container);
    if (!anchorMatchesSignature(anchor, signatureOf(flat))) return null;
    if (anchor.s >= anchor.e || anchor.e > flat.length) return null;
    var startSeg = flat.nodes.find(function (n) { return n.start <= anchor.s && anchor.s < n.end; });
    var endSeg = flat.nodes.find(function (n) { return n.start < anchor.e && anchor.e <= n.end; });
    if (!startSeg || !endSeg) return null;
    var range = doc.createRange();
    range.setStart(startSeg.node, anchor.s - startSeg.start);
    range.setEnd(endSeg.node, anchor.e - endSeg.start);
    return range;
  }

  // ===== Annotation painting (annotations.js) =====
  function loadAnnotations() {
    try {
      var list = JSON.parse(B.getAnnotations());
      return Array.isArray(list) ? list : [];
    } catch (e) {
      return [];
    }
  }

  function refreshAnnotationsCache() {
    cache = loadAnnotations();
    if (layer) applyAnnotations(layer);
  }

  function applyAnnotations(container) {
    if (!container || !cache.length) return;
    cache.forEach(function (ann) {
      if (!ann.text || applied.has(ann.id)) return;
      if (wrapAnnotationAnchor(container, ann)) {
        applied.add(ann.id);
        return;
      }
      var prefix = getLegacyPrefix(ann);
      if (prefix && wrapAnnotationOccurrence(container, ann, prefix)) applied.add(ann.id);
    });
  }

  function epubContents() {
    try {
      var list = rendition && rendition.getContents ? rendition.getContents() : [];
      return list && list.length ? list[0] : null;
    } catch (e) {
      return null;
    }
  }

  function getReaderCfi(range) {
    try {
      var c = epubContents();
      if (!c || !range || typeof c.cfiFromRange !== 'function') return '';
      var cfi = c.cfiFromRange(range);
      return typeof cfi === 'string' ? cfi : '';
    } catch (e) {
      return '';
    }
  }

  function getSelectionPrefix(range) {
    try {
      var node = range.startContainer;
      if (!node || node.nodeType !== Node.TEXT_NODE) return '';
      var text = node.nodeValue || '';
      return text.slice(Math.max(0, range.startOffset - 28), range.startOffset);
    } catch (e) {
      return '';
    }
  }

  function serializeSelectionAnchor(range, container) {
    return serializeAnchorPayload(range, container, {
      prefix: getSelectionPrefix(range),
      cfi: getReaderCfi(range)
    });
  }

  function compactHighlightText(value) {
    return String(value || '').replace(/\s+/g, '');
  }

  function rangeFromCfi(ann) {
    var raw = ann && ann.page_or_location;
    if (!rendition || !raw || String(raw).charAt(0) !== '{') return null;
    var cfi = '';
    try {
      var parsed = JSON.parse(raw);
      if (parsed && typeof parsed.c === 'string') cfi = parsed.c;
    } catch (e) {
      return null;
    }
    if (!cfi) return null;
    var c = epubContents();
    if (!c || typeof c.range !== 'function') return null;
    try {
      var range = c.range(cfi);
      return range && range.startContainer && range.endContainer ? range : null;
    } catch (e) {
      return null;
    }
  }

  function wrapRangeWithMarks(container, range, ann) {
    var doc = container.ownerDocument || document;
    var walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    var segments = [];
    var node;
    while ((node = walker.nextNode())) {
      var len = (node.nodeValue || '').length;
      if (!len || !range.intersectsNode(node)) continue;
      if (node.parentElement && node.parentElement.closest('.highlight-mark')) continue;
      var nodeRange = doc.createRange();
      nodeRange.selectNodeContents(node);
      if (range.compareBoundaryPoints(Range.END_TO_START, nodeRange) >= 0) continue;
      if (range.compareBoundaryPoints(Range.START_TO_END, nodeRange) <= 0) continue;
      var from = node === range.startContainer ? range.startOffset : 0;
      var to = node === range.endContainer ? range.endOffset : len;
      var clampedFrom = Math.max(0, Math.min(from, len));
      var clampedTo = Math.max(clampedFrom, Math.min(to, len));
      if (clampedTo <= clampedFrom || !node.nodeValue.slice(clampedFrom, clampedTo).trim()) continue;
      segments.push({ node: node, from: clampedFrom, to: clampedTo });
    }
    if (!segments.length) return false;
    segments.forEach(function (seg, i) {
      var n = seg.node;
      var l = (n.nodeValue || '').length;
      var to = Math.min(l, seg.to);
      var from = Math.max(0, Math.min(seg.from, to));
      if (to < l) n.splitText(to);
      var target = from > 0 ? n.splitText(from) : n;
      var parent = target.parentNode;
      if (!parent) return;
      var mark = doc.createElement('mark');
      mark.className = ann.type === 'note' ? 'highlight-mark note-mark' : 'highlight-mark';
      mark.dataset.annId = ann.id;
      if (i === 0) mark.title = ann.note || '';
      parent.replaceChild(mark, target);
      mark.appendChild(target);
    });
    return true;
  }

  function wrapAnnotationAnchor(container, ann) {
    var wanted = compactHighlightText(ann.text);
    if (!wanted) return false;
    var anchor = parseAnchor(ann);
    var candidates = [];
    var fromCfi = rangeFromCfi(ann);
    if (fromCfi) candidates.push(fromCfi);
    if (anchor) {
      var fromAnchor = rangeFromAnchor(container, anchor);
      if (fromAnchor) candidates.push(fromAnchor);
    }
    for (var i = 0; i < candidates.length; i++) {
      if (compactHighlightText(candidates[i].toString()) !== wanted) continue;
      if (wrapRangeWithMarks(container, candidates[i], ann)) return true;
    }
    return false;
  }

  function wrapAnnotationOccurrence(container, ann, prefix) {
    var doc = container.ownerDocument || document;
    var walker = doc.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      if (node.parentElement && node.parentElement.closest('.highlight-mark')) continue;
      var idx = node.nodeValue.indexOf(ann.text);
      if (idx === -1) continue;
      if (prefix && node.nodeValue.slice(Math.max(0, idx - prefix.length), idx) !== prefix) continue;
      var mark = doc.createElement('mark');
      mark.className = ann.type === 'note' ? 'highlight-mark note-mark' : 'highlight-mark';
      mark.dataset.annId = ann.id;
      mark.title = ann.note || '';
      mark.textContent = ann.text;
      var range = doc.createRange();
      range.setStart(node, idx);
      range.setEnd(node, idx + ann.text.length);
      try {
        range.surroundContents(mark);
        return true;
      } catch (e) {
        /* spans element boundaries: skip safely */
      }
    }
    return false;
  }

  function marksOf(container, id) {
    try {
      return Array.prototype.slice.call(container.querySelectorAll('mark[data-ann-id="' + id + '"]'));
    } catch (e) {
      return [];
    }
  }

  function removeMarkById(id) {
    if (!layer || !id) return;
    marksOf(layer, id).forEach(function (m) {
      var parent = m.parentNode;
      if (!parent) return;
      while (m.firstChild) parent.insertBefore(m.firstChild, m);
      parent.removeChild(m);
      parent.normalize();
    });
    applied.delete(id);
  }

  function firstTextNode(el) {
    return (el.ownerDocument || document).createTreeWalker(el, NodeFilter.SHOW_TEXT).nextNode();
  }

  function lastTextNode(el) {
    var walker = (el.ownerDocument || document).createTreeWalker(el, NodeFilter.SHOW_TEXT);
    var node;
    var last = null;
    while ((node = walker.nextNode())) last = node;
    return last;
  }

  function annotationFlatRange(container, ann, signature) {
    if (!container || !ann) return null;
    var anchor = parseAnchor(ann);
    if (anchor && anchorMatchesSignature(anchor, signature || containerSignature(container))) {
      return { s: anchor.s, e: anchor.e };
    }
    var marks = marksOf(container, ann.id);
    if (!marks.length) return null;
    var first = firstTextNode(marks[0]);
    var last = lastTextNode(marks[marks.length - 1]);
    if (!first || !last) return null;
    var s = flatOffsetFor(container, first, 0);
    var e = flatOffsetFor(container, last, (last.nodeValue || '').length);
    return e > s ? { s: s, e: e } : null;
  }

  function rangeFromFlatOffsets(container, s, e) {
    var flat = collectTextNodes(container);
    if (s < 0 || e > flat.length || s >= e) return null;
    var startSeg = flat.nodes.find(function (n) { return n.start <= s && s < n.end; });
    var endSeg = flat.nodes.find(function (n) { return n.start < e && e <= n.end; });
    if (!startSeg || !endSeg) return null;
    var range = (container.ownerDocument || document).createRange();
    range.setStart(startSeg.node, s - startSeg.start);
    range.setEnd(endSeg.node, e - endSeg.start);
    return range;
  }

  // ===== Selection (selection.js; the menu itself is the Android action mode) =====
  function readerDoc() {
    return (layer && layer.ownerDocument) || document;
  }

  var boundDoc = null;
  function bindSelectionListeners() {
    var doc = readerDoc();
    if (!doc || doc === boundDoc) return;
    if (boundDoc) boundDoc.removeEventListener('selectionchange', onSelectionChange);
    boundDoc = doc;
    doc.addEventListener('selectionchange', onSelectionChange);
  }

  function liveSelection() {
    var doc = readerDoc();
    var sel = (doc.defaultView || window).getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed || !layer) return null;
    var text = sel.toString().trim();
    var range = sel.getRangeAt(0);
    if (!text || !range.intersectsNode(layer)) return null;
    return { range: range.cloneRange(), text: text };
  }

  // Which annotations the selection sits inside (Unhighlight) or fully covers
  // (absorbed by a new Highlight); only annotations of this section count.
  function selectionContext(range) {
    var annId = '';
    var absorbIds = [];
    if (layer && range) {
      var sel = getFlatSelectionRange(layer, range);
      var signature = containerSignature(layer);
      cache.forEach(function (ann) {
        var ar = annotationFlatRange(layer, ann, signature);
        if (!ar || ar.e <= ar.s) return;
        if (sel.s >= ar.s && sel.e <= ar.e) annId = ann.id;
        else if (ar.s >= sel.s && ar.e <= sel.e) absorbIds.push(ann.id);
      });
    }
    return { annId: annId, absorbIds: absorbIds };
  }

  var infoTimer = 0;
  function onSelectionChange() {
    var live = liveSelection();
    if (!live) return;
    snapshot = live;
    clearTimeout(infoTimer);
    infoTimer = setTimeout(function () {
      var inside = !!selectionContext(live.range).annId;
      if (inside !== lastInside) {
        lastInside = inside;
        B.selectionInfo(inside);
      }
    }, 120);
  }

  function clearSelection() {
    var sel = (readerDoc().defaultView || window).getSelection();
    if (sel) sel.removeAllRanges();
    snapshot = null;
  }

  function action(name) {
    var snap = liveSelection() || snapshot;
    if (!snap || !layer) {
      B.toast('Select some text first');
      return;
    }
    var anchor = serializeSelectionAnchor(snap.range, layer);
    var ctx = selectionContext(snap.range);
    clearSelection();
    handleSelectionAction(name, snap.text, anchor, ctx);
  }

  // open-external refuses URLs over 2048 characters: cut the query on whole characters
  function urlWithQuery(base, text, max) {
    max = max || 2048;
    var chars = Array.from(text);
    var count = chars.length;
    var query = encodeURIComponent(text);
    while (count > 0 && base.length + query.length > max) {
      count = Math.floor(count * 0.9);
      query = encodeURIComponent(chars.slice(0, count).join(''));
    }
    return base + query;
  }

  function dropFromCache(id) {
    cache = cache.filter(function (a) { return a.id !== id; });
  }

  function handleSelectionAction(name, text, anchor, ctx) {
    switch (name) {
      case 'copy':
        B.copy(text);
        break;
      case 'highlight':
        // Fully covered annotations are absorbed so the new mark paints cleanly
        ctx.absorbIds.forEach(function (id) {
          B.deleteAnnotation(id);
          dropFromCache(id);
          removeMarkById(id);
        });
        B.addAnnotation(text, 'highlight', anchor || '', '');
        refreshAnnotationsCache();
        B.toast('Text highlighted');
        break;
      case 'unhighlight':
        if (!ctx.annId) B.toast('No highlight to remove here');
        else unhighlightSelectionPortion(ctx.annId, anchor);
        break;
      case 'quote':
        B.addQuote(text, anchor || '');
        B.toast('Quote saved to Quotes');
        break;
      case 'note':
        B.requestNote(text, anchor || '');
        break;
      case 'define':
        B.openUrl(urlWithQuery('https://dictionary.cambridge.org/dictionary/english/', text.split(' ')[0]));
        break;
      case 'translate':
        B.openUrl(urlWithQuery('https://translate.google.com/?sl=auto&tl=en&text=', text));
        break;
      case 'search':
        searchInBook(text);
        break;
      case 'share':
        B.share(text);
        break;
    }
  }

  // Remove exactly the selected portion of a highlight; the parts outside the
  // selection stay as rebuilt annotations (a note stays on the first piece).
  function unhighlightSelectionPortion(annId, selAnchorRaw) {
    var ann = cache.find(function (a) { return a.id === annId; });
    if (!ann || !layer) {
      B.toast('No highlight to remove here');
      return;
    }
    var signature = containerSignature(layer);
    var annRange = annotationFlatRange(layer, ann, signature);
    var sel = parseAnchor({ page_or_location: selAnchorRaw });
    if (!annRange || (sel && !anchorMatchesSignature(sel, signature))) {
      B.toast('The page changed; select the text again to remove the highlight');
      return;
    }
    var removeWhole = function () {
      B.deleteAnnotation(annId);
      dropFromCache(annId);
      removeMarkById(annId);
      B.toast('Highlight removed');
    };
    if (!sel || (sel.s <= annRange.s && sel.e >= annRange.e)) {
      removeWhole();
      return;
    }
    var pieces = [];
    if (sel.s > annRange.s) pieces.push({ s: annRange.s, e: Math.min(sel.s, annRange.e) });
    if (sel.e < annRange.e) pieces.push({ s: Math.max(sel.e, annRange.s), e: annRange.e });
    var kept = pieces.filter(function (p) { return p.e > p.s; });
    if (!kept.length) {
      removeWhole();
      return;
    }
    // Serialize the surviving pieces before unwrapping: flat offsets do not move
    var rebuilt = [];
    kept.forEach(function (piece, i) {
      var range = rangeFromFlatOffsets(layer, piece.s, piece.e);
      if (!range) return;
      var pieceText = range.toString();
      if (!pieceText.trim()) return;
      rebuilt.push({
        text: pieceText,
        anchor: serializeSelectionAnchor(range, layer),
        type: i === 0 ? ann.type : 'highlight',
        note: i === 0 ? ann.note || '' : ''
      });
    });
    B.deleteAnnotation(annId);
    dropFromCache(annId);
    removeMarkById(annId);
    rebuilt.forEach(function (part) {
      var savedId = B.addAnnotation(part.text, part.type, part.anchor, part.note);
      cache.push({ id: savedId, text: part.text, type: part.type, page_or_location: part.anchor, note: part.note });
    });
    if (layer) applyAnnotations(layer);
    B.toast(rebuilt.length ? 'Highlight trimmed' : 'Highlight removed');
  }

  function searchInBook(needle) {
    var query = (needle || '').trim();
    if (!layer || !query) {
      B.toast('Nothing to search for');
      return;
    }
    var doc = layer.ownerDocument || document;
    var re = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    var hits = [];
    var walker = doc.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
    var node;
    while ((node = walker.nextNode())) {
      if (node.parentElement && node.parentElement.closest('.highlight-mark, .search-hit')) continue;
      var text = node.nodeValue || '';
      re.lastIndex = 0;
      var m;
      while ((m = re.exec(text)) !== null) {
        hits.push({ node: node, start: m.index, end: m.index + m[0].length });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
    if (!hits.length) {
      B.toast('"' + query + '" not found in this book');
      return;
    }
    // Wrapped from the last hit back: wrapping splits the text node
    var firstMark = null;
    for (var i = hits.length - 1; i >= 0; i--) {
      var h = hits[i];
      var range = doc.createRange();
      try {
        range.setStart(h.node, h.start);
        range.setEnd(h.node, h.end);
      } catch (e) {
        continue;
      }
      var mark = doc.createElement('mark');
      mark.className = 'search-hit';
      try {
        range.surroundContents(mark);
        firstMark = mark;
      } catch (e) {
        /* spans elements: skip */
      }
    }
    if (firstMark) {
      var target = firstMark;
      setTimeout(function () { target.scrollIntoView({ behavior: 'smooth', block: 'center' }); }, 0);
    }
    B.toast(hits.length === 1 ? '1 match highlighted' : hits.length + ' matches highlighted');
    setTimeout(function () {
      Array.prototype.forEach.call(doc.querySelectorAll('.search-hit'), function (mk) {
        var parent = mk.parentNode;
        if (!parent) return;
        parent.replaceChild(doc.createTextNode(mk.textContent), mk);
        parent.normalize();
      });
    }, 4000);
  }

  // ===== Jump to a saved note, highlight or quote (pages.js openNotesLocation) =====
  function findAnnotationTarget(ann) {
    if (!layer) return null;
    // The desktop looked for [data-annot-id], which no mark carries.
    var painted = ann.id ? marksOf(layer, ann.id)[0] : null;
    if (painted) return painted;
    var anchor = parseAnchor(ann);
    if (anchor) {
      var range = rangeFromAnchor(layer, anchor);
      if (range && range.startContainer && range.startContainer.parentElement) {
        return range.startContainer.parentElement;
      }
    }
    if (ann.text) {
      var doc = layer.ownerDocument || document;
      var prefix = getLegacyPrefix(ann);
      var walker = doc.createTreeWalker(layer, NodeFilter.SHOW_TEXT);
      var node;
      while ((node = walker.nextNode())) {
        var nodeText = node.nodeValue || '';
        var idx = nodeText.indexOf(ann.text);
        if (idx === -1) continue;
        if (prefix && nodeText.slice(Math.max(0, idx - prefix.length), idx) !== prefix) continue;
        return node.parentElement;
      }
    }
    return null;
  }

  function jumpAnnotation() {
    return { id: cfg.jumpId || '', text: cfg.jumpText || '', page_or_location: cfg.jump || '' };
  }

  function jumpToAnnotation() {
    if (layer) {
      applied.clear();
      applyAnnotations(layer);
    }
    var target = findAnnotationTarget(jumpAnnotation());
    if (!target) {
      B.toast('Saved location not found in this book');
      return;
    }
    target.scrollIntoView({ behavior: 'smooth', block: 'center' });
    target.classList.add('mark-flash');
    setTimeout(function () { target.classList.remove('mark-flash'); }, 5000);
  }

  // ===== Shared helpers =====
  function showEmpty(message) {
    epubHost.style.display = 'none';
    scroller.style.display = 'block';
    content.innerHTML =
      '<div class="empty-state"><div class="empty-state-text">' + escapeHTML(message) + '</div></div>';
  }

  function loadScripts(list) {
    return list.reduce(function (p, src) {
      return p.then(function () {
        return new Promise(function (resolve, reject) {
          var s = document.createElement('script');
          s.src = src;
          s.onload = resolve;
          s.onerror = function () { reject(new Error('Could not load ' + src)); };
          document.head.appendChild(s);
        });
      });
    }, Promise.resolve());
  }

  function fetchBytes(path) {
    return fetch(ORIGIN + path).then(function (r) {
      if (!r.ok) throw new Error(r.status === 404 ? 'the book file is missing' : 'could not read the book file');
      return r.arrayBuffer();
    });
  }

  // ===== EPUB (reader/epub.js) =====
  function baseFontSize(doc) {
    if (doc.__scholiumBaseSize) return Number(doc.__scholiumBaseSize);
    var view = doc.defaultView;
    var counts = new Map();
    Array.prototype.forEach.call(doc.body.querySelectorAll('p, li, blockquote, td, div, span'), function (el) {
      var text = el.textContent;
      if (!text || !text.trim()) return;
      if (el.querySelector('p, li, blockquote, td, div')) return;
      var size = parseFloat(view.getComputedStyle(el).fontSize) || 0;
      if (!size) return;
      counts.set(size, (counts.get(size) || 0) + 1);
    });
    var best = 0;
    var bestCount = 0;
    counts.forEach(function (count, size) {
      if (count > bestCount) {
        best = size;
        bestCount = count;
      }
    });
    if (!best) best = parseFloat(view.getComputedStyle(doc.body).fontSize) || 16;
    doc.__scholiumBaseSize = best;
    return best;
  }

  function scaleDocumentFonts(doc, targetPx) {
    if (!doc.body) return;
    var scale = targetPx / baseFontSize(doc);
    if (Math.abs(Number(doc.__scholiumScale || 0) - scale) < 0.001) return;
    var view = doc.defaultView;
    var elements = [];
    Array.prototype.forEach.call(doc.body.querySelectorAll('*'), function (el) {
      var text = el.textContent;
      if (!text || !text.trim()) return;
      if (el.tagName === 'IMG' || el.tagName === 'SVG' || el.tagName === 'svg') return;
      if (!el.getAttribute(SIZE_ATTR)) {
        el.setAttribute(SIZE_ATTR, String(parseFloat(view.getComputedStyle(el).fontSize) || 0));
      }
      var original = parseFloat(el.getAttribute(SIZE_ATTR)) || 0;
      if (original) elements.push([el, original]);
    });
    elements.forEach(function (pair) {
      pair[0].style.setProperty('font-size', (pair[1] * scale).toFixed(2) + 'px', 'important');
    });
    doc.__scholiumScale = scale;
  }

  // epub.js sections are separate documents: stamp each with the reading theme.
  function stampDocument(doc) {
    if (!doc || !doc.head || !doc.body) return;
    var family = palette.family;
    var textRule = palette.dark
      ? 'body, body p, body span, body li, body div, body blockquote, body td, body th,' +
        'body h1, body h2, body h3, body h4, body h5, body h6,' +
        'body strong, body em, body b, body i { color: ' + palette.text + ' !important; }' +
        'body a { color: ' + palette.accent + ' !important; }'
      : '';
    var css =
      readerFontFaceCss() +
      ':root { color-scheme: ' + (palette.dark ? 'dark' : 'light') + '; }' +
      'html, body { background: transparent !important; background-color: transparent !important; }' +
      'body { box-sizing: border-box !important; max-width: 760px !important; margin-left: auto !important;' +
      ' margin-right: auto !important; padding: 0 32px !important; color: ' + palette.text + ';' +
      ' font-family: ' + family + ' !important; overflow-wrap: break-word; }' +
      '@media (max-width: 600px) { body { padding: 0 18px !important; } }' +
      'body *:not(pre):not(code):not(kbd):not(samp):not(tt) { font-family: ' + family + ' !important; }' +
      'body img, body svg, body video { max-width: 100% !important; height: auto !important; }' +
      'mark.highlight-mark { background: #ffe066 !important; color: #1f1f1f !important; border: 0 !important;' +
      ' border-radius: 2px !important; padding: 0 2px !important; -webkit-box-decoration-break: clone;' +
      ' box-decoration-break: clone; }' +
      'mark.highlight-mark * { color: #1f1f1f !important; }' +
      'mark.note-mark { background: ' + rgba(palette.accent, 0.3) + ' !important; color: inherit !important;' +
      ' border-bottom: 2px dashed ' + palette.accent + ' !important; }' +
      // The app stylesheet never reached into the section frame, so search hits
      // and the jump flash were invisible in EPUBs on the desktop.
      'mark.search-hit { background: ' + rgba(palette.accent, 0.4) + ' !important; color: inherit !important;' +
      ' border-radius: 3px; padding: 0 1px; }' +
      '.mark-flash { box-shadow: 0 0 0 3px ' + palette.accent + ' !important; }' +
      textRule;
    var style = doc.getElementById(STYLE_ID);
    if (!style) {
      style = doc.createElement('style');
      style.id = STYLE_ID;
      doc.head.appendChild(style);
    }
    style.textContent = css;
    scaleDocumentFonts(doc, palette.size);
  }

  function refreshEpubTheme() {
    if (!rendition) return;
    var contents = [];
    try {
      contents = rendition.getContents() || [];
    } catch (e) {
      return;
    }
    contents.forEach(function (c) {
      if (c && c.document) stampDocument(c.document);
    });
  }

  function epubScroller(doc) {
    var frame = doc && doc.defaultView && doc.defaultView.frameElement;
    var view = frame && frame.parentElement;
    return (view && view.parentElement) || null;
  }

  function turnSection(direction) {
    if (!rendition) return;
    var now = Date.now();
    if (now - navAt < NAV_COOLDOWN_MS) return;
    navAt = now;
    var result = direction > 0 ? rendition.next() : rendition.prev();
    if (result && typeof result.catch === 'function') result.catch(function () {});
  }

  // Touch stand-in for the desktop's wheel at the section edges: a swipe that
  // starts and ends against the top or bottom edge turns the section. Chrome
  // runs no listener inside the sandboxed section frame, so the WebView reports
  // the touches instead (Reader.touchStart / Reader.touchEnd).
  var touchEdges = null;
  function sectionEdges() {
    var sc = rendition && layer ? epubScroller(layer.ownerDocument) : null;
    if (!sc) return null;
    return { top: sc.scrollTop <= 2, bottom: sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 2 };
  }
  function touchStart() {
    touchEdges = sectionEdges();
  }
  function touchEnd(dy) {
    var start = touchEdges;
    touchEdges = null;
    var at = sectionEdges();
    if (!start || !at) return;
    var sel = layer.ownerDocument.getSelection();
    if (sel && !sel.isCollapsed) return;
    if (dy > 80 && start.bottom && at.bottom) turnSection(1);
    else if (dy < -80 && start.top && at.top) turnSection(-1);
  }

  function locationPercent(loc) {
    var start = loc && loc.start;
    if (!start) return null;
    if (typeof start.percentage === 'number' && isFinite(start.percentage)) {
      return Math.max(0, Math.min(100, Math.round(start.percentage * 100)));
    }
    var spine = epubBook && epubBook.spine;
    var spineLength = spine && (spine.length || (spine.spineItems && spine.spineItems.length));
    if (typeof start.index === 'number' && spineLength) {
      return Math.max(0, Math.min(100, Math.round(((start.index + 1) / spineLength) * 100)));
    }
    return null;
  }

  function renderEpub() {
    return loadScripts(['jszip.min.js', 'epub.min.js'])
      .then(function () { return fetchBytes('book'); })
      .then(function (buffer) {
        scroller.style.display = 'none';
        epubHost.style.display = 'block';
        epubBook = ePub(buffer);
        rendition = epubBook.renderTo(epubHost, {
          width: '100%',
          height: '100%',
          flow: 'scrolled-doc',
          allowScriptedContent: false
        });

        rendition.on('rendered', function (section, view) {
          var fromView = view && view.document && view.document.body;
          var c = epubContents();
          var body = fromView || (c && c.document.body) || null;
          if (!body) return;
          var doc = body.ownerDocument;
          if (epubDocs.indexOf(doc) === -1) epubDocs.push(doc);
          stampDocument(doc);
          layer = body;
          applied.clear();
          applyAnnotations(body);
          bindSelectionListeners();
        });
        rendition.on('relocated', function (loc) {
          if (!loc || !loc.start || !loc.start.cfi) return;
          var pct = locationPercent(loc);
          B.relocated(Date.now() >= suppressUntil ? loc.start.cfi : '', pct === null ? -1 : pct);
        });

        var savedLoc = String(cfg.location || '');
        var isCfi = savedLoc && !/^(scroll:|pdf:|comic:)/.test(savedLoc);
        var anchor = cfg.jump ? parseAnchor({ page_or_location: cfg.jump }) : null;
        var fallback = function () { return isCfi ? rendition.display(savedLoc).catch(function () { return rendition.display(); }) : rendition.display(); };
        var show;
        if (anchor && anchor.c) {
          // EPUBs render one section at a time: open the saved CFI's section first
          suppressUntil = Date.now() + 1500;
          show = rendition.display(anchor.c).catch(fallback);
        } else {
          show = fallback();
        }
        show.then(
          function () { if (cfg.jump || cfg.jumpId) setTimeout(jumpToAnnotation, 350); },
          function (err) { showEmpty('This EPUB could not be displayed: ' + ((err && err.message) || 'unknown error')); }
        );

        // Real percentages once locations exist; spine-index percentages until then
        epubBook.ready
          .then(function () { return epubBook.locations.generate(1600); })
          .catch(function () {});
      });
  }

  // ===== Text formats (reader/text.js) =====
  function sniffDeclaredCharset(head) {
    var xml = head.match(/<\?xml[^>]*encoding=["']([^"']+)["']/i);
    if (xml) return xml[1];
    var meta = head.match(/<meta[^>]+charset=["']?([\w-]+)/i);
    if (meta) return meta[1];
    return null;
  }

  function decodeSmartBytes(bytes, declaredCharset) {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return new TextDecoder('utf-8').decode(bytes.subarray(3));
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes.subarray(2));
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      var swapped = new Uint8Array(bytes.length - 2);
      for (var i = 0; i < swapped.length - 1; i += 2) {
        swapped[i] = bytes[i + 3];
        swapped[i + 1] = bytes[i + 2];
      }
      return new TextDecoder('utf-16le').decode(swapped);
    }
    if (declaredCharset) {
      try {
        return new TextDecoder(declaredCharset).decode(bytes);
      } catch (e) {
        /* unknown label: fall through */
      }
    }
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    } catch (e) {
      /* not UTF-8 */
    }
    return new TextDecoder('windows-1252').decode(bytes);
  }

  function headOf(bytes) {
    return new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
  }

  function readTextSmart(bytes) {
    return decodeSmartBytes(bytes, sniffDeclaredCharset(headOf(bytes)));
  }

  function pre(text) {
    return '<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.8;">' + escapeHTML(text) + '</pre>';
  }

  function simpleMarkdownToHTML(text) {
    return escapeHTML(String(text == null ? '' : text))
      .replace(/^### (.*$)/gim, '<h3>$1</h3>')
      .replace(/^## (.*$)/gim, '<h2>$1</h2>')
      .replace(/^# (.*$)/gim, '<h1>$1</h1>')
      .replace(/\*\*(.*?)\*\*/gim, '<strong>$1</strong>')
      .replace(/\*(.*?)\*/gim, '<em>$1</em>')
      .replace(/\n/gim, '<br>');
  }

  // FictionBook as readable text (main.js fb2-get-text, cheerio replaced by DOMParser)
  function fb2Text(bytes) {
    var decoded = readTextSmart(bytes);
    var doc = new DOMParser().parseFromString(decoded, 'application/xml');
    if (doc.getElementsByTagName('parsererror').length) doc = new DOMParser().parseFromString(decoded, 'text/html');
    Array.prototype.slice.call(doc.querySelectorAll('description, stylesheet, binary')).forEach(function (el) {
      if (el.parentNode) el.parentNode.removeChild(el);
    });
    Array.prototype.forEach.call(
      doc.querySelectorAll('body, section, title, p, epigraph, cite, text-author, subtitle, poem, stanza, v'),
      function (el) { el.appendChild(doc.createTextNode('\n')); }
    );
    var root = doc.querySelector('FictionBook') || doc.documentElement;
    var text = (root && root.textContent) || '';
    return text.replace(/\n{3,}/g, '\n\n').replace(/[ \t]+/g, ' ').trim();
  }

  function styleTextContent(container) {
    container.style.lineHeight = '1.8';
    container.style.fontSize = 'var(--reader-font-size)';
    Array.prototype.forEach.call(container.querySelectorAll('img'), function (img) {
      img.style.maxWidth = '100%';
      img.style.height = 'auto';
    });
    layer = container;
    bindSelectionListeners();
  }

  function renderText() {
    var ext = cfg.ext;
    if (['mobi', 'azw3', 'azw'].indexOf(ext) !== -1) {
      return fetch(ORIGIN + 'content')
        .then(function (r) { return r.json(); })
        .then(function (result) {
          if (result.unsupported) {
            showEmpty(result.error || 'This book cannot be opened. Convert it to EPUB.');
          } else if (result.success) {
            content.innerHTML = result.html ? sanitizeBookHtml(result.html) : sanitizeAppHtml(pre(result.text));
            styleTextContent(content);
          } else {
            showEmpty('Failed to read ' + ext.toUpperCase() + ': ' + result.error);
          }
        });
    }
    return fetchBytes('book').then(function (buffer) {
      var bytes = new Uint8Array(buffer);
      var text;
      if (ext === 'hwp') {
        if (bytes[0] === 0xd0 && bytes[1] === 0xcf) {
          // HWP 3.x: binary OLE2 compound file, scanned for readable text runs
          text = decodeSmartBytes(bytes, null)
            .replace(/[^\x09\x0A\x0D\x20-\x7E -�]/g, ' ')
            .replace(/ {3,}/g, ' ')
            .trim();
        } else {
          text = readTextSmart(bytes);
          if (/<[a-z!/]/i.test(text.slice(0, 2000))) text = text.replace(/<[^>]+>/g, ' ');
        }
        content.innerHTML = pre(text);
      } else if (ext === 'fb2') {
        content.innerHTML = sanitizeAppHtml(pre(fb2Text(bytes)));
      } else if (ext === 'docx') {
        return loadScripts(['mammoth.browser.min.js'])
          .then(function () { return mammoth.convertToHtml({ arrayBuffer: buffer }); })
          .then(function (result) {
            content.innerHTML = sanitizeBookHtml(result.value);
            styleTextContent(content);
          });
      } else if (ext === 'txt') {
        content.innerHTML = sanitizeAppHtml(pre(readTextSmart(bytes)));
      } else if (ext === 'md') {
        content.innerHTML = sanitizeBookHtml(simpleMarkdownToHTML(readTextSmart(bytes)));
      } else if (['html', 'htm', 'xhtml', 'xml', 'mhtml'].indexOf(ext) !== -1) {
        // Sanitize before the detached parse: raw book HTML must never reach innerHTML
        var temp = document.createElement('div');
        temp.innerHTML = sanitizeBookHtml(readTextSmart(bytes));
        Array.prototype.slice.call(temp.querySelectorAll('script, style')).forEach(function (el) {
          el.parentNode.removeChild(el);
        });
        var body = temp.querySelector('body');
        content.innerHTML = sanitizeBookHtml(body ? body.innerHTML : temp.innerHTML);
      } else {
        content.innerHTML = pre(readTextSmart(bytes));
      }
      styleTextContent(content);
    });
  }

  // ===== Scroll position and progress (app.js) =====
  function scrollMax() {
    return scroller.scrollHeight - scroller.clientHeight;
  }

  function liveProgressPercent() {
    var max = scrollMax();
    if (max > 1) return Math.round(Math.max(0, Math.min(1, scroller.scrollTop / max)) * 100);
    // Rendered content that fits on screen with nothing to scroll = fully read
    if (layer && scroller.scrollHeight > 0 && scroller.scrollHeight <= scroller.clientHeight + 2) return 100;
    return null;
  }

  function currentLocation() {
    var max = scrollMax();
    if (max <= 1) return null;
    return 'scroll:' + (scroller.scrollTop / max).toFixed(4);
  }

  // Only real navigation moves the resume point; a jump to a note does not.
  function reportText() {
    var pct = liveProgressPercent();
    var loc = userScrolled ? currentLocation() : null;
    if (pct === null && !loc) return;
    B.relocated(loc || '', pct === null ? -1 : pct);
  }

  function scheduleReport() {
    if (reportTimer) return;
    reportTimer = setTimeout(function () {
      reportTimer = 0;
      reportText();
    }, 250);
  }

  function restorePosition() {
    var loc = String(cfg.location || '');
    if (loc.indexOf('scroll:') !== 0) return;
    var attempt = function () {
      var frac = parseFloat(loc.slice(7));
      var max = scrollMax();
      if (isFinite(frac) && frac > 0 && max > 1) scroller.scrollTop = frac * max;
    };
    requestAnimationFrame(attempt);
    // Images grow after the first paint: re-anchor once unless the reader moved
    setTimeout(function () { if (!userScrolled) attempt(); }, 700);
  }

  function afterTextRender() {
    var markIntent = function () { if (layer) userScrolled = true; };
    ['touchstart', 'wheel', 'keydown', 'pointerdown'].forEach(function (type) {
      document.addEventListener(type, markIntent, { passive: true, capture: true });
    });
    scroller.addEventListener('scroll', scheduleReport, { passive: true });
    refreshAnnotationsCache();
    if (cfg.jump || cfg.jumpId) setTimeout(jumpToAnnotation, 450);
    else restorePosition();
    setTimeout(reportText, 900);
  }

  // ===== Entry points for WebReader.kt =====
  window.Reader = {
    action: action,
    // Called by the WebView when its selection menu opens or the selection moves:
    // selectionchange never fires inside the sandboxed EPUB frame
    probe: onSelectionChange,
    touchStart: touchStart,
    touchEnd: touchEnd,
    turn: turnSection,
    reloadAnnotations: refreshAnnotationsCache,
    setTypography: function (size, family) {
      palette.size = size;
      palette.family = resolveReaderFontStack(family);
      applyRootStyle();
      refreshEpubTheme();
    }
  };

  applyRootStyle();
  installFontFaces();
  cache = loadAnnotations();
  var started = cfg.format === 'epub' ? renderEpub() : renderText().then(afterTextRender);
  started.catch(function (e) {
    showEmpty((cfg.format === 'epub' ? 'Failed to render EPUB: ' : 'Failed to render file: ') + ((e && e.message) || 'unknown error'));
  });
})();
