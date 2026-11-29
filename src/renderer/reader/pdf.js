/* PDF reader: every page is a placeholder, pages near the viewport render on a
 * serial queue, far canvases release their bitmap and the document is destroyed
 * when the reader closes. */
import { ipc } from '../ipc.js';
import { escapeHTML } from '../safe-html.js';

let pdfDoc = null;
let pdfObserver = null;
let pdfRenderChain = Promise.resolve();
const pdfRenderTasks = new Set();
const pdfReleaseTimers = new Map();

/** True while a PDF document is open (used by reading-progress heuristics). */
export function hasDocument() {
  return !!pdfDoc;
}

// ============================================================
// PDF RENDERER (FIXED: get base64 via IPC, then render with pdf.js)
// ============================================================
export async function renderPdf(book, container, ctx) {
  try {
    // The vendored PDF.js module is deferred; a resumed PDF can be requested
    // before it finishes loading, so wait for it instead of showing a dead end.
    if (typeof pdfjsLib === 'undefined' && window.pdfjsReady) {
      try {
        await window.pdfjsReady;
      } catch (e) {
        /* handled below */
      }
    }
    if (typeof pdfjsLib === 'undefined') {
      container.innerHTML = `<div class="empty-state"><div class="empty-state-text">PDF support could not be loaded. Reopen the book to retry.</div></div>`;
      return;
    }

    // pdf-loader.js is the single owner of workerSrc (local module worker).

    // Raw bytes from the main process: no base64 string, so large PDFs are not
    // capped by the maximum JS string length and need no decode loop here.
    const data = await ipc.readFileBuffer(book.path);
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data || []);

    const pdf = await pdfjsLib.getDocument({ data: bytes, isEvalSupported: false }).promise;
    // A different book can be opened while this document is still parsing.
    if (!ctx.isCurrentBook(book)) {
      try {
        await pdf.destroy();
      } catch (e) {
        /* superseded */
      }
      return;
    }
    pdfDoc = pdf;
    container.innerHTML = '';
    container.style.overflowY = 'auto';
    container.style.padding = '20px';

    // Every page gets a placeholder with the first page's aspect ratio: the
    // whole document is scrollable immediately, but only pages near the
    // viewport are actually rendered. There is no page-count cap.
    let aspect = 1 / 1.4;
    try {
      const first = await pdf.getPage(1);
      const base = first.getViewport({ scale: 1 });
      if (base.width > 0 && base.height > 0) aspect = base.width / base.height;
      first.cleanup();
    } catch (e) {
      /* keep the default ratio */
    }

    const canvases = [];
    for (let i = 1; i <= pdf.numPages; i++) {
      const canvas = document.createElement('canvas');
      canvas.dataset.page = String(i);
      canvas.dataset.aspect = String(aspect);
      canvas.style.display = 'block';
      canvas.style.width = '100%';
      canvas.style.height = 'auto';
      canvas.style.aspectRatio = String(aspect);
      canvas.style.margin = '0 auto 16px';
      canvas.style.boxShadow = '0 2px 8px var(--shadow)';
      canvas.style.borderRadius = '4px';
      container.appendChild(canvas);
      canvases.push(canvas);
    }

    if (pdfObserver) pdfObserver.disconnect();
    pdfObserver = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const canvas = /** @type {HTMLCanvasElement} */ (entry.target);
          const pendingRelease = pdfReleaseTimers.get(canvas);
          if (pendingRelease) {
            clearTimeout(pendingRelease);
            pdfReleaseTimers.delete(canvas);
          }
          if (entry.isIntersecting) {
            if (
              canvas.dataset.rendered !== '1' &&
              canvas.dataset.rendering !== '1' &&
              canvas.dataset.failed !== '1'
            ) {
              queuePdfPage(pdf, canvas);
            }
          } else if (canvas.dataset.rendered === '1') {
            // Keep a rendered page only while it is near the viewport; the
            // placeholder keeps the scroll geometry, so releasing is invisible.
            const timer = setTimeout(() => {
              pdfReleaseTimers.delete(canvas);
              if (!canvas.isConnected || canvas.dataset.rendered !== '1') return;
              canvas.width = 0;
              canvas.height = 0;
              delete canvas.dataset.rendered;
            }, 3000);
            pdfReleaseTimers.set(canvas, timer);
          }
        }
      },
      { root: container, rootMargin: '800px 0px', threshold: 0.01 }
    );
    canvases.forEach((canvas) => pdfObserver.observe(canvas));
  } catch (e) {
    console.error('PDF render failed:', e);
    const message = (e && e.message) || 'Could not read the document';
    container.innerHTML = `<div class="empty-state"><div class="empty-state-text">Failed to render PDF: ${escapeHTML(message)}</div><button type="button" class="import-btn" id="pdfRetryBtn">Retry</button></div>`;
    const retry = container.querySelector('#pdfRetryBtn');
    if (retry) retry.addEventListener('click', () => ctx.openBook(book));
  }
}

