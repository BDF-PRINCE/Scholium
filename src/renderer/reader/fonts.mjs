/* Reader font choices and the local font files that back them.
 *
 * Every stack names its bundled family first, so a choice looks the same on
 * every platform and never depends on a system font being installed; the
 * platform names stay behind it as harmless fallbacks. Before bundling, Comic,
 * Print, Palatino and Mono named Windows-only fonts, and on Linux all of them
 * collapsed into the same generic family, so the picker appeared to do nothing.
 */

const fontBaseUrl = () => new URL('../../assets/fonts/', document.baseURI).href;

const FACES = [
  { family: 'Scholium Serif', file: 'literata-latin-400-normal.woff2', weight: '400' },
  { family: 'Scholium Serif', file: 'literata-latin-700-normal.woff2', weight: '700' },
  {
    family: 'Scholium Serif',
    file: 'literata-latin-400-italic.woff2',
    weight: '400',
    style: 'italic'
  },
  {
    family: 'Scholium Serif',
    file: 'literata-latin-700-italic.woff2',
    weight: '700',
    style: 'italic'
  },
  { family: 'Scholium Sans', file: 'inter-latin-400-normal.woff2', weight: '400' },
  { family: 'Scholium Sans', file: 'inter-latin-700-normal.woff2', weight: '700' },
  {
    family: 'Scholium Sans',
    file: 'inter-latin-400-italic.woff2',
    weight: '400',
    style: 'italic'
  },
  {
    family: 'Scholium Sans',
    file: 'inter-latin-700-italic.woff2',
    weight: '700',
    style: 'italic'
  },
  { family: 'Scholium Mono', file: 'jetbrains-mono-latin-400-normal.woff2', weight: '400' },
  { family: 'Scholium Mono', file: 'jetbrains-mono-latin-700-normal.woff2', weight: '700' },
  {
    family: 'Scholium Mono',
    file: 'jetbrains-mono-latin-400-italic.woff2',
    weight: '400',
    style: 'italic'
  },
  {
    family: 'Scholium Mono',
    file: 'jetbrains-mono-latin-700-italic.woff2',
    weight: '700',
    style: 'italic'
  },
  { family: 'Scholium Comic', file: 'comic-neue-latin-400-normal.woff2', weight: '400' },
  { family: 'Scholium Comic', file: 'comic-neue-latin-700-normal.woff2', weight: '700' },
  {
    family: 'Scholium Comic',
    file: 'comic-neue-latin-400-italic.woff2',
    weight: '400',
    style: 'italic'
  },
  {
    family: 'Scholium Comic',
    file: 'comic-neue-latin-700-italic.woff2',
    weight: '700',
    style: 'italic'
  },
  { family: 'Scholium Palatino', file: 'texgyrepagella-regular.woff2', weight: '400' },
  { family: 'Scholium Palatino', file: 'texgyrepagella-bold.woff2', weight: '700' },
  {
    family: 'Scholium Palatino',
    file: 'texgyrepagella-italic.woff2',
    weight: '400',
    style: 'italic'
  },
  {
    family: 'Scholium Palatino',
    file: 'texgyrepagella-bolditalic.woff2',
    weight: '700',
    style: 'italic'
  },
  { family: 'Scholium Print', file: 'caveat-latin-400-normal.woff2', weight: '400' },
  { family: 'Scholium Print', file: 'caveat-latin-700-normal.woff2', weight: '700' }
];

export const READER_FONTS = [
  {
    value: 'serif',
    label: 'Serif',
    stack: "'Scholium Serif', Georgia, 'Times New Roman', serif",
    legacy: [
      "Georgia, 'Times New Roman', serif",
      "Georgia, 'Times New Roman', 'Scholium Serif', serif"
    ]
  },
  {
    value: 'sans',
    label: 'Sans-serif',
    stack: "'Scholium Sans', 'Segoe UI', Arial, sans-serif",
    legacy: ["'Segoe UI', Arial, sans-serif", "'Segoe UI', Arial, 'Scholium Sans', sans-serif"]
  },
  {
    value: 'mono',
    label: 'Monospace',
    stack: "'Scholium Mono', 'Cascadia Mono', Consolas, monospace",
    legacy: [
      "'Cascadia Mono', Consolas, monospace",
      "'Cascadia Mono', Consolas, 'Scholium Mono', monospace"
    ]
  },
  {
    value: 'comic',
    label: 'Comic',
    stack: "'Scholium Comic', 'Comic Sans MS', 'Comic Neue', cursive",
    legacy: ["'Comic Sans MS', cursive", "'Comic Sans MS', 'Comic Neue', 'Scholium Comic', cursive"]
  },
  {
    value: 'palatino',
    label: 'Palatino',
    stack: "'Scholium Palatino', 'Palatino Linotype', 'Book Antiqua', 'P052', serif",
    legacy: [
      "'Palatino Linotype', 'Book Antiqua', serif",
      "'Palatino Linotype', 'Book Antiqua', 'URW Palladio L', 'P052', 'Scholium Palatino', serif"
    ]
  },
  {
    value: 'print',
    label: 'Print',
    stack: "'Scholium Print', 'Segoe Print', 'Bradley Hand', cursive",
    legacy: ["'Segoe Print', cursive", "'Segoe Print', 'Bradley Hand', 'Scholium Print', cursive"]
  }
];

export const DEFAULT_READER_FONT = READER_FONTS[0];

/** Map a stored setting (stable key, current stack or legacy stack) to a key. */
export function readerFontKey(value) {
  if (typeof value === 'string') {
    const direct = READER_FONTS.find((font) => font.value === value);
    if (direct) return direct.value;
    const match = READER_FONTS.find(
      (font) => font.stack === value || (font.legacy || []).includes(value)
    );
    if (match) return match.value;
  }
  return DEFAULT_READER_FONT.value;
}

/** Resolve any stored value to the CSS font stack used for reading. */
export function resolveReaderFontStack(value) {
  const key = readerFontKey(value);
  const font = READER_FONTS.find((entry) => entry.value === key) || DEFAULT_READER_FONT;
  return font.stack;
}

/** @font-face rules shared by the app shell and epub.js iframes. */
export function readerFontFaceCss() {
  const base = fontBaseUrl();
  return FACES.map((face) => {
    return (
      "@font-face{font-family:'" +
      face.family +
      "';src:url('" +
      new URL(face.file, base).href +
      "') format('woff2');font-weight:" +
      face.weight +
      ';font-style:' +
      (face.style || 'normal') +
      ';font-display:swap}'
    );
  }).join('\n');
}

/** Install the reader font faces once in the app document. */
export function ensureReaderFontFaces(doc = document) {
  if (!doc || !doc.head) return;
  if (doc.getElementById('scholium-font-faces')) return;
  const style = doc.createElement('style');
  style.id = 'scholium-font-faces';
  style.textContent = readerFontFaceCss();
  doc.head.appendChild(style);
}
