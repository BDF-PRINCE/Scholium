/* Sidebar support prompt.
 *
 * A small card at the bottom of the sidebar's empty space. Dismissing it writes
 * a persistent setting that the Reset action deliberately leaves alone, so the
 * prompt never returns after the user closes it. Collapsing the sidebar only
 * hides it for the duration of the collapse.
 */
import { ipc } from './ipc.js';
import { showToast } from './ui.js';

const KOFI_URL = 'https://ko-fi.com/bdf_prince';
const DISMISSED_KEY = 'supportPopupDismissed';

function openKoFi(event) {
  event.preventDefault();
  ipc
    .openExternal(KOFI_URL)
    .then((result) => {
      if (result && result.success === false) showToast('Could not open Ko-fi');
    })
    .catch(() => showToast('Could not open Ko-fi'));
}

function buildPopup() {
  const card = document.createElement('aside');
  card.className = 'sidebar-support';
  card.setAttribute('aria-label', 'Support Scholium');

  const close = document.createElement('button');
  close.type = 'button';
  close.className = 'sidebar-support-close';
  close.setAttribute('aria-label', 'Dismiss support message');
  close.textContent = '×';
  close.addEventListener('click', () => {
    card.remove();
    ipc.settingSet(DISMISSED_KEY, 'true').catch((error) => {
      console.error('Could not save support popup dismissal:', error);
    });
  });

  const title = document.createElement('div');
  title.className = 'sidebar-support-title';
  title.textContent = 'Enjoying Scholium?';

  const text = document.createElement('p');
  text.className = 'sidebar-support-text';
  text.textContent = 'Support its development with a coffee.';

  const link = document.createElement('a');
  link.className = 'sidebar-support-link';
  link.href = KOFI_URL;
  link.rel = 'noopener noreferrer';
  link.addEventListener('click', openKoFi);

  const img = document.createElement('img');
  img.src = '../../assets/kofi-support.png';
  img.alt = 'Support me on Ko-fi';
  img.height = 36;
  link.appendChild(img);

  card.appendChild(close);
  card.appendChild(title);
  card.appendChild(text);
  card.appendChild(link);
  return card;
}

export async function initSupportPopup() {
  if (document.querySelector('.sidebar-support')) return;
  const sidebar = document.getElementById('sidebar');
  const bottomNav = sidebar && sidebar.querySelector('.nav-bottom');
  if (!bottomNav) return;

  let dismissed = null;
  try {
    dismissed = await ipc.settingGet(DISMISSED_KEY);
  } catch (e) {
    // A failed preference read should not hide the prompt for good.
  }
  if (dismissed === 'true') return;
  if (document.querySelector('.sidebar-support')) return;

  // Between the scrolling nav list and the pinned Backgrounds/Settings/Stats
  // group, so it stays visible while the nav list scrolls on short windows.
  bottomNav.parentNode.insertBefore(buildPopup(), bottomNav);
}