// Render one page through a single serial queue: PDF.js is fastest this way and
// memory stays bounded no matter how far the reader scrolls.
function queuePdfPage(pdf, canvas) {
  canvas.dataset.rendering = '1';
  pdfRenderChain = pdfRenderChain
    .then(() => renderPDFPage(pdf, canvas))
    .catch((err) => {
      console.error('PDF page failed:', err && err.message);
    });
}

async function renderPDFPage(pdf, canvas) {
  const pageNum = parseInt(canvas.dataset.page, 10);
  let page = null;
  try {
    page = await pdf.getPage(pageNum);
    if (!canvas.isConnected) {
      page.cleanup();
      return;
    }
    const viewport = page.getViewport({ scale: 1.5 });
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));
    canvas.style.aspectRatio = '';
    const ctx = canvas.getContext('2d', { alpha: false });
    const task = page.render({ canvasContext: ctx, viewport });
    pdfRenderTasks.add(task);
    try {
      await task.promise;
    } finally {
      pdfRenderTasks.delete(task);
    }
    canvas.dataset.rendered = '1';
    canvas.title = '';
  } catch (e) {
    if (e && (e.name === 'RenderingCancelledException' || e.code === 'cancelled')) return;
    drawPdfPageError(canvas, pageNum);
    canvas.dataset.failed = '1';
    canvas.title = 'Page ' + pageNum + ' could not be rendered. Click to retry.';
    canvas.onclick = () => {
      canvas.onclick = null;
      delete canvas.dataset.failed;
      canvas.style.aspectRatio = canvas.dataset.aspect || '';
      queuePdfPage(pdf, canvas);
    };
  } finally {
    if (page) {
      try {
        page.cleanup();
      } catch (e) {
        /* already cleaned */
      }
    }
    delete canvas.dataset.rendering;
  }
}

function drawPdfPageError(canvas, pageNum) {
  canvas.width = 900;
  canvas.height = 240;
  canvas.style.aspectRatio = '3.75';
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#f6f6f6';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#5a5a5a';
  ctx.font = '20px sans-serif';
  ctx.textAlign = 'center';
  ctx.fillText('Page ' + pageNum + ' could not be rendered.', canvas.width / 2, 105);
  ctx.font = '16px sans-serif';
  ctx.fillText('Click to retry', canvas.width / 2, 145);
}

/** Release the document, observer, timers and in-flight render tasks. */
export async function destroyPdf() {
  if (pdfObserver) {
    pdfObserver.disconnect();
    pdfObserver = null;
  }
  for (const timer of pdfReleaseTimers.values()) clearTimeout(timer);
  pdfReleaseTimers.clear();
  for (const task of Array.from(pdfRenderTasks)) {
    try {
      task.cancel();
    } catch (e) {
      /* already finished */
    }
  }
  pdfRenderTasks.clear();
  pdfRenderChain = Promise.resolve();
  if (pdfDoc) {
    try {
      await pdfDoc.destroy();
    } catch (e) {
      /* already destroyed */
    }
    pdfDoc = null;
  }
}
