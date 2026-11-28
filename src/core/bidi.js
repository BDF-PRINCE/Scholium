/* Alphabet / normalization / direction helpers for user-visible strings.
 *
 * Our collation story (documented in un-needed/docs/METADATA.md): the project language is
 * JavaScript/Node 18+ with full ICU, so Intl.Collator is used as the platform
 * collator; when Intl is missing at runtime we fall back to NFKD fold +
 * natural compare.  No locale-dependent parsing of dates or numbers anywhere.
 */
const Collator = typeof Intl !== 'undefined' && Intl.Collator ? Intl.Collator : null;

let COLLATOR = null;

function collator() {
  if (!COLLATOR) {
    try {
      // Explicit locale list = deterministic across machines/libs. The rules
      // are still Unicode-correct for mixed-script libraries.
      COLLATOR = new Collator(['und'], { sensitivity: 'base', caseFirst: 'false', numeric: true });
    } catch (e) {
      COLLATOR = null;
    }
  }
  return COLLATOR;
}

function fold(s) {
  if (typeof s !== 'string') return '';
  try {
    // NFKD then drop combining marks (diacritics folded for comparison only)
    return s
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
  } catch (e) {
    return s.toLowerCase();
  }
}

// Natural compare used for names, titles, series numbers etc. Returns <0, 0, >0.
function naturalCompare(a, b) {
  if (typeof a !== 'string') a = String(a || '');
  if (typeof b !== 'string') b = String(b || '');
  const fa = fold(a);
  const fb = fold(b);
  return naturalCmp(fa, fb, 0, fa.length, 0, fb.length);
}

function naturalCmp(a, b, as, ae, bs, be) {
  let ai = as,
    bi = bs;
  while (true) {
    if (ai === ae && bi === be) return 0;
    const pick = (s, i, e) => {
      if (i >= e) return null;
      return s[i];
    };
    const ca = pick(a, ai, ae);
    const cb = pick(b, bi, be);
    const digitA = ca && ca >= '0' && ca <= '9';
    const digitB = cb && cb >= '0' && cb <= '9';
    if (digitA && digitB) {
      // Compare numbers, longer run of digits and greater value wins
      let numA = 0,
        numB = 0,
        dA = ai,
        dB = bi;
      while (dA < ae && a[dA] >= '0' && a[dA] <= '9') {
        numA = Math.min(numA * 10 + (a.charCodeAt(dA) - 48), Number.MAX_SAFE_INTEGER);
        dA++;
      }
      while (dB < be && b[dB] >= '0' && b[dB] <= '9') {
        numB = Math.min(numB * 10 + (b.charCodeAt(dB) - 48), Number.MAX_SAFE_INTEGER);
        dB++;
      }
      if (numA !== numB) return numA < numB ? -1 : 1;
      ai = dA;
      bi = dB;
    } else {
      if (collator()) {
        const ca2 = typeof ca === 'string' ? ca : '';
        const cb2 = typeof cb === 'string' ? cb : '';
        const r = collator().compare(ca2, cb2);
        if (r !== 0) return r;
      } else {
        if (ca !== cb) return ca < cb ? -1 : 1;
      }
      ai++;
      bi++;
    }
  }
}

// ----- script detection (used to decide name inversion policy) -----
function detectScript(text) {
  if (/[\u0590-\u05FF]/.test(text)) return 'hebrew';
  if (/[\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text))
    return 'arabic';
  if (/[\u4E00-\u9FFF\u3400-\u4DBF\uF900-\uFAFF]/.test(text)) return 'cjk';
  if (/[A-Za-z]/.test(text)) return 'latin';
  return 'other';
}

// ----- bidi isolation + override stripping -----
const BIDI_OVERRIDES = /[\u202A-\u202E\u2066-\u2069]/g;

function stripBidiOverrides(s) {
  if (typeof s !== 'string') return '';
  return s.replace(BIDI_OVERRIDES, '');
}

// Wrap a user-provided string in Unicode bidi isolates so it never reorders
// the punctuation around it when embedded in a larger label.
function isolate(text) {
  if (typeof text !== 'string') text = String(text || '');
  const inner = stripBidiOverrides(text);
  if (!inner) return '';
  return '\u2068' + inner + '\u2069';
}

// Compose "Author - Title" style labels; each segment is isolated.
function composeLabel(...parts) {
  const filtered = parts.filter((p) => typeof p === 'string' && p.length > 0);
  if (filtered.length === 0) return '';
  return filtered.map(isolate).join(' - ');
}

module.exports = {
  collator,
  fold,
  naturalCompare,
  detectScript,
  stripBidiOverrides,
  isolate,
  composeLabel
};
