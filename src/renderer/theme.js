/* Theme, accent colour and UI scale.
 * Every preference write goes through the SQLite-backed setting bridge. */
import { ipc } from './ipc.js';
import { appState } from './state.js';
import { createCustomDropdown } from './ui.js';
import { refreshEpubTheme } from './reader/epub.js';

// ===== Preferences (SQLite-backed via IPC) =====
async function savePreferences() {
  await ipc.settingSet('theme', appState.currentTheme);
}

// Live theme switching for the header dropdown (same single 'theme' key).
async function applyThemeLive(theme) {
  appState.currentTheme = theme;
  applyTheme(theme);
  await savePreferences();
}

// ===== User Accent Color =====
// The stored value is renderer-writable, so only a hex color reaches the CSS
// variables; anything else falls back to the default accent.
const DEFAULT_ACCENT = '#0063B1';
function applyUserAccent(color) {
  const accent = /^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(String(color || ''))
    ? color
    : DEFAULT_ACCENT;
  document.documentElement.style.setProperty('--user-accent', accent);
  document.documentElement.style.setProperty('--accent', accent);
  // Hover uses the same color (the comment here used to promise a darker one).
  document.documentElement.style.setProperty('--accent-hover', accent);
  document.documentElement.style.setProperty('--sidebar-active-icon', accent);
}

async function setUserAccent(color) {
  applyUserAccent(color);
  await ipc.settingSet('userAccent', color);
}

// ===== Theme palettes & swatches =====
const THEME_OPTIONS = [
  { value: 'light', label: 'Light', swatch: '#FFFFFF' },
  { value: 'dark', label: 'Dark', swatch: '#2D2D2D' },
  { value: 'sepia', label: 'Sepia', swatch: '#EAE0D5' },
  { value: 'dracula', label: 'Dracula', swatch: '#FF79C6' },
  { value: 'catppuccin', label: 'Catppuccin', swatch: '#F5C2E7' },
  { value: 'nord', label: 'Nord', swatch: '#88C0D0' },
  { value: 'gruvbox', label: 'Gruvbox', swatch: '#FABD2F' },
  { value: 'everforest', label: 'Everforest', swatch: '#A7C080' },
  { value: 'solarized', label: 'Solarized', swatch: '#268BD2' },
  { value: 'tokyo-night', label: 'Tokyo Night', swatch: '#9D7CD8' },
  { value: 'rose-pine', label: 'Rose Pine', swatch: '#EBBCBA' },
  { value: 'one-dark', label: 'One Dark', swatch: '#61AFEF' },
  { value: 'monokai', label: 'Monokai', swatch: '#A6E22E' }
];

function setupHeaderThemeDropdown() {
  const container = document.getElementById('headerThemeContainer');
  if (!container) return;
  const dropdown = createCustomDropdown({
    options: THEME_OPTIONS,
    value: appState.currentTheme,
    ariaLabel: 'Header Theme Selector',
    isTheme: true,
    className: 'header-theme-dropdown',
    id: 'headerThemeSelect',
    onChange: async (val) => {
      await applyThemeLive(val);
    }
  });
  container.innerHTML = '';
  container.appendChild(dropdown);
}

// ===== Theme switching (no white frame: cross-fade via View Transitions, themed root bg as fallback) =====
function applyTheme(theme) {
  const doc = document.documentElement;
  const apply = () => {
    doc.setAttribute('data-theme', theme);
    // epub.js renders in its own document, so the reading theme has to be
    // stamped into that document explicitly.
    refreshEpubTheme();
    document.querySelectorAll('.custom-dropdown[data-dropdown-type="theme"]').forEach((dd) => {
      const custom = /** @type {any} */ (dd);
      if (custom.value !== theme) custom.value = theme;
    });
  };
  if (
    document.startViewTransition &&
    window.matchMedia('(prefers-reduced-motion: no-preference)').matches
  ) {
    document.startViewTransition(apply);
  } else {
    doc.classList.add('theme-anim');
    apply();
    clearTimeout(/** @type {any} */ (applyTheme)._t);
    /** @type {any} */ (applyTheme)._t = setTimeout(() => doc.classList.remove('theme-anim'), 350);
  }
}

// ===== UI scale (zoom) =====
function applyUiScale(pct) {
  const factor = pct / 100;
  if (ipc.setZoomFactor) {
    ipc.setZoomFactor(factor);
  } else {
    /** @type {any} */ (document.documentElement.style).zoom = factor;
  }
}

export {
  THEME_OPTIONS,
  savePreferences,
  applyThemeLive,
  applyUserAccent,
  setUserAccent,
  setupHeaderThemeDropdown,
  applyTheme,
  applyUiScale
};
