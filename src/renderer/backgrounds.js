/* ============================================================
   Backgrounds: page, background layer, playback rules and glass.

   An ES module owned by app.js and imported once. Application helpers come in
   as imports, so nothing leaks into the global scope.
   ============================================================ */

import { backgroundsApi } from './ipc.js';
import { escapeHTML, sanitizeAppHtml } from './safe-html.js';
import { showToast, showModal, createCustomDropdown } from './ui.js';

const bgApi = () => backgroundsApi;

('use strict');

const state = {
  settings: null,
  items: [],
  query: '',
  typeFilter: 'all',
  colorFilter: 'all',
  orientationFilter: 'all',
  levelFilter: 'all',
  sort: 'newest',
  colors: new Map(),
  colorPending: new Set(),
  gridEl: null,
  appliedId: '',
  gridTimer: null,
  initialized: false,
  layer: null,
  poster: null,
  video: null,
  videoVisible: false,
  reduceMotion: false,
  battery: null,
  batteryBound: false,
  readerOpen: false,
  readerContainer: null,
  readerTextBased: false,
  readerGlass: false,
  epubDocs: [],
  currentPage: null,
  logged: {},
  settingsTimers: {},
  settingVersions: {},
  progress: null,
  busy: false
};

const LEVEL_CLASS = {
  Low: 'low',
  Medium: 'medium',
  High: 'high',
  'Very high': 'very-high'
};

// ------------------------------------------------------------
// Small helpers
// ------------------------------------------------------------

function esc(value) {
  if (typeof escapeHTML === 'function') return escapeHTML(String(value));
  return String(value).replace(
    /[&<>"']/g,
    (c) =>
      ({
        '&': '&amp;',
        '<': '&lt;',
        '>': '&gt;',
        '"': '&quot;',
        "'": '&#39;'
      })[c]
  );
}

function fileName(filePath) {
  return (
    String(filePath || '')
      .split(/[\\/]/)
      .pop() || 'Background'
  );
}

function mediaUrl(name) {
  return name ? 'scholium-bg://' + name : '';
}

function formatBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 KB';
  if (n < 1024 * 1024) return Math.max(1, Math.round(n / 1024)) + ' KB';
  if (n < 1024 * 1024 * 1024)
    return (n / (1024 * 1024)).toFixed(n < 10 * 1024 * 1024 ? 1 : 0) + ' MB';
  return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

function formatRam(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return 'unknown';
  return (n / (1024 * 1024 * 1024)).toFixed(1) + ' GB';
}

function formatDuration(ms) {
  const total = Math.round((Number(ms) || 0) / 1000);
  if (total <= 0) return '';
  const m = Math.floor(total / 60);
  const s = total % 60;
  return m + ':' + String(s).padStart(2, '0');
}

function formatLevel(level) {
  return level === 'Very high' ? 'Very high' : level;
}

function isCancelled(copy) {
  return !!(copy && copy.code === 'cancelled');
}

function toast(message) {
  if (typeof showToast === 'function') showToast(message);
}

function logOnce(key, message) {
  if (state.logged[key]) return;
  state.logged[key] = true;
  console.warn('[backgrounds] ' + message);
}

function debounceSetting(key, value, immediate) {
  if (!state.settings) state.settings = {};
  state.settings[key] = value;
  applyLayer();
  state.settingVersions[key] = (state.settingVersions[key] || 0) + 1;
  const version = state.settingVersions[key];
  clearTimeout(state.settingsTimers[key]);
  const run = async () => {
    delete state.settingsTimers[key];
    const api = bgApi();
    if (!api) return;
    const patch = {};
    patch[key] = value;
    const res = await api.setSettings(patch).catch(() => null);
    // A slower response must never overwrite a newer in-flight change.
    if (version !== state.settingVersions[key]) return;
    if (res && res.settings) {
      state.settings = res.settings;
      applyLayer();
    }
  };
  if (immediate) run();
  else state.settingsTimers[key] = setTimeout(run, 300);
}

function currentItem() {
  if (!state.settings) return null;
  const id = state.settings['bg.applied'];
  if (!id) return null;
  return state.items.find((item) => item.id === id) || null;
}

// ------------------------------------------------------------
// Background layer
// ------------------------------------------------------------

function buildLayer() {
  let layer = document.getElementById('bgLayer');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'bgLayer';
    layer.setAttribute('aria-hidden', 'true');
    document.body.insertBefore(layer, document.body.firstChild);
  }
  layer.innerHTML = '';

  const poster = document.createElement('img');
  poster.className = 'bg-media bg-poster';
  poster.alt = '';
  poster.draggable = false;
  poster.setAttribute('aria-hidden', 'true');

  const video = document.createElement('video');
  video.className = 'bg-media bg-video';
  video.muted = true;
  video.loop = true;
  video.playsInline = true;
  video.preload = 'auto';
  video.setAttribute('muted', '');
  video.setAttribute('aria-hidden', 'true');
  video.addEventListener('canplay', () => {
    if (state.videoVisible) video.classList.add('is-visible');
  });
  video.addEventListener('error', () => {
    state.videoVisible = false;
    video.classList.remove('is-visible');
    logOnce(
      'video-error:' + (state.settings && state.settings['bg.applied']),
      'background video failed to play; showing the poster'
    );
  });

  layer.appendChild(poster);
  layer.appendChild(video);
  state.layer = layer;
  state.poster = poster;
  state.video = video;
}

function stopVideo() {
  const video = state.video;
  if (!video) return;
  state.videoVisible = false;
  try {
    video.pause();
  } catch (e) {
    /* nothing playing */
  }
  video.classList.remove('is-visible');
}

function videoAllowedNow() {
  const s = state.settings;
  if (!s) return false;
  if (state.reduceMotion) return false;
  if (document.hidden && s['bg.pauseHidden']) return false;
  if (
    state.battery &&
    s['bg.pauseBattery'] &&
    !state.battery.charging &&
    state.battery.level <= 0.2
  ) {
    return false;
  }
  if (state.readerOpen) {
    const mode = s['bg.readerMode'];
    if (mode === 'poster' || mode === 'off') return false;
  }
  return true;
}

function updatePlayback() {
  const video = state.video;
  if (!video) return;
  const item = currentItem();
  const isVideo = !!(item && item.type === 'video' && !item.posterOnly && item.ext);
  if (!isVideo) {
    stopVideo();
    return;
  }
  if (videoAllowedNow()) {
    video.playbackRate = clampNumber(state.settings['bg.speed'], 0.25, 2, 1);
    state.videoVisible = true;
    if (video.paused) {
      const started = video.play();
      if (started && typeof started.catch === 'function') started.catch(() => {});
    }
    if (video.readyState >= 3) video.classList.add('is-visible');
  } else {
    stopVideo();
  }
}

