/* Settings page: appearance, reading, data and backup controls. */
import { ipc } from './ipc.js';
import { showToast, showModal, closeModalOverlay } from './ui.js';
import { createCustomDropdown } from './ui.js';
import { escapeHTML } from './safe-html.js';
import { appState } from './state.js';
import { backgrounds } from './backgrounds.js';
import {
  THEME_OPTIONS,
  applyTheme,
  applyUiScale,
  savePreferences,
  setUserAccent,
  applyUserAccent
} from './theme.js';
import {
  READER_FONTS,
  readerFontKey,
  READER_SIZE_MIN,
  READER_SIZE_MAX,
  clampReaderSize,
  applyReaderFontSize,
  applyReaderFontFamily
} from './reader-style.js';
import { navigateTo } from './app.js';

// books.format values that render as text (see utils/metadata.getFormat).
const TEXT_FORMATS = ['epub', 'text', 'mobi', 'azw3', 'fb2'];

function friendlyError(error) {
  const message = (error && error.message) || String(error || 'Unknown error');
  return message.replace(/^Error invoking remote method '[^']+':\s*/, '').replace(/^Error:\s*/, '');
}

/** Show the shared import overlay while a backup streams in or out. */
function showBackupProgress(label, phase) {
  const overlay = document.getElementById('importOverlay');
  const text = document.getElementById('importProgress');
  const bar = document.getElementById('importBarFill');
  if (overlay) overlay.classList.add('show');
  if (text) text.textContent = label;
  if (bar) bar.style.width = '0%';

  const unsubscribe = ipc.onBackupProgress((progress) => {
    if (!progress || (progress.phase && progress.phase !== phase)) return;
    const total = Number(progress.total) || 0;
    const done = Number(progress.done) || 0;
    const percent = total > 0 ? Math.min(100, Math.round((done / total) * 100)) : 0;
    if (bar) bar.style.width = percent + '%';
    if (text) {
      text.textContent =
        progress.stage === 'preparing' || total === 0 ? label : `${label} ${done}/${total}`;
    }
  });

  return () => {
    if (typeof unsubscribe === 'function') unsubscribe();
    if (overlay) overlay.classList.remove('show');
  };
}

async function exportBackup() {
  const stop = showBackupProgress('Exporting backup…', 'export');
  try {
    const saved = await ipc.exportData();
    showToast(saved ? 'Backup saved to: ' + saved : 'Export canceled');
    return saved;
  } catch (error) {
    showToast('Export failed: ' + friendlyError(error));
    return null;
  } finally {
    stop();
  }
}

function reloadSoon() {
  window.setTimeout(() => window.location.reload(), 350);
}

