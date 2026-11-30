/* Phase 1 extractor front end. Every extractXxx takes a Buffer and returns a
 * bounded result, { raw } where raw holds cleaned metadata (extractPdf returns
 * it in a Promise). Extractors never throw and never touch the filesystem
 * (worker-safe). Sniffing is content-first; the extension is only a hint.
 */
const zipopen = require('../zipopen');
const taropen = require('../taropen');
const comicArchive = require('../comicarchive');
const xmlsafe = require('../xmlsafe');
const isbn = require('../isbn');
const sorts = require('../sorts');
const clean = require('../clean');

// Deduped logging for swallowed cover errors (once per distinct message per process)
const _coverErrorLogged = new Set();
function logCoverErrorOnce(msg) {
  if (!_coverErrorLogged.has(msg)) {
    _coverErrorLogged.add(msg);
    console.error('[cover] ' + msg);
  }
}

/* ---------- shared record shape (also the golden contract) ---------- */
function emptyRecord(format) {
  return {
    format,
    titles: [],
    title: '',
    subtitle: '',
    authors: [],
    contributors: [],
    publisher: '',
    pubDate: '',
    language: '',
    description: '',
    subjects: [],
    series: [],
    identifiers: [],
    uid: null,
    drm: false,
    coverBuffer: null,
    coverFormat: null,
    warnings: [],
    parseStatus: 'ok',
    errorReason: null,
    metaSource: {}
  };
}

function pushIdentifier(rec, rawValue, _scheme) {
  if (!rawValue) return;
  const parsed = isbn.parseIdentifier(String(rawValue).trim());
  if (parsed.scheme === 'none') return;
  rec.identifiers.push({
    scheme: parsed.scheme,
    raw: parsed.raw,
    value: parsed.value,
    value13: parsed.value13,
    valid: parsed.valid
  });
}

function isoDate(y, m, d) {
  const yy = parseInt(y, 10);
  if (!Number.isFinite(yy) || yy < 0) return '';
  const mm = parseInt(m || '1', 10) || 1;
  const dd = parseInt(d || '1', 10) || 1;
  return `${String(yy).padStart(4, '0')}-${String(mm).padStart(2, '0')}-${String(dd).padStart(2, '0')}`;
}

/* Partial-date normalizer: YYYY | YYYY-MM | YYYY-MM-DD, junk years rejected.
 * dcterms:modified is NOT a publication date and is handled separately: meta
 * <property="dcterms:modified"> never lands in dc:date tags below. */
function normalizePartialDate(text) {
  const s = String(text == null ? '' : text).trim();
  const m = /^(\d{4})(?:-(\d{1,2}))?(?:-(\d{1,2}))?/.exec(s);
  if (!m) return '';
  const y = parseInt(m[1], 10);
  if (y < 1000 || y > new Date().getFullYear() + 1) return '';
  let out = String(y).padStart(4, '0');
  if (m[2]) {
    const mo = parseInt(m[2], 10);
    if (!(mo >= 1 && mo <= 12)) return out;
    out += '-' + String(mo).padStart(2, '0');
    if (m[3]) {
      const d = parseInt(m[3], 10);
      if (!(d >= 1 && d <= 31)) return out;
      out += '-' + String(d).padStart(2, '0');
    }
  } else if (m[3]) {
    return out;
  }
  return out;
}

