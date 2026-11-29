/* Reader typography and chunked layout.
 * Chunking keeps font changes scoped to what is on screen. */
import { appState } from './state.js';
import { refreshEpubTheme, hasRendition } from './reader/epub.js';
import {
  READER_FONTS,
  DEFAULT_READER_FONT,
  ensureReaderFontFaces,
  readerFontKey,
  resolveReaderFontStack
} from './reader/fonts.mjs';

// The bundled reader faces are installed with the app stylesheet so the
// Settings preview and the reading surface resolve the same font files.
ensureReaderFontFaces();

// ===== Reader typography (size persisted per book format) =====
const READER_SIZE_MIN = 12;
const READER_SIZE_MAX = 48;

function clampReaderSize(px) {
  return Math.min(READER_SIZE_MAX, Math.max(READER_SIZE_MIN, px));
}

function applyReaderFontSize(px, labelEl) {
  appState.currentReaderFontSize = px;
  document.documentElement.style.setProperty('--reader-font-size', px + 'px');
  if (labelEl) labelEl.textContent = px + 'px';
  // Only the visible chunk window is re-rendered now; the rest is refreshed as
  // the reader scrolls near it.
  refreshReaderChunkTypography();
  refreshEpubTheme();
}

function currentReaderFontFamily() {
  return (
    (appState.currentBook && appState.currentBook._readerFontFamily) || DEFAULT_READER_FONT.stack
  );
}

// ===== Reader font family (overrides EPUB/HTML inline fonts via CSS variable) =====
// READER_FONTS lives in reader/fonts.mjs: each entry keeps a stable setting key,
// the platform-first CSS stack and the legacy stacks from older versions.

function applyReaderFontFamily(value) {
  const stack = resolveReaderFontStack(value);
  document.documentElement.style.setProperty('--reader-font-family', stack);
  if (appState.currentBook) appState.currentBook._readerFontFamily = stack;
  refreshReaderChunkTypography();
  refreshEpubTheme();
}

// ===== Chunked reader typography (non-image formats) =====
// Setting --reader-font-size on :root re-resolves font-size for the whole book
// and forces one full reflow. Instead, rendered text is split into section-level
// chunks that each carry their own font custom properties, so a font change only
// re-resolves typography in the chunks we touch: the visible window plus
// READER_CHUNK_WINDOW on either side. Chunks outside that window keep their
// previous values and are refreshed as the reader scrolls near them.
const READER_CHUNK_WINDOW = 3;
const READER_CHUNK_GROUP = 4;
const READER_CHUNK_PREFETCH = '250% 0px';

function isChunkableFormat(format) {
  return (
    format === 'epub' ||
    format === 'text' ||
    format === 'md' ||
    format === 'html' ||
    format === 'htm' ||
    format === 'xhtml'
  );
}

function teardownChunking() {
  if (appState.readerChunkObserver) {
    appState.readerChunkObserver.disconnect();
    appState.readerChunkObserver = null;
  }
  appState.readerChunks = [];
}

// Write the current typography onto a single chunk. Writes are guarded so an
// unchanged value never dirties layout.
function applyChunkFont(chunk) {
  if (!chunk || !chunk.style) return;
  const size = appState.currentReaderFontSize + 'px';
  const family = currentReaderFontFamily();
  if (chunk.style.getPropertyValue('--chunk-font-size') !== size) {
    chunk.style.setProperty('--chunk-font-size', size);
  }
  if (chunk.style.getPropertyValue('--chunk-font-family') !== family) {
    chunk.style.setProperty('--chunk-font-family', family);
  }
  if (chunk.getAttribute('data-font-stale') !== null) chunk.removeAttribute('data-font-stale');
}

// Mark every chunk as needing the current typography, then immediately bring the
// visible window up to date. The stale ones are updated by the observer on scroll.
function refreshReaderChunkTypography() {
  if (!appState.readerChunks.length) return;
  appState.readerChunks.forEach((c) => c.setAttribute('data-font-stale', '1'));
  applyVisibleChunkTypography();
}

// Re-render every chunk the reader is currently showing, plus
// READER_CHUNK_WINDOW on either side. Covering the whole visible range (rather
// than one active chunk) is what keeps visible text from ever flashing stale
// typography, while still avoiding a whole-book reflow.
function applyVisibleChunkTypography() {
  if (!appState.readerChunks.length) return;
  const scroller = document.getElementById('readerContent');
  if (!scroller) {
    appState.readerChunks.forEach(applyChunkFont);
    return;
  }
  // Compare against the scroller's own box: the reader column is inset by the
  // toolbar and sidebar, so a raw clientHeight comparison misplaces the window.
  const sRect = scroller.getBoundingClientRect();
  let first = -1;
  let last = -1;
  for (let i = 0; i < appState.readerChunks.length; i++) {
    const r = appState.readerChunks[i].getBoundingClientRect();
    if (r.bottom >= sRect.top && r.top <= sRect.bottom) {
      if (first === -1) first = i;
      last = i;
    }
  }
  if (first === -1) {
    first = 0;
    last = 0;
  }
  const from = Math.max(0, first - READER_CHUNK_WINDOW);
  const to = Math.min(appState.readerChunks.length - 1, last + READER_CHUNK_WINDOW);
  for (let i = from; i <= to; i++) applyChunkFont(appState.readerChunks[i]);
}