// Reader layer visibility: "Off" hides the background while reading, and
// poster mode pauses the video and leaves the still frame visible.
function updateReaderLayerVisibility() {
  if (!state.layer) return;
  const s = state.settings;
  const hidden = !!(state.readerOpen && s && s['bg.readerMode'] === 'off');
  state.layer.classList.toggle('bg-hidden-reader', hidden);
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function applyLayer() {
  if (!state.layer) buildLayer();
  const s = state.settings;
  const root = document.documentElement;
  const item = currentItem();

  if (s) {
    root.style.setProperty('--glass-blur', clampNumber(s['bg.glass'], 0, 12, 6) + 'px');
    root.style.setProperty('--bg-dim', clampNumber(s['bg.dim'], 0, 90, 55) + '%');
    root.style.setProperty(
      '--bg-overlay-opacity',
      String(clampNumber(s['bg.opacity'], 10, 40, 25) / 100)
    );
    root.style.setProperty(
      '--reader-glass-opacity',
      clampNumber(s['bg.readerOpacity'], 50, 100, 80) + '%'
    );
    if (s['bg.mode']) root.setAttribute('data-bg-mode', s['bg.mode']);
  }

  if (!item) {
    stopVideo();
    if (state.video) {
      state.video.removeAttribute('src');
      state.video.classList.remove('is-visible');
    }
    if (state.poster) state.poster.removeAttribute('src');
    root.removeAttribute('data-bg');
    refreshReaderGlass();
    updateReaderLayerVisibility();
    return;
  }

  root.setAttribute('data-bg', 'on');
  state.layer.style.setProperty('--bg-fit', s && s['bg.fit'] === 'contain' ? 'contain' : 'cover');
  state.layer.style.setProperty('--bg-media-blur', clampNumber(s && s['bg.blur'], 0, 20, 0) + 'px');

  const isVideo = item.type === 'video' && !item.posterOnly && item.ext;
  if (isVideo) {
    const sourceName = item.id + '.' + item.ext;
    const sourceUrl = mediaUrl(sourceName);
    if (state.video.getAttribute('src') !== sourceUrl) {
      state.video.src = sourceUrl;
      state.video.load();
    }
    if (item.posterName) state.poster.src = mediaUrl(item.posterName);
    state.poster.style.display = '';
    updatePlayback();
  } else {
    stopVideo();
    state.video.removeAttribute('src');
    state.video.classList.remove('is-visible');
    const stillName = item.mediaName || item.posterName;
    if (stillName) state.poster.src = mediaUrl(stillName);
  }

  refreshReaderGlass();
  updateReaderLayerVisibility();
}

// ------------------------------------------------------------
// Glass on the text-book reading surface
// ------------------------------------------------------------

const GLASS_STYLE_ID = 'pbr-bg-glass-style';

function injectTransparentStyle(doc) {
  if (!doc || !doc.head) return;
  if (doc.getElementById(GLASS_STYLE_ID)) return;
  const style = doc.createElement('style');
  style.id = GLASS_STYLE_ID;
  style.textContent =
    'html, body { background: transparent !important; background-color: transparent !important; }';
  doc.head.appendChild(style);
}

function removeTransparentStyle(doc) {
  if (!doc) return;
  const style = doc.getElementById && doc.getElementById(GLASS_STYLE_ID);
  if (style && style.parentNode) style.parentNode.removeChild(style);
}

function refreshReaderGlass() {
  const container = state.readerContainer;
  const s = state.settings;
  const backgroundOn = document.documentElement.getAttribute('data-bg') === 'on';
  const on = !!(
    container &&
    container.isConnected &&
    backgroundOn &&
    s &&
    s['bg.applied'] &&
    s['bg.readerGlass'] &&
    state.readerTextBased
  );
  state.readerGlass = on;
  if (container && container.isConnected) {
    if (on) container.setAttribute('data-reader-glass', 'on');
    else container.removeAttribute('data-reader-glass');
  }
  for (const doc of state.epubDocs) {
    if (on) injectTransparentStyle(doc);
    else removeTransparentStyle(doc);
  }
}

async function classifyReaderBook(book) {
  if (!book) return false;
  if (book.format === 'epub') return true;
  if (book.format === 'pdf' || book.format === 'comic') return false;
  const ext = String(book.path || '')
    .split('.')
    .pop();
  const api = bgApi();
  if (!api) return false;
  const result = await api.isTextBased(ext).catch(() => false);
  return !!result;
}

async function onReaderOpen(container, book) {
  state.readerOpen = true;
  state.readerContainer = container || null;
  state.epubDocs = [];
  state.readerTextBased = await classifyReaderBook(book);
  refreshReaderGlass();
  updateReaderLayerVisibility();
  updatePlayback();
}

function onReaderClose() {
  if (state.readerContainer && state.readerContainer.isConnected) {
    state.readerContainer.removeAttribute('data-reader-glass');
  }
  for (const doc of state.epubDocs) removeTransparentStyle(doc);
  state.epubDocs = [];
  state.readerOpen = false;
  state.readerContainer = null;
  state.readerTextBased = false;
  state.readerGlass = false;
  updateReaderLayerVisibility();
  updatePlayback();
}

// Called from the epub.js "rendered" handler: epub.js swaps the page DOM on
// every turn, so the transparent-body style has to be re-injected there.
function onEpubRendered(rendition) {
  if (!rendition || typeof rendition.getContents !== 'function') return;
  let contents = [];
  try {
    contents = rendition.getContents() || [];
  } catch (e) {
    return;
  }
  for (const content of contents) {
    const doc = content && content.document;
    if (!doc) continue;
    if (state.epubDocs.indexOf(doc) === -1) state.epubDocs.push(doc);
    if (state.readerGlass) injectTransparentStyle(doc);
  }
}

// ------------------------------------------------------------
// Page rendering
// ------------------------------------------------------------

function make(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

function button(label, className) {
  const btn = document.createElement('button');
  btn.className = className || 'import-btn';
  btn.type = 'button';
  btn.textContent = label;
  return btn;
}

function badgeLabel(item) {
  if (item.posterOnly) return 'STILL';
  if (item.type === 'video') return 'VIDEO';
  if (item.type === 'animated') return 'ANIMATED';
  return 'IMAGE';
}

function metaLine(item) {
  const parts = [];
  if (item.width && item.height) {
    const shape = orientationOf(item);
    parts.push(
      item.width +
        ' x ' +
        item.height +
        (shape === 'landscape' ? ' landscape' : shape === 'portrait' ? ' portrait' : ' square')
    );
  }
  const duration = formatDuration(item.durationMs);
  if (duration) parts.push(duration);
  if (item.type === 'video' && item.fps) parts.push(item.fps + ' fps');
  if (item.type === 'animated' && item.frames > 1) parts.push(item.frames + ' frames');
  parts.push(formatBytes(item.size));
  return parts.join(' | ');
}

const COLOR_LABELS = {
  red: 'Red',
  orange: 'Orange',
  yellow: 'Yellow',
  green: 'Green',
  blue: 'Blue',
  purple: 'Purple',
  pink: 'Pink',
  neutral: 'Neutral'
};

function colorLabel(family) {
  return COLOR_LABELS[family] || 'Unknown';
}

function typeOf(item) {
  if (item.posterOnly) return 'still';
  if (item.type === 'video' || item.type === 'animated') return item.type;
  return 'image';
}

function orientationOf(item) {
  const width = Number(item.width);
  const height = Number(item.height);
  if (!width || !height) return 'unknown';
  const ratio = width / height;
  if (ratio > 1.12) return 'landscape';
  if (ratio < 0.89) return 'portrait';
  return 'square';
}

function itemColor(item) {
  return state.colors.get(item.id) || null;
}

function itemSearchText(item) {
  const color = itemColor(item);
  return [
    item.name,
    item.ext,
    typeOf(item),
    item.width,
    item.height,
    orientationOf(item),
    item.level,
    color ? colorLabel(color.family) : ''
  ]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
}

function visibleBackgrounds() {
  const query = state.query.trim().toLowerCase();
  return state.items.filter((item) => {
    if (state.typeFilter !== 'all' && typeOf(item) !== state.typeFilter) return false;
    if (state.orientationFilter !== 'all' && orientationOf(item) !== state.orientationFilter) {
      return false;
    }
    if (state.levelFilter !== 'all' && item.level !== state.levelFilter) return false;
    if (state.colorFilter !== 'all') {
      const color = itemColor(item);
      if (state.colorFilter === 'unknown') {
        if (color) return false;
      } else if (!color || color.family !== state.colorFilter) {
        return false;
      }
    }
    return !query || itemSearchText(item).includes(query);
  });
}

function sortedBackgrounds(items) {
  const list = items.slice();
  const byName = (a, b) => String(a.name || '').localeCompare(String(b.name || ''));
  switch (state.sort) {
    case 'oldest':
      list.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
      break;
    case 'name-asc':
      list.sort(byName);
      break;
    case 'name-desc':
      list.sort((a, b) => byName(b, a));
      break;
    case 'size-asc':
      list.sort((a, b) => (Number(a.size) || 0) - (Number(b.size) || 0) || byName(a, b));
      break;
    case 'size-desc':
      list.sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0) || byName(a, b));
      break;
    case 'type-asc':
      list.sort((a, b) => typeOf(a).localeCompare(typeOf(b)) || byName(a, b));
      break;
    case 'resolution-desc':
      list.sort(
        (a, b) =>
          (Number(b.width) || 0) * (Number(b.height) || 0) -
            (Number(a.width) || 0) * (Number(a.height) || 0) || byName(a, b)
      );
      break;
    case 'colour':
      list.sort(
        (a, b) =>
          colorLabel(itemColor(a) && itemColor(a).family).localeCompare(
            colorLabel(itemColor(b) && itemColor(b).family)
          ) || byName(a, b)
      );
      break;
    case 'newest':
    default:
      list.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
  }
  return list;
}

