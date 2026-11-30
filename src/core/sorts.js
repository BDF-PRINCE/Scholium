/* Sort keys (stored, not recomputed per comparison) and author-name handling.
 *
 * Keys are NFC-normalised and case-folded; titles also lose a leading article.
 * Natural ordering (page2 before page10) goes through bidi.naturalCompare.
 */
const bidi = require('./bidi');
const clean = require('./clean');

// Leading articles a title sort key drops. Prepositions and name particles
// (of, on, at, van, von, ibn...) are not articles: "On the Road" sorts under
// O and "Von Ryan's Express" under V.
const LATIN_PARTICLES = new Set([
  'the',
  'a',
  'an',
  'de',
  'den',
  'der',
  'des',
  'das',
  'la',
  'le',
  'les',
  'el',
  'los',
  'las',
  '\u2019t',
  "'t",
  '\u2019s',
  "'s"
]);

const AUTHOR_PARTICLES = new Set([
  'van',
  'von',
  'de',
  'del',
  'della',
  'der',
  'den',
  'des',
  'di',
  'da',
  'dos',
  'du',
  'la',
  'le',
  'les',
  'vander',
  'vom',
  'zu',
  'zur',
  'ten',
  'ter',
  'van\u00A0de'
]);

/* ---------- author sort name: "First Middle Last" -> "Last, First M." ---------- */
const NAME_SUFFIXES = /^(jr|sr)\.?$/i;
const ROMAN_SUFFIXES = /^(i{1,3}|iv|v|vi{1,3}|ix|x)$/i;

function splitPersonName(words) {
  // trailing suffixes move to the END of the given-name slot ("King, M. III")
  let end = words.length;
  const suffix = [];
  while (end > 1 && (NAME_SUFFIXES.test(words[end - 1]) || ROMAN_SUFFIXES.test(words[end - 1]))) {
    suffix.unshift(words[end - 1]);
    end--;
  }
  // maximal particle chain immediately before the last surname token
  let start = end - 1;
  let i = end - 2; // token before the last surname word
  while (i > 0 && AUTHOR_PARTICLES.has(words[i].toLowerCase())) {
    start = i--;
  }
  const family = words.slice(start, end).join(' ');
  const given = words.slice(0, start).concat(suffix).join(' ');
  return { family, given };
}

function isLatinScript(text) {
  return /^[A-Za-z\u00C0-\u024F'\u2019.\-\u00A0\s]+$/.test(text);
}

function authorSortName(author, opts) {
  opts = opts || {};
  if (author == null) return '';
  const cleaned0 = bidi.stripBidiOverrides(clean.cleanString(String(author)));
  const raw = cleaned0.replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  // Already-inverted form (contains a comma): keep, cleaned only
  if (raw.includes(',')) return raw;
  if (opts.fileAs && String(opts.fileAs).includes(',')) {
    return bidi.stripBidiOverrides(clean.cleanString(String(opts.fileAs))).trim();
  }
  // Non-Latin scripts: do not reorder name components
  if (!isLatinScript(raw)) return raw;
  const words = raw.split(' ').filter(Boolean);
  if (words.length === 1) return raw;
  const { family, given } = splitPersonName(words);
  if (!given.trim()) return family;
  return family + ', ' + given;
}

/* ---------- splitAuthors: "A & B; C and D" -> [{name, ...}, ...] ---------- */
function splitAuthors(str, opts) {
  opts = opts || {};
  if (!str) return [];
  const s = String(str);
  if (opts.preserveAll) return [{ name: s }];
  const parts = s
    .split(/\s*[;&]\s*/)
    .flatMap((p) => p.split(/\s+and\s+/i))
    .map((p) => bidi.stripBidiOverrides(clean.cleanString(p)).trim())
    .filter(Boolean);
  // also split comma-separated lists, but NOT "Last, First" inversions
  const out = [];
  for (const p of parts) {
    // "A, B" could be a single inverted name or a list: it is kept as one name.
    out.push({ name: p, sortName: authorSortName(p) });
  }
  return out;
}

/* ---------- title sort key: strips leading articles, folds case/diacritics ---------- */
function stripLeadingArticle(folded) {
  const words = folded.split(' ').filter(Boolean);
  while (words.length > 1 && LATIN_PARTICLES.has(words[0]) && !/^[0-9]/.test(words[0])) {
    words.shift();
  }
  return words.join(' ');
}

function foldForSort(raw, opts) {
  opts = opts || {};
  let s = String(raw == null ? '' : raw);
  // decode &egrave;-style leftovers so the key ignores entity form
  s = clean.decodeHtmlEntities(s);
  s = bidi.stripBidiOverrides(s);
  // NFC + casefold only: diacritics stay (prevents false merges in Latin
  // libraries) while case noise does not affect shelf ordering.
  let folded;
  try {
    folded = s.normalize('NFC').toLowerCase();
  } catch (e) {
    folded = s.toLowerCase();
  }
  folded = folded.replace(/\s+/g, ' ').trim();
  // keep letters/digits/national scripts; drop punctuation noise
  folded = folded.replace(
    /[^0-9a-z\u00C0-\u024F\u0370-\u03ff\u0590-\u08ff\u0400-\u04ff\u0600-\u06ff\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af\u00a0\s]/g,
    ' '
  );
  folded = folded.replace(/\s+/g, ' ').trim();
  if (opts.stripArabicArticle === true) {
    folded = folded.replace(/^(\u0627\u0644)/, '');
  }
  return { folded, raw: s };
}

function titleSortKey(raw, opts) {
  const { folded, raw: s } = foldForSort(raw, opts);
  return { key: stripLeadingArticle(folded), raw: s };
}

/* ---------- natural / series helpers ---------- */
function naturalCompare(a, b) {
  return bidi.naturalCompare(String(a || ''), String(b || ''));
}

/* "1.5" -> 1.5; "Book 3" -> 3; "Prequel" -> null */
function seriesIndexNum(v) {
  if (v == null) return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const s = String(v).trim();
  if (!s) return null;
  if (/^[0-9]+(\.[0-9]+)?$/.test(s)) return parseFloat(s);
  // trailing number ("Book 3", "#7")?
  let m = s.match(/(\d+(?:\.\d+)?)\s*$/);
  if (m) return parseFloat(m[1]);
  m = s.match(/^#?\s*(\d+(?:\.\d+)?)/);
  if (m) return parseFloat(m[1]);
  return null;
}

module.exports = {
  sortTitleKey: (raw, opts) => titleSortKey(raw, opts).key,
  titleSortKey,
  authorSortName,
  // Folded like a title, but no article is dropped: "Le Guin" sorts under L.
  authorSortKey: (a) => foldForSort(authorSortName(a)).folded,
  splitAuthors,
  naturalCompare,
  seriesIndexNum,
  LATIN_PARTICLES,
  AUTHOR_PARTICLES
};
