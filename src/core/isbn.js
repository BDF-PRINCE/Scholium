/* Identifier normalization: ISBN-13 canonicalization + scheme router.
 *
 * normalizeIdentifier(raw) -> { raw, scheme, value13, valid }
 *   - isbn  : EAN-13 check digit verified; ISBN-10 upgraded to ISBN-13
 *   - uuid  : urn:uuid:...
 *   - doi   : doi:... or urn:doi:...
 *   - asin  : B00... 10-char Amazon token
 *   - calibre: urn:calibre:...
 *   - google: short alphanumeric Google Books id (sun22888a)
 *   - other : anything else kept verbatim
 */
const SCHEME_RE = {
  uuid: /^urn:uuid:/i,
  doi: /^(doi:|urn:doi:)/i,
  isbn: /^(urn:isbn:|isbn:)/i,
  calibre: /^urn:calibre:/i
};

function digitsOnly(raw) {
  const s = String(raw == null ? '' : raw);
  // strip scheme prefixes before digit extraction
  const noScheme = s.replace(/^(urn:isbn:|urn:uuid:|urn:doi:|urn:calibre:|isbn:)/i, '');
  return noScheme.replace(/[^0-9Xx]/g, '').toUpperCase();
}

function isValidIsbn10(s) {
  if (!/^[0-9]{9}[0-9X]$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 10; i++) {
    const c = s[i];
    const v = i === 9 && c === 'X' ? 10 : c.charCodeAt(0) - 48;
    sum += v * (10 - i);
  }
  return sum % 11 === 0;
}

function isValidIsbn13(s) {
  if (!/^[0-9]{13}$/.test(s)) return false;
  let sum = 0;
  for (let i = 0; i < 13; i++) sum += (s.charCodeAt(i) - 48) * (i % 2 ? 3 : 1);
  return sum % 10 === 0;
}

function isbn10to13(s) {
  const core = '978' + s.slice(0, 9);
  let sum = 0;
  for (let i = 0; i < 12; i++) sum += (core.charCodeAt(i) - 48) * (i % 2 ? 3 : 1);
  const check = (10 - (sum % 10)) % 10;
  return core + check;
}

/* Canonical ISBN-13 from any ISBN-ish string, or null. */
function normalizeIsbn(raw) {
  const s = digitsOnly(raw);
  if (s.length === 13) return isValidIsbn13(s) ? s : null;
  if (s.length === 10) return isValidIsbn10(s) ? isbn10to13(s) : null;
  return null;
}

/* ISBN-13 -> ISBN-10 (GTIN conversion), or null. */
function toIsbn10(isbn13) {
  if (!isValidIsbn13(isbn13)) return null;
  if (String(isbn13).slice(0, 3) !== '978') return null;
  const core = String(isbn13).slice(3, 12);
  let sum = 0;
  for (let i = 0; i < 9; i++) sum += (core.charCodeAt(i) - 48) * (10 - i);
  const check = (11 - (sum % 11)) % 11;
  const checkChar = check === 10 ? 'X' : String(check);
  return core + checkChar;
}

/* Full normalize with scheme routing. Never throws. */
function parseIdentifier(raw) {
  if (raw == null) return { raw: '', scheme: 'none', value13: null, valid: false };
  const rawStr = String(raw);
  const out = { raw: rawStr, scheme: 'other', value: rawStr.trim(), value13: null, valid: false };
  const trimmed = rawStr.trim();
  let stripped = trimmed;
  for (const [scheme, re] of Object.entries(SCHEME_RE)) {
    if (re.test(trimmed)) {
      if (scheme === 'isbn') {
        const n13 = normalizeIsbn(trimmed);
        if (n13) return { raw: rawStr, scheme: 'isbn', value13: n13, valid: true };
        // non-numeric isbn-ish string -> fall through to other schemes
      } else {
        return { raw: rawStr, scheme, value: trimmed, value13: null, valid: false };
      }
      stripped = '';
      break;
    }
  }
  // bare schemes not caught above
  if (stripped.length === 10 && /^B[A-Z0-9]{9}$/.test(stripped.toUpperCase())) {
    return { raw: rawStr, scheme: 'asin', value: stripped, value13: null, valid: true };
  }
  const n13 = normalizeIsbn(trimmed);
  if (n13) return { raw: rawStr, scheme: 'isbn', value13: n13, valid: true };
  if (/^[A-Za-z_][\w-]{8,11}$/.test(trimmed) && !/^[0-9]+$/.test(trimmed)) {
    return { raw: rawStr, scheme: 'google', value: trimmed, value13: null, valid: false };
  }
  if (/^10\.\d{4,9}\/\S+$/.test(trimmed)) {
    return { raw: rawStr, scheme: 'doi', value: trimmed, value13: null, valid: false };
  }
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return { raw: rawStr, scheme: 'uuid', value: trimmed, value13: null, valid: false };
  }
  return { raw: rawStr, scheme: out.scheme, value: out.value, value13: null, valid: false };
}

function normalizeIdentifier(raw) {
  const p = parseIdentifier(raw);
  return { raw: p.raw, scheme: p.scheme, value13: p.value13, valid: p.valid };
}

module.exports = {
  normalizeIsbn,
  normalizeIdentifier,
  parseIdentifier,
  isValidIsbn10,
  isValidIsbn13,
  isbn10to13,
  toIsbn10
};