// Average-colour classification used for the swatch and the colour filter.
// Thumbnails are same-origin on scholium-bg:// and served with CORS, so canvas
// sampling does not taint.
function classifyColor(r, g, b) {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const lightness = (max + min) / 2;
  const delta = max - min;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  if (saturation < 0.16 || lightness < 0.07 || lightness > 0.95) return 'neutral';
  let hue;
  if (max === rn) hue = ((gn - bn) / delta) % 6;
  else if (max === gn) hue = (bn - rn) / delta + 2;
  else hue = (rn - gn) / delta + 4;
  hue *= 60;
  if (hue < 0) hue += 360;
  if (hue < 15 || hue >= 345) return 'red';
  if (hue < 45) return 'orange';
  if (hue < 70) return 'yellow';
  if (hue < 160) return 'green';
  if (hue < 255) return 'blue';
  if (hue < 300) return 'purple';
  return 'pink';
}

function analyzeColor(url) {
  return new Promise((resolve) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      try {
        const size = 16;
        const canvas = document.createElement('canvas');
        canvas.width = size;
        canvas.height = size;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return resolve(null);
        ctx.drawImage(img, 0, 0, size, size);
        const data = ctx.getImageData(0, 0, size, size).data;
        let r = 0;
        let g = 0;
        let b = 0;
        let count = 0;
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3] < 32) continue;
          r += data[i];
          g += data[i + 1];
          b += data[i + 2];
          count++;
        }
        if (!count) return resolve(null);
        r = Math.round(r / count);
        g = Math.round(g / count);
        b = Math.round(b / count);
        resolve({ family: classifyColor(r, g, b), hex: `rgb(${r}, ${g}, ${b})` });
      } catch (e) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = url;
  });
}

function updateSwatch(card, color) {
  const swatch = card.querySelector('.bg-color-swatch');
  if (!swatch) return;
  swatch.style.background = color.hex;
  swatch.title = 'Dominant colour: ' + colorLabel(color.family);
  swatch.classList.remove('is-pending');
}

function ensureColor(item) {
  if (!item || state.colors.has(item.id) || state.colorPending.has(item.id)) return;
  const name = item.thumbName || item.posterName;
  if (!name) return;
  state.colorPending.add(item.id);
  analyzeColor(mediaUrl(name)).then((color) => {
    state.colorPending.delete(item.id);
    if (!color) return;
    state.colors.set(item.id, color);
    document.querySelectorAll('.bg-card').forEach((card) => {
      if (card.getAttribute('data-id') === item.id) updateSwatch(card, color);
    });
    if (state.colorFilter !== 'all') scheduleGridRefresh();
  });
}

function scheduleGridRefresh() {
  clearTimeout(state.gridTimer);
  state.gridTimer = setTimeout(() => {
    if (state.gridEl && state.gridEl.isConnected) renderGrid(state.gridEl);
  }, 120);
}

function buildCard(item, applied) {
  const card = make('div', 'bg-card' + (applied ? ' applied' : ''));
  card.setAttribute('data-id', item.id);

  const thumbWrap = make('div', 'bg-thumb');
  if (item.thumbName || item.posterName || item.mediaName) {
    const img = document.createElement('img');
    img.src = mediaUrl(item.thumbName || item.posterName || item.mediaName);
    img.alt = '';
    img.loading = 'lazy';
    thumbWrap.appendChild(img);
  } else {
    thumbWrap.appendChild(make('div', 'bg-thumb-empty', badgeLabel(item)));
  }
  thumbWrap.appendChild(
    make('span', 'bg-badge bg-badge-' + badgeLabel(item).toLowerCase(), badgeLabel(item))
  );
  card.appendChild(thumbWrap);

  const body = make('div', 'bg-card-body');
  const nameRow = make('div', 'bg-card-name-row');
  nameRow.appendChild(make('div', 'bg-card-name', item.name || 'Background'));
  if (item.thumbName || item.posterName) {
    const color = itemColor(item);
    const swatch = make('span', 'bg-color-swatch' + (color ? '' : ' is-pending'));
    if (color) {
      swatch.style.background = color.hex;
      swatch.title = 'Dominant colour: ' + colorLabel(color.family);
    } else {
      swatch.title = 'Analysing colour…';
    }
    nameRow.appendChild(swatch);
  }
  body.appendChild(nameRow);
  body.appendChild(make('div', 'bg-card-meta', metaLine(item)));

  const foot = make('div', 'bg-card-foot');
  const chip = make(
    'span',
    'bg-chip bg-chip-' + (LEVEL_CLASS[item.level] || 'low'),
    formatLevel(item.level || 'Low') + ' memory'
  );
  chip.title = 'Estimated memory use, not a measurement';
  foot.appendChild(chip);

  const actions = make('div', 'bg-card-actions');
  const applyBtn = button(
    applied ? 'Applied' : 'Apply',
    'bg-apply-btn' + (applied ? ' is-applied' : '')
  );
  applyBtn.setAttribute(
    'aria-label',
    (applied ? 'Applied background: ' : 'Apply background ') + (item.name || '')
  );
  applyBtn.setAttribute('aria-pressed', applied ? 'true' : 'false');
  applyBtn.addEventListener('click', async (event) => {
    event.stopPropagation();
    await applyItem(item.id);
  });
  actions.appendChild(applyBtn);

  const removeBtn = button('Remove', 'bg-remove-btn');
  removeBtn.setAttribute('aria-label', 'Remove background ' + (item.name || ''));
  removeBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    confirmRemove(item);
  });
  actions.appendChild(removeBtn);
  foot.appendChild(actions);
  body.appendChild(foot);
  card.appendChild(body);

  card.tabIndex = 0;
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      applyItem(item.id);
    }
  });
  return card;
}

