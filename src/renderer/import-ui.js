/* Import button, progress overlay and summary dialog. */
import { ipc } from './ipc.js';
import { escapeHTML } from './safe-html.js';
import { showToast, showModal } from './ui.js';
import { appState } from './state.js';
import { refreshBookList, navigateTo } from './app.js';

// ===== Import =====
function setupImport() {
  document.getElementById('importBtn').addEventListener('click', async () => {
    const files = await ipc.importBooks();
    if (!files.length) return;
    await importBooks(files);
  });
}

async function importBooks(filePaths) {
  if (!filePaths || !filePaths.length) return;
  const overlay = document.getElementById('importOverlay');
  const progressText = document.getElementById('importProgress');
  const barFill = document.getElementById('importBarFill');

  overlay.classList.add('show');
  progressText.textContent = `Importing 0/${filePaths.length}...`;
  barFill.style.width = '0%';

  const stateLabels = {
    queued: 'Queued',
    hashing: 'Hashing',
    parsing: 'Reading metadata',
    generating_cover: 'Generating cover',
    copying: 'Copying file',
    ready: 'Imported',
    duplicate: 'Already in library',
    failed: 'Failed'
  };
  let completed = 0;
  const unsubscribe = ipc.onImportProgress((p) => {
    if (!p || p.total !== filePaths.length) return;
    if (p.type === 'file-done') completed = p.completed;
    else if (p.state === 'ready' || p.state === 'duplicate' || p.state === 'failed') {
      completed = Math.max(completed, p.index + 1);
    }
    const name = p.path ? p.path.split(/[\\/]/).pop() : '';
    const label = stateLabels[p.state] || p.state || '';
    progressText.textContent = `${label} ${Math.min(completed, p.total)}/${p.total} — ${name}`;
    barFill.style.width = `${Math.min(100, (completed / p.total) * 100)}%`;
  });

  let summary;
  try {
    summary = await ipc.importBooksRun(filePaths);
  } catch (e) {
    if (unsubscribe) unsubscribe();
    overlay.classList.remove('show');
    showToast('Import failed: ' + e.message);
    return;
  }
  if (unsubscribe) unsubscribe();
  overlay.classList.remove('show');

  const parts = [];
  if (summary.imported) parts.push(`${summary.imported} imported`);
  if (summary.duplicates)
    parts.push(`${summary.duplicates} duplicate${summary.duplicates === 1 ? '' : 's'} skipped`);
  if (summary.failed) parts.push(`${summary.failed} failed`);
  showToast(parts.length ? parts.join(', ') : 'Nothing to import');

  if (summary.failed) {
    const detail = summary.failures
      .slice(0, 6)
      .map(
        (f) =>
          `${escapeHTML((f.path || '').split(/[\\/]/).pop() || '')}: ${escapeHTML(f.error || f.code || 'unknown error')}`
      )
      .join('<br>');
    showModal(
      'Some files could not be imported',
      `<p>${summary.failed} file(s) failed. The rest of the library imported normally.</p>` +
        `<p class="import-error-detail">${detail}</p>`,
      () => {}
    );
  }

  await refreshBookList();
  await navigateTo(appState.currentPage);
}

export { setupImport, importBooks };
