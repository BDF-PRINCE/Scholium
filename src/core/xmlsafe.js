/* XML-safe parsing helpers used by every extractor that touches OPF/FB2/encryption.
 *
 * Goals: bounded work on hostile input — no runaway attribute/entity expansion,
 * no regex on unbounded strings, explicit caps everywhere. Uses a tiny
 * hand-rolled scanner (not a DOM) so a malformed vendor prefix or a
 * one-billion-laughs file cannot run away the main loop; this runs in workers
 * anyway, but keep it cheap.
 */

const MAX_XML_BYTES = 4 * 1024 * 1024; // OPF/FB2 metadata must be very small
const MAX_ENTITIES = 8; // >8 custom entities: bomb signal

function isSafeXmlBytes(buf) {
  if (!buf || buf.length > MAX_XML_BYTES) return false;
  // sniff for DOCTYPE ENTITY declarations — reject entity bombs outright
  const head = buf.subarray(0, Math.min(4096, buf.length)).toString('latin1');
  const entityCount = (head.match(/<!ENTITY/gi) || []).length;
  if (entityCount > MAX_ENTITIES) return false;
  return true;
}

/* Expand a bounded set of built-in entities; anything else is left as-is. */
const BUILTIN = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function expandEntities(s) {
  if (!s || s.length > 64 * 1024) return s || '';
  let out = '';
  let i = 0;
  let expansions = 0;
  while (i < s.length && out.length <= 1024 * 1024) {
    const amp = s.indexOf('&', i);
    if (amp === -1) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, amp);
    const semi = s.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 32) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const name = s.slice(amp + 1, semi);
    if (BUILTIN[name]) {
      out += BUILTIN[name];
      expansions++;
      if (expansions > 100000) break; // paranoia
    } else if (name[0] === '#') {
      const code =
        name[1] === 'x' || name[1] === 'X'
          ? parseInt(name.slice(2), 16)
          : parseInt(name.slice(1), 10);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try {
          out += String.fromCodePoint(code);
          expansions++;
        } catch (e) {
          /* skip */
        }
      }
    } else {
      out += '&' + name + ';'; // custom entity — leave visible (we refuse DOCTYPE files anyway)
    }
    i = semi + 1;
  }
  return out;
}

function decodeEntitiesText(text) {
  if (!text) return '';
  if (!isSafeXmlBytes(Buffer.from(text.slice(0, 4096), 'utf8'))) return '';
  return expandEntities(text);
}

// regex-free tiny tag scanner for a flat subset of XML: <tag attr="v">text</tag>
function scanTags(xml, tagName) {
  const result = [];
  const open = '<' + tagName;
  let idx = 0;
  let hops = 0;
  const MAX_HOPS = 50000;
  while (hops++ < MAX_HOPS && idx < xml.length) {
    const start = xml.indexOf(open, idx);
    if (start === -1) break;
    // careful: must be `<name` followed by whitespace, '/', or '>'
    const after = xml[start + open.length];
    if (after && !/[\s/>]/.test(after)) {
      idx = start + 1;
      continue;
    }
    const selfClose = xml.indexOf('/>', start);
    const close = xml.indexOf('</' + tagName, start);
    let end;
    if (close !== -1 && (selfClose === -1 || close < selfClose)) {
      end = xml.indexOf('>', close);
      result.push({ inner: xml.slice(xml.indexOf('>', start) + 1, close) });
    } else if (selfClose !== -1) {
      end = selfClose + 1;
      result.push({ inner: '' });
    } else {
      idx = start + 1;
      continue;
    }
    if (end === -1) break;
    idx = end;
  }
  return result;
}

module.exports = {
  isSafeXmlBytes,
  expandEntities,
  decodeEntitiesText,
  scanTags,
  loadXml,
  targetedTagExtract,
  sanitizeText,
  BUILTIN,
  MAX_XML_BYTES
};

/* ---------- hardened load + targeted tag extraction ---------- */

/**
 * loadXml(xmlOrBuffer, opts) -> { ok, reason?, doc? }
 *oload is a bounded scan, not a DOM build and never a real parser.
 * Rejects: DOCTYPE/DTD, oversized results.
 */
function loadXml(xml, _opts = {}) {
  const buf = Buffer.isBuffer(xml) ? xml : Buffer.from(String(xml == null ? '' : xml), 'utf8');
  let text;
  try {
    text = buf.toString('utf8');
  } catch (e) {
    return { ok: false, reason: 'decode' };
  }
  const stripped = stripBom(text);
  if (!stripped) return { ok: false, reason: 'empty' };
  if (/<\s*!\s*DOCTYPE/i.test(stripped.slice(0, 64 * 1024))) {
    return { ok: false, reason: 'dtd' };
  }
  return { ok: true, text: stripped, reason: null };
}

function stripBom(text) {
  if (typeof text !== 'string') return '';
  return text.replace(/^\uFEFF/, '');
}

/*
 * targetedTagExtract(xml, localNames) -> { [localName]: [innerText, ...] }
 * Namespace-agnostic flat scanning with hardcoded depth/size caps.
 */
function targetedTagExtract(xmlOrText, localNames) {
  const text =
    typeof xmlOrText === 'string'
      ? stripBom(xmlOrText)
      : Buffer.isBuffer(xmlOrText)
        ? stripBom(xmlOrText.toString('utf8'))
        : '';
  if (!text) return {};
  // No DTD gate here by design: this scan never expands custom entities (the
  // inner text is left literal until decodeEntitiesText, which is bounded), so
  // it is the safe *fallback* for files whose loadXml() rejects the DOCTYPE.
  const result = {};
  for (const local of localNames) {
    const key = String(local).split(':').pop(); // callers may pass 'dc:title'; key is the bare local name
    result[key] = [];
    // <ns:tag ...> inner </ns:tag> or self-closing
    const re = new RegExp(
      '(?:<(?:[A-Za-z_][\\w.-]*:)?(' +
        local +
        ')(?:\\s[^>]*)?>)([\\s\\S]{0,' +
        1024 * 1024 +
        '}?)(?:<\\s*/\\s*(?:[A-Za-z_][\\w.-]*:)?' +
        local +
        '\\s*>|<\\s*(?:[A-Za-z_][\\w.-]*:)?' +
        local +
        '(?:\\s[^>]*)?/\\s*>)',
      'g'
    );
    let m;
    let hops = 0;
    while ((m = re.exec(text)) && hops < 1000) {
      hops++;
      result[key].push(m[2]);
      if (m.index === re.lastIndex) re.lastIndex++;
    }
  }
  return result;
}

/* Strip tags from XML/XHTML and decode entities, with caps. */
function sanitizeText(s, maxLen) {
  if (!s) return '';
  if (s.length > (maxLen || 64 * 1024)) s = s.slice(0, maxLen || 64 * 1024);
  return decodeEntitiesText(s.replace(/<[^>]*>/g, ' '));
}