function buildSelect(label, value, options, onChange) {
  const wrap = make('label', 'bg-filter-wrap');
  const select = document.createElement('select');
  select.className = 'bg-filter';
  select.setAttribute('aria-label', label);
  for (const [optionValue, optionLabel] of options) {
    const option = document.createElement('option');
    option.value = optionValue;
    option.textContent = optionLabel;
    select.appendChild(option);
  }
  select.value = value;
  select.addEventListener('change', () => onChange(select.value));
  wrap.appendChild(select);
  return wrap;
}

function buildToolbar(grid) {
  const bar = make('div', 'bg-toolbar');
  const search = document.createElement('input');
  search.type = 'search';
  search.className = 'search-input bg-search';
  search.placeholder = 'Search backgrounds...';
  search.setAttribute('aria-label', 'Search backgrounds');
  search.value = state.query;
  search.addEventListener('input', () => {
    state.query = search.value;
    renderGrid(grid);
  });
  bar.appendChild(search);

  bar.appendChild(
    buildSelect(
      'Filter by type',
      state.typeFilter,
      [
        ['all', 'All types'],
        ['image', 'Images'],
        ['video', 'Videos'],
        ['animated', 'Animated'],
        ['still', 'Stills']
      ],
      (value) => {
        state.typeFilter = value;
        renderGrid(grid);
      }
    )
  );

  bar.appendChild(
    buildSelect(
      'Filter by colour',
      state.colorFilter,
      [
        ['all', 'Any colour'],
        ['red', 'Red'],
        ['orange', 'Orange'],
        ['yellow', 'Yellow'],
        ['green', 'Green'],
        ['blue', 'Blue'],
        ['purple', 'Purple'],
        ['pink', 'Pink'],
        ['neutral', 'Neutral'],
        ['unknown', 'Unknown']
      ],
      (value) => {
        state.colorFilter = value;
        renderGrid(grid);
      }
    )
  );

  bar.appendChild(
    buildSelect(
      'Filter by orientation',
      state.orientationFilter,
      [
        ['all', 'Any shape'],
        ['landscape', 'Landscape'],
        ['portrait', 'Portrait'],
        ['square', 'Square']
      ],
      (value) => {
        state.orientationFilter = value;
        renderGrid(grid);
      }
    )
  );

  bar.appendChild(
    buildSelect(
      'Filter by memory use',
      state.levelFilter,
      [
        ['all', 'Any memory'],
        ['Low', 'Low memory'],
        ['Medium', 'Medium memory'],
        ['High', 'High memory'],
        ['Very high', 'Very high memory']
      ],
      (value) => {
        state.levelFilter = value;
        renderGrid(grid);
      }
    )
  );

  bar.appendChild(
    buildSelect(
      'Sort backgrounds',
      state.sort,
      [
        ['newest', 'Newest first'],
        ['oldest', 'Oldest first'],
        ['name-asc', 'Name A–Z'],
        ['name-desc', 'Name Z–A'],
        ['size-asc', 'Size: small to large'],
        ['size-desc', 'Size: large to small'],
        ['type-asc', 'Type'],
        ['resolution-desc', 'Resolution: high to low'],
        ['colour', 'Colour']
      ],
      (value) => {
        state.sort = value;
        renderGrid(grid);
      }
    )
  );

  const count = make('span', 'bg-filter-count');
  count.id = 'bgFilterCount';
  bar.appendChild(count);
  return bar;
}

function renderGrid(grid) {
  if (!grid) return;
  state.gridEl = grid;
  grid.innerHTML = '';
  const filtersActive =
    !!state.query.trim() ||
    state.typeFilter !== 'all' ||
    state.colorFilter !== 'all' ||
    state.orientationFilter !== 'all' ||
    state.levelFilter !== 'all';
  const items = sortedBackgrounds(visibleBackgrounds());

  if (!filtersActive) grid.appendChild(buildNoneCard(!state.appliedId));
  for (const item of items) grid.appendChild(buildCard(item, item.id === state.appliedId));

  if (!items.length && state.items.length) {
    grid.appendChild(
      make('div', 'bg-empty-inline', 'No backgrounds match these filters. Try clearing one.')
    );
  }
  for (const item of items) ensureColor(item);

  const count = document.getElementById('bgFilterCount');
  if (count) {
    count.textContent =
      items.length === state.items.length
        ? `${items.length} total`
        : `${items.length} of ${state.items.length}`;
  }
}

function buildNoneCard(applied) {
  const card = make('div', 'bg-card bg-card-none' + (applied ? ' applied' : ''));
  const thumbWrap = make('div', 'bg-thumb bg-thumb-none');
  thumbWrap.appendChild(make('div', 'bg-thumb-empty', 'None'));
  card.appendChild(thumbWrap);

  const body = make('div', 'bg-card-body');
  body.appendChild(make('div', 'bg-card-name', 'No background'));
  body.appendChild(make('div', 'bg-card-meta', 'Use the plain theme surface'));
  const foot = make('div', 'bg-card-foot');
  const btn = button(
    applied ? 'Applied' : 'Apply',
    'bg-apply-btn' + (applied ? ' is-applied' : '')
  );
  btn.setAttribute('aria-label', 'Remove the background');
  btn.setAttribute('aria-pressed', applied ? 'true' : 'false');
  btn.addEventListener('click', async () => {
    await applyItem('');
  });
  foot.appendChild(btn);
  body.appendChild(foot);
  card.appendChild(body);
  card.tabIndex = 0;
  card.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      applyItem('');
    }
  });
  return card;
}

function sliderRow(label, key, min, max, step, suffix, hint) {
  const wrap = make('div', 'bg-control-wrap');
  const row = make('div', 'settings-row');
  const labelEl = make('label', 'settings-label', label);
  const control = make('div', 'bg-slider-control');
  const range = document.createElement('input');
  range.type = 'range';
  range.className = 'bg-range';
  range.min = String(min);
  range.max = String(max);
  range.step = String(step);
  range.value = String(clampNumber(state.settings[key], min, max, min));
  range.setAttribute('aria-label', label);
  const value = make('span', 'bg-slider-value', range.value + suffix);
  range.addEventListener('input', () => {
    value.textContent = range.value + suffix;
    debounceSetting(key, Number(range.value), false);
  });
  range.addEventListener('change', () => debounceSetting(key, Number(range.value), true));
  control.appendChild(range);
  control.appendChild(value);
  row.appendChild(labelEl);
  row.appendChild(control);
  wrap.appendChild(row);
  if (hint) wrap.appendChild(make('div', 'bg-hint', hint));
  return wrap;
}

function toggleRow(label, key) {
  const row = make('div', 'settings-row');
  const labelEl = make('label', 'settings-label', label);
  const wrap = make('label', 'bg-toggle');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = !!state.settings[key];
  input.setAttribute('aria-label', label);
  input.addEventListener('change', () => debounceSetting(key, input.checked, true));
  wrap.appendChild(input);
  wrap.appendChild(make('span', 'bg-toggle-track'));
  row.appendChild(labelEl);
  row.appendChild(wrap);
  return row;
}

