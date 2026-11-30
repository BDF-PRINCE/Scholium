/* Reader typography: font size and family for the text-based readers. Both are
 * CSS variables on :root, so a change restyles the whole book at once. */
import { appState } from './state.js';
import { refreshEpubTheme } from './reader/epub.js';
import {
  READER_FONTS,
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
  refreshEpubTheme();
}

// ===== Reader font family (overrides EPUB/HTML inline fonts via CSS variable) =====
// READER_FONTS lives in reader/fonts.mjs: each entry keeps a stable setting key,
// its CSS stack (the bundled face first) and the legacy stacks of older versions.

function applyReaderFontFamily(value) {
  const stack = resolveReaderFontStack(value);
  document.documentElement.style.setProperty('--reader-font-family', stack);
  refreshEpubTheme();
}

export {
  READER_SIZE_MIN,
  READER_SIZE_MAX,
  READER_FONTS,
  readerFontKey,
  clampReaderSize,
  applyReaderFontSize,
  applyReaderFontFamily
};