/* Decode text that may carry a BOM / declared encoding (UTF-16 OPF case). */
function smartBomDecode(buf) {
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3);
  if (buf[0] === 0xff && buf[1] === 0xfe)
    return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff)
    return new TextDecoder('utf-16be').decode(buf.subarray(2));
  const head = buf.subarray(0, Math.min(256, buf.length)).toString('latin1');
  const m = /<\?xml[^>]*encoding=["']([^"']+)["']/i.exec(head);
  if (m) {
    try {
      return new TextDecoder(m[1]).decode(buf);
    } catch (e) {
      /* fall through */
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch (e) {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

/* ---------- sniffing ---------- */
/* Callers may pass a Uint8Array instead of a Buffer — every extractor and
 * the sniffer need Buffer methods (readUInt16BE, toString('latin1', a, b)).
 * Coerce with a zero-copy view when asked to.
 */
function toBuf(b) {
  if (b == null) return Buffer.alloc(0);
  if (Buffer.isBuffer(b)) return b;
  return Buffer.from(b.buffer, b.byteOffset, b.byteLength);
}
function sniff(bufRaw, ext, opts) {
  const buf = toBuf(bufRaw);
  opts = opts || {};
  const head = buf && buf.length ? buf.subarray(0, Math.min(4096, buf.length)) : Buffer.alloc(0);
  const latin = head.toString('latin1');
  // zip magic
  if (head.length > 4 && head[0] === 0x50 && head[1] === 0x4b) {
    if (opts && Array.isArray(opts.zipContains)) {
      if (opts.zipContains.some((n) => /\.fb2$/i.test(n)))
        return { format: 'fb2', container: 'zip' };
      if (opts.zipContains.some((n) => /\.epub$|mimetype$/i.test(n)))
        return { format: 'epub', container: 'zip' };
    }
    if (/application\/epub\+zip/.test(latin)) return { format: 'epub', container: 'zip' };
    if (Array.isArray(opts.zipContains) && opts.zipContains.some((n) => /ComicInfo\.xml$/i.test(n)))
      return { format: 'comic', container: 'zip' };
    const e = (ext || '').toLowerCase().replace(/^\./, '');
    if (e === 'epub') return { format: 'epub', container: 'zip' };
    if (['cbz', 'cbr', 'cb7', 'cbt'].includes(e)) return { format: 'comic', container: 'zip' };
    return { format: 'zip', container: 'zip' };
  }
  // tar: a CBT comic (some .cbt files are zips, caught above)
  if (taropen.isTar(buf)) return { format: 'comic', container: 'tar' };
  // PalmDB
  if (head.length > 68 && latin.slice(60, 68) === 'BOOKMOBI')
    return { format: 'mobi', container: 'palm' };
  // PDF may sit behind junk
  const pdfIdx = latin.indexOf('%PDF-');
  if (pdfIdx !== -1 && pdfIdx < 2048) return { format: 'pdf', container: 'pdf' };
  const text = latin.replace(/^\uFEFF/, '');
  if (/<FictionBook[\s>]/i.test(text) || /<FictionBook/i.test(head.toString('utf8'))) {
    return { format: 'fb2', container: 'text' };
  }
  const e2 = (ext || '').toLowerCase().replace(/^\./, '');
  if (e2 === 'fb2') return { format: 'fb2', container: 'text' };
  if (['txt', 'md', 'rtf', ''].includes(e2)) return { format: 'text', container: 'text' };
  if (/^\s*</.test(text)) return { format: 'text', container: 'text' };
  return { format: 'text', container: 'text' };
}

/* ---------- EPUB ---------- */
function tagAttrs(tag) {
  const attrRe = /([A-Za-z_:][\w:.-]*)\s*=\s*("([^"]*)"|'([^']*)')/g;
  const attrs = {};
  let am;
  while ((am = attrRe.exec(tag)) && Object.keys(attrs).length < 16)
    attrs[am[1]] = am[3] !== undefined ? am[3] : am[4];
  return attrs;
}

/* Every OPF <meta>: its attributes, in whatever order the file has them, and
 * the text of a non-empty element. */
function opfMetas(xml) {
  const out = [];
  const re = /<meta\b([^>]*)>/gi;
  const endRe = /<\/meta\s*>|<meta\b/gi;
  let m;
  while ((m = re.exec(xml)) && out.length < 2000) {
    let text = '';
    if (!/\/\s*$/.test(m[1])) {
      endRe.lastIndex = re.lastIndex;
      const end = endRe.exec(xml);
      if (end && end[0][1] === '/' && end.index - re.lastIndex <= 4096) {
        text = xml.slice(re.lastIndex, end.index);
      }
    }
    out.push({ attrs: tagAttrs(m[1]), text });
  }
  return out;
}

function refinesMap(xml, property) {
  // meta refines="#id" property="p" -> targetId : value
  const map = {};
  const want = property.toLowerCase();
  for (const meta of opfMetas(xml)) {
    const target = /^#([\w.-]+)$/.exec(meta.attrs.refines || '');
    if (target && String(meta.attrs.property || '').toLowerCase() === want)
      map[target[1]] = xmlsafe.decodeEntitiesText(meta.text.replace(/<[^>]*>/g, '')).trim();
  }
  return map;
}

function extractDcTags(xml, local) {
  // namespace-agnostic dc:tag scan; returns [{id, attrs, text}]
  const out = [];
  const re = new RegExp(
    '<(?:dc:)?' +
      local +
      '(?:\\s[^>]*)?(?:\\s*)>([\\s\\S]{0,4096}?)<\\s*\\/\\s*(?:dc:)?' +
      local +
      '\\s*>',
    'gi'
  );
  let m;
  let hops = 0;
  while ((m = re.exec(xml)) && hops++ < 200) {
    const attrs = tagAttrs(m[0].slice(0, m[0].indexOf('>')));
    const id = attrs.id || attrs['xml:id'] || null;
    out.push({ id, attrs, text: m[1] });
    if (m.index === re.lastIndex) re.lastIndex++;
  }
  return out;
}

function authorEntry(name, role, fileAs) {
  const nameClean = clean.cleanString(
    xmlsafe.decodeEntitiesText(String(name || '').replace(/<[^>]*>/g, ' '))
  );
  if (!nameClean) return null;
  const entry = { name: nameClean };
  if (role) entry.role = role;
  if (fileAs) entry.fileAs = clean.cleanString(fileAs);
  entry.sortName =
    fileAs && fileAs.includes(',')
      ? clean.cleanString(fileAs)
      : sorts.authorSortName(nameClean, { fileAs });
  return entry;
}

function pickSeries(rec, opfXml) {
  // EPUB3 belongs-to-collection + calibre fallback; merged into rec.series
  const seqMatches = [];
  const metas = opfMetas(opfXml);
  const collections = metas.filter(
    (meta) =>
      String(meta.attrs.property || '').toLowerCase() === 'belongs-to-collection' &&
      /^[\w.-]+$/.test(meta.attrs.id || '')
  );
  for (const meta of collections.slice(0, 50)) {
    const id = meta.attrs.id;
    const name = xmlsafe.decodeEntitiesText(meta.text.replace(/<[^>]*>/g, '')).trim();
    if (!name) continue;
    const entry = { name, indexNum: null, indexText: null };
    const refMeta = refinesMap(opfXml, 'collection-type');
    const groupMeta = refinesMap(opfXml, 'group-position');
    if (groupMeta && groupMeta[id] != null) {
      const n = sorts.seriesIndexNum(groupMeta[id]);
      entry.indexNum = n;
      entry.indexText = n === null ? groupMeta[id] : null;
    }
    // include only series collections (or when unknown)
    const ctype = refMeta[id];
    if (!ctype || /series/i.test(ctype)) seqMatches.push(entry);
  }
  if (!seqMatches.length) {
    const named = (name) => {
      const meta = metas.find((x) => x.attrs.name === name && x.attrs.content !== undefined);
      return meta ? meta.attrs.content : null;
    };
    const calibre = named('calibre:series');
    const calibreIdx = named('calibre:series_index');
    if (calibre && calibre.trim()) {
      // NOTE: the index text comes from calibreIdx (calibre is the series NAME)
      const idxText = calibreIdx ? xmlsafe.decodeEntitiesText(String(calibreIdx)).trim() : '';
      const n = idxText ? sorts.seriesIndexNum(idxText) : null;
      seqMatches.push({
        name: xmlsafe.decodeEntitiesText(calibre).trim(),
        indexNum: n,
        indexText: n === null && idxText ? idxText : null
      });
    }
  }
  for (const s of seqMatches) {
    s.sortKey = sorts.titleSortKey(s.name).key;
  }
  rec.series = seqMatches;
}

const FONT_OBF_ALGOS = [
  'idpf.org/2008/embedding',
  'adobe.com/pdf/enc#rc',
  'adobe.com/2006/font',
  'adobe.com/2006/enc'
];

function evaluateEncryption(encXml) {
  // Tags may carry a namespace prefix (enc:EncryptedData) — match both spelled forms.
  const blockRe =
    /<(?:[A-Za-z_][\w.-]*:)?EncryptedData[\s\S]{0,4096}?<\/(?:[A-Za-z_][\w.-]*:)?EncryptedData>/gi;
  let total = 0;
  let contentEncrypted = false;
  let m;
  while ((m = blockRe.exec(encXml)) && total < 2048) {
    total++;
    const block = m[0];
    const am = /<(?:[A-Za-z_][\w.-]*:)?EncryptionMethod[^>]*Algorithm=["']([^"']+)["']/i.exec(
      block
    );
    const algo = (am ? am[1] : '').toLowerCase();
    const isFontObf = FONT_OBF_ALGOS.some((f) => algo.indexOf(f) !== -1);
    if (!isFontObf) contentEncrypted = true;
  }
  if (total === 0) return { encrypted: false, drm: false };
  return { encrypted: true, drm: contentEncrypted };
}

function resolveRelPath(basePath, href) {
  if (!href || href.startsWith('data:')) return null;
  const h = href.split('#')[0];
  if (!h) return null;
  let full;
  if (/^[a-z]+:\/\//i.test(h)) return null; // absolute URL never read
  if (h.startsWith('/')) {
    full = h.replace(/^\/+/, '');
  } else {
    const dir = basePath ? basePath.slice(0, basePath.lastIndexOf('/') + 1) : '';
    full = dir + h;
  }
  const norm = [];
  for (const part of full.split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..') {
      norm.pop();
      continue;
    }
    norm.push(part);
  }
  return norm.join('/');
}

function findCoverInXhtml(entriesByname, xhtmlName, xhtmlText, _depth) {
  const imgRe = /<img[^>]+src=["']([^"']+)["']/gi;
  let m;
  let hops = 0;
  while ((m = imgRe.exec(xhtmlText)) && hops++ < 20) {
    const target = resolveRelPath(xhtmlName, xmlsafe.decodeEntitiesText(m[1]));
    if (target && entriesByname[target]) return entriesByname[target];
  }
  return null;
}

function extractEpub(bufRaw) {
  const buf = toBuf(bufRaw);
  const rec = emptyRecord('epub');
  try {
    // Only a handful of entries are read, each under its own cap, so the
    // archive-wide budget would only refuse image-heavy books over 256 MiB.
    const z = zipopen.openZip(buf, { maxTotalDecompressed: Infinity });
    if (!z.ok) {
      rec.parseStatus = 'error';
      rec.errorReason = z.reason || 'zip';
      return { raw: rec };
    }
    const entriesByName = {};
    for (const e of z.entries) entriesByName[e.name] = e;

    // container.xml -> rootfile(s)
    const containerRead = z.readEntry('META-INF/container.xml', { maxBytes: 512 * 1024 });
    if (!containerRead.ok) {
      rec.parseStatus = 'error';
      rec.errorReason = 'no_container_xml';
      return { raw: rec };
    }
    const containerText = xmlsafe.decodeEntitiesText(smartBomDecode(containerRead.data));
    const rootM = /full-path\s*=\s*["']([^"']+)["']/.exec(containerText);
    if (!rootM) {
      rec.parseStatus = 'error';
      rec.errorReason = 'no_rootfile';
      return { raw: rec };
    }
    const rootpath = resolveRelPath('', xmlsafe.decodeEntitiesText(rootM[1]));
    const opfEntry = rootpath ? entriesByName[rootpath] : null;
    if (!opfEntry) {
      rec.parseStatus = 'error';
      rec.errorReason = 'opf_missing';
      return { raw: rec };
    }
    const opfRead = z.readEntry(opfEntry.name, { maxBytes: xmlsafe.MAX_XML_BYTES });
    if (!opfRead.ok) {
      rec.parseStatus = 'error';
      rec.errorReason =
        opfRead.reason === 'compression_bomb' ? 'compression_bomb' : 'opf_read_failed';
      return { raw: rec };
    }
    const opfXmlText = smartBomDecode(opfRead.data);

    // metadata
    const titles = extractDcTags(opfXmlText, 'title');
    const typeMap = refinesMap(opfXmlText, 'title-type');
    const seqMap = refinesMap(opfXmlText, 'display-seq');
    for (const t of titles) {
      const text = clean.cleanString(xmlsafe.decodeEntitiesText(t.text.replace(/<[^>]*>/g, ' ')));
      if (!text) continue;
      const type = typeMap[t.id] || '';
      const item = { text, type: type || undefined, sortKey: sorts.titleSortKey(text).key };
      if (seqMap[t.id] != null) item.seq = sorts.seriesIndexNum(seqMap[t.id]);
      rec.titles.push(item);
    }
    const mainTitle =
      rec.titles.find((t) => t.type === 'main') ||
      rec.titles.find((t) => !t.type) ||
      rec.titles[0];
    if (mainTitle) rec.title = mainTitle.text;
    const subtitleEntry = rec.titles.find((t) => /subtitle/i.test(t.type || ''));
    if (subtitleEntry) rec.subtitle = subtitleEntry.text;

    // creators/contributors
    const roleMap = refinesMap(opfXmlText, 'role');
    const fileAsMap = refinesMap(opfXmlText, 'file-as');
    const creators = extractDcTags(opfXmlText, 'creator');
    for (const c of creators) {
      const a = authorEntry(c.text, roleMap[c.id], fileAsMap[c.id]);
      if (a) rec.authors.push(a);
    }
    const contributors = extractDcTags(opfXmlText, 'contributor');
    for (const c of contributors) {
      const a = authorEntry(c.text, roleMap[c.id], fileAsMap[c.id]);
      if (a) rec.contributors.push(a);
    }

    const lang = extractDcTags(opfXmlText, 'language');
    if (lang[0])
      rec.language =
        clean.cleanString(xmlsafe.decodeEntitiesText(lang[0].text)).toLowerCase() || '';
    const pub = extractDcTags(opfXmlText, 'publisher');
    if (pub[0]) rec.publisher = clean.cleanString(xmlsafe.decodeEntitiesText(pub[0].text));
    // dc:date is the publication date; dcterms:modified lives in <meta property>, never here
    for (const dt of extractDcTags(opfXmlText, 'date')) {
      const norm = normalizePartialDate(
        xmlsafe.decodeEntitiesText(dt.text.replace(/<[^>]*>/g, ' '))
      );
      if (norm) {
        rec.pubDate = norm;
        break;
      }
    }
    const desc = extractDcTags(opfXmlText, 'description');
    if (desc[0])
      rec.description = clean.capText(
        clean.htmlToPlainText(xmlsafe.decodeEntitiesText(desc[0].text)),
        clean.DESCRIPTION_RAW_CAP
      );
    for (const s of extractDcTags(opfXmlText, 'subject')) {
      const sv = clean.cleanString(xmlsafe.decodeEntitiesText(s.text));
      if (sv && !rec.subjects.includes(sv)) rec.subjects.push(sv);
    }
    for (const idTag of extractDcTags(opfXmlText, 'identifier')) {
      const schemeAttr = (idTag.attrs['opf:scheme'] || idTag.attrs.scheme || '').toUpperCase();
      const value = xmlsafe
        .decodeEntitiesText(idTag.text)
        .replace(/<[^>]*>/g, '')
        .trim();
      if (!value) continue;
      if (idTag.id && rec.uid == null) rec.uid = value;
      if (/^ISBN$/i.test(schemeAttr)) {
        const before = rec.identifiers.length;
        pushIdentifier(rec, value, 'isbn');
        const pushed = rec.identifiers[rec.identifiers.length - 1];
        if (rec.identifiers.length > before && !pushed.valid) rec.identifiers.pop(); // junk isbn
        rec.metaSource.isbn = 'embedded';
      } else {
        pushIdentifier(rec, value, schemeAttr.toLowerCase() || undefined);
      }
    }

    pickSeries(rec, opfXmlText);

    // encryption.xml -> DRM vs font-obfuscation
    const encEntry = entriesByName['META-INF/encryption.xml'];
    if (encEntry) {
      const encRead = z.readEntry(encEntry.name, { maxBytes: 256 * 1024 });
      if (encRead.ok) {
        const enc = evaluateEncryption(encRead.data.toString('utf8'));
        rec.drm = enc.drm;
        if (enc.encrypted && !enc.drm) rec.warnings.push('font-obfuscation-only');
      }
    }

    // cover
    const coverCandidates = [];
    const propRe = /<item\b[^>]*properties=["'][^"']*cover-image[^"']*["'][^>]*>/gi;
    let pm;
    while ((pm = propRe.exec(opfXmlText)) && coverCandidates.length < 8) {
      const hm = /href\s*=\s*["']([^"']+)["']/.exec(pm[0]);
      if (hm) coverCandidates.push(resolveRelPath(rootpath, xmlsafe.decodeEntitiesText(hm[1])));
    }
    if (!coverCandidates.length) {
      const metaCover = opfMetas(opfXmlText).find(
        (meta) => meta.attrs.name === 'cover' && meta.attrs.content
      );
      if (metaCover) {
        const id = xmlsafe.decodeEntitiesText(metaCover.attrs.content);
        const itemRe = new RegExp(
          '<item\\b[^>]*id=["\\x27]' + id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '["\\x27][^>]',
          'i'
        );
        const im = itemRe.exec(opfXmlText);
        if (im) {
          const tag = opfXmlText.slice(im.index, opfXmlText.indexOf('>', im.index) + 1);
          const hm = /href\s*=\s*["']([^"']+)["']/.exec(tag);
          if (hm) coverCandidates.push(resolveRelPath(rootpath, xmlsafe.decodeEntitiesText(hm[1])));
        }
      }
    }
    if (!coverCandidates.length) {
      const refRe = /<reference\b([^>]*)>/gi;
      let rm;
      while ((rm = refRe.exec(opfXmlText)) && !coverCandidates.length) {
        const attrs = tagAttrs(rm[1]);
        if (String(attrs.type || '').toLowerCase() === 'cover' && attrs.href) {
          coverCandidates.push(resolveRelPath(rootpath, xmlsafe.decodeEntitiesText(attrs.href)));
        }
      }
    }

    let coverEntry = null;
    for (const cand of coverCandidates) {
      if (!cand) continue;
      const ce = entriesByName[cand];
      if (!ce) continue;
      const isImageMime2 = /\.(jpe?g|png|gif|webp)$/i.test(ce.name);
      if (/(svg)$/i.test(ce.name) || ce.name.endsWith('.svg')) {
        rec.warnings.push('cover-svg-skipped');
        continue; // SVG cannot become a raster cover, record and move on
      }
      if (!isImageMime2 && !/\.(xhtml|html)$/i.test(ce.name)) continue;
      if (/\.(xhtml|html)$/i.test(ce.name)) {
        // guide-to-page cover: follow the first image inside
        const pageRead = z.readEntry(ce.name, { maxBytes: 512 * 1024 });
        if (pageRead.ok) {
          const target = findCoverInXhtml(entriesByName, ce.name, pageRead.data.toString('utf8'));
          if (target) {
            coverEntry = target;
            break;
          }
        }
        continue;
      }
      coverEntry = ce;
      break;
    }
    if (!coverEntry) {
      // fallback: first manifest image by manifest order
      const itemRe = /<item\b[^>]*media-type=["']image\/(jpe?g|png|gif|webp)["'][^>]*\/?>/gi;
      let im2;
      while ((im2 = itemRe.exec(opfXmlText))) {
        const tag = im2[0];
        const hm = /href\s*=\s*["']([^"']+)["']/.exec(tag);
        if (!hm) continue;
        const target = resolveRelPath(rootpath, xmlsafe.decodeEntitiesText(hm[1]));
        const ce = target && entriesByName[target];
        if (ce && !ce.name.endsWith('.svg')) {
          coverEntry = ce;
          break;
        }
      }
    }
    if (coverEntry) {
      const isSvgFormat = coverEntry.name.endsWith('.svg');
      if (isSvgFormat) {
        rec.warnings.push('cover-svg-skipped');
      } else {
        const coverRead = z.readEntry(coverEntry.name, {
          maxBytes: 30 * 1024 * 1024,
          ratioCap: 600
        });
        if (coverRead.ok && coverRead.data && coverRead.data.length) {
          rec.coverBuffer = coverRead.data;
          rec.coverFormat = coverEntry.name.split('.').pop().toLowerCase();
        } else if (coverRead.reason === 'entry_too_large') {
          rec.warnings.push('cover-too-large-skipped');
        }
      }
    }

    rec.parseStatus = 'ok';
    return { raw: rec };
  } catch (e) {
    rec.parseStatus = 'error';
    rec.errorReason = 'exception: ' + ((e && e.message) || e);
    rec.warnings.push('exception');
    return { raw: rec };
  }
}

/* ---------- PDF ---------- */
// pdf.js (already a dependency, and what the main process uses for PDF import)
// reads the Info dictionary and the XMP packet. Only metadata is read here, so
// no canvas is rendered; pdf.js still probes for DOMMatrix/Path2D/ImageData
// when it loads, so the @napi-rs/canvas shims go in first, as utils/pdf.js does.
let pdfjsPromise = null;
function loadPdfjs() {
  if (!pdfjsPromise) {
    try {
      process.env.DISABLE_SYSTEM_FONTS_LOAD = '1';
      const canvas = require('@napi-rs/canvas');
      if (typeof globalThis.DOMMatrix === 'undefined') globalThis.DOMMatrix = canvas.DOMMatrix;
      if (typeof globalThis.Path2D === 'undefined') globalThis.Path2D = canvas.Path2D;
      if (typeof globalThis.ImageData === 'undefined') globalThis.ImageData = canvas.ImageData;
    } catch (e) {
      /* metadata reading does not draw anything */
    }
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsPromise;
}

function pdfText(value) {
  const first = Array.isArray(value) ? value.find((v) => typeof v === 'string' && v.trim()) : value;
  if (typeof first !== 'string') return '';
  return clean.cleanString(first.replace(/^þÿ/, ''));
}

async function extractPdf(bufRaw) {
  const rec = emptyRecord('pdf');
  let doc = null;
  try {
    const pdfjs = await loadPdfjs();
    const buf = toBuf(bufRaw);
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
      isEvalSupported: false,
      useSystemFonts: false,
      disableFontFace: true,
      stopAtErrors: false,
      verbosity: 0
    }).promise;
    const meta = await doc.getMetadata().catch(() => null);
    const info = (meta && meta.info) || {};
    const xmp = meta && meta.metadata;
    const xmpGet = (name) => {
      try {
        return xmp && typeof xmp.get === 'function' ? xmp.get(name) : '';
      } catch (e) {
        return '';
      }
    };

    const title = pdfText(info.Title) || pdfText(xmpGet('dc:title'));
    if (title) {
      rec.title = title;
      rec.titles.push({ text: title, type: 'main', sortKey: sorts.titleSortKey(title).key });
    }
    const author = pdfText(info.Author) || pdfText(xmpGet('dc:creator'));
    if (author) {
      for (const a of sorts.splitAuthors(author)) {
        if (a.name && !clean.isJunkAuthor(a.name)) {
          rec.authors.push({ name: a.name, role: 'aut', sortName: sorts.authorSortName(a.name) });
        }
      }
    }
    const subject = pdfText(info.Subject) || pdfText(xmpGet('dc:description'));
    if (subject) rec.description = clean.capText(subject, clean.DESCRIPTION_RAW_CAP);
    // Keywords are one free-text field; split on list separators only, so a
    // phrase such as "machine learning" stays one subject.
    for (const k of pdfText(info.Keywords).split(/\s*[,;]\s*/)) {
      const ks = clean.cleanString(k);
      if (ks && !rec.subjects.includes(ks)) rec.subjects.push(ks);
    }
    const language = pdfText(info.Language) || pdfText(xmpGet('dc:language'));
    if (language) rec.language = language.toLowerCase();
    const created =
      typeof info.CreationDate === 'string' && pdfjs.PDFDateString
        ? pdfjs.PDFDateString.toDateObject(info.CreationDate)
        : null;
    if (created && !Number.isNaN(created.getTime())) {
      rec.pubDate = normalizePartialDate(created.toISOString().slice(0, 10));
    }
    if (Number.isInteger(doc.numPages) && doc.numPages > 0) rec.pageCount = doc.numPages;
    if (info.EncryptFilterName) rec.warnings.push('encrypted');
    rec.parseStatus = 'ok';
  } catch (e) {
    rec.parseStatus = 'error';
    rec.errorReason = 'exception: ' + ((e && e.message) || e);
  } finally {
    if (doc) {
      try {
        await doc.destroy();
      } catch (e) {
        /* already gone */
      }
    }
  }
  return { raw: rec };
}

/* ---------- MOBI / AZW3 ---------- */
const EXTH_AUTHOR = 100,
  EXTH_PUBLISHER = 101,
  EXTH_DESCRIPTION = 103,
  EXTH_ISBN = 104,
  EXTH_SUBJECT = 105,
  EXTH_PUBDATE = 106,
  EXTH_UPDATED_TITLE = 503,
  EXTH_LANGUAGE = 524,
  EXTH_COVER_REC = 201,
  EXTH_THUMB_REC = 202;

function extractMobi(bufRaw) {
  const buf = toBuf(bufRaw);
  const rec = emptyRecord('mobi');
  try {
    if (buf.length < 132 || buf.toString('latin1', 60, 68) !== 'BOOKMOBI') {
      rec.parseStatus = 'error';
      rec.errorReason = 'not_mobi';
      return { raw: rec };
    }
    const numRecords = buf.readUInt16BE(76);
    const recordOffsets = [];
    for (let i = 0; i < numRecords && i < 65536; i++) {
      const off = 78 + i * 8;
      if (off + 4 > buf.length) break;
      recordOffsets.push(buf.readUInt32BE(off));
    }
    if (!recordOffsets.length) {
      rec.parseStatus = 'error';
      rec.errorReason = 'no_records';
      return { raw: rec };
    }
    const base = recordOffsets[0];
    if (
      base >= buf.length ||
      buf.length < base + 16 + 4 ||
      buf.toString('latin1', base + 16, base + 20) !== 'MOBI'
    ) {
      rec.parseStatus = 'error';
      rec.errorReason = 'no_mobi_header';
      return { raw: rec };
    }
    const headerLen = buf.readUInt32BE(base + 20);
    const fileVersion = buf.length > base + 16 + 24 ? buf.readUInt32BE(base + 16 + 20) : 0;
    if (fileVersion >= 8) rec.format = 'azw3';
    // EXTH strings and the full name are in the book's own text encoding.
    const cp1252 = buf.length >= base + 32 && buf.readUInt32BE(base + 28) === 1252;
    const decodeText = (start, end) =>
      cp1252
        ? new TextDecoder('windows-1252').decode(buf.subarray(start, end))
        : buf.toString('utf8', start, end);
    // PalmDOC encryption type: 1 and 2 are Mobipocket DRM.
    if (buf.length >= base + 14 && buf.readUInt16BE(base + 12) !== 0) rec.drm = true;

    // The EXTH block, when present, directly follows the MOBI header.
    let exthOff = -1;
    const dynExth = base + 16 + headerLen;
    if (dynExth + 12 <= buf.length && buf.toString('latin1', dynExth, dynExth + 4) === 'EXTH')
      exthOff = dynExth;

    const exthValues = { subject: [] };
    if (exthOff !== -1 && exthOff + 12 <= buf.length) {
      const count = buf.readUInt32BE(exthOff + 8);
      let p = exthOff + 12;
      for (let i = 0; i < count && i < 4096; i++) {
        if (p + 8 > buf.length) break;
        const type = buf.readUInt32BE(p);
        const recLen = buf.readUInt32BE(p + 4);
        if (recLen < 8 || p + recLen > buf.length) break;
        const val = decodeText(p + 8, p + recLen).replace(/\0+$/g, '');
        switch (type) {
          case EXTH_AUTHOR:
            exthValues.author = val;
            break;
          case EXTH_PUBLISHER:
            exthValues.publisher = val;
            break;
          case EXTH_DESCRIPTION:
            exthValues.description = val;
            break;
          case EXTH_ISBN:
            exthValues.isbn = val;
            break;
          case EXTH_SUBJECT:
            if (val) exthValues.subject.push(clean.cleanString(val));
            break;
          case EXTH_PUBDATE:
            exthValues.pubDate = val;
            break;
          case EXTH_UPDATED_TITLE:
            exthValues.updatedTitle = val;
            break;
          case EXTH_LANGUAGE:
            exthValues.language = val;
            break;
          // 201 and 202 are 4-byte integers, counted from the first image record.
          case EXTH_COVER_REC:
            exthValues.coverRec = recLen >= 12 ? buf.readUInt32BE(p + 8) : null;
            break;
          case EXTH_THUMB_REC:
            exthValues.thumbRec = recLen >= 12 ? buf.readUInt32BE(p + 8) : null;
            break;
          default:
            break;
        }
        p += recLen;
      }
    }

    // Full name: record 0 offsets 84 and 88 hold its offset (from the start of
    // record 0) and its length.
    let headerTitle = null;
    if (buf.length >= base + 92) {
      const titleOfs = buf.readUInt32BE(base + 84);
      const titleLen = buf.readUInt32BE(base + 88);
      if (titleLen > 0 && titleLen < 1024 && base + titleOfs + titleLen <= buf.length) {
        headerTitle = decodeText(base + titleOfs, base + titleOfs + titleLen).replace(/\0+$/g, '');
      }
    }
    const title = headerTitle || exthValues.updatedTitle || '';
    if (title) {
      rec.title = clean.cleanString(title);
      rec.titles.push({
        text: rec.title,
        type: 'main',
        sortKey: sorts.titleSortKey(rec.title).key
      });
    }
    if (exthValues.author) {
      for (const a of sorts.splitAuthors(clean.cleanString(exthValues.author))) {
        if (a.name && !clean.isJunkAuthor(a.name)) {
          rec.authors.push({ name: a.name, role: 'aut', sortName: sorts.authorSortName(a.name) });
        }
      }
    }
    if (exthValues.publisher) rec.publisher = clean.cleanString(exthValues.publisher);
    if (exthValues.description)
      rec.description = clean.capText(
        clean.htmlToPlainText(xmlsafe.decodeEntitiesText(exthValues.description)),
        clean.DESCRIPTION_RAW_CAP
      );
    if (exthValues.isbn) pushIdentifier(rec, exthValues.isbn, 'isbn');
    for (const s of exthValues.subject) if (s && !rec.subjects.includes(s)) rec.subjects.push(s);
    if (exthValues.pubDate) {
      const d = new Date(exthValues.pubDate);
      if (!Number.isNaN(d.getTime())) rec.pubDate = d.toISOString().slice(0, 10);
      else if (/(19|20)\d{2}/.test(exthValues.pubDate))
        rec.pubDate = exthValues.pubDate.slice(0, 10);
    }
    if (exthValues.language) rec.language = clean.cleanString(exthValues.language).toLowerCase();

    // cover record
    const firstImageIndex = buf.length >= base + 112 ? buf.readUInt32BE(base + 108) : 0xffffffff;
    const hasImages = firstImageIndex !== 0xffffffff && firstImageIndex < recordOffsets.length;
    const imageRecord = (n) =>
      hasImages && n != null && n !== 0xffffffff ? firstImageIndex + n : null;
    let coverIdx = imageRecord(exthValues.coverRec);
    if (coverIdx == null) coverIdx = imageRecord(exthValues.thumbRec);
    if (coverIdx == null && hasImages) coverIdx = firstImageIndex;
    const readRecordImage = (idx) => {
      if (idx == null || idx >= recordOffsets.length || idx < 0) return null;
      const start = recordOffsets[idx];
      const end = idx + 1 < recordOffsets.length ? recordOffsets[idx + 1] : buf.length;
      if (start >= buf.length || end <= start) return null;
      const slice = buf.subarray(start, Math.min(start + 16, end));
      if (slice[0] === 0xff && slice[1] === 0xd8) return buf.subarray(start, end);
      if (slice[0] === 0x89 && slice[1] === 0x50) return buf.subarray(start, end);
      return null;
    };
    let coverBuf = readRecordImage(coverIdx);
    if (!coverBuf) {
      // linear scan, from the first image record when the header names one
      const scanFrom = hasImages ? firstImageIndex : 1;
      for (let i = scanFrom; i < recordOffsets.length && i < scanFrom + 4096; i++) {
        coverBuf = readRecordImage(i);
        if (coverBuf) break;
      }
    }
    if (coverBuf) {
      rec.coverBuffer = coverBuf;
      rec.coverFormat = coverBuf[0] === 0x89 ? 'png' : 'jpeg';
    }
    rec.parseStatus = 'ok';
    return { raw: rec };
  } catch (e) {
    rec.parseStatus = 'error';
    rec.errorReason = 'exception: ' + ((e && e.message) || e);
    return { raw: rec };
  }
}

/* ---------- FB2 ---------- */
function extractFb2(bufOrXml) {
  const rec = emptyRecord('fb2');
  try {
    const xmlText = typeof bufOrXml === 'string' ? bufOrXml : smartBomDecode(toBuf(bufOrXml));
    if (!xmlText || !/<FictionBook[\s>]/i.test(xmlText.slice(0, 4096))) {
      rec.parseStatus = 'error';
      rec.errorReason = 'not_fb2';
      return { raw: rec };
    }
    // Only the tags read below: 'binary' alone would copy out every image.
    const tags = xmlsafe.targetedTagExtract(xmlText, [
      'book-title',
      'lang',
      'annotation',
      'genre',
      'description'
    ]);
    const stripOne = (arr) =>
      arr && arr.length
        ? clean.cleanString(xmlsafe.decodeEntitiesText(arr[0].replace(/<[^>]*>/g, ' ')))
        : '';
    const bookTitle = stripOne(tags['book-title']);
    if (bookTitle) {
      rec.title = bookTitle;
      rec.titles.push({
        text: bookTitle,
        type: 'main',
        sortKey: sorts.titleSortKey(bookTitle).key
      });
    }
    // authors: each <author> block carries first/middle/last OR nickname. Only
    // <title-info> names the book's authors: <document-info> names whoever made
    // the FB2 file, and <src-title-info> the authors of the original.
    const titleInfo = /<title-info[\s>][\s\S]*?<\/title-info\s*>/i.exec(xmlText);
    const authorScope = titleInfo ? titleInfo[0] : xmlText;
    const authorBlocks = /<author>([\s\S]{0,2048}?)<\/author>/gi;
    let ab;
    let authorsAdded = 0;
    while ((ab = authorBlocks.exec(authorScope)) && authorsAdded < 64) {
      authorsAdded++;
      const block = ab[1];
      const first = stripOne([(/<first-name>([^<]*)<\/first-name>/i.exec(block) || [])[1] || '']);
      const middle = stripOne([
        (/<middle-name>([^<]*)<\/middle-name>/i.exec(block) || [])[1] || ''
      ]);
      const last = stripOne([(/<last-name>([^<]*)<\/last-name>/i.exec(block) || [])[1] || '']);
      const nick = stripOne([(/<nickname>([^<]*)<\/nickname>/i.exec(block) || [])[1] || '']);
      let name = last ? last + ', ' + [first, middle].filter(Boolean).join(' ') : nick;
      name = name.trim().replace(/,$/, ''); // "Last," when given empty
      if (!name) continue;
      if (clean.isJunkAuthor(name)) continue;
      rec.authors.push({ name, role: 'aut', sortName: sorts.authorSortName(name) });
    }
    const annotation =
      tags['annotation'] && tags['annotation'].length
        ? clean.htmlToPlainText(xmlsafe.decodeEntitiesText(tags['annotation'][0]))
        : '';
    if (annotation) rec.description = clean.capText(annotation, clean.DESCRIPTION_RAW_CAP);
    const bodyDesc =
      tags['description'] && tags['description'].length
        ? clean.htmlToPlainText(xmlsafe.decodeEntitiesText(tags['description'][0]))
        : '';
    if (!rec.description && bodyDesc)
      rec.description = clean.capText(bodyDesc, clean.DESCRIPTION_RAW_CAP);
    for (const g of tags['genre'] || []) {
      const gv = clean.cleanString(xmlsafe.decodeEntitiesText(g));
      if (gv && !rec.subjects.includes(gv)) rec.subjects.push(gv);
    }
    const lang = stripOne(tags['lang']);
    if (lang) rec.language = lang.toLowerCase();
    const seq = xmlText.match(/<sequence\s+[^>]*>/i);
    if (seq) {
      const nameM = /name\s*=\s*["']([^"']+)["']/i.exec(seq[0]);
      const numM = /number\s*=\s*["']([^"']*)["']/i.exec(seq[0]);
      if (nameM && nameM[1].trim()) {
        const n = numM ? sorts.seriesIndexNum(numM[1]) : null;
        rec.series.push({
          name: xmlsafe.decodeEntitiesText(nameM[1]).trim(),
          indexNum: n,
          indexText: n === null && numM ? numM[1] : null,
          sortKey: sorts.titleSortKey(xmlsafe.decodeEntitiesText(nameM[1])).key
        });
      }
    }
    // publisher from publish-info
    const publishIdx = xmlText.indexOf('<publish-info');
    if (publishIdx !== -1) {
      const pubBlock = xmlText.slice(publishIdx, Math.min(publishIdx + 8192, xmlText.length));
      const pubM = /<publisher[^>]*>([^<]{0,512}?)<\s*\/\s*publisher>/i.exec(pubBlock);
      if (pubM) rec.publisher = clean.cleanString(xmlsafe.decodeEntitiesText(pubM[1]));
      const yearM = /<year[^>]*>([^<]{0,64}?)<\s*\/\s*year>/i.exec(pubBlock);
      const dateM = /<date[^>]*>([^<]{0,64}?)<\s*\/\s*date>/i.exec(pubBlock);
      const chosen = yearM ? yearM[1] : dateM ? dateM[1] : '';
      const ym = /(19|20)\d{2}/.exec(chosen);
      if (ym) rec.pubDate = ym[0] + '-01-01';
    }
    // cover binary
    const coverImg = /<coverpage>[\s\S]{0,1024}?<image\s+[^>]*href=["']#([^"']+)["']/i.exec(
      xmlText
    );
    if (coverImg) {
      const binId = xmlsafe.decodeEntitiesText(coverImg[1]);
      const binRe = new RegExp(
        '<binary\\s+[^>]*id=["\\x27]' +
          binId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') +
          '["\\x27][^>]*>([\\s\\S]{0,4194304}?)<\\s*\\/\\s*binary\\s*>',
        'i'
      );
      const bm = binRe.exec(xmlText);
      if (bm) {
        try {
          const decoded = Buffer.from(bm[1].replace(/\s+/g, ''), 'base64');
          if (decoded.length) {
            rec.coverBuffer = decoded;
            rec.coverFormat = /\.png$/i.test(binId) || decoded[0] === 0x89 ? 'png' : 'jpeg';
          }
        } catch (e) {
          /* bad base64: no cover */
        }
      }
    }
    rec.parseStatus = 'ok';
    return { raw: rec };
  } catch (e) {
    rec.parseStatus = 'error';
    rec.errorReason = 'exception: ' + ((e && e.message) || e);
    return { raw: rec };
  }
}

/* ---------- Comic (CBZ/CBT, ComicInfo.xml) ---------- */
function extractComic(bufRaw) {
  const buf = toBuf(bufRaw);
  const rec = emptyRecord('comic');
  try {
    const z = comicArchive.openComic(buf);
    if (!z.ok) {
      rec.parseStatus = 'error';
      rec.errorReason = z.reason || 'zip';
      return { raw: rec };
    }
    const infoEntry = z.entries.find((e) => /(^|\/)ComicInfo\.xml$/i.test(e.name));
    if (infoEntry) {
      const infoRead = z.readEntry(infoEntry.name, { maxBytes: 1024 * 1024 });
      if (infoRead.ok) {
        const xmlText = smartBomDecode(infoRead.data);
        const getTag = (name) => {
          const m = new RegExp(
            '<' + name + '[^>]*>([^<]{0,4096}?)<\\s*\\/\\s*' + name + '\\s*>',
            'i'
          ).exec(xmlText);
          return m ? clean.cleanString(xmlsafe.decodeEntitiesText(m[1])) : '';
        };
        const title = getTag('Title');
        if (title) {
          rec.title = title;
          rec.titles.push({ text: title, type: 'main', sortKey: sorts.titleSortKey(title).key });
        }
        const seriesName = getTag('Series');
        const number = getTag('Number');
        const n = number ? sorts.seriesIndexNum(number) : null;
        if (seriesName) {
          rec.series.push({
            name: seriesName,
            indexNum: n,
            indexText: n === null ? number || null : null,
            sortKey: sorts.titleSortKey(seriesName).key
          });
        }
        const roles = [
          ['Writer', 'aut'],
          ['Penciller', 'art'],
          ['Inker', 'ink'],
          ['Colorist', 'clr'],
          ['Letterer', 'ltr'],
          ['CoverArtist', 'cover']
        ];
        for (const [tag, role] of roles) {
          const val = getTag(tag);
          if (!val) continue;
          for (const a of sorts.splitAuthors(val)) {
            if (a.name && !clean.isJunkAuthor(a.name)) {
              rec.authors.push({ name: a.name, role, sortName: sorts.authorSortName(a.name) });
            }
          }
        }
        rec.publisher = getTag('Publisher');
        const y = getTag('Year'),
          mo = getTag('Month'),
          d = getTag('Day');
        rec.pubDate = isoDate(y, mo, d) || '';
        const summary = getTag('Summary');
        if (summary) rec.description = clean.capText(summary, clean.DESCRIPTION_RAW_CAP);
        const langIso = getTag('LanguageISO');
        if (langIso) rec.language = langIso.toLowerCase();
      }
    }
    if (!rec.title) {
      // fall back to filename when ComicInfo didn't yield one
      if (rec.series.length) rec.title = rec.series[0].name;
    }
    // cover = first page in reading order (the reader's own page rules)
    const images = comicArchive
      .pageEntries(z)
      .filter(
        (e) =>
          /\.(jpe?g|png|gif|webp)$/i.test(e.name) &&
          !/(^|\/)[\w-]*(?:thumb|cover-now|______fadeIn)[^\w]*$/i.test(e.name)
      );
    for (const imgEntry of images) {
      if (imgEntry.name.endsWith('.svg')) continue;
      const read = z.readEntry(imgEntry.name, { maxBytes: 30 * 1024 * 1024, ratioCap: 600 });
      if (read.ok && read.data && read.data.length) {
        rec.coverBuffer = read.data;
        rec.coverFormat = imgEntry.name.split('.').pop().toLowerCase();
        break;
      }
      if (!read.ok) {
        logCoverErrorOnce(
          'Comic cover read failed: ' + imgEntry.name + ' (' + (read.reason || 'unknown') + ')'
        );
      }
    }
    rec.parseStatus = 'ok';
    return { raw: rec };
  } catch (e) {
    rec.parseStatus = 'error';
    rec.errorReason = 'exception: ' + ((e && e.message) || e);
    return { raw: rec };
  }
}

/* ---------- DOCX (Office Open XML core properties) ---------- */
function extractDocx(z) {
  const rec = emptyRecord('docx');
  const core = z.readEntry('docProps/core.xml', { maxBytes: 1024 * 1024 });
  if (core.ok) {
    const tags = xmlsafe.targetedTagExtract(smartBomDecode(core.data), [
      'title',
      'creator',
      'description',
      'subject',
      'keywords',
      'language',
      'created'
    ]);
    const first = (name) =>
      tags[name] && tags[name].length
        ? clean.cleanString(xmlsafe.decodeEntitiesText(tags[name][0].replace(/<[^>]*>/g, ' ')))
        : '';
    const title = first('title');
    if (title) {
      rec.title = title;
      rec.titles.push({ text: title, type: 'main', sortKey: sorts.titleSortKey(title).key });
    }
    for (const a of sorts.splitAuthors(first('creator'))) {
      if (a.name && !clean.isJunkAuthor(a.name)) {
        rec.authors.push({ name: a.name, role: 'aut', sortName: sorts.authorSortName(a.name) });
      }
    }
    const description = first('description');
    if (description) rec.description = clean.capText(description, clean.DESCRIPTION_RAW_CAP);
    for (const subject of [first('subject'), ...first('keywords').split(/\s*[,;]\s*/)]) {
      if (subject && !rec.subjects.includes(subject)) rec.subjects.push(subject);
    }
    const language = first('language');
    if (language) rec.language = language.toLowerCase();
    rec.pubDate = normalizePartialDate(first('created'));
  }
  // Word stores a first-page preview only when "Save thumbnail" was on.
  for (const name of ['docProps/thumbnail.jpeg', 'docProps/thumbnail.jpg', 'docProps/thumbnail.png']) {
    const read = z.entries.some((e) => e.name === name)
      ? z.readEntry(name, { maxBytes: 8 * 1024 * 1024 })
      : null;
    if (read && read.ok && read.data.length) {
      rec.coverBuffer = read.data;
      rec.coverFormat = name.endsWith('.png') ? 'png' : 'jpeg';
      break;
    }
  }
  rec.parseStatus = 'ok';
  return { raw: rec };
}

/* ---------- auto dispatch ---------- */

/* Async by nature of the PDF extractor (pdf.js loads are Promise-based);
 * every other path resolves synchronously inside the Promise. */
async function extractAuto(bufRaw, ext, opts) {
  try {
    const buf = toBuf(bufRaw);
    const s = sniff(buf, ext, opts);
    if (s.format === 'zip') {
      // container inspection: epub-like? fb2 wrapper? comic? — bounded single zip
      // listing (names only; each extractor below caps what it reads)
      const z = zipopen.openZip(buf, { maxTotalDecompressed: Infinity });
      if (z.ok) {
        const names = z.entries.map((e) => e.name);
        if (names.some((n) => n === 'mimetype' || n === 'META-INF/container.xml')) {
          const r = extractEpub(buf);
          if (r.raw.parseStatus === 'ok' || r.raw.parseStatus === 'partial') return r;
        }
        if (names.some((n) => /\.fb2$/i.test(n))) return extractFb2FromZip(buf, z);
        // A Word document is a zip with images too; it is not a comic.
        if (names.includes('word/document.xml')) return extractDocx(z);
        if (
          names.some((n) => /(^|\/)ComicInfo\.xml$/i.test(n)) ||
          names.some((n) => /\.(jpe?g|png|gif|webp)$/i.test(n))
        ) {
          return extractComic(buf);
        }
      }
      return { raw: emptyRecord('zip') };
    }
    switch (s.format) {
      case 'epub':
        return extractEpub(buf);
      case 'pdf':
        return await extractPdf(buf);
      case 'mobi':
      case 'azw3':
        return extractMobi(buf);
      case 'fb2':
        return extractFb2(buf);
      case 'comic':
        return extractComic(buf);
      default: {
        const rec = emptyRecord('text');
        rec.parseStatus = 'error';
        rec.errorReason = 'unsupported_format';
        return { raw: rec };
      }
    }
  } catch (e) {
    const rec = emptyRecord('text');
    rec.parseStatus = 'error';
    rec.errorReason = 'exception: ' + ((e && e.message) || e);
    return { raw: rec };
  }
}

function extractFb2FromZip(buf, z) {
  const fb2Entry = z.entries.find((e) => /\.fb2$/i.test(e.name));
  if (!fb2Entry) return { raw: emptyRecord('fb2') };
  if (fb2Entry.uncompSize > 64 * 1024 * 1024) {
    const rec = emptyRecord('fb2');
    rec.parseStatus = 'error';
    rec.errorReason = 'entry_too_large';
    return { raw: rec };
  }
  const read = zipopen.readEntry(buf, fb2Entry, { maxBytes: 64 * 1024 * 1024, ratioCap: 600 });
  if (!read.ok) {
    const rec = emptyRecord('fb2');
    rec.parseStatus = 'error';
    rec.errorReason = read.reason;
    return { raw: rec };
  }
  // header only parse path may not need to decode plain text body
  const result = extractFb2(read.data);
  result.raw.format = 'fb2';
  return result;
}

module.exports = {
  sniff,
  extractEpub,
  extractPdf,
  extractMobi,
  extractFb2,
  extractComic,
  extractDocx,
  extractAuto,
  extractFb2FromZip,
  emptyRecord
};
