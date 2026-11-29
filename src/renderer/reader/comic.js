/* Comic archive reader (CBZ/CBT): one page at a time with prev/next buttons,
 * arrow-key navigation and per-page resume progress. */
import { ipc } from '../ipc.js';
import { escapeHTML, sanitizeAppHtml } from '../safe-html.js';

let comicIndex = 0;
let comicTotal = 0;
let comicKeyHandler = null;
// Bumped on every page request: a slower earlier load must not paint over the
// page the reader has moved on to (rapid clicks used to stack two pages).
let comicLoadToken = 0;

// ============================================================
// COMIC RENDERER
// ============================================================
export async function renderComic(book, container, ctx) {
  try {
    container.innerHTML = '<div class="loading-spinner"><div class="spinner"></div></div>';
    container.style.display = 'flex';
    container.style.flexDirection = 'column';
    container.style.alignItems = 'center';
    container.style.justifyContent = 'center';

    // Get total page count via IPC
    comicTotal = await ipc.comicGetPageCount(book.path);

    if (comicTotal === 0) {
      container.innerHTML =
        '<div class="empty-state"><div class="empty-state-text">No images found in comic archive</div></div>';
      return;
    }

    bindComicKeys(book, container, ctx);

    // Resume on the saved page when there is one, else start at the beginning
    const saved = String(book.current_location || '');
    const resumeIdx = saved.startsWith('comic:')
      ? Math.max(0, Math.min(comicTotal - 1, parseInt(saved.slice(6), 10) || 0))
      : 0;
    await showComicPage(book, container, resumeIdx, ctx);
  } catch (e) {
    container.innerHTML = sanitizeAppHtml(
      `<div class="empty-state"><div class="empty-state-text">Failed to load comic: ${escapeHTML(e.message)}</div></div>`
    );
  }
}

// One document-level listener per opened comic. It acts only while this book's
// reader is on screen (the page behind the reader can be any page, Home too).
function bindComicKeys(book, container, ctx) {
  if (comicKeyHandler) document.removeEventListener('keydown', comicKeyHandler);
  comicKeyHandler = (e) => {
    if (!container.isConnected || !ctx.isCurrentBook(book)) return;
    if (document.querySelector('.modal-overlay.show')) return;
    const target = e.target;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) {
      return;
    }
    if (e.key === 'ArrowRight' || e.key === ' ') {
      e.preventDefault();
      if (comicIndex < comicTotal - 1) showComicPage(book, container, comicIndex + 1, ctx);
    } else if (e.key === 'ArrowLeft') {
      e.preventDefault();
      if (comicIndex > 0) showComicPage(book, container, comicIndex - 1, ctx);
    } else if (e.key === 'Escape') {
      ctx.navigateTo(ctx.getPreviousPage());
    }
  };
  document.addEventListener('keydown', comicKeyHandler);
}

async function showComicPage(book, container, index, ctx) {
  const token = ++comicLoadToken;
  comicIndex = index;
  container.innerHTML = '';
  container.style.display = 'flex';
  container.style.flexDirection = 'column';
  container.style.alignItems = 'center';
  container.style.justifyContent = 'flex-start';

  // Show loading state
  const loading = document.createElement('div');
  loading.className = 'loading-spinner';
  loading.innerHTML = '<div class="spinner"></div>';
  container.appendChild(loading);

  // Fetch page base64 from main process
  const pageData = await ipc.comicGetPageBase64(book.path, index);
  if (token !== comicLoadToken || !container.isConnected) return;

  if (!pageData) {
    container.innerHTML =
      '<div class="empty-state"><div class="empty-state-text">Page not found</div></div>';
    return;
  }

  loading.remove();

  // Create image element
  const img = document.createElement('img');
  img.src = pageData;
  img.style.maxWidth = '100%';
  img.style.maxHeight = 'calc(100vh - 220px)';
  img.style.objectFit = 'contain';
  img.style.borderRadius = '4px';
  container.appendChild(img);

  // Navigation controls
  const nav = document.createElement('div');
  nav.style.display = 'flex';
  nav.style.gap = '16px';
  nav.style.marginTop = '12px';
  nav.style.alignItems = 'center';

  const prevBtn = document.createElement('button');
  prevBtn.className = 'import-btn';
  prevBtn.textContent = '← Prev';
  prevBtn.disabled = comicIndex === 0;
  prevBtn.addEventListener('click', () => showComicPage(book, container, comicIndex - 1, ctx));

  const pageIndicator = document.createElement('span');
  pageIndicator.textContent = `${comicIndex + 1} / ${comicTotal}`;
  pageIndicator.style.color = 'var(--text-secondary)';
  pageIndicator.style.fontSize = '13px';
  pageIndicator.style.fontWeight = '500';

  const nextBtn = document.createElement('button');
  nextBtn.className = 'import-btn';
  nextBtn.textContent = 'Next →';
  nextBtn.disabled = comicIndex === comicTotal - 1;
  nextBtn.addEventListener('click', () => showComicPage(book, container, comicIndex + 1, ctx));

  nav.appendChild(prevBtn);
  nav.appendChild(pageIndicator);
  nav.appendChild(nextBtn);
  container.appendChild(nav);

  // Resume point = this page; progress = furthest page reached, as in every
  // other reader (paging back to re-read must not shrink the progress bar).
  const pageProgress = Math.round(((comicIndex + 1) / comicTotal) * 100);
  const patch = {
    progress_percent: Math.max(pageProgress, Number(book.progress_percent) || 0),
    current_location: 'comic:' + comicIndex
  };
  Object.assign(book, patch);
  await ipc.dbUpdateBook(book.id, patch);
}

/** Drop the document-level key listener and page counters. */
export function destroyComic() {
  if (comicKeyHandler) {
    document.removeEventListener('keydown', comicKeyHandler);
    comicKeyHandler = null;
  }
  comicLoadToken++;
  comicIndex = 0;
  comicTotal = 0;
}
