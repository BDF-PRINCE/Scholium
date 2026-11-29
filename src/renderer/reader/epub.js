/* EPUB reader: epub.js when it can render the book, otherwise a sanitized
 * chapter-by-chapter fallback extracted by the main process. */
import { ipc } from '../ipc.js';
import { escapeHTML, sanitizeBookHtml } from '../safe-html.js';
import { readerFontFaceCss } from './fonts.mjs';

let renditionHandle = null;
let renditionRef = null;
let hostKeyHandler = null;

const STYLE_ID = 'scholium-theme';
const SIZE_ATTR = 'data-scholium-font-size';
const NAV_COOLDOWN_MS = 350;

/** True while an epub.js rendition is mounted. */
export function hasRendition() {
  return !!renditionHandle;
}

// ============================================================
// Reading theme inside the epub.js iframe
// ============================================================

function colorLuminance(value) {
  const raw = String(value || '').trim();
  let r = 1;
  let g = 1;
  let b = 1;
  let match = /^#([0-9a-f]{3})$/i.exec(raw);
  if (match) {
    r = parseInt(match[1][0] + match[1][0], 16);
    g = parseInt(match[1][1] + match[1][1], 16);
    b = parseInt(match[1][2] + match[1][2], 16);
  } else if ((match = /^#([0-9a-f]{6})$/i.exec(raw))) {
    r = parseInt(match[1].slice(0, 2), 16);
    g = parseInt(match[1].slice(2, 4), 16);
    b = parseInt(match[1].slice(4, 6), 16);
  } else if ((match = /^rgba?\(([^)]+)\)$/i.exec(raw))) {
    const parts = match[1].split(',').map((part) => parseFloat(part));
    r = parts[0] || 0;
    g = parts[1] || 0;
    b = parts[2] || 0;
  } else {
    return 1;
  }
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

function readerPalette() {
  const styles = getComputedStyle(document.documentElement);
  const bg = styles.getPropertyValue('--reader-bg').trim() || '#ffffff';
  return {
    bg,
    text: styles.getPropertyValue('--reader-text').trim() || '#27272a',
    accent: styles.getPropertyValue('--accent').trim() || '#1abc9c',
    family:
      styles.getPropertyValue('--reader-font-family').trim() ||
      "'Scholium Serif', Georgia, 'Times New Roman', serif",
    size: parseFloat(styles.getPropertyValue('--reader-font-size')) || 16,
    dark: colorLuminance(bg) < 0.45
  };
}

// Most common font size among text-bearing elements: the book's paragraph
// size, not the (often arbitrary) body default. Cached per document.
function baseFontSize(doc) {
  if (doc.__scholiumBaseSize) return Number(doc.__scholiumBaseSize);
  const view = doc.defaultView;
  const counts = new Map();
  for (const el of doc.body.querySelectorAll('p, li, blockquote, td, div, span')) {
    const text = el.textContent;
    if (!text || !text.trim()) continue;
    if (el.querySelector('p, li, blockquote, td, div')) continue;
    const size = parseFloat(view.getComputedStyle(el).fontSize) || 0;
    if (!size) continue;
    counts.set(size, (counts.get(size) || 0) + 1);
  }
  let best = 0;
  let bestCount = 0;
  for (const [size, count] of counts) {
    if (count > bestCount) {
      best = size;
      bestCount = count;
    }
  }
  if (!best) best = parseFloat(view.getComputedStyle(doc.body).fontSize) || 16;
  doc.__scholiumBaseSize = best;
  return best;
}

// Scale every element proportionally from its original computed size, so a
// Google-Docs export with 11pt spans still honours A- / A+ without flattening
// headings. Original sizes are captured once per document.
function scaleDocumentFonts(doc, targetPx) {
  if (!doc.body) return;
  const scale = targetPx / baseFontSize(doc);
  if (Math.abs(Number(doc.__scholiumScale || 0) - scale) < 0.001) return;
  const view = doc.defaultView;
  const elements = [];
  for (const el of doc.body.querySelectorAll('*')) {
    const text = el.textContent;
    if (!text || !text.trim()) continue;
    if (el.tagName === 'IMG' || el.tagName === 'SVG' || el.tagName === 'svg') continue;
    if (!el.getAttribute(SIZE_ATTR)) {
      el.setAttribute(SIZE_ATTR, String(parseFloat(view.getComputedStyle(el).fontSize) || 0));
    }
    const original = parseFloat(el.getAttribute(SIZE_ATTR)) || 0;
    if (original) elements.push([el, original]);
  }
  for (const [el, original] of elements) {
    el.style.setProperty('font-size', (original * scale).toFixed(2) + 'px', 'important');
  }
  doc.__scholiumScale = scale;
}

// epub.js documents are separate documents: app CSS variables do not cross the
// boundary, and every rendered section replaces the previous DOM. Stamp each
// document with the app's reading surface, text colour and type settings.
function stampDocument(doc) {
  if (!doc || !doc.head || !doc.body) return;
  const palette = readerPalette();
  const scheme = palette.dark ? 'dark' : 'light';
  const textRule = palette.dark
    ? `body, body p, body span, body li, body div, body blockquote, body td, body th,
       body h1, body h2, body h3, body h4, body h5, body h6,
       body strong, body em, body b, body i { color: ${palette.text} !important; }
       body a { color: ${palette.accent} !important; }`
    : '';
  const css = `
    ${readerFontFaceCss()}
    :root { color-scheme: ${scheme}; }
    html, body { background: transparent !important; background-color: transparent !important; }
    body {
      box-sizing: border-box !important;
      max-width: 760px !important;
      margin-left: auto !important;
      margin-right: auto !important;
      padding: 0 32px !important;
      color: ${palette.text};
      font-family: ${palette.family} !important;
    }
    body *:not(pre):not(code):not(kbd):not(samp):not(tt) {
      font-family: ${palette.family} !important;
    }
    body img, body svg, body video {
      max-width: 100% !important;
      height: auto !important;
    }
    /* Annotations are painted inside this iframe, where the app stylesheet
       cannot reach them: keep the highlighter look consistent here. */
    mark.highlight-mark {
      background: #ffe066 !important;
      color: #1f1f1f !important;
      border: 0 !important;
      border-radius: 2px !important;
      padding: 0 2px !important;
      cursor: pointer !important;
      -webkit-box-decoration-break: clone;
      box-decoration-break: clone;
    }
    mark.highlight-mark * { color: #1f1f1f !important; }
    mark.note-mark {
      background: color-mix(in srgb, ${palette.accent} 30%, transparent) !important;
      color: inherit !important;
      border-bottom: 2px dashed ${palette.accent} !important;
    }
    ${textRule}
  `;
  let style = doc.getElementById(STYLE_ID);
  if (!style) {
    style = doc.createElement('style');
    style.id = STYLE_ID;
    doc.head.appendChild(style);
  }
  style.textContent = css;
  scaleDocumentFonts(doc, palette.size);
}

/** Re-stamp the live EPUB section after a theme or typography change. */
export function refreshEpubTheme() {
  if (!renditionRef) return;
  let contents = [];
  try {
    contents = renditionRef.getContents() || [];
  } catch (e) {
    return;
  }
  for (const content of contents) {
    const doc = content && content.document;
    if (doc) stampDocument(doc);
  }
}

// ============================================================
// Scrolling and section navigation
// ============================================================

function epubScroller(doc) {
  const frame = doc && doc.defaultView && doc.defaultView.frameElement;
  const view = frame && frame.parentElement;
  return (view && view.parentElement) || null;
}

function turnSection(rendition, direction) {
  if (!rendition) return;
  const now = Date.now();
  if (now - (rendition.__scholiumNavAt || 0) < NAV_COOLDOWN_MS) return;
  rendition.__scholiumNavAt = now;
  const result = direction > 0 ? rendition.next() : rendition.prev();
  // epub.js positions a newly displayed section itself; forcing scrollTop here
  // would rewind the book when next() has nowhere to go (last section).
  if (result && typeof result.catch === 'function') result.catch(() => {});
}

function handleNavigationKey(e, scroller, rendition) {
  if (e.defaultPrevented || e.altKey || e.ctrlKey || e.metaKey) return false;
  if (!scroller || !scroller.isConnected) return false;
  const page = Math.max(140, Math.round(scroller.clientHeight * 0.9));
  const atTop = scroller.scrollTop <= 2;
  const atBottom = scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 2;
  switch (e.key) {
    case 'ArrowRight':
      turnSection(rendition, 1);
      break;
    case 'ArrowLeft':
      turnSection(rendition, -1);
      break;
    case 'ArrowDown':
      if (atBottom) turnSection(rendition, 1);
      else scroller.scrollTop += 80;
      break;
    case 'ArrowUp':
      if (atTop) turnSection(rendition, -1);
      else scroller.scrollTop -= 80;
      break;
    case 'PageDown':
    case ' ':
      if (atBottom) turnSection(rendition, 1);
      else scroller.scrollTop += page;
      break;
    case 'PageUp':
      if (atTop) turnSection(rendition, -1);
      else scroller.scrollTop -= page;
      break;
    default:
      return false;
  }
  e.preventDefault();
  return true;
}

// Events inside the iframe never reach the host document, so each section's
// document gets its own wheel/key handling.
function bindSectionNavigation(doc, rendition) {
  if (!doc) return;
  const scroller = epubScroller(doc);
  doc.__scholiumScroller = scroller;
  if (doc.__scholiumNavBound) return;
  doc.__scholiumNavBound = true;
  doc.addEventListener(
    'wheel',
    (event) => {
      const sc = doc.__scholiumScroller;
      if (!sc || !sc.isConnected) return;
      const max = sc.scrollHeight - sc.clientHeight;
      if (event.deltaY > 0 && sc.scrollTop >= max - 2) turnSection(rendition, 1);
      else if (event.deltaY < 0 && sc.scrollTop <= 2) turnSection(rendition, -1);
    },
    { passive: true }
  );
  doc.addEventListener('keydown', (event) => {
    const sc = doc.__scholiumScroller;
    if (!sc) return;
    if (
      event.target &&
      (event.target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(event.target.tagName))
    ) {
      return;
    }
    handleNavigationKey(event, sc, rendition);
  });
}

// The host document keeps focus after toolbar clicks and outside the iframe.
function bindHostNavigation(container, rendition) {
  if (hostKeyHandler) document.removeEventListener('keydown', hostKeyHandler);
  hostKeyHandler = (event) => {
    if (!rendition || renditionRef !== rendition) return;
    if (!document.querySelector('.reader-container')) return;
    if (document.querySelector('.modal-overlay.show, .dropdown-menu.show')) return;
    const target = event.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
      return;
    }
    const scroller = container.querySelector('.epub-container');
    if (!scroller) return;
    handleNavigationKey(event, scroller, rendition);
  };
  document.addEventListener('keydown', hostKeyHandler);
}