// Split rendered reader content into chunks that can be re-styled independently.
function chunkReaderContent(container, format) {
  if (
    !container ||
    !isChunkableFormat(format || (appState.currentBook && appState.currentBook.format))
  )
    return;
  if (container.dataset.chunked === '1') return;
  // epub.js (paginated) renders into its own iframe, one page at a time.
  if (hasRendition()) return;
  teardownChunking();

  // Prefer the renderer's own top-level section elements (EPUB chapter divs,
  // MD/HTML block children). Fall back to slicing a single <pre> (TXT/FB2).
  let sections = Array.from(container.children);
  if (sections.length === 1 && sections[0].tagName === 'PRE') {
    sections = splitPreIntoChunks(sections[0]);
  } else if (sections.length > 1) {
    sections = groupIntoChunks(sections, container);
  }

  if (!sections.length) return;
  sections.forEach((sec) => {
    if (!sec.classList.contains('reader-chunk')) sec.classList.add('reader-chunk');
  });
  container.dataset.chunked = '1';
  appState.readerChunks = sections;

  // Initial paint: every chunk gets the current typography so the book opens
  // fully styled. Only later changes are scoped to the window.
  appState.readerChunks.forEach(applyChunkFont);

  if (typeof IntersectionObserver !== 'undefined') {
    const scroller = container;
    appState.readerChunkObserver = new IntersectionObserver(
      (entries) => {
        entries.forEach((entry) => {
          if (entry.isIntersecting && entry.target.getAttribute('data-font-stale') !== null) {
            applyChunkFont(entry.target);
          }
        });
      },
      { root: scroller, rootMargin: READER_CHUNK_PREFETCH }
    );
    sections.forEach((sec) => appState.readerChunkObserver.observe(sec));
  }

  if (!container.dataset.chunkScrollBound) {
    container.dataset.chunkScrollBound = '1';
    let raf = 0;
    container.addEventListener(
      'scroll',
      () => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          applyVisibleChunkTypography();
        });
      },
      { passive: true }
    );
  }
}

function groupIntoChunks(nodes, container) {
  const frag = document.createDocumentFragment();
  let group = document.createElement('div');
  group.className = 'reader-chunk';
  nodes.forEach((node, i) => {
    group.appendChild(node);
    if ((i + 1) % READER_CHUNK_GROUP === 0) {
      frag.appendChild(group);
      group = document.createElement('div');
      group.className = 'reader-chunk';
    }
  });
  if (group.childNodes.length) frag.appendChild(group);
  // Moving nodes into the group detaches them from the container, so the
  // fragment has to be inserted or the rendered text disappears.
  const made = Array.from(frag.children);
  container.appendChild(frag);
  return made;
}

// Split one long <pre> into inline <span> chunks inside that same <pre>. Spans
// do not break lines, so the text reads exactly as before wherever a cut falls;
// separate block <pre> chunks forced a line break every ~4000 characters,
// mid-word and mid-sentence. Cuts prefer whitespace and never split a
// surrogate pair (emoji and other astral characters).
function splitPreIntoChunks(pre) {
  const text = pre.textContent || '';
  const total = text.length;
  if (!total) return [pre];
  const approxChunks = Math.max(1, Math.ceil(total / 4000));
  const step = Math.ceil(total / approxChunks);
  const frag = document.createDocumentFragment();
  const made = [];
  let start = 0;
  while (start < total) {
    let end = Math.min(total, start + step);
    if (end < total) {
      const space = text.slice(Math.max(start + 1, end - 200), end).search(/\s\S*$/);
      if (space !== -1) end = Math.max(start + 1, end - 200) + space + 1;
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) end -= 1;
      if (end <= start) end = Math.min(total, start + step);
    }
    const chunk = document.createElement('span');
    chunk.className = 'reader-chunk';
    chunk.textContent = text.slice(start, end);
    frag.appendChild(chunk);
    made.push(chunk);
    start = end;
  }
  pre.replaceChildren(frag);
  return made;
}

export {
  READER_SIZE_MIN,
  READER_SIZE_MAX,
  READER_FONTS,
  readerFontKey,
  clampReaderSize,
  applyReaderFontSize,
  currentReaderFontFamily,
  applyReaderFontFamily,
  isChunkableFormat,
  teardownChunking,
  applyChunkFont,
  refreshReaderChunkTypography,
  applyVisibleChunkTypography,
  chunkReaderContent,
  groupIntoChunks,
  splitPreIntoChunks
};
