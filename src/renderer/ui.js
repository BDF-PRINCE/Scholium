/* Small shared UI primitives: toasts, the shared modal overlay and the
 * accessible custom dropdown used by the header and settings pages.
 *
 * Kept free of application state so dialogs and the background page can use
 * them without importing app.js (which would create a module cycle).
 */
import { sanitizeAppHtml } from './safe-html.js';

// ===== Toast =====
/** @param {string} message */
// One timer for the shared toast: each call used to start its own, so an
// earlier toast's timer hid a later toast after less than 3 s.
let toastTimer = 0;
export function showToast(message) {
  const toast = document.getElementById('toast');
  toast.textContent = message;
  toast.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove('show'), 3000);
}

/** @param {HTMLElement} [overlayArg] */
export function closeModalOverlay(overlayArg) {
  const overlay = overlayArg || document.getElementById('modalOverlay');
  if (!overlay) return;
  const modal = overlay.querySelector('.modal');
  overlay.classList.remove('show');
  if (modal) {
    modal.classList.remove('modal-wide', 'modal-narrow');
    modal.querySelectorAll('.modal-btn-info').forEach((b) => b.remove());
  }
  const cancelBtn = document.getElementById('modalCancel');
  const confirmBtn = document.getElementById('modalConfirm');
  if (cancelBtn) cancelBtn.style.display = '';
  if (confirmBtn) {
    confirmBtn.style.display = '';
    confirmBtn.textContent = 'Confirm';
    confirmBtn.classList.remove('modal-btn-danger');
    if (!confirmBtn.classList.contains('modal-btn-primary')) {
      confirmBtn.classList.add('modal-btn-primary');
    }
  }
  const restore = /** @type {any} */ (overlay).__binfoRestoreFocus;
  if (restore && restore.isConnected && typeof restore.focus === 'function') restore.focus();
  delete (/** @type {any} */ (overlay).__binfoRestoreFocus);
}

/* Standard modal without confirm semantics: Callers get Cancel/close only. */

/**
 * @param {string} title
 * @param {string} bodyHTML trusted application markup; sanitized here anyway
 * @param {() => void} [onConfirm]
 */
export function showModal(title, bodyHTML, onConfirm) {
  document.getElementById('modalTitle').textContent = title;
  document.getElementById('modalBody').innerHTML = sanitizeAppHtml(bodyHTML);
  document.getElementById('modalOverlay').classList.add('show');

  const confirmBtn = document.getElementById('modalConfirm');
  confirmBtn.onclick = () => {
    // The handler runs first, so one that returns false (synchronously: an
    // empty shelf name) keeps the dialog open; the modal used to be closed
    // before it ran. Every handler reads its inputs before its first await.
    const result = onConfirm ? onConfirm() : undefined;
    if (result === false) return;
    closeModalOverlay();
  };
}

// ===== Body-level menus =====
// Card menus and custom dropdown menus are appended to <body> so they are never
// clipped, and each records the element that owns it in `_owner`. Take a
// snapshot before a page or grid is re-rendered and reap it afterwards: menus
// whose owner is no longer in the document are removed, so re-renders (and
// every search keystroke) do not pile up hidden menus and their observers.
export function snapshotBodyMenus() {
  return Array.from(document.querySelectorAll('.custom-dropdown-menu, .dropdown-menu'));
}

export function reapDetachedMenus(snapshot) {
  for (const menu of snapshot || []) {
    const owner = /** @type {any} */ (menu)._owner;
    if (owner && !owner.isConnected) menu.remove();
  }
}