function selectRow(label, key, options) {
  const row = make('div', 'settings-row');
  const labelEl = make('label', 'settings-label', label);
  let control;
  if (typeof createCustomDropdown === 'function') {
    control = createCustomDropdown({
      options: options.map((option) => ({ value: option.value, label: option.label })),
      value: state.settings[key],
      ariaLabel: label,
      onChange: (value) => debounceSetting(key, value, true)
    });
  } else {
    control = document.createElement('select');
    control.className = 'modal-input settings-select';
    for (const option of options) {
      const el = document.createElement('option');
      el.value = option.value;
      el.textContent = option.label;
      if (option.value === state.settings[key]) el.selected = true;
      control.appendChild(el);
    }
    control.addEventListener('change', () => debounceSetting(key, control.value, true));
  }
  row.appendChild(labelEl);
  row.appendChild(control);
  return row;
}

function buildControls() {
  const section = make('div', 'settings-section bg-controls');
  section.appendChild(make('div', 'settings-section-title', 'Display'));
  const s = state.settings;

  section.appendChild(
    selectRow('Mode', 'bg.mode', [
      { value: 'behind', label: 'Behind UI' },
      { value: 'overlay', label: 'Overlay' }
    ])
  );
  section.appendChild(sliderRow('Dim', 'bg.dim', 0, 90, 1, '%'));
  section.appendChild(sliderRow('Video blur', 'bg.blur', 0, 20, 1, ' px'));
  section.appendChild(
    selectRow('Fit', 'bg.fit', [
      { value: 'cover', label: 'Cover' },
      { value: 'contain', label: 'Contain' }
    ])
  );
  section.appendChild(sliderRow('Playback speed', 'bg.speed', 0.25, 2, 0.25, 'x'));
  section.appendChild(
    sliderRow(
      'Overlay opacity',
      'bg.opacity',
      10,
      40,
      1,
      '%',
      s['bg.mode'] === 'overlay' ? '' : 'Only used in Overlay mode'
    )
  );
  section.appendChild(
    selectRow('Reader view', 'bg.readerMode', [
      { value: 'poster', label: 'Poster (still)' },
      { value: 'video', label: 'Video' },
      { value: 'off', label: 'Off' }
    ])
  );
  section.appendChild(toggleRow('Pause when hidden or minimized', 'bg.pauseHidden'));
  section.appendChild(toggleRow('Pause on low battery', 'bg.pauseBattery'));

  const appliedItem = currentItem();
  if (
    s['bg.readerMode'] === 'video' &&
    s['bg.readerGlass'] &&
    appliedItem &&
    appliedItem.type === 'video'
  ) {
    section.appendChild(
      make('div', 'bg-inline-note', 'Blur over video uses more GPU. Poster mode is cheaper.')
    );
  }

  section.appendChild(make('div', 'settings-section-title bg-subtitle', 'Glass'));
  section.appendChild(
    sliderRow(
      'Glass blur',
      'bg.glass',
      0,
      12,
      1,
      ' px',
      'Applies to buttons and to the reading surface. 0 disables it.'
    )
  );
  section.appendChild(toggleRow('Glass on reading surface', 'bg.readerGlass'));
  section.appendChild(sliderRow('Reader page opacity', 'bg.readerOpacity', 50, 100, 1, '%'));

  section.appendChild(toggleRow("Don't show memory warning again", 'bg.warnDismissed'));

  const actions = make('div', 'settings-btn-row bg-control-actions');
  const resetBtn = button('Reset to defaults', 'import-btn');
  resetBtn.addEventListener('click', async () => {
    const defaults = {
      'bg.mode': 'behind',
      'bg.dim': 55,
      'bg.blur': 0,
      'bg.fit': 'cover',
      'bg.speed': 1,
      'bg.opacity': 25,
      'bg.readerMode': 'poster',
      'bg.pauseHidden': true,
      'bg.pauseBattery': true,
      'bg.glass': 6,
      'bg.readerGlass': true,
      'bg.readerOpacity': 80,
      'bg.warnDismissed': false
    };
    const api = bgApi();
    if (!api) return;
    const res = await api.setSettings(defaults).catch(() => null);
    if (res && res.settings) state.settings = res.settings;
    applyLayer();
    await renderPage(document.getElementById('contentArea'));
    toast('Display settings reset to defaults');
  });
  actions.appendChild(resetBtn);
  section.appendChild(actions);
  return section;
}

async function renderPage(container) {
  if (!container) return;
  state.currentPage = 'backgrounds';
  if (!state.settings) await loadSettings();
  container.innerHTML = '';
  container.className = 'content-area';

  const header = make('div', 'page-header');
  header.appendChild(make('div', 'page-title', 'Backgrounds'));
  const importBtn = button('Import', 'import-btn');
  importBtn.setAttribute('aria-label', 'Import background images or videos');
  importBtn.addEventListener('click', () => pickAndImport());
  header.appendChild(importBtn);
  container.appendChild(header);

  const page = make('div', 'bg-page');

  if (!state.items.length) {
    const empty = make('div', 'bg-empty');
    empty.appendChild(make('div', 'bg-empty-title', 'No backgrounds yet'));
    empty.appendChild(
      make(
        'div',
        'bg-empty-text',
        'Import an image or a video, then apply it. Files are copied into your library folder, so moving the original later is safe.'
      )
    );
    page.appendChild(empty);
  }

  const dropzone = make('div', 'bg-dropzone');
  dropzone.setAttribute('role', 'button');
  dropzone.setAttribute('tabindex', '0');
  dropzone.setAttribute('aria-label', 'Drop images or videos here, or click to choose files');
  dropzone.appendChild(make('div', 'bg-dropzone-title', 'Drop images or videos here'));
  dropzone.appendChild(
    make(
      'div',
      'bg-dropzone-text',
      'MP4, WebM, JPG, PNG, WebP, AVIF, BMP, GIF. Or click to choose files.'
    )
  );
  dropzone.addEventListener('click', () => pickAndImport());
  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      pickAndImport();
    }
  });
  page.appendChild(dropzone);

  state.appliedId = state.settings['bg.applied'] || '';
  const grid = make('div', 'bg-grid');
  page.appendChild(buildToolbar(grid));
  page.appendChild(grid);
  page.appendChild(buildControls());
  container.appendChild(page);
  renderGrid(grid);
}

// ------------------------------------------------------------
// Apply / remove
// ------------------------------------------------------------

async function applyItem(id) {
  const api = bgApi();
  if (!api) return;
  const res = await api.apply(id).catch((e) => ({ success: false, message: e.message }));
  if (!res || !res.success) {
    toast('Could not apply background: ' + ((res && res.message) || 'unknown error'));
    return;
  }
  state.settings = res.settings;
  applyLayer();
  if (state.currentPage === 'backgrounds') {
    await renderPage(document.getElementById('contentArea'));
  }
  toast(id ? 'Background applied' : 'Background removed');
}

function confirmRemove(item) {
  if (typeof showModal !== 'function') return;
  showModal(
    'Remove background',
    '<p>Remove "' +
      esc(item.name || 'this background') +
      '"?</p>' +
      '<small>The file is deleted from the backgrounds folder. Your original stays where it is.</small>',
    async () => {
      const api = bgApi();
      if (!api) return;
      const res = await api.remove(item.id).catch(() => null);
      if (!res || !res.success) {
        toast('Could not remove the background');
        return;
      }
      if (res.settings) state.settings = res.settings;
      await refresh();
      toast('Background removed');
    }
  );
}

