/* Text cleaning for metadata pulled from book files.
 * Rules: NFC normalize; trim; collapse whitespace; remove control chars;
 * decode leftover HTML entities; repair mojibake when clearly broken; drop
 * empty and duplicate list entries; cap lengths; never render remote content.
 */
const bidi = require('./bidi');

const NAMED_ENTITIES = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: '\u00A0',
  copy: '\u00A9',
  reg: '\u00AE',
  trade: '\u2122',
  hellip: '\u2026',
  mdash: '\u2014',
  ndash: '\u2013',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201C',
  rdquo: '\u201D',
  eacute: '\u00E9',
  egrave: '\u00E8',
  agrave: '\u00E0',
  ccedil: '\u00E7',
  uuml: '\u00FC',
  ouml: '\u00F6',
  auml: '\u00E4',
  szlig: '\u00DF'
};

function decodeHtmlEntities(s) {
  if (typeof s !== 'string') return '';
  return s
    .replace(/&#x([0-9a-fA-F]+);/g, (m, hex) => {
      const cp = parseInt(hex, 16);
      return Number.isFinite(cp) ? safeFromCodePoint(cp) : m;
    })
    .replace(/&#(\d+);/g, (m, dec) => {
      const cp = parseInt(dec, 10);
      return Number.isFinite(cp) ? safeFromCodePoint(cp) : m;
    })
    .replace(/&([a-zA-Z]{2,8});/g, (m, name) => {
      const lower = name.toLowerCase();
      return NAMED_ENTITIES[lower] !== undefined ? NAMED_ENTITIES[lower] : m;
    });
}

function safeFromCodePoint(cp) {
  if (cp === 0 || cp === 0xfffe || cp === 0xffff) return '';
  try {
    return String.fromCodePoint(cp);
  } catch (e) {
    return '';
  }
}

const MOJIBAKE_MARKERS = /[\u00C3\u00E2\u00E3\u00C2\u00CE\u00CF\u00E0]/;

// Most suspicious-mojibake repair: the text was UTF-8 that got re-decoded as
// Windows-1252/Latin-1. Re-encode to bytes and decode as UTF-8; keep the fix
// only when the result is valid-looking and has fewer suspicious chars.
function mojibakeRepair(s) {
  if (typeof s !== 'string' || !MOJIBAKE_MARKERS.test(s)) return s;
  const candidates = [];
  try {
    const latin1Bytes = Buffer.from(s, 'latin1');
    const asUtf8 = latin1Bytes.toString('utf8');
    if (!/\uFFFD/.test(asUtf8) && countSuspicious(asUtf8) < countSuspicious(s))
      candidates.push(asUtf8);
  } catch (e) {
    /* fall through */
  }
  // (A UTF-16 round trip used to be tried as well; it only interleaves NUL
  // characters and can never repair anything, so it is gone.)
  if (!candidates.length) return s;
  let best = candidates[0];
  let bestScore = countSuspicious(best);
  for (const c of candidates) {
    const sc = countSuspicious(c);
    if (sc < bestScore) {
      bestScore = sc;
      best = c;
    }
  }
  try {
    return best.normalize('NFC');
  } catch (e) {
    return best;
  }
}

function countSuspicious(s) {
  if (!s) return 0;
  let n = 0;
  const m = s.match(/[\u00C2-\u00C3\u00E2][\u0080-\u00BF]?/g);
  if (m) n += m.length;
  for (const ch of s) {
    if (ch === '\uFFFD') n += 2;
    else if (/[\u0080-\u009F]/.test(ch)) n += 1;
  }
  return n;
}

// Strip control characters (keep \n/\t when allowed by caller)
function stripControlChars(s, keepNewlines) {
  let out = '';
  for (const ch of s) {
    const c = ch.codePointAt(0);
    if (c === 0x09) {
      if (keepNewlines) out += '\t';
      else out += ' ';
      continue;
    }
    if ((c === 0x0a || c === 0x0d) && keepNewlines) {
      out += '\n';
      continue;
    }
    if (c < 0x20 || c === 0x7f) continue;
    if (c >= 0xd800 && c <= 0xdfff) continue; // lone surrogates
    if (c >= 0xfff0 && c <= 0xffff) continue; // BOM/reset etc.
    out += ch;
  }
  return out;
}

/** Main cleaner. opts: {keepNewlines, keepEntities, allowOverrides} */
function cleanString(s, options = {}) {
  if (s === null || s === undefined) return '';
  if (typeof s !== 'string') s = String(s);
  let out = stripControlChars(s, options.keepNewlines === true);
  if (options.decodeEntities !== false) out = decodeHtmlEntities(out);
  out = bidi.stripBidiOverrides(out);
  out = mojibakeRepair(out);
  if (options.keepNewlines === true) {
    // collapse spaces/tabs, strip padding around newlines, keep at most \n\n
    out = out
      .replace(/[ \t]*\r?\n[ \t]*/g, '\n')
      .replace(/[ \t]+/g, ' ')
      .replace(/\n{3,}/g, '\n\n');
  } else {
    out = out.replace(/\s+/g, ' ');
  }
  try {
    out = out.normalize('NFC');
  } catch (e) {
    /* keep as-is */
  }
  return out.trim();
}

// ---------- junk detection ----------
const JUNK_TITLE_PATTERNS = [
  /^untitled/i,
  /^unknown/i,
  /^n\/?\/?a$/i,
  /^microsoft word\s*-/i,
  /^\s*$/
];
const JUNK_AUTHOR_VALUES = [
  'unknown',
  'admin',
  'user',
  'administrator',
  'author',
  'calibre',
  'untitled',
  'n/a',
  'none',
  'generic',
  'default',
  'reader'
];

function isJunkAuthor(a) {
  if (typeof a !== 'string') return true;
  const v = a.trim().toLowerCase();
  if (!v) return true;
  return JUNK_AUTHOR_VALUES.includes(v);
}

const TITLE_CAP = 500;
const DESCRIPTION_RAW_CAP = 20000;
const AUTHOR_CAP = 200;
const SUBJECT_CAP = 200;

function capText(s, max) {
  if (typeof s !== 'string') return '';
  if (s.length <= max) return s;
  // Slice on a codepoint boundary where possible.
  let cut = max;
  while (cut > 0 && (s.charCodeAt(cut - 1) & 0xfc00) === 0xd800) cut--;
  return s.slice(0, cut);
}

/** HTML to sanitized plain text; keeps paragraph breaks; never follows links. */
function htmlToPlainText(html) {
  if (!html) return '';
  let s = String(html);
  // Drop scripts/styles/comments; then tags.
  s = s.replace(/<script[\s\S]*?<\/script>/gi, ' ');
  s = s.replace(/<style[\s\S]*?<\/style>/gi, ' ');
  s = s.replace(/<!--[\s\S]*?-->/g, ' ');
  s = s.replace(/<head[\s\S]*?<\/head>/gi, ' ');
  // closing block tags start a new paragraph; opening block tags just separate words
  s = s.replace(/<\/\s*(br|p|div|h[1-6]|li|tr)\b[^>]*>/gi, '\n');
  s = s.replace(/<(br|p|div|h[1-6]|li|tr)\b[^>]*>/gi, ' ');
  s = s.replace(/<[^>]+>/g, ' ');
  return cleanString(s, { keepNewlines: true });
}

module.exports = {
  cleanString,
  stripControlChars,
  decodeHtmlEntities,
  mojibakeRepair,
  isJunkAuthor,
  capText,
  htmlToPlainText,
  TITLE_CAP,
  DESCRIPTION_RAW_CAP,
  AUTHOR_CAP,
  SUBJECT_CAP
};
