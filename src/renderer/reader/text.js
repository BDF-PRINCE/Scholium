/* Text-like readers: TXT, Markdown, HTML, DOCX, MOBI/AZW, FB2, HWP and the
 * generic fallback. Decoding tries the BOM, the declared charset, strict UTF-8
 * and finally windows-1252 so legacy files do not turn into mojibake. */
import { ipc } from '../ipc.js';
import { escapeHTML, sanitizeBookHtml, sanitizeAppHtml } from '../safe-html.js';

// ===== Smart text decoding (BOM / declared charset / windows-1252 fallback) =====
// The file arrives as raw bytes (no base64 round trip, which also capped book
// size at what one JS string can hold). The Uint8Array may be a view into a
// larger buffer, so callers use it with its own offset and length.
async function readBytes(filePath) {
  const data = await ipc.readFileBuffer(filePath);
  return data instanceof Uint8Array ? data : new Uint8Array(data || []);
}

function sniffDeclaredCharset(head) {
  const xml = head.match(/<\?xml[^>]*encoding=["']([^"']+)["']/i);
  if (xml) return xml[1];
  const meta = head.match(/<meta[^>]+charset=["']?([\w-]+)/i);
  if (meta) return meta[1];
  return null;
}

function decodeSmartBytes(bytes, declaredCharset) {
  // Byte-order marks first
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
    return new TextDecoder('utf-8').decode(bytes.subarray(3));
  if (bytes[0] === 0xff && bytes[1] === 0xfe)
    return new TextDecoder('utf-16le').decode(bytes.subarray(2));
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    const swapped = new Uint8Array(bytes.length - 2);
    for (let i = 0; i < swapped.length - 1; i += 2) {
      swapped[i] = bytes[i + 3];
      swapped[i + 1] = bytes[i + 2];
    }
    return new TextDecoder('utf-16le').decode(swapped);
  }
  // Declared charset (XML encoding= / meta charset=)
  if (declaredCharset) {
    try {
      return new TextDecoder(declaredCharset).decode(bytes);
    } catch (e) {
      /* unknown label: fall through */
    }
  }
  // Strict UTF-8, then windows-1252 fallback (fixes mojibake in legacy files)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (e) {
    /* not UTF-8 */
  }
  return new TextDecoder('windows-1252').decode(bytes);
}

async function readTextSmart(filePath) {
  const bytes = await readBytes(filePath);
  const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048)); // declarations are ASCII
  return decodeSmartBytes(bytes, sniffDeclaredCharset(head));
}