// ------------------------------------------------------------
// Import: copy, probe, poster, memory warning, finalize
// ------------------------------------------------------------

function progressOverlay(total) {
  const overlay = make('div', 'modal-overlay show bg-progress-overlay');
  const box = make('div', 'modal bg-progress-box');
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', 'Importing backgrounds');
  box.appendChild(make('div', 'modal-title', 'Importing backgrounds'));
  const text = make('div', 'bg-progress-text', 'Preparing 0 of ' + total + '...');
  const bar = make('div', 'bg-progress-bar');
  const fill = make('div', 'bg-progress-fill');
  bar.appendChild(fill);
  box.appendChild(text);
  box.appendChild(bar);
  const actions = make('div', 'modal-actions');
  const cancelBtn = button('Cancel', 'modal-btn modal-btn-secondary');
  actions.appendChild(cancelBtn);
  box.appendChild(actions);
  overlay.appendChild(box);
  document.body.appendChild(overlay);
  const progress = { overlay, text, fill, total, done: 0, cancelBtn };
  cancelBtn.addEventListener('click', () => {
    if (state.progress && state.progress.requestId) {
      const api = bgApi();
      if (api) api.cancelImport(state.progress.requestId).catch(() => {});
    }
    progress.cancelled = true;
  });
  state.progress = progress;
  return progress;
}

function updateProgressLabel(progress, index, name) {
  if (!progress) return;
  const percent = Math.min(100, (index / Math.max(1, progress.total)) * 100);
  progress.text.textContent = 'Importing ' + (index + 1) + ' of ' + progress.total + ': ' + name;
  progress.fill.style.width = percent.toFixed(1) + '%';
}

function closeProgress(progress) {
  if (!progress) return;
  if (progress.overlay && progress.overlay.parentNode)
    progress.overlay.parentNode.removeChild(progress.overlay);
  if (state.progress === progress) state.progress = null;
}

async function pickAndImport() {
  const api = bgApi();
  if (!api) return;
  if (state.busy) {
    toast('An import is already running');
    return;
  }
  const paths = await api.pick().catch(() => []);
  if (!paths || !paths.length) return;
  await importPaths(paths);
}

function requestIdFor() {
  return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
}

async function importPaths(paths) {
  const api = bgApi();
  if (!api || !paths.length || state.busy) return;
  state.busy = true;
  const progress = progressOverlay(paths.length);
  const unsubscribe = api.onImportProgress((data) => {
    if (!data || !state.progress) return;
    if (data.requestId !== state.progress.requestId) return;
    const pct = Number.isFinite(data.percent) ? data.percent : 0;
    state.progress.fill.style.width = Math.max(0, Math.min(100, pct * 0.6)).toFixed(1) + '%';
  });

  const prepared = [];
  try {
    for (let i = 0; i < paths.length; i++) {
      if (progress.cancelled) break;
      updateProgressLabel(progress, i, fileName(paths[i]));
      const requestId = requestIdFor();
      progress.requestId = requestId;
      const result = await prepareOne(paths[i], requestId, api);
      prepared.push(result);
    }
    await finishPrepared(prepared, progress, api);
  } catch (error) {
    console.error('[backgrounds] import failed:', error);
    toast('Import failed: ' + (error && error.message ? error.message : 'unknown error'));
  } finally {
    if (typeof unsubscribe === 'function') unsubscribe();
    closeProgress(progress);
    state.progress = null;
    state.busy = false;
    await refresh();
  }
}

function friendlyProbeError(code, message) {
  if (code === 'too_many_pixels') return 'This image is too large (more than 100 megapixels).';
  if (code === 'bad_dimensions') return 'This file has no usable picture.';
  return message || 'This file cannot be used as a background.';
}

async function prepareOne(filePath, requestId, api) {
  const name = fileName(filePath);
  const copy = await api
    .importFile(filePath, requestId)
    .catch((e) => ({ success: false, message: e.message }));
  if (!copy || !copy.success) {
    if (isCancelled(copy)) return { cancelled: true, name };
    return { ok: false, name, error: (copy && copy.message) || 'Could not copy the file' };
  }
  const id = copy.info.id;
  if (copy.info.alreadyImported) {
    const existing = state.items.find((item) => item.id === id);
    if (existing) return { ok: true, already: true, id, name, item: existing };
  }

  const header = await api.probeInfo(id).catch(() => null);
  if (!header || !header.success) {
    await discardCopy(api, id);
    return {
      ok: false,
      name,
      error: friendlyProbeError(header && header.code, header && header.message)
    };
  }
  const info = header.info || {};
  const mediaName = id + '.' + copy.info.ext;
  const url = mediaUrl(mediaName);

  if (info.kind === 'video') {
    let probe;
    try {
      probe = await probeVideo(url);
    } catch (error) {
      await discardCopy(api, id);
      return { ok: false, name, error: error.message };
    }
    let poster = null;
    let thumb = null;
    try {
      await seekVideo(probe.video, 0.5);
      poster = captureFrame(probe.video, probe.width, probe.height, 1920);
      thumb = captureFrame(probe.video, probe.width, probe.height, 480);
    } catch (e) {
      logOnce('poster-failed:' + id, 'could not capture a poster frame: ' + e.message);
    }
    const dispose = probe.dispose;
    dispose();
    const assess = await api
      .assess({
        kind: 'video',
        width: probe.width,
        height: probe.height,
        fps: probe.fps || 0,
        frames: 0
      })
      .catch(() => null);
    if (!assess || !assess.success) {
      await discardCopy(api, id);
      return {
        ok: false,
        name,
        error: friendlyProbeError(assess && assess.code, assess && assess.message)
      };
    }
    return {
      ok: true,
      id,
      name,
      mediaName,
      ext: copy.info.ext,
      kind: 'video',
      width: probe.width,
      height: probe.height,
      durationMs: probe.durationMs,
      fps: probe.fps,
      fpsKnown: probe.fpsKnown,
      frames: 0,
      poster,
      thumb,
      level: assess.level,
      needsWarning: assess.warn === true,
      size: copy.info.size,
      codec: info.codec || '',
      copied: !copy.info.alreadyImported
    };
  }

  let image;
  try {
    image = await probeImage(url);
  } catch (error) {
    await discardCopy(api, id);
    return { ok: false, name, error: error.message };
  }
  const width = image.naturalWidth || info.width || 0;
  const height = image.naturalHeight || info.height || 0;
  const animated = !!(info.animated && info.frames > 1);
  const kind = animated ? 'animated' : 'image';
  const assess = await api
    .assess({
      kind,
      width,
      height,
      fps: 0,
      frames: animated ? info.frames : 1
    })
    .catch(() => null);
  if (!assess || !assess.success) {
    discardCopy(api, id);
    return {
      ok: false,
      name,
      error: friendlyProbeError(assess && assess.code, assess && assess.message)
    };
  }
  let poster = null;
  let thumb = null;
  try {
    poster = drawToDataUrl(image, width, height, 1920);
    thumb = drawToDataUrl(image, width, height, 480);
  } catch (e) {
    logOnce('poster-failed:' + id, 'could not build a thumbnail: ' + e.message);
  }
  return {
    ok: true,
    id,
    name,
    mediaName,
    ext: copy.info.ext,
    kind,
    width,
    height,
    durationMs: 0,
    fps: 0,
    fpsKnown: false,
    frames: animated ? info.frames : 1,
    poster,
    thumb,
    level: assess.level,
    needsWarning: assess.warn === true,
    size: copy.info.size,
    codec: '',
    copied: !copy.info.alreadyImported
  };
}

