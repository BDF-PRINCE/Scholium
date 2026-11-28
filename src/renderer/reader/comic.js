/* Comic archive reader (CBZ/CBT): one page at a time with prev/next buttons,
 * arrow-key navigation and per-page resume progress. */
import { ipc } from '../ipc.js';
import { escapeHTML, sanitizeAppHtml } from '../safe-html.js';

let comicIndex = 0;
let comicTotal = 0;
let comicKeyHandler = null;

// ============================================================
// COMIC RENDERER (FIXED: fully implemented with proper viewer)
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

async function showComicPage(book, container, index, ctx) {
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

  // Keyboard navigation
  const keyHandler = (e) => {
    if (ctx.getCurrentPage() !== 'home') {
      // still in reader
      if (e.key === 'ArrowRight' || e.key === ' ') {
        if (comicIndex < comicTotal - 1) showComicPage(book, container, comicIndex + 1, ctx);
      } else if (e.key === 'ArrowLeft') {
        if (comicIndex > 0) showComicPage(book, container, comicIndex - 1, ctx);
      } else if (e.key === 'Escape') {
        document.removeEventListener('keydown', keyHandler);
        ctx.saveReadingProgress();
        ctx.navigateTo(ctx.getPreviousPage());
      }
    }
  };
  if (comicKeyHandler) document.removeEventListener('keydown', comicKeyHandler);
  comicKeyHandler = keyHandler;
  document.addEventListener('keydown', comicKeyHandler);

  // Update progress + resume position
  const progress = Math.round(((comicIndex + 1) / comicTotal) * 100);
  await ipc.dbUpdateBook(book.id, {
    progress_percent: progress,
    current_location: 'comic:' + comicIndex
  });
}

/** Drop the document-level key listener and page counters. */
export function destroyComic() {
  if (comicKeyHandler) {
    document.removeEventListener('keydown', comicKeyHandler);
    comicKeyHandler = null;
  }
  comicIndex = 0;
  comicTotal = 0;
}
