/* Import button, progress overlay and summary dialog. */
import { ipc } from './ipc.js';
import { escapeHTML } from './safe-html.js';
import { showToast, showModal } from './ui.js';
import { appState } from './state.js';
import { refreshBookList, navigateTo } from './app.js';
import { messageOf } from './errors.js';

// ===== Import =====
function setupImport() {
  document.getElementById('importBtn').addEventListener('click', async () => {
    const files = await ipc.importBooks();
    if (!files.length) return;
    await importBooks(files);
  });
  // Books the OS hands over while the app is already running.
  ipc.onOpenedFiles(() => importOpenedFiles());
}

// Books the OS asked Scholium to open: imported like a pick or a drop, then
// shown in All Books (Home only lists the most-read books).
async function importOpenedFiles() {
  const files = await ipc.takeOpenedFiles();
  if (!files || !files.length) return;
  await importBooks(files);
  await navigateTo('all-books');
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
  // Events are matched by batch id: the main process drops files it cannot
  // import, so its total can be smaller than filePaths.length (matching on the
  // total used to leave the bar at 0% whenever a file was dropped).
  const batchId = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  const unsubscribe = ipc.onImportProgress((p) => {
    if (!p || p.batchId !== batchId || !p.total) return;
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
    summary = await ipc.importBooksRun(filePaths, batchId);
  } catch (e) {
    if (unsubscribe) unsubscribe();
    overlay.classList.remove('show');
    showToast('Import failed: ' + messageOf(e));
    return;
  }
  if (unsubscribe) unsubscribe();
  overlay.classList.remove('show');

  const parts = [];
  if (summary.imported) parts.push(`${summary.imported} imported`);
  if (summary.duplicates)
    parts.push(`${summary.duplicates} duplicate${summary.duplicates === 1 ? '' : 's'} skipped`);
  if (summary.failed) parts.push(`${summary.failed} failed`);
  const rejectedCount = Number(summary.rejectedCount) || 0;
  if (rejectedCount) parts.push(`${rejectedCount} skipped`);
  showToast(parts.length ? parts.join(', ') : 'Nothing to import');

  if (summary.failed || rejectedCount) {
    const fileName = (p) => escapeHTML(String(p || '').split(/[\\/]/).pop() || '');
    const failed = (summary.failures || [])
      .slice(0, 6)
      .map((f) => `${fileName(f.path)}: ${escapeHTML(f.error || f.code || 'unknown error')}`);
    const skipped = (summary.rejected || [])
      .slice(0, 6)
      .map((p) => `${fileName(p)}: not a supported book file, or no longer there`);
    const text = [];
    if (summary.failed) text.push(`${summary.failed} file(s) failed.`);
    if (rejectedCount) text.push(`${rejectedCount} file(s) were skipped.`);
    showModal(
      'Some files could not be imported',
      `<p>${text.join(' ')} The rest of the library imported normally.</p>` +
        `<p class="import-error-detail">${failed.concat(skipped).join('<br>')}</p>`,
      () => {}
    );
  }

  await refreshBookList();
  await navigateTo(appState.currentPage);
}

export { setupImport, importBooks, importOpenedFiles };