async function discardCopy(api, id) {
  try {
    await api.remove(id);
  } catch (e) {
    /* nothing to clean */
  }
}

async function finishPrepared(prepared, progress, api) {
  const failures = prepared.filter((entry) => !entry.ok && !entry.cancelled);
  const alreadyThere = prepared.filter((entry) => entry.ok && entry.already);
  const pending = prepared.filter((entry) => entry.ok && !entry.already);

  if (progress.cancelled) {
    for (const entry of pending) await discardCopy(api, entry.id);
    toast('Import cancelled');
    return;
  }

  const warnings = pending.filter(
    (entry) => entry.needsWarning && !(state.settings && state.settings['bg.warnDismissed'])
  );
  let posterOnly = false;
  if (warnings.length) {
    const memory = await api.memoryInfo().catch(() => ({ totalMem: 0, freeMem: 0 }));
    const choice = await showMemoryWarning(warnings, memory);
    if (choice === 'cancel') {
      for (const entry of pending) await discardCopy(api, entry.id);
      toast('Import cancelled');
      return;
    }
    posterOnly = choice === 'poster';
  }

  let imported = 0;
  for (const entry of pending) {
    if (progress.cancelled) {
      await discardCopy(api, entry.id);
      continue;
    }
    updateProgressLabel(progress, Math.max(0, progress.total - 1), entry.name);
    const payload = {
      id: entry.id,
      name: entry.name,
      originalName: entry.name,
      size: entry.size,
      format: entry.ext,
      posterOnly: posterOnly && entry.kind !== 'image',
      probe: {
        kind: posterOnly ? 'image' : entry.kind,
        width: entry.width,
        height: entry.height,
        fps: entry.fps,
        frames: entry.frames,
        durationMs: entry.durationMs,
        fpsKnown: entry.fpsKnown
      },
      poster: entry.poster,
      thumb: entry.thumb
    };
    const res = await api.finalize(payload).catch((e) => ({ success: false, message: e.message }));
    if (!res || !res.success) {
      await discardCopy(api, entry.id);
      failures.push({
        name: entry.name,
        error: (res && res.message) || 'Could not finish the import'
      });
      continue;
    }
    imported += 1;
  }

  if (alreadyThere.length) {
    const names = alreadyThere.map((entry) => entry.name).join(', ');
    toast('Already imported: ' + names);
  }
  if (imported) {
    toast(imported + (imported === 1 ? ' background imported' : ' backgrounds imported'));
  }
  if (failures.length) {
    const detail = failures
      .slice(0, 4)
      .map((failure) => esc(failure.name) + ': ' + esc(failure.error))
      .join('<br>');
    if (typeof showModal === 'function') {
      showModal(
        'Some files could not be imported',
        '<p>' +
          failures.length +
          ' file(s) were skipped. Nothing was left in the backgrounds folder for them.</p>' +
          '<p class="selectable-text">' +
          detail +
          '</p>',
        () => {}
      );
    }
  }
}

// ------------------------------------------------------------
// Decode probes and poster capture (renderer side)
// ------------------------------------------------------------

function seekVideo(video, seconds) {
  return new Promise((resolve) => {
    const duration =
      Number.isFinite(video.duration) && video.duration > 0 ? video.duration : seconds * 2;
    const target = Math.min(seconds, duration / 2);
    if (Math.abs(video.currentTime - target) < 0.01) {
      resolve();
      return;
    }
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      video.removeEventListener('seeked', finish);
      resolve();
    };
    const timer = setTimeout(finish, 2000);
    video.addEventListener('seeked', finish);
    try {
      video.currentTime = target;
    } catch (e) {
      finish();
    }
  });
}

// CORS is used so the poster canvas stays untainted. If the request fails for
// any other reason, retry the same file without it: an untainted canvas is
// nice to have, a playable background is not.
async function withCorsFallback(attempt) {
  try {
    return await attempt(true);
  } catch (error) {
    return attempt(false);
  }
}

function probeVideo(url) {
  return withCorsFallback((useCors) => probeVideoOnce(url, useCors));
}

function probeVideoOnce(url, useCors) {
  return new Promise((resolve, reject) => {
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    if (useCors) video.crossOrigin = 'anonymous';
    video.setAttribute('muted', '');
    let settled = false;
    let timer = null;

    const cleanup = () => {
      clearTimeout(timer);
      try {
        video.pause();
      } catch (e) {
        /* not playing */
      }
      video.removeAttribute('src');
      try {
        video.load();
      } catch (e) {
        /* already detached */
      }
    };

    const fail = (message) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(message));
    };

    const done = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(Object.assign({ video, dispose: cleanup }, value));
    };

    timer = setTimeout(() => fail('The video did not start within 10 seconds.'), 10000);
    video.addEventListener('error', () => {
      const code = video.error && video.error.code;
      if (code === 4) fail('This video format cannot be decoded on this computer.');
      else fail('This file is not a readable video.');
    });
    video.addEventListener(
      'loadedmetadata',
      async () => {
        if (!video.videoWidth || !video.videoHeight) {
          fail('This video has no visible picture.');
          return;
        }
        try {
          await video.play();
        } catch (e) {
          /* frame callbacks still work on paused video */
        }
        const fpsResult = await measureFps(video);
        done({
          width: video.videoWidth,
          height: video.videoHeight,
          durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : 0,
          fps: fpsResult.fps,
          fpsKnown: fpsResult.known
        });
      },
      { once: true }
    );
    video.src = url;
  });
}

function measureFps(video) {
  if (typeof video.requestVideoFrameCallback !== 'function') {
    return Promise.resolve({ fps: 0, known: false });
  }
  return new Promise((resolve) => {
    let frames = 0;
    const start = performance.now();
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      const elapsed = performance.now() - start;
      if (elapsed < 100 || frames < 2) {
        resolve({ fps: 0, known: false });
        return;
      }
      resolve({ fps: Math.round((frames / (elapsed / 1000)) * 10) / 10, known: true });
    };
    const tick = () => {
      frames += 1;
      if (performance.now() - start >= 1000) finish();
      else video.requestVideoFrameCallback(tick);
    };
    setTimeout(finish, 1500);
    video.requestVideoFrameCallback(tick);
  });
}

function probeImage(url) {
  return withCorsFallback((useCors) => probeImageOnce(url, useCors));
}

function probeImageOnce(url, useCors) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (useCors) img.crossOrigin = 'anonymous';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      reject(new Error('The image did not load within 10 seconds.'));
    }, 10000);
    img.onload = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(img);
    };
    img.onerror = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(new Error('This image cannot be decoded on this computer.'));
    };
    img.src = url;
  });
}

function drawToDataUrl(source, sourceWidth, sourceHeight, maxWidth) {
  const width = Math.max(1, Math.round(sourceWidth || 1));
  const height = Math.max(1, Math.round(sourceHeight || 1));
  const scale = Math.min(1, maxWidth / width);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('Canvas is unavailable');
  ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.85);
}

