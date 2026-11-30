/* PDF.js loader.
 *
 * Vendored ESM build: no CDN, no network. The worker is a local module worker.
 * The PDF reader (reader/pdf.js) reads `window.pdfjsLib`; `window.pdfjsReady`
 * lets it wait for this module instead of showing a dead end.
 */
import * as pdfjsLib from './pdf.min.mjs';

pdfjsLib.GlobalWorkerOptions.workerSrc = new URL('./pdf.worker.min.mjs', import.meta.url).href;
window.pdfjsLib = pdfjsLib;
window.pdfjsReady = Promise.resolve(pdfjsLib);