// ===== Settings Page =====
async function renderSettings(container) {
  container.innerHTML = '';
  container.className = 'content-area';

  const header = document.createElement('div');
  header.className = 'page-header';
  header.innerHTML = `<div class="page-title">Settings</div>`;
  container.appendChild(header);

  const page = document.createElement('div');
  page.className = 'settings-page';

  const main = document.createElement('div');
  main.className = 'settings-main';

  const section = (title) => {
    const s = document.createElement('div');
    s.className = 'settings-section';
    const t = document.createElement('div');
    t.className = 'settings-section-title';
    t.textContent = title;
    s.appendChild(t);
    main.appendChild(s);
    return s;
  };
  const row = (labelText, control) => {
    const r = document.createElement('div');
    r.className = 'settings-row';
    const l = document.createElement('label');
    l.className = 'settings-label';
    l.textContent = labelText;
    // The label is visual only (controls are custom dropdowns and inputs), so
    // give the control its own accessible name when it does not already have one.
    if (
      control &&
      !control.getAttribute('aria-label') &&
      !control.getAttribute('aria-labelledby')
    ) {
      control.setAttribute('aria-label', labelText);
    }
    r.appendChild(l);
    r.appendChild(control);
    return r;
  };

  // ===== Appearance =====
  const appearance = section('Appearance');

  const themeVal = (await ipc.settingGet('theme')) || 'light';
  const themeDropdown = createCustomDropdown({
    options: THEME_OPTIONS,
    value: themeVal,
    ariaLabel: 'Theme',
    isTheme: true,
    onChange: async (val) => {
      appState.currentTheme = val;
      applyTheme(appState.currentTheme);
      await savePreferences();
    }
  });
  appearance.appendChild(row('Theme', themeDropdown));

  // ===== Accent Color Picker (Windows-style palette, 48 colors) =====
  const ACCENT_PRESETS = [
    { color: '#FFB900', label: 'Yellow Gold' },
    { color: '#FF8C00', label: 'Bright Orange' },
    { color: '#F7630C', label: 'Deep Orange' },
    { color: '#CA5010', label: 'Rust Red' },
    { color: '#DA3B01', label: 'Crimson Red' },
    { color: '#EF6950', label: 'Rose' },
    { color: '#D13438', label: 'Dark Terracotta' },
    { color: '#FF4343', label: 'Coral Pink' },
    { color: '#E74856', label: 'Hot Pink' },
    { color: '#E81123', label: 'Red' },
    { color: '#EA005E', label: 'Deep Crimson' },
    { color: '#C30052', label: 'Magenta' },
    { color: '#E3008C', label: 'Fuchsia' },
    { color: '#BF0077', label: 'Orchid Pink' },
    { color: '#C239B3', label: 'Medium Purple' },
    { color: '#9A0089', label: 'Plum' },
    { color: '#0078D7', label: 'Bright Blue' },
    { color: '#0063B1', label: 'Classic Navy Blue' },
    { color: '#8E8CD8', label: 'Periwinkle' },
    { color: '#6B69D6', label: 'Lavender Blue' },
    { color: '#4747C4', label: 'Slate Blue' },
    { color: '#8764B8', label: 'Deep Purple' },
    { color: '#744DA9', label: 'Amethyst Purple' },
    { color: '#B146C2', label: 'Vibrant Violet' },
    { color: '#00B7C3', label: 'Teal Blue' },
    { color: '#007897', label: 'Steel Blue' },
    { color: '#00B294', label: 'Turquoise' },
    { color: '#008272', label: 'Dark Cyan' },
    { color: '#018574', label: 'Deep Teal' },
    { color: '#00CC6A', label: 'Sea Green' },
    { color: '#107C41', label: 'Emerald Green' },
    { color: '#008A00', label: 'Dark Green' },
    { color: '#7A7574', label: 'Charcoal Gray' },
    { color: '#5D5A58', label: 'Olive Gray' },
    { color: '#68768A', label: 'Blue Gray' },
    { color: '#515C6B', label: 'Slate Gray' },
    { color: '#498205', label: 'Sage Green' },
    { color: '#10893E', label: 'Camouflage Green' },
    { color: '#486810', label: 'Olive Green' },
    { color: '#244A1B', label: 'Forest Green' },
    { color: '#4A5459', label: 'Ash Gray' },
    { color: '#404B4F', label: 'Cool Gray' },
    { color: '#4C4A48', label: 'Muted Lavender Gray' },
    { color: '#434343', label: 'Dark Slate' },
    { color: '#282A2E', label: 'Khaki Gray' },
    { color: '#3D3C3A', label: 'Muddy Brown' },
    { color: '#6F563B', label: 'Bronze' },
    { color: '#4E3E2F', label: 'Taupe' }
  ];

  const savedAccent = (await ipc.settingGet('userAccent')) || '#0063B1';

  const accentPicker = document.createElement('div');
  accentPicker.className = 'accent-picker';

  ACCENT_PRESETS.forEach((preset) => {
    const swatch = document.createElement('button');
    swatch.className = 'accent-swatch' + (preset.color === savedAccent ? ' active' : '');
    swatch.style.background = preset.color;
    swatch.title = preset.label;
    swatch.setAttribute('aria-label', preset.label + ' accent');
    swatch.addEventListener('click', async () => {
      accentPicker.querySelectorAll('.accent-swatch').forEach((s) => s.classList.remove('active'));
      swatch.classList.add('active');
      await setUserAccent(preset.color);
    });
    accentPicker.appendChild(swatch);
  });

  // Custom color input
  const customColorInput = document.createElement('input');
  customColorInput.type = 'color';
  customColorInput.className = 'accent-custom-input';
  customColorInput.value = savedAccent;
  customColorInput.title = 'Custom color';
  customColorInput.addEventListener('input', async (e) => {
    accentPicker.querySelectorAll('.accent-swatch').forEach((s) => s.classList.remove('active'));
    await setUserAccent(/** @type {HTMLInputElement} */ (e.target).value);
  });
  accentPicker.appendChild(customColorInput);

  appearance.appendChild(row('Accent color', accentPicker));

  const scaleVal = parseInt(await ipc.settingGet('uiScale'), 10) || 100;
  const scaleDropdown = createCustomDropdown({
    options: [
      { value: '90', label: '90%' },
      { value: '100', label: '100%' },
      { value: '125', label: '125%' },
      { value: '150', label: '150%' }
    ],
    value: String(scaleVal),
    ariaLabel: 'UI scale',
    onChange: async (val) => {
      const pct = parseInt(val, 10);
      applyUiScale(pct);
      await ipc.settingSet('uiScale', String(pct));
    }
  });
  appearance.appendChild(row('UI scale', scaleDropdown));

  // ===== Reading =====
  const reading = section('Reading');

  const savedFont = (await ipc.settingGet('readerFontFamily')) || READER_FONTS[0].value;
  const fontDropdown = createCustomDropdown({
    options: READER_FONTS.map((f) => ({ value: f.value, label: f.label, fontFamily: f.stack })),
    value: readerFontKey(savedFont),
    ariaLabel: 'Font family',
    onChange: async (val) => {
      applyReaderFontFamily(val);
      await ipc.settingSet('readerFontFamily', val);
    }
  });
  reading.appendChild(row('Font family', fontDropdown));

  const sizeInput = document.createElement('input');
  sizeInput.type = 'number';
  sizeInput.className = 'modal-input settings-number';
  sizeInput.min = String(READER_SIZE_MIN);
  sizeInput.max = String(READER_SIZE_MAX);
  sizeInput.step = '2';
  const savedSize =
    (await ipc.settingGet('readerFontSize.epub')) ||
    (await ipc.settingGet('readerFontSize.text')) ||
    '16';
  sizeInput.value = String(clampReaderSize(parseInt(savedSize, 10) || 16));
  sizeInput.addEventListener('change', async (e) => {
    const px = clampReaderSize(
      parseInt(/** @type {HTMLInputElement} */ (e.target).value, 10) || 16
    );
    sizeInput.value = String(px);
    // Default size: apply to every per-format key the reader looks up
    // (readerFontSize.<books.format>). PDFs and comics draw page images and
    // have no font size, so they get none.
    for (const format of TEXT_FORMATS) {
      await ipc.settingSet('readerFontSize.' + format, String(px));
    }
    applyReaderFontSize(px, null);
  });
  reading.appendChild(row('Default font size (px)', sizeInput));

  // ===== Data =====
  const data = section('Data');
  const dataBtns = document.createElement('div');
  dataBtns.className = 'settings-btn-row settings-data-row';

  const exportBtn = document.createElement('button');
  exportBtn.className = 'import-btn settings-data-btn';
  exportBtn.textContent = 'Export Backup (.zip)';
  exportBtn.addEventListener('click', async () => {
    exportBtn.disabled = true;
    exportBtn.textContent = 'Exporting…';
    try {
      await exportBackup();
    } finally {
      exportBtn.disabled = false;
      exportBtn.textContent = 'Export Backup (.zip)';
    }
  });
  dataBtns.appendChild(exportBtn);

  const importBtn = document.createElement('button');
  importBtn.className = 'import-btn settings-data-btn';
  importBtn.textContent = 'Import Backup (.zip)';
  importBtn.addEventListener('click', async () => {
    importBtn.disabled = true;
    importBtn.textContent = 'Checking…';
    try {
      const picked = await ipc.pickBackup();
      if (!picked) return;
      openImportDialog(picked);
    } catch (error) {
      showToast('Import failed: ' + friendlyError(error));
    } finally {
      importBtn.disabled = false;
      importBtn.textContent = 'Import Backup (.zip)';
    }
  });
  dataBtns.appendChild(importBtn);

  const appFilesBtn = document.createElement('button');
  appFilesBtn.className = 'import-btn settings-data-btn';
  appFilesBtn.textContent = 'App files';
  appFilesBtn.addEventListener('click', async () => {
    try {
      const folder = await ipc.getLibraryFolder();
      const result = await ipc.openPath(folder);
      if (result && result.success === false) showToast('Could not open app files');
    } catch (error) {
      showToast('Could not open app files');
    }
  });
  dataBtns.appendChild(appFilesBtn);

  const factoryBtn = document.createElement('button');
  factoryBtn.className = 'import-btn settings-data-btn import-btn-danger';
  factoryBtn.textContent = 'Factory reset';
  factoryBtn.addEventListener('click', openFactoryResetDialog);
  dataBtns.appendChild(factoryBtn);

  data.appendChild(dataBtns);

  function openImportDialog(picked) {
    const manifest = picked.manifest || {};
    const counts = manifest.counts || {};
    const items = [];
    const addItem = (count, singular, plural) => {
      const n = Number(count);
      if (!Number.isFinite(n) || n <= 0) return;
      items.push(n + ' ' + (n === 1 ? singular : plural));
    };
    addItem(counts.books, 'book', 'books');
    addItem(counts.covers, 'cover', 'covers');
    addItem(counts.backgrounds, 'background', 'backgrounds');
    addItem(counts.quotes, 'quote', 'quotes');
    addItem(counts.annotations, 'highlight or note', 'highlights and notes');

    let when = '';
    if (manifest.exportedAt) {
      const date = new Date(manifest.exportedAt);
      if (!Number.isNaN(date.getTime())) when = ' from ' + date.toLocaleString();
    }
    const version = manifest.appVersion ? ' (Scholium ' + manifest.appVersion + ')' : '';
    const summary = items.length ? items.join(', ') : 'no items';
    const body =
      '<p>This backup' +
      escapeHTML(when) +
      escapeHTML(version) +
      ' contains ' +
      escapeHTML(summary) +
      '.</p>' +
      '<p><strong>Replace everything</strong> deletes the current library first. ' +
      '<strong>Merge</strong> keeps it and skips duplicates.</p>';

    showModal('Import Backup', body, () => runImport(picked.path, 'replace'));
    const confirmBtn = document.getElementById('modalConfirm');
    if (confirmBtn) confirmBtn.textContent = 'Replace everything';

    const mergeBtn = document.createElement('button');
    mergeBtn.className = 'modal-btn modal-btn-secondary modal-btn-info';
    mergeBtn.textContent = 'Merge (skip duplicates)';
    mergeBtn.addEventListener('click', () => {
      closeModalOverlay();
      runImport(picked.path, 'merge');
    });
    const cancelBtn = document.getElementById('modalCancel');
    if (cancelBtn && cancelBtn.parentNode) {
      cancelBtn.parentNode.insertBefore(mergeBtn, cancelBtn);
    }
  }

  async function runImport(filePath, mode) {
    const stop = showBackupProgress(
      mode === 'replace' ? 'Replacing library…' : 'Merging backup…',
      'import'
    );
    try {
      const result = await ipc.importBackup(filePath, mode);
      stop();
      const relinked = Number(result && result.relinked) || 0;
      showToast(
        'Backup imported — ' + relinked + ' ' + (relinked === 1 ? 'book' : 'books') + ' relinked'
      );
      reloadSoon();
    } catch (error) {
      stop();
      showToast('Import failed: ' + friendlyError(error));
    }
  }

  function openFactoryResetDialog() {
    showModal(
      'Factory reset',
      '<p>This will permanently delete all books, shelves, notes, highlights, quotes, ' +
        'favourites, stats and settings. This cannot be undone. ' +
        'We strongly recommend making a backup first.</p>',
      async () => {
        try {
          const result = await ipc.factoryReset();
          const failures = (result && result.failures) || [];
          if (!failures.length) {
            reloadSoon();
            return;
          }
          const list = failures
            .slice(0, 12)
            .map(
              (failure) =>
                '<li><code>' +
                escapeHTML(String(failure.path || '')) +
                '</code><br><small>' +
                escapeHTML(String(failure.error || 'Could not delete')) +
                '</small></li>'
            )
            .join('');
          showModal(
            'Factory reset incomplete',
            '<p>Some data could not be deleted:</p><ul>' +
              list +
              '</ul><p>Reload Scholium to continue. The items above may still be on disk.</p>',
            () => window.location.reload()
          );
          const cancelBtn = document.getElementById('modalCancel');
          const confirmBtn = document.getElementById('modalConfirm');
          if (cancelBtn) cancelBtn.style.display = 'none';
          if (confirmBtn) confirmBtn.textContent = 'Reload';
        } catch (error) {
          showToast('Factory reset failed: ' + friendlyError(error));
        }
      }
    );

    const confirmBtn = document.getElementById('modalConfirm');
    if (confirmBtn) {
      confirmBtn.textContent = 'Factory reset anyway';
      confirmBtn.classList.remove('modal-btn-primary');
      confirmBtn.classList.add('modal-btn-danger');
    }

    const exportFirstBtn = document.createElement('button');
    exportFirstBtn.className = 'modal-btn modal-btn-secondary modal-btn-info';
    exportFirstBtn.textContent = 'Export backup first';
    exportFirstBtn.addEventListener('click', async () => {
      exportFirstBtn.disabled = true;
      await exportBackup();
      exportFirstBtn.disabled = false;
    });

    const cancelBtn = document.getElementById('modalCancel');
    if (cancelBtn && cancelBtn.parentNode) {
      cancelBtn.parentNode.insertBefore(exportFirstBtn, cancelBtn);
    }
  }

  main.appendChild(data);

  // ===== Reset =====
  const resetRow = document.createElement('div');
  resetRow.className = 'settings-row';
  const resetBtn = document.createElement('button');
  resetBtn.className = 'import-btn';
  resetBtn.style.color = '#e74c3c';
  resetBtn.textContent = 'Reset to Defaults';
  resetBtn.addEventListener('click', () => {
    showModal(
      'Reset to Defaults',
      '<p>Reset all settings to their default values? Your books and reading data are not affected.</p>',
      async () => {
        await ipc.resetSettings();
        applyTheme('light');
        applyUiScale(100);
        applyReaderFontFamily(READER_FONTS[0].value);
        applyReaderFontSize(16, null);
        applyUserAccent('#0063B1');
        appState.sidebarOpen = true;
        const sidebar = document.getElementById('sidebar');
        if (sidebar) sidebar.classList.remove('collapsed');
        if (backgrounds) await backgrounds.refresh();
        appState.currentTheme = 'light';
        showToast('Settings reset to defaults');
        navigateTo('settings');
      }
    );
  });
  resetRow.appendChild(resetBtn);
  main.appendChild(resetRow);

  // ===== About =====
  const about = section('About');
  about.classList.add('settings-about');

  let appVersion = '';
  try {
    appVersion = await ipc.getAppVersion();
  } catch (e) {
    // Keep the section readable if the bridge is unavailable.
  }

  const aboutHead = document.createElement('div');
  aboutHead.className = 'settings-about-head';

  const aboutName = document.createElement('span');
  aboutName.className = 'settings-about-name';
  aboutName.textContent = 'Scholium';

  const aboutVersion = document.createElement('span');
  aboutVersion.className = 'settings-about-version';
  aboutVersion.textContent = appVersion ? `Version ${appVersion}` : 'Version unavailable';

  aboutHead.appendChild(aboutName);
  aboutHead.appendChild(aboutVersion);
  about.appendChild(aboutHead);

  const aboutLinks = document.createElement('div');
  aboutLinks.className = 'settings-about-links';

  const aboutLink = (label, href) => {
    const link = document.createElement('a');
    link.className = 'settings-about-link';
    link.href = href;
    link.rel = 'noopener noreferrer';
    link.textContent = label;
    link.addEventListener('click', async (event) => {
      event.preventDefault();
      try {
        const result = await ipc.openExternal(href);
        if (result && result.success === false) showToast(`Could not open ${label}`);
      } catch (e) {
        showToast(`Could not open ${label}`);
      }
    });
    return link;
  };

  aboutLinks.appendChild(aboutLink('GitHub', 'https://github.com/BDF-PRINCE'));
  aboutLinks.appendChild(aboutLink('Ko-fi', 'https://ko-fi.com/bdf_prince'));
  about.appendChild(aboutLinks);

  const aboutCopyright = document.createElement('p');
  aboutCopyright.className = 'settings-about-copyright';
  aboutCopyright.textContent = `© ${new Date().getFullYear()} bdf_prince`;
  about.appendChild(aboutCopyright);

  // ===== Support =====
  const support = document.createElement('aside');
  support.className = 'settings-section settings-support';
  support.setAttribute('aria-label', 'Support Scholium');

  const supportTitle = document.createElement('div');
  supportTitle.className = 'settings-section-title';
  supportTitle.textContent = 'Support Scholium';

  const supportText = document.createElement('p');
  supportText.className = 'settings-support-text';
  supportText.textContent = 'If you enjoy the app, you can support its development on Ko-fi.';

  const supportLink = document.createElement('a');
  supportLink.className = 'settings-support-link';
  supportLink.href = 'https://ko-fi.com/bdf_prince';
  supportLink.rel = 'noopener noreferrer';
  supportLink.addEventListener('click', async (event) => {
    event.preventDefault();
    try {
      const result = await ipc.openExternal('https://ko-fi.com/bdf_prince');
      if (result && result.success === false) showToast('Could not open Ko-fi');
    } catch (e) {
      showToast('Could not open Ko-fi');
    }
  });

  const supportImg = document.createElement('img');
  supportImg.src = '../../assets/kofi-support.png';
  supportImg.alt = 'Support me on Ko-fi';
  supportImg.height = 36;
  supportLink.appendChild(supportImg);

  support.appendChild(supportTitle);
  support.appendChild(supportText);
  support.appendChild(supportLink);

  page.appendChild(main);
  page.appendChild(support);
  container.appendChild(page);
}

export { renderSettings };