function captureFrame(video, width, height, maxWidth) {
  if (!video.videoWidth) throw new Error('No video frame is available yet');
  return drawToDataUrl(video, width, height, maxWidth);
}

// ------------------------------------------------------------
// Memory warning dialog
// ------------------------------------------------------------

function showMemoryWarning(entries, memory) {
  return new Promise((resolve) => {
    const overlay = make('div', 'modal-overlay show');
    const box = make('div', 'modal bg-warn-modal');
    box.setAttribute('role', 'dialog');
    box.setAttribute('aria-modal', 'true');
    box.setAttribute('aria-label', 'Memory warning');
    box.appendChild(make('div', 'modal-title', 'Video backgrounds use extra memory'));

    const body = make('div', 'modal-body');
    body.appendChild(
      make(
        'p',
        '',
        'A video background keeps a video decoder running, which uses memory (RAM), CPU or GPU time and battery.'
      )
    );
    const list = make('ul', 'bg-warn-list');
    for (const entry of entries) {
      const li = document.createElement('li');
      const details = [];
      if (entry.width && entry.height) details.push(entry.width + ' x ' + entry.height);
      if (entry.fps) details.push(entry.fps + ' fps');
      else if (entry.kind === 'video') details.push('frame rate unknown');
      if (entry.kind === 'animated') details.push((entry.frames || 1) + ' frames');
      const chip = 'bg-chip bg-chip-' + (LEVEL_CLASS[entry.level] || 'low');
      li.innerHTML = sanitizeAppHtml(
        '<strong>' +
          esc(entry.name) +
          '</strong> ' +
          '<span class="' +
          chip +
          '">' +
          esc(entry.level) +
          '</span><br>' +
          '<span class="bg-warn-detail">' +
          esc(details.join(' | ')) +
          '</span>'
      );
      list.appendChild(li);
    }
    body.appendChild(list);
    body.appendChild(
      make(
        'p',
        'bg-warn-ram',
        'This computer: ' +
          formatRam(memory.totalMem) +
          ' total RAM, ' +
          formatRam(memory.freeMem) +
          ' free right now.'
      )
    );
    body.appendChild(
      make(
        'p',
        'bg-warn-note',
        'All figures are estimates. A still image, 720p footage at 24 fps, or Poster reader view uses much less.'
      )
    );
    box.appendChild(body);

    const remember = make('label', 'bg-warn-remember');
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    remember.appendChild(checkbox);
    remember.appendChild(document.createTextNode("Don't show this warning again"));
    box.appendChild(remember);

    const actions = make('div', 'modal-actions');
    const cancelBtn = button('Cancel', 'modal-btn modal-btn-secondary');
    const posterBtn = button('Import as poster only', 'modal-btn modal-btn-secondary');
    const anywayBtn = button('Import anyway', 'modal-btn modal-btn-primary');
    actions.appendChild(cancelBtn);
    actions.appendChild(posterBtn);
    actions.appendChild(anywayBtn);
    box.appendChild(actions);
    overlay.appendChild(box);
    document.body.appendChild(overlay);

    let done = false;
    const finish = (choice) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
      if (checkbox.checked) debounceSetting('bg.warnDismissed', true, true);
      resolve(choice);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        finish('cancel');
      }
    };
    document.addEventListener('keydown', onKey, true);
    cancelBtn.addEventListener('click', () => finish('cancel'));
    posterBtn.addEventListener('click', () => finish('poster'));
    anywayBtn.addEventListener('click', () => finish('anyway'));
    anywayBtn.focus();
  });
}

// ------------------------------------------------------------
// Settings, battery, visibility, drag and drop
// ------------------------------------------------------------

async function loadSettings() {
  const api = bgApi();
  if (!api) return;
  const settings = await api.getSettings().catch(() => null);
  if (settings) state.settings = settings;
  const list = await api.list().catch(() => null);
  if (list && list.items) state.items = list.items;
}

async function refresh() {
  const api = bgApi();
  if (!api) return;
  const list = await api.list().catch(() => null);
  if (list && list.items) state.items = list.items;
  applyLayer();
  if (state.currentPage === 'backgrounds') {
    await renderPage(document.getElementById('contentArea'));
  }
}

function setupBattery() {
  if (state.batteryBound || !navigator.getBattery) return;
  state.batteryBound = true;
  navigator
    .getBattery()
    .then((battery) => {
      state.battery = battery;
      const onChange = () => updatePlayback();
      if (battery.addEventListener) {
        battery.addEventListener('chargingchange', onChange);
        battery.addEventListener('levelchange', onChange);
      }
      updatePlayback();
    })
    .catch(() => {});
}

function setupVisibility() {
  document.addEventListener('visibilitychange', updatePlayback);
  window.addEventListener('focus', updatePlayback);
  window.addEventListener('blur', updatePlayback);
}

function setupDropTarget() {
  const area = document.getElementById('contentArea');
  if (!area) return;
  const hasFiles = (event) => {
    const types = event.dataTransfer && event.dataTransfer.types;
    return !!types && Array.prototype.indexOf.call(types, 'Files') !== -1;
  };
  area.addEventListener('dragenter', (event) => {
    if (state.currentPage !== 'backgrounds' || !hasFiles(event)) return;
    event.preventDefault();
    area.classList.add('bg-drop-active');
  });
  area.addEventListener('dragover', (event) => {
    if (state.currentPage !== 'backgrounds' || !hasFiles(event)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'copy';
  });
  area.addEventListener('dragleave', (event) => {
    if (event.target === area) area.classList.remove('bg-drop-active');
  });
  area.addEventListener('drop', async (event) => {
    if (state.currentPage !== 'backgrounds') return;
    event.preventDefault();
    area.classList.remove('bg-drop-active');
    const files = Array.prototype.slice.call(
      (event.dataTransfer && event.dataTransfer.files) || []
    );
    if (!files.length) return;
    const api = bgApi();
    if (!api) return;
    const paths = [];
    for (const file of files) {
      try {
        const filePath = api.getPathForFile(file);
        if (filePath) paths.push(filePath);
      } catch (e) {
        /* skip files without a path */
      }
    }
    if (paths.length) await importPaths(paths);
  });
}

function onNavigate(page) {
  state.currentPage = page;
}

// ------------------------------------------------------------
// Init
// ------------------------------------------------------------

async function init() {
  if (state.initialized) return;
  const api = bgApi();
  if (!api) return;
  state.initialized = true;
  try {
    state.reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    await loadSettings();
  } catch (e) {
    // Let a startup retry try again instead of silently staying "initialized".
    state.initialized = false;
    throw e;
  }
  buildLayer();

  const appliedId = state.settings && state.settings['bg.applied'];
  if (appliedId && !state.items.some((item) => item.id === appliedId)) {
    const res = await api.setSettings({ 'bg.applied': '' }).catch(() => null);
    if (res && res.settings) state.settings = res.settings;
    toast('The applied background is missing. Reverted to None.');
  }

  applyLayer();
  setupBattery();
  setupVisibility();
  setupDropTarget();

  const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  if (motionQuery.addEventListener) {
    motionQuery.addEventListener('change', (event) => {
      state.reduceMotion = event.matches;
      updatePlayback();
    });
  }
}

export const backgrounds = {
  init,
  renderPage,
  onNavigate,
  onReaderOpen,
  onReaderClose,
  onEpubRendered,
  refresh
};
