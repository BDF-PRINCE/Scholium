/* Safe DOM helpers shared by every renderer module.
 *
 * Book files and user text are untrusted. Nothing that came from a book, a
 * filename, a shelf name or an IPC error message is ever assigned to innerHTML
 * without going through these helpers first.
 *
 * DOMPurify itself is vendored at ./vendor/purify.min.js and must load before
 * this module. `window.ScholiumSafeHtml` is kept as a small compatibility bridge for
 * the Electron smoke test; application code imports the functions directly.
 */
/**
 * Escape a value for interpolation into HTML text or an attribute.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHTML(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const BOOK_TAGS = [
  'p',
  'div',
  'span',
  'br',
  'hr',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'ul',
  'ol',
  'li',
  'blockquote',
  'pre',
  'code',
  'em',
  'strong',
  'b',
  'i',
  'u',
  's',
  'strike',
  'sub',
  'sup',
  'small',
  'big',
  'mark',
  'del',
  'ins',
  'table',
  'thead',
  'tbody',
  'tfoot',
  'tr',
  'th',
  'td',
  'caption',
  'img',
  'figure',
  'figcaption',
  'a',
  'section',
  'article',
  'header',
  'footer',
  'aside',
  'nav',
  'main',
  'dl',
  'dt',
  'dd',
  'ruby',
  'rt',
  'rp',
  'wbr',
  'center'
];

// No 'class' for book markup: book CSS is never applied, so a class could only
// pick up the app's own styles (class="modal-overlay show" covered the window).
// Book ids are kept but prefixed (SANITIZE_NAMED_PROPS), so they can never
// shadow the app's element ids.
const BOOK_ATTR = [
  'href',
  'src',
  'alt',
  'title',
  'width',
  'height',
  'id',
  'lang',
  'dir',
  'colspan',
  'rowspan',
  'start',
  'reversed',
  'role',
  'align',
  'valign',
  'abbr',
  'datetime',
  'cite'
];

const APP_TAGS = BOOK_TAGS.concat([
  'button',
  'label',
  'input',
  'select',
  'option',
  'textarea',
  'svg',
  'path',
  'circle',
  'line',
  'polyline',
  'rect',
  'g',
  'polygon',
  'ellipse'
]);

const APP_ATTR = BOOK_ATTR.concat([
  'class',
  'type',
  'value',
  'placeholder',
  'checked',
  'disabled',
  'readonly',
  'min',
  'max',
  'step',
  'for',
  'name',
  'autocomplete',
  'aria-label',
  'aria-hidden',
  'aria-modal',
  'aria-labelledby',
  'aria-expanded',
  'aria-controls',
  'aria-selected',
  'role',
  'tabindex',
  'style',
  'viewBox',
  'fill',
  'stroke',
  'stroke-width',
  'stroke-linecap',
  'stroke-linejoin',
  'd',
  'cx',
  'cy',
  'r',
  'x',
  'y',
  'x1',
  'y1',
  'x2',
  'y2',
  'points',
  'width',
  'height',
  'rx',
  'ry'
]);

const SAFE_HREF = /^(?:https?:|mailto:|#)/i;
const SAFE_IMG = /^(?:https?:|data:image\/(?:png|jpe?g|gif|webp|bmp|avif);base64,)/i;

let hookInstalled = false;
// Set while sanitizeBookHtml runs; the DOMPurify hook is shared by both profiles.
let bookProfile = false;

// DOMPurify is a classic script global. `!DOMPurify` threw a ReferenceError
// when it was missing, so the escape-everything fallback could never run.
function hasPurifier() {
  return typeof DOMPurify !== 'undefined' && !!DOMPurify;
}

function installHook() {
  if (hookInstalled || !hasPurifier()) return;
  hookInstalled = true;
  DOMPurify.addHook('afterSanitizeAttributes', function (node) {
    if (!node || !node.attributes) return;
    const tag = String(node.tagName || '').toLowerCase();
    for (const attr of Array.from(node.attributes)) {
      const name = attr.name.toLowerCase();
      if (
        name.startsWith('on') ||
        name === 'srcdoc' ||
        name === 'formaction' ||
        name === 'xlink:href' ||
        name === 'action'
      ) {
        node.removeAttribute(attr.name);
      }
    }
    if (tag === 'a') {
      const href = node.getAttribute('href');
      if (href && !SAFE_HREF.test(href)) node.removeAttribute('href');
      // Book ids come out as user-content-<id>; in-book links follow them.
      else if (bookProfile && href && href.length > 1 && href[0] === '#') {
        node.setAttribute('href', '#user-content-' + href.slice(1));
      }
      if (node.getAttribute('target') === '_blank') node.setAttribute('rel', 'noreferrer noopener');
    }
    if (tag === 'img') {
      const src = node.getAttribute('src');
      if (src && !SAFE_IMG.test(src)) node.removeAttribute('src');
      for (const attr of Array.from(node.attributes)) {
        if (/^(?:srcset|sizes)$/i.test(attr.name)) node.removeAttribute(attr.name);
      }
    }
  });
}

/**
 * @param {unknown} html
 * @param {object} config DOMPurify configuration
 * @returns {string}
 */
function sanitizeWith(html, config, forBook = false) {
  if (!hasPurifier()) return escapeHTML(html);
  installHook();
  bookProfile = forBook;
  try {
    return DOMPurify.sanitize(String(html == null ? '' : html), config);
  } finally {
    bookProfile = false;
  }
}

/**
 * Sanitize book-provided markup: no scripts, styles, frames, forms or media.
 * @param {unknown} html
 * @returns {string}
 */
export function sanitizeBookHtml(html) {
  return sanitizeWith(html, {
    ALLOWED_TAGS: BOOK_TAGS,
    ALLOWED_ATTR: BOOK_ATTR,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: true,
    SANITIZE_NAMED_PROPS: true,
    FORBID_TAGS: [
      'script',
      'style',
      'iframe',
      'frame',
      'frameset',
      'object',
      'embed',
      'form',
      'input',
      'button',
      'textarea',
      'select',
      'option',
      'link',
      'meta',
      'base',
      'svg',
      'math',
      'video',
      'audio',
      'source',
      'track',
      'canvas',
      'template',
      'noscript'
    ],
    FORBID_ATTR: ['style', 'srcset', 'sizes', 'background', 'poster', 'ping'],
    KEEP_CONTENT: true,
    RETURN_TRUSTED_TYPE: false
  }, true);
}

/**
 * Sanitize application-generated markup. Never feed it book or filename content
 * without escaping that content first.
 * @param {unknown} html
 * @returns {string}
 */
export function sanitizeAppHtml(html) {
  return sanitizeWith(html, {
    ALLOWED_TAGS: APP_TAGS,
    ALLOWED_ATTR: APP_ATTR,
    ALLOW_DATA_ATTR: true,
    ALLOW_ARIA_ATTR: true,
    FORBID_TAGS: [
      'script',
      'style',
      'iframe',
      'frame',
      'frameset',
      'object',
      'embed',
      'form',
      'link',
      'meta',
      'base',
      'template',
      'noscript'
    ],
    FORBID_ATTR: ['srcset', 'sizes', 'background', 'poster', 'ping'],
    KEEP_CONTENT: true,
    RETURN_TRUSTED_TYPE: false
  });
}

// Compatibility bridge for the smoke test and any extension script.
window.ScholiumSafeHtml = {
  escapeHTML,
  sanitizeBookHtml,
  sanitizeAppHtml,
  available: !!DOMPurify
};