// ===== Custom Themed Accessible Dropdown =====
export function createCustomDropdown({
  options = [],
  value = '',
  onChange = null,
  ariaLabel = 'Select option',
  isTheme = false,
  className = '',
  id = ''
}) {
  const container = document.createElement('div');
  container.className = `custom-dropdown ${className}`.trim();
  if (id) container.id = id;
  if (isTheme) container.setAttribute('data-dropdown-type', 'theme');

  let currentValue =
    value !== undefined && value !== null
      ? String(value)
      : options[0]
        ? String(options[0].value)
        : '';
  let typeaheadQuery = '';
  let typeaheadTimer = null;
  let focusedIndex = -1;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'custom-dropdown-trigger';
  trigger.setAttribute('role', 'combobox');
  trigger.setAttribute('aria-haspopup', 'listbox');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-label', ariaLabel);

  const triggerContent = document.createElement('span');
  triggerContent.className = 'custom-dropdown-trigger-content';

  const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  arrow.setAttribute('viewBox', '0 0 24 24');
  arrow.setAttribute('fill', 'none');
  arrow.setAttribute('stroke', 'currentColor');
  arrow.setAttribute('stroke-width', '2');
  arrow.setAttribute('class', 'custom-dropdown-arrow');
  arrow.innerHTML = '<polyline points="6 9 12 15 18 9"/>';

  trigger.appendChild(triggerContent);
  trigger.appendChild(arrow);
  container.appendChild(trigger);

  const menu = document.createElement('div');
  menu.className = 'custom-dropdown-menu';
  menu.setAttribute('role', 'listbox');
  menu.setAttribute('tabindex', '-1');
  menu.setAttribute('aria-label', ariaLabel);
  // Menus live on <body> so they overlay everything and are never clipped by scroll/transform
  // ancestors. They are reaped in navigateTo() once the owning page has been replaced; doing it
  // here instead would break pages (e.g. Settings) that build their tree detached, because a live
  // dropdown's owner is briefly not connected while its siblings are still being created.
  /** @type {any} */ (menu)._owner = container;
  document.body.appendChild(menu);

  function updateTrigger() {
    const selectedOpt = options.find((o) => String(o.value) === String(currentValue)) || options[0];
    triggerContent.innerHTML = '';
    if (selectedOpt) {
      if (isTheme || selectedOpt.swatch) {
        const swatchColor = selectedOpt.swatch || selectedOpt.swatch || 'var(--accent)';
        const dot = document.createElement('span');
        dot.className = 'custom-dropdown-swatch';
        dot.style.background = swatchColor;
        triggerContent.appendChild(dot);
      }
      const text = document.createElement('span');
      text.className = 'custom-dropdown-trigger-text';
      text.textContent = selectedOpt.label;
      if (selectedOpt.fontFamily) {
        text.style.fontFamily = selectedOpt.fontFamily;
      }
      triggerContent.appendChild(text);
    }
  }

  function renderOptions() {
    menu.innerHTML = '';
    options.forEach((opt, _idx) => {
      const row = document.createElement('div');
      row.className = 'custom-dropdown-option';
      row.setAttribute('role', 'option');
      row.setAttribute('data-value', opt.value);
      row.setAttribute('tabindex', '-1');
      const isSelected = String(opt.value) === String(currentValue);
      row.setAttribute('aria-selected', isSelected ? 'true' : 'false');
      if (isSelected) row.classList.add('selected');

      if (isTheme || opt.swatch) {
        const swatchColor = opt.swatch || opt.swatch || 'var(--accent)';
        const dot = document.createElement('span');
        dot.className = 'custom-dropdown-swatch';
        dot.style.background = swatchColor;
        row.appendChild(dot);
      }

      const label = document.createElement('span');
      label.className = 'custom-dropdown-option-label';
      label.textContent = opt.label;
      if (opt.fontFamily) {
        label.style.fontFamily = opt.fontFamily;
      }
      row.appendChild(label);

      const check = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      check.setAttribute('viewBox', '0 0 24 24');
      check.setAttribute('fill', 'none');
      check.setAttribute('stroke', 'currentColor');
      check.setAttribute('stroke-width', '2.5');
      check.setAttribute('stroke-linecap', 'round');
      check.setAttribute('stroke-linejoin', 'round');
      check.setAttribute('class', 'custom-dropdown-check');
      check.innerHTML = '<polyline points="20 6 9 17 4 12"/>';
      row.appendChild(check);

      row.addEventListener('click', (e) => {
        e.stopPropagation();
        selectValue(opt.value);
        closeMenu();
        trigger.focus();
      });

      menu.appendChild(row);
    });
  }

  function selectValue(val) {
    currentValue = String(val);
    updateTrigger();
    renderOptions();
    if (typeof onChange === 'function') {
      onChange(val);
    }
    container.dispatchEvent(new CustomEvent('change', { detail: { value: val } }));
  }

  function openMenu() {
    document.querySelectorAll('.custom-dropdown.open').forEach((d) => {
      if (d !== container) d.classList.remove('open');
    });

    container.classList.add('open');
    menu.classList.add('open');
    trigger.setAttribute('aria-expanded', 'true');

    // Position the body-rendered menu at the trigger, flipping up near the viewport bottom
    menu.classList.remove('open-upward', 'menu-docked');
    const rect = trigger.getBoundingClientRect();
    const menuWidth = menu.offsetWidth || 200;
    const menuHeight = menu.offsetHeight || 280;
    let left = rect.left;
    if (left + menuWidth > window.innerWidth - 8)
      left = Math.max(8, window.innerWidth - menuWidth - 8);
    const spaceBelow = window.innerHeight - rect.bottom;
    const spaceAbove = rect.top;
    if (spaceBelow < menuHeight && spaceAbove > spaceBelow) {
      menu.classList.add('open-upward');
      menu.style.top = rect.top - menuHeight - 4 + 'px';
    } else {
      menu.style.top = rect.bottom + 4 + 'px';
    }
    menu.style.left = left + 'px';

    const shown = () => {
      const actualH = menu.offsetHeight;
      if (!menu.classList.contains('open-upward') && actualH > spaceBelow) {
        menu.classList.add('open-upward');
        menu.style.top = rect.top - actualH - 4 + 'px';
      }
    };
    requestAnimationFrame(shown);

    const selectedIndex = options.findIndex((o) => String(o.value) === String(currentValue));
    focusedIndex = selectedIndex >= 0 ? selectedIndex : 0;
    highlightFocusedOption();
  }

  function closeMenu() {
    container.classList.remove('open');
    menu.classList.remove('open', 'open-upward', 'menu-docked');
    menu.style.top = '';
    menu.style.left = '';
    trigger.setAttribute('aria-expanded', 'false');
    focusedIndex = -1;
  }

  function highlightFocusedOption() {
    const items = menu.querySelectorAll('.custom-dropdown-option');
    items.forEach((item, idx) => {
      item.classList.toggle('focused', idx === focusedIndex);
      if (idx === focusedIndex) {
        item.scrollIntoView({ block: 'nearest' });
      }
    });
  }

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (container.classList.contains('open')) {
      closeMenu();
    } else {
      openMenu();
    }
  });

  function handleTypeahead(char) {
    clearTimeout(typeaheadTimer);
    typeaheadQuery += char.toLowerCase();
    typeaheadTimer = setTimeout(() => {
      typeaheadQuery = '';
    }, 600);

    const matchIdx = options.findIndex((o) => o.label.toLowerCase().startsWith(typeaheadQuery));
    if (matchIdx !== -1) {
      focusedIndex = matchIdx;
      highlightFocusedOption();
      if (!container.classList.contains('open')) {
        selectValue(options[matchIdx].value);
      }
    }
  }

  container.addEventListener('keydown', (e) => {
    const isOpen = container.classList.contains('open');

    if (e.key === 'Escape') {
      if (isOpen) {
        e.preventDefault();
        e.stopPropagation();
        closeMenu();
        trigger.focus();
      }
      return;
    }

    if (!isOpen) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === ' ' || e.key === 'Enter') {
        e.preventDefault();
        openMenu();
      } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
        handleTypeahead(e.key);
      }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      focusedIndex = (focusedIndex + 1) % options.length;
      highlightFocusedOption();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      focusedIndex = (focusedIndex - 1 + options.length) % options.length;
      highlightFocusedOption();
    } else if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      if (focusedIndex >= 0 && focusedIndex < options.length) {
        selectValue(options[focusedIndex].value);
        closeMenu();
        trigger.focus();
      }
    } else if (e.key === 'Tab') {
      closeMenu();
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      handleTypeahead(e.key);
    }
  });

  const closeOnOutsideClick = (e) => {
    // Menus are rebuilt with the page; once their container is detached this
    // listener has nothing left to close, so it removes itself.
    if (!container.isConnected) {
      document.removeEventListener('click', closeOnOutsideClick);
      return;
    }
    if (!container.contains(e.target)) closeMenu();
  };
  document.addEventListener('click', closeOnOutsideClick);

  updateTrigger();
  renderOptions();

  Object.defineProperty(container, 'value', {
    get() {
      return currentValue;
    },
    set(newVal) {
      currentValue = String(newVal);
      updateTrigger();
      renderOptions();
    }
  });

  return container;
}