// ============================================================
// TEXT RENDERER (FIXED: read file via IPC, handle MOBI/AZW3/FB2)
// ============================================================
export async function renderText(book, container, ctx) {
  try {
    container.style.overflowY = 'auto';
    container.style.padding = '40px';

    const ext = book.path.split('.').pop().toLowerCase();

    // MOBI / AZW — real PalmDOC decompression via main process; AZW3 = unsupported KF8
    if (['mobi', 'azw3', 'azw'].includes(ext)) {
      const result = await ipc.mobiGetText(book.path);
      if (result.unsupported) {
        container.innerHTML = `<div class="empty-state"><div class="empty-state-text">${escapeHTML(result.error || 'AZW3 (KF8) is not supported. Convert the file to MOBI or EPUB.')}</div></div>`;
        return;
      }
      if (result.success) {
        if (result.html) {
          container.innerHTML = sanitizeBookHtml(result.html);
        } else {
          const escaped = escapeHTML(result.text);
          container.innerHTML = sanitizeAppHtml(
            `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.8;">${escaped}</pre>`
          );
        }
        ctx.styleTextContent(container);
      } else {
        container.innerHTML = sanitizeAppHtml(
          `<div class="empty-state"><div class="empty-state-text">Failed to read ${escapeHTML(ext.toUpperCase())}: ${escapeHTML(result.error)}</div></div>`
        );
      }
      return;
    }

    // HWP — Hangul Word Processor (3.x = OLE2 container, 5.x = XML-ish "HWPML")
    if (ext === 'hwp') {
      const bytes = await readBytes(book.path);
      let text = '';
      if (bytes[0] === 0xd0 && bytes[1] === 0xcf) {
        // HWP 3.x: binary OLE2 compound file — scan for readable text runs
        const raw = decodeSmartBytes(bytes, null);
        // Tabs/newlines/CR are kept so paragraph structure survives the scan.
        text = raw
          // eslint-disable-next-line no-control-regex
          .replace(/[^\x09\x0A\x0D\x20-\x7E\u00A0-\uFFFD]/g, ' ')
          .replace(/ {3,}/g, ' ')
          .trim();
      } else {
        // HWPML / plain: honor declared charset and strip markup
        const head = new TextDecoder('latin1').decode(bytes.subarray(0, 2048));
        text = decodeSmartBytes(bytes, sniffDeclaredCharset(head));
        if (/<[a-z!/]/i.test(text.slice(0, 2000))) text = text.replace(/<[^>]+>/g, ' ');
      }
      container.innerHTML = `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.8;">${escapeHTML(text)}</pre>`;
      ctx.styleTextContent(container);
      return;
    }

    // FB2 — FictionBook XML: decoded by declared encoding in main, reduced to readable text
    if (ext === 'fb2') {
      const result = await ipc.fb2GetText(book.path);
      if (result.success) {
        const escaped = escapeHTML(result.text);
        container.innerHTML = sanitizeAppHtml(
          `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.8;">${escaped}</pre>`
        );
        ctx.styleTextContent(container);
      } else {
        container.innerHTML = `<div class="empty-state"><div class="empty-state-text">Failed to read FB2: ${escapeHTML(result.error)}</div></div>`;
      }
      return;
    }

    // DOCX
    if (ext === 'docx') {
      // mammoth.js is vendored locally (./vendor/mammoth.browser.min.js)
      if (typeof mammoth !== 'undefined') {
        const bytes = await readBytes(book.path);
        // Copy out exactly this file's bytes: .buffer alone can be a larger pool.
        const arrayBuffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        const result = await mammoth.convertToHtml({ arrayBuffer });
        container.innerHTML = sanitizeBookHtml(result.value);
        ctx.styleTextContent(container);
      } else {
        const text = await readTextSmart(book.path);
        container.innerHTML = `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.8;">${escapeHTML(text)}</pre>`;
      }
      return;
    }

    // TXT
    if (ext === 'txt') {
      const text = await readTextSmart(book.path);
      const escaped = escapeHTML(text);
      container.innerHTML = sanitizeAppHtml(
        `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.8;">${escaped}</pre>`
      );
      ctx.styleTextContent(container);
      return;
    }

    // MD
    if (ext === 'md') {
      const text = await readTextSmart(book.path);
      const html = simpleMarkdownToHTML(text);
      container.innerHTML = sanitizeBookHtml(html);
      ctx.styleTextContent(container);
      return;
    }

    // HTML / XHTML / XML / MHTML
    if (['html', 'htm', 'xhtml', 'xml', 'mhtml'].includes(ext)) {
      const text = await readTextSmart(book.path);
      // Sanitize before the detached parse: assigning raw book HTML to innerHTML
      // would already run inline handlers even before scripts are stripped.
      const tempDiv = document.createElement('div');
      tempDiv.innerHTML = sanitizeBookHtml(text);
      tempDiv.querySelectorAll('script, style').forEach((el) => el.remove());
      const bodyContent = tempDiv.querySelector('body');
      container.innerHTML = sanitizeBookHtml(
        bodyContent ? bodyContent.innerHTML : tempDiv.innerHTML
      );
      ctx.styleTextContent(container);
      return;
    }

    // Fallback: raw text
    const text = await readTextSmart(book.path);
    container.innerHTML = `<pre style="white-space:pre-wrap;font-family:inherit;line-height:1.8;">${escapeHTML(text)}</pre>`;
    ctx.styleTextContent(container);
  } catch (e) {
    console.error('Text render failed:', e);
    container.innerHTML = `<div class="empty-state"><div class="empty-state-text">Failed to render file: ${escapeHTML(e.message)}</div></div>`;
  }
}

function simpleMarkdownToHTML(text) {
  // Escape first: markdown syntax is then applied to plain text, so a book can
  // never smuggle raw HTML into the reader through a .md file.
  return escapeHTML(String(text == null ? '' : text))
    .replace(/^### (.*$)/gim, '<h3>$1</h3>')
    .replace(/^## (.*$)/gim, '<h2>$1</h2>')
    .replace(/^# (.*$)/gim, '<h1>$1</h1>')
    .replace(/\*\*(.*?)\*\*/gim, '<strong>$1</strong>')
    .replace(/\*(.*?)\*/gim, '<em>$1</em>')
    .replace(/\n/gim, '<br>');
}