// ============================================================
// EPUB RENDERER (FIXED: uses main-process IPC for content extraction)
// ============================================================
export async function renderEpub(book, container, ctx) {
  try {
    // epub.js (vendored) renders the book; the IPC fallback below only runs if
    // that script failed to load.
    if (typeof ePub !== 'undefined') {
      renditionHandle = ePub(book.path);
      const rendition = renditionHandle.renderTo(container, {
        width: '100%',
        height: '100%',
        // Vertical scrolling rather than paginated columns: a long Google-Docs
        // chapter has no page-turn affordance and would otherwise be stuck.
        flow: 'scrolled-doc',
        allowScriptedContent: false
      });
      renditionRef = rendition;

      const savedLoc = String(book.current_location || '');
      const isCfi = savedLoc && !/^(scroll:|pdf:|comic:)/.test(savedLoc);
      const show = isCfi
        ? rendition.display(savedLoc).catch(() => rendition.display())
        : rendition.display();
      if (show && typeof show.catch === 'function') {
        // A book epub.js cannot open used to leave a blank reader with no word
        // of what went wrong.
        show.catch((err) => {
          console.error('EPUB display failed:', err);
          if (!ctx.isCurrentBook(book)) return;
          container.innerHTML = `<div class="empty-state"><div class="empty-state-text">This EPUB could not be displayed: ${escapeHTML((err && err.message) || 'unknown error')}</div></div>`;
        });
      }

      rendition.on('rendered', (section, view) => {
        const fromView = view && view.document && view.document.body;
        const contents = rendition.getContents ? rendition.getContents() : [];
        const iframeBody = fromView || (contents[0] && contents[0].document.body) || null;
        if (iframeBody) {
          const doc = iframeBody.ownerDocument;
          stampDocument(doc);
          bindSectionNavigation(doc, rendition);
          ctx.setTextLayer(iframeBody);
          // epub.js swaps in a fresh rendered page DOM each time: marks don't
          // persist across pages, so re-apply annotations to the new layer.
          ctx.clearAppliedAnnotations();
          ctx.applyAnnotations(iframeBody);
          // Rebind selection/contextmenu to this page's iframe document.
          ctx.bindSelectionListeners();
          // Keep the reading surface transparent while background glass is on
          ctx.onEpubRendered(rendition);
        }
      });
      rendition.on('relocated', (location) => {
        if (location && location.start && location.start.cfi) {
          const patch = {};
          // A jump to a note or highlight is not the reader moving on: it must
          // not replace the stored resume point (same rule as the scroll readers).
          if (ctx.shouldSaveLocation()) patch.current_location = location.start.cfi;
          const pct = locationPercent(location);
          if (pct !== null) patch.progress_percent = Math.max(pct, book.progress_percent || 0);
          if (!Object.keys(patch).length) return;
          // `book` is the object the library lists hold: keep it current so a
          // reopen from a list resumes here, not at the position it loaded with.
          Object.assign(book, patch);
          ipc.dbUpdateBook(book.id, patch).catch((err) => {
            console.error('EPUB progress save failed:', err && err.message);
          });
        }
      });

      bindHostNavigation(container, rendition);

      // Generate locations in the background so relocated events carry real
      // percentages; falls back to spine-index percentages until they are ready
      if (renditionHandle.locations && typeof renditionHandle.locations.generate === 'function') {
        try {
          const gen = renditionHandle.ready.then(() => renditionHandle.locations.generate(1600));
          if (gen && typeof gen.catch === 'function') gen.catch(() => {});
        } catch (err) {
          /* locations are optional */
        }
      }
      return;
    }

    // Fallback: extract content via IPC from main process
    const result = await ipc.epubGetContent(book.path);
    if (!result.success) {
      container.innerHTML = `<div class="empty-state"><div class="empty-state-text">Failed to read EPUB: ${escapeHTML(result.error)}</div></div>`;
      return;
    }

    container.style.overflowY = 'auto';
    container.style.padding = '40px';

    const chapters = result.chapters;
    for (const ch of chapters) {
      const div = document.createElement('div');
      div.innerHTML = sanitizeBookHtml(ch.html);
      ctx.styleTextContent(div);
      // Resolve chapter images against the archive (base path + ../ handling) and inline them
      // as data URLs via IPC — plain src paths would 404 in the renderer, so images never showed.
      for (const img of div.querySelectorAll('img[src]')) {
        const src = img.getAttribute('src');
        if (/^(data|https?):/i.test(src)) continue;
        const parts = (ch.basePath || '').split('/').filter(Boolean);
        for (const seg of src.split('/')) {
          if (seg === '..') parts.pop();
          else if (seg !== '.') parts.push(seg);
        }
        const archivePath = parts.join('/');
        const image = /** @type {HTMLImageElement} */ (img);
        ipc
          .epubReadImage(book.path, archivePath)
          .then((r) => {
            if (r && r.success) {
              image.src = r.dataUrl;
              image.removeAttribute('srcset');
            } else image.style.display = 'none';
          })
          .catch(() => {
            image.style.display = 'none';
          });
      }
      container.appendChild(div);
    }
    ctx.setTextLayer(container);
    ctx.applyAnnotations(container);
    ctx.bindSelectionListeners();
  } catch (e) {
    console.error('EPUB render failed:', e);
    container.innerHTML = `<div class="empty-state"><div class="empty-state-text">Failed to render EPUB</div></div>`;
  }
}

function locationPercent(location) {
  const start = location && location.start;
  if (!start) return null;
  if (typeof start.percentage === 'number' && isFinite(start.percentage)) {
    return Math.max(0, Math.min(100, Math.round(start.percentage * 100)));
  }
  const spine = renditionHandle && renditionHandle.spine;
  const spineLength = spine && (spine.length || (spine.spineItems && spine.spineItems.length));
  if (typeof start.index === 'number' && spineLength) {
    return Math.max(0, Math.min(100, Math.round(((start.index + 1) / spineLength) * 100)));
  }
  return null;
}

/** Destroy the epub.js rendition and release its iframe. */
export async function destroyEpub() {
  if (hostKeyHandler) {
    document.removeEventListener('keydown', hostKeyHandler);
    hostKeyHandler = null;
  }
  if (renditionHandle) {
    try {
      if (typeof renditionHandle.destroy === 'function') await renditionHandle.destroy();
    } catch (e) {
      /* already destroyed */
    }
    renditionHandle = null;
    renditionRef = null;
  }
}

/** The live epub.js rendition, if any (used for CFI jumps and selections). */
export function getRendition() {
  return renditionRef;
}
